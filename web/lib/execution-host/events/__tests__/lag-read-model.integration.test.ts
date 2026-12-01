import type { PlatformStatus } from "@/types/platform-status";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  collectExecutionEventLag,
  executionConsumerLagQuery,
} from "@/lib/execution-host/events/lag-read-model";
import { createExecutionObservability } from "@/lib/execution-host/events/lag-observation";
import {
  seedLocalHost,
  seedProject,
  seedRun,
} from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const NOW = new Date("2026-09-22T12:00:00.000Z");
const BOOT_ID = "e686cced-907b-4db5-82aa-1c836f866a73";
const STREAM_ID = "6cc44c0d-0a31-4cd7-a3c0-1b1d7e061503";
const STREAM_ROW_ID = "83456b45-e8d7-41cc-be4f-5eaad1d1ac85";

describe("execution event lag read model", () => {
  let database: StartedPostgresTestDb;
  let health: PlatformStatus;
  let runIds: string[];
  let projectId: string;

  beforeAll(async () => {
    database = await startMainPostgresTestDb({
      databaseName: "execution_event_lag_read_model",
    });
    projectId = await seedProject(database.db);
    const host = await seedLocalHost(database.db, { bootId: BOOT_ID });

    await database.db.execute(sql`
      INSERT INTO execution_event_streams (
        id, execution_host_id, stream_id, state,
        last_received_sequence, last_contiguous_sequence,
        last_ack_confirmed_sequence, last_boot_id, last_seen_at
      ) VALUES (
        ${STREAM_ROW_ID}, ${host.id}, ${STREAM_ID}, 'active',
        10, 8, 7, ${BOOT_ID}, ${new Date(NOW.getTime() - 1_000)}
      )
    `);

    runIds = [];
    const acceptedEventIds: string[] = [];

    for (let index = 0; index < 25; index += 1) {
      const runId = await seedRun(database.db, {
        projectId,
        status: index % 2 === 0 ? "Running" : "NeedsInputIdle",
      });
      const eventId = randomUUID();
      const horizon = 100 + index;
      const cursor = 100 - index;

      runIds.push(runId);
      acceptedEventIds.push(eventId);
      if (index < 22) {
        await database.db.execute(sql`
          INSERT INTO execution_assignments (
            id, run_id, execution_host_id, epoch, state, placement_reason
          ) VALUES (
            ${randomUUID()}, ${runId}, ${host.id}, 1, 'active', 'launch'
          )
        `);
      }
      await database.db.execute(sql`
        INSERT INTO execution_events (
          id, source, source_key, run_id, event_type, payload_schema,
          occurred_at, received_at, run_sequence, ingest_disposition
        ) VALUES (
          ${eventId}, 'manager', ${`lag-${index}`}, ${runId},
          'session.update', 'maister.test.v1', ${NOW}, ${NOW},
          ${BigInt(horizon)}, 'accepted'
        )
      `);
      if (index === 24) {
        await database.db.execute(sql`
          INSERT INTO execution_events (
            id, source, run_id, execution_host_id, event_stream_id,
            host_sequence, host_boot_id, envelope_version,
            event_type, payload_schema, occurred_at, received_at,
            run_sequence, ingest_disposition
          ) VALUES (
            ${randomUUID()}, 'host', ${runId}, ${host.id}, ${STREAM_ROW_ID},
            1124, ${BOOT_ID}, 1,
            'session.update', 'maister.test.v1', ${NOW}, ${NOW},
            NULL, 'quarantined'
          )
        `);
      }
      const poisoned = index < 21;

      await database.db.execute(sql`
        INSERT INTO execution_event_consumers (
          consumer_name, run_id, last_run_sequence, state, next_retry_at,
          poison_event_id, last_error, last_served_at
        ) VALUES (
          'run_projection_v1', ${runId}, ${BigInt(cursor)},
          ${poisoned ? "poisoned" : "ready"},
          ${poisoned ? new Date(NOW.getTime() + 60_000) : null},
          ${poisoned ? eventId : null},
          ${
            poisoned
              ? JSON.stringify({
                  reason: "fixture_poison",
                  eventId,
                  errorGeneration: randomUUID(),
                })
              : null
          }::jsonb,
          ${new Date(NOW.getTime() - index * 1_000)}
        )
      `);
    }

    await database.db.execute(sql`
      INSERT INTO node_attempts (
        id, run_id, node_id, node_type, attempt, status, error_code, started_at
      ) VALUES (
        ${randomUUID()}, ${runIds[24]}, 'lag-node', 'ai_coding', 1,
        'Failed', 'E_LAG', ${new Date(NOW.getTime() - 500)}
      )
    `);

    const terminalRunId = await seedRun(database.db, {
      projectId,
      status: "Done",
    });
    const terminalEventId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO execution_events (
        id, source, source_key, run_id, event_type, payload_schema,
        occurred_at, received_at, run_sequence, ingest_disposition
      ) VALUES (
        ${terminalEventId}, 'manager', 'terminal-poison', ${terminalRunId},
        'session.update', 'maister.test.v1', ${NOW}, ${NOW}, 0, 'accepted'
      )
    `);
    await database.db.execute(sql`
      INSERT INTO execution_event_consumers (
        consumer_name, run_id, last_run_sequence, state, poison_event_id,
        last_error, last_served_at
      ) VALUES (
        'run_projection_v1', ${terminalRunId}, NULL, 'poisoned',
        ${terminalEventId},
        ${JSON.stringify({
          reason: "terminal_fixture_poison",
          eventId: terminalEventId,
          errorGeneration: randomUUID(),
        })}::jsonb,
        ${NOW}
      )
    `);
    await database.pool.query(
      `INSERT INTO execution_events (
         id, source, source_key, run_id, event_type, payload_schema,
         occurred_at, received_at, run_sequence, ingest_disposition
       )
       SELECT
         'perf-event-' || LPAD(sequence::text, 6, '0'),
         'manager',
         'perf-source-' || sequence::text,
         $1,
         'session.update',
         'maister.test.v1',
         $2,
         $2,
         sequence,
         'accepted'
       FROM generate_series(1, 50000) AS sequence`,
      [terminalRunId, NOW],
    );

    const assignment = await database.pool.query<{ id: string }>(
      "SELECT id FROM execution_assignments WHERE run_id = $1",
      [runIds[0]],
    );

    for (const [index, state] of [
      "queued",
      "delivering",
      "accepted",
      "accepted",
    ].entries()) {
      await database.db.execute(sql`
        INSERT INTO execution_commands (
          id, run_id, execution_assignment_id, execution_host_id,
          assignment_epoch, kind, state, max_attempts, accepted_at, created_at
        ) VALUES (
          ${randomUUID()}, ${runIds[0]}, ${assignment.rows[0]!.id}, ${host.id},
          1, 'session.create', ${state}, 3,
          ${
            state === "accepted" && index === 2
              ? new Date(NOW.getTime() - 60_000)
              : null
          },
          ${new Date(NOW.getTime() - index * 1_000)}
        )
      `);
    }

    health = {
      kind: "ready",
      health: {
        status: "ready",
        host: {
          hostKey: host.hostKey,
          bootId: BOOT_ID,
          protocolVersion: 1,
        },
        version: "test",
        uptimeMs: 1_000,
        checkedAt: NOW.toISOString(),
        sessions: { live: 1, exited: 0, crashed: 0 },
        stream: {
          streamId: STREAM_ID,
          headSequence: "15",
          unacknowledgedCount: 4,
          retainedCount: 8,
          pressured: false,
          oldestUnacknowledgedAgeMs: 3_000,
        },
      },
    };
  }, 300_000);

  afterAll(async () => {
    await database?.stop();
  });

  it("collects exact bigint lag, accepted-only horizons and bounded top consumers", async () => {
    const startedAt = performance.now();
    const model = await collectExecutionEventLag({
      db: database.db,
      health,
      now: NOW,
    });
    const durationMs = performance.now() - startedAt;

    // Generous smoke bound only — this lane is shared; correctness is asserted
    // structurally below.
    expect(durationMs).toBeLessThan(5_000);

    expect(model.streams).toHaveLength(1);
    expect(model.streams[0]).toMatchObject({
      streamId: STREAM_ID,
      streamState: "active",
      hostTelemetryStatus: "available",
      lag: {
        hostToManager: "5",
        contiguityGap: "2",
        ackConfirmation: "1",
        diagnostics: [],
      },
    });
    expect(model.consumers).toMatchObject({
      eligiblePopulation: 25,
      totalConsumers: 25,
      displayed: 20,
      truncated: 5,
      maximumBacklog: "48",
      diagnosticCount: 0,
    });
    expect(model.consumers.top.map((row) => row.backlog)).toEqual(
      Array.from({ length: 20 }, (_, index) => String(48 - index * 2)),
    );
    expect(model.consumers.top[0]).toMatchObject({
      runId: runIds[24],
      runHorizonSequence: "124",
      lastRunSequence: "76",
      executionHostId: null,
      latestNodeErrorCode: "E_LAG",
    });
    expect(model.consumers.byHost).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          executionHostId: null,
          consumerCount: 3,
          maximumBacklog: "48",
        }),
        expect.objectContaining({
          consumerCount: 22,
          maximumBacklog: "42",
        }),
      ]),
    );
    expect(model.commands).toMatchObject({
      total: 4,
      queued: 1,
      delivering: 1,
      accepted: 2,
      acceptedWithoutTimestamp: 1,
      oldestAcceptedAgeMs: 60_000,
    });
  });

  it("H4: carries the host's subscriber counters to the admin model and the sweep summary with the boot id", async () => {
    if (health.kind !== "ready") throw new Error("fixture health is ready");
    const closes = { disconnect: 1, protocol: 0, floor: 0, shutdown: 0 };
    const current: PlatformStatus = {
      ...health,
      health: {
        ...health.health,
        stream: { ...health.health.stream!, subscriberPauses: 1, closes },
      },
    };
    const model = await collectExecutionEventLag({
      db: database.db,
      health: current,
      now: NOW,
    });
    const observation = createExecutionObservability({
      attemptId: "h4-attempt",
      observerId: "h4-observer",
      model,
      previous: null,
      workers: {},
      impasse: 0,
      lagAgeMs: 120_000,
      maxSampleGapMs: 120_000,
    });

    expect(model.streams[0]!.hostTelemetry).toMatchObject({
      subscriberPauses: 1,
      closes,
      bootId: BOOT_ID,
    });
    expect(observation.stream).toMatchObject({
      identity: { bootId: BOOT_ID },
      hostBacklog: { status: "available", subscriberPauses: 1, closes },
    });
    // An older host omits them: unknown on the admin page, absent from the
    // summary — never a fabricated zero.
    const older = await collectExecutionEventLag({
      db: database.db,
      health,
      now: NOW,
    });
    const olderObservation = createExecutionObservability({
      attemptId: "h4-older",
      observerId: "h4-observer",
      model: older,
      previous: null,
      workers: {},
      impasse: 0,
      lagAgeMs: 120_000,
      maxSampleGapMs: 120_000,
    });

    expect(older.streams[0]!.hostTelemetry).toMatchObject({
      subscriberPauses: null,
      closes: null,
    });
    expect(olderObservation.stream?.hostBacklog).not.toHaveProperty(
      "subscriberPauses",
    );
    expect(olderObservation.stream?.hostBacklog).not.toHaveProperty("closes");
  });

  it("reports a cursor ahead of its accepted horizon instead of clamping it healthy", async () => {
    await database.db.execute(sql`
      UPDATE execution_event_consumers
      SET last_run_sequence = 101
      WHERE run_id = ${runIds[0]}
        AND consumer_name = 'run_projection_v1'
    `);

    try {
      const model = await collectExecutionEventLag({
        db: database.db,
        health,
        now: NOW,
      });
      const diagnostic = model.consumers.diagnostics.find(
        (row) => row.runId === runIds[0],
      );

      expect(model.consumers.diagnosticCount).toBe(1);
      expect(diagnostic).toMatchObject({
        backlog: null,
        diagnostic: "cursor_ahead_of_horizon",
        runHorizonSequence: "100",
        lastRunSequence: "101",
      });
      expect(
        model.consumers.byHost.find(
          (row) => row.executionHostId === model.streams[0]?.executionHostId,
        )?.diagnosticCount,
      ).toBe(1);
    } finally {
      await database.db.execute(sql`
        UPDATE execution_event_consumers
        SET last_run_sequence = 100
        WHERE run_id = ${runIds[0]}
          AND consumer_name = 'run_projection_v1'
      `);
    }
  });

  // Q1: attribution follows the ACTIVE assignment only. A SECOND active host
  // is not representable in Stage A/B — `execution_hosts_local_active_uq`
  // allows one non-retired local host — so the reachable half of the rule is
  // that a released placement stops attributing while the run keeps its
  // backlog row.
  it("paginates poison independently and keeps the exact total", async () => {
    const first = await collectExecutionEventLag({
      db: database.db,
      health,
      now: NOW,
    });

    expect(first.poison).toMatchObject({
      total: 22,
      displayed: 20,
    });
    expect(first.poison.rows[0]?.errorEventId).toBe(
      first.poison.rows[0]?.poisonEventId,
    );
    expect(first.poison.nextAfter).not.toBeNull();

    const second = await collectExecutionEventLag({
      db: database.db,
      health,
      now: NOW,
      poisonAfter: first.poison.nextAfter!,
    });

    expect(second.poison).toMatchObject({
      total: 22,
      displayed: 2,
      nextAfter: null,
    });
    expect(
      new Set([
        ...first.poison.rows.map((row) => row.runId),
        ...second.poison.rows.map((row) => row.runId),
      ]).size,
    ).toBe(22);
  });

  it("C18 seeks backward from a third poison page and from an empty continuation", async () => {
    await database.pool.query(
      `INSERT INTO execution_event_consumers (consumer_name, run_id, state)
       SELECT 'test-reverse-' || n, $1, 'poisoned' FROM generate_series(1, 21) n`,
      [runIds[0]],
    );
    try {
      const args = { db: database.db, health, now: NOW };
      const first = (await collectExecutionEventLag(args)).poison;
      const second = (
        await collectExecutionEventLag({
          ...args,
          poisonAfter: first.nextAfter!,
        })
      ).poison;
      const third = (
        await collectExecutionEventLag({
          ...args,
          poisonAfter: second.nextAfter!,
        })
      ).poison;

      expect(second).toMatchObject({
        total: 43,
        displayed: 20,
        previousAfter: null,
      });
      expect(third).toMatchObject({
        total: 43,
        displayed: 3,
        nextAfter: null,
        previousAfter: first.nextAfter,
      });
      const resumed = (
        await collectExecutionEventLag({
          ...args,
          poisonAfter: third.previousAfter!,
        })
      ).poison;

      expect(resumed.rows).toEqual(second.rows);
      const empty = (
        await collectExecutionEventLag({
          ...args,
          poisonAfter: { runId: "zzzz", consumerName: "zzzz" },
        })
      ).poison;

      expect(empty).toMatchObject({ total: 43, rows: [], nextAfter: null });
      expect(empty.previousAfter).not.toBeNull();
    } finally {
      await database.pool.query(
        "DELETE FROM execution_event_consumers WHERE consumer_name LIKE 'test-reverse-%'",
      );
    }
  });

  it("uses the run-sequence index for bounded horizon reads", async () => {
    await database.pool.query("ANALYZE execution_events");
    const explained = await database.db.execute(
      sql`EXPLAIN (ANALYZE, BUFFERS) ${executionConsumerLagQuery()}`,
    );
    const plan = explained.rows
      .map((row) => String(row["QUERY PLAN"]))
      .join("\n");

    expect(plan).toMatch(/execution_events_run_sequence_(?:idx|uq)/);
  });

  it("Q1: a released placement stops attributing without dropping the run", async () => {
    // runIds[21] is the highest-backlog run that still HAS an assignment
    // (runs 22-24 were seeded unattributed), so it is in the top list.
    const attributed = runIds[21];
    const [active] = (
      await database.db.execute<{ id: string }>(sql`
        SELECT id FROM execution_assignments
        WHERE run_id = ${attributed} AND state = 'active'
        LIMIT 1
      `)
    ).rows;

    expect(active?.id).toBeDefined();

    const before = await collectExecutionEventLag({
      db: database.db,
      health,
      now: NOW,
    });
    const attributedBefore = [
      ...before.consumers.top,
      ...before.consumers.diagnostics,
    ].filter((row) => row.runId === attributed);

    expect(attributedBefore.length).toBeGreaterThan(0);
    for (const row of attributedBefore) {
      expect(row.executionHostId).not.toBeNull();
    }

    try {
      // A terminal assignment ALWAYS carries ended_at
      // (`execution_assignments_active_shape_check`).
      await database.db.execute(sql`
        UPDATE execution_assignments
        SET state = 'released', ended_at = now()
        WHERE id = ${active!.id}
      `);

      const after = await collectExecutionEventLag({
        db: database.db,
        health,
        now: NOW,
      });
      const rows = [
        ...after.consumers.top,
        ...after.consumers.diagnostics,
      ].filter((row) => row.runId === attributed);

      // Still counted — a run with no placement is unattributed, never
      // invisible: its backlog is exactly what an operator needs to see.
      expect(after.consumers.totalConsumers).toBe(
        before.consumers.totalConsumers,
      );
      for (const row of rows) {
        expect(row.executionHostId).toBeNull();
      }
      expect(
        after.consumers.byHost.find((row) => row.executionHostId === null)
          ?.consumerCount,
      ).toBeGreaterThan(
        before.consumers.byHost.find((row) => row.executionHostId === null)
          ?.consumerCount ?? 0,
      );
    } finally {
      await database.db.execute(sql`
        UPDATE execution_assignments
        SET state = 'active', ended_at = NULL
        WHERE id = ${active!.id}
      `);
    }
  });

  it("qualifies the populated read model budget over 50k runs and 1k active runs", async () => {
    await database.pool.query(
      `INSERT INTO runs (
         id, project_id, run_kind, status, flow_version, flow_revision,
         execution_data_plane_mode
       )
       SELECT
         'lag-perf-run-' || LPAD(sequence::text, 6, '0'),
         $1,
         'scratch',
         CASE WHEN sequence <= 1000 THEN 'Running' ELSE 'Done' END,
         'scratch',
         'manual',
         'canonical_events_v1'
       FROM generate_series(1, 50000) AS sequence
       ON CONFLICT (id) DO NOTHING`,
      [projectId],
    );
    await database.pool.query(
      `INSERT INTO execution_events (
         id, source, source_key, run_id, event_type, payload_schema,
         occurred_at, received_at, run_sequence, ingest_disposition
       )
       SELECT
         'lag-perf-event-' || LPAD(sequence::text, 6, '0'),
         'manager',
         'lag-perf-source-' || sequence::text,
         'lag-perf-run-' || LPAD(sequence::text, 6, '0'),
         'session.update',
         'maister.test.v1',
         $1,
         $1,
         sequence * 100,
         'accepted'
       FROM generate_series(1, 1000) AS sequence
       ON CONFLICT (id) DO NOTHING`,
      [NOW],
    );
    await database.pool.query(
      `INSERT INTO execution_event_consumers (
         consumer_name, run_id, last_run_sequence, state, last_served_at
       )
       SELECT
         consumer_name,
         'lag-perf-run-' || LPAD(sequence::text, 6, '0'),
         0,
         'ready',
         $1
       FROM generate_series(1, 1000) AS sequence
       CROSS JOIN (VALUES ('run_projection_v1'), ('audit_projection_v1')) AS consumers(consumer_name)
       ON CONFLICT (consumer_name, run_id) DO NOTHING`,
      [NOW],
    );
    await database.pool.query("ANALYZE runs");
    await database.pool.query("ANALYZE execution_events");
    await database.pool.query("ANALYZE execution_event_consumers");

    const collectorSamples: number[] = [];
    const observationSamples: number[] = [];

    for (let sampleIndex = 0; sampleIndex < 20; sampleIndex += 1) {
      const startedAt = performance.now();
      const model = await collectExecutionEventLag({
        db: database.db,
        health,
        now: NOW,
      });
      const collectedAt = performance.now();

      createExecutionObservability({
        attemptId: `perf-${sampleIndex}`,
        observerId: "perf-observer",
        model,
        previous: null,
        workers: {},
        impasse: 0,
        lagAgeMs: 120_000,
        maxSampleGapMs: 120_000,
      });
      collectorSamples.push(collectedAt - startedAt);
      observationSamples.push(performance.now() - startedAt);
    }

    const p95 = (samples: number[]): number =>
      [...samples].sort((left, right) => left - right)[
        Math.ceil(samples.length * 0.95) - 1
      ]!;
    const finalModel = await collectExecutionEventLag({
      db: database.db,
      health,
      now: NOW,
    });

    expect(finalModel.consumers.eligiblePopulation).toBe(1025);
    expect(finalModel.consumers.totalConsumers).toBe(2025);
    expect(finalModel.consumers.maximumBacklog).toBe("100000");
    // Anti-catastrophe bounds, not SLOs. An algorithmic regression here costs
    // SECONDS at this population; a loaded host costs tens of milliseconds, and
    // this file runs in a shared lane. The structural assertions below are the
    // real guard — see CLAUDE.md "Integration lane load sensitivity".
    expect(p95(collectorSamples)).toBeLessThanOrEqual(2_000);
    expect(p95(observationSamples)).toBeLessThanOrEqual(3_000);

    const explained = await database.db.execute(
      sql`EXPLAIN (ANALYZE, BUFFERS) ${executionConsumerLagQuery()}`,
    );
    const planLines = explained.rows.map((row) => String(row["QUERY PLAN"]));
    const plan = planLines.join("\n");

    expect(plan).toMatch(/execution_events_run_sequence_(?:idx|uq)/);

    // The node_attempts probe must run only for the ranked page, never once
    // per eligible consumer: node_attempts carries a (run_id) index alone, so
    // probing the full population re-sorts every run's attempts to throw all
    // but 21 rows away.
    const nodeAttemptLoops = planLines
      .filter((line) => line.includes("node_attempts"))
      .map((line) => /loops=(\d+)/.exec(line)?.[1])
      .filter((loops): loops is string => loops !== undefined)
      .map(Number);

    expect(nodeAttemptLoops.length).toBeGreaterThan(0);
    for (const loops of nodeAttemptLoops) {
      expect(loops).toBeLessThanOrEqual(21);
    }
  }, 300_000);

  it("cancels a blocked analytics read at the two-second SQL budget", async () => {
    const blocker = await database.pool.connect();

    try {
      await blocker.query("BEGIN");
      await blocker.query(
        "LOCK TABLE execution_event_consumers IN ACCESS EXCLUSIVE MODE",
      );
      const startedAt = performance.now();

      await expect(
        collectExecutionEventLag({ db: database.db, health, now: NOW }),
      ).rejects.toHaveProperty(
        "cause.message",
        expect.stringMatching(/statement timeout|canceling statement/i),
      );
      expect(performance.now() - startedAt).toBeLessThan(2_500);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
  }, 10_000);
});
