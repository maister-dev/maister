import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
} from "vitest";

import { runs } from "@/lib/db/schema";
import { ingestRuntimeEvent } from "@/lib/execution-host/events/ingest";
import { consumeRuntimeEventStreamOnce } from "@/lib/execution-host/events/consumer";
import {
  ExecutionEventProjectionError,
  projectExecutionEvents,
} from "@/lib/execution-host/events/projector";
import { depositPromptReceipt } from "@/lib/execution-host/prompt-evidence";
import { projectCanonicalPromptCommands } from "@/lib/execution-host/events/prompt-projector";
import {
  canonicalLifecycleProjector,
  projectCanonicalSessionLifecycle,
  reconcileSkippedSessionCrashes,
} from "@/lib/execution-host/events/lifecycle-projector";
import { projectCanonicalRuntimeObjects } from "@/lib/execution-host/events/runtime-object-projector";
import { streamCanonicalSessionEvents } from "@/lib/execution-host/events/session-stream";
import { appendManagerRunStreamEvent } from "@/lib/runs/run-stream-event";
import { declareExecutionHostRegistryWriter, retireHost } from "@/lib/execution-host/hosts";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { scratchEventRun } from "@/test-support/event-ingest-seed";
import {
  applyMainMigration,
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let template: PostgresTestDbTemplate;
let testDatabase: StartedPostgresTestDb;
let projectId: string;
let runId: string;
let hostId: string;
let assignmentId: string;
let staleAssignmentId: string;
let hostKey: string;
let streamId: string;

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "execution_event_ingest_test",
  });
}, 240_000);

beforeEach(async () => {
  const current = await template.createDatabase();

  onTestFinished(() => current.stop());
  testDatabase = current;
  projectId = randomUUID();
  runId = randomUUID();
  hostId = randomUUID();
  assignmentId = randomUUID();
  staleAssignmentId = randomUUID();
  hostKey = `eh_${randomUUID().replace(/-/g, "")}`;
  streamId = randomUUID();

  await testDatabase.pool.query(
    `insert into projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     values ($1, 'event-ingest', 'Event ingest', '/tmp/event-ingest', '/tmp/event-ingest/maister.yaml', 'EVT-INGEST')`,
    [projectId],
  );
  await testDatabase.db.insert(runs).values(
    scratchEventRun({
      id: runId,
      projectId,
      status: "Pending",
      flowRevision: "manual",
    }),
  );
  await testDatabase.pool.query(
    `insert into execution_hosts (id, host_key, kind, display_name, transport)
     values ($1, $2, 'local_direct', 'event ingest host', '{"kind":"local_direct"}')`,
    [hostId, hostKey],
  );
  await testDatabase.pool.query(
    `insert into execution_assignments
       (id, run_id, execution_host_id, epoch, state, placement_reason)
     values ($1, $2, $3, 1, 'active', 'launch')`,
    [assignmentId, runId, hostId],
  );
  await testDatabase.pool.query(
    `update runs set execution_assignment_id = $1 where id = $2`,
    [assignmentId, runId],
  );
  await testDatabase.pool.query(
    `insert into execution_assignments
       (id, run_id, execution_host_id, epoch, state, placement_reason, ended_at, released_reason)
     values ($1, $2, $3, 2, 'released', 'recover', now(), 'test_stale_epoch')`,
    [staleAssignmentId, runId, hostId],
  );
}, 240_000);

afterAll(async () => {
  await template?.stop();
});

function event(
  sequence: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    envelopeVersion: 1,
    eventId: randomUUID(),
    hostKey,
    hostBootId: randomUUID(),
    streamId,
    sequence,
    runId,
    assignmentId,
    assignmentEpoch: 1,
    hostSessionId: randomUUID(),
    eventType: "session.update",
    occurredAt: "2026-09-04T00:00:00.000Z",
    payloadSchema: "maister.session.update.v1",
    payload: { update: { state: "working" } },
    ...overrides,
  };
}

// Host sequence 2 belongs to the released epoch and consumes no Run
// sequence. Recreate the frontier through ingest, even in a filtered run.
async function seedStreamThrough(lastSequence: number): Promise<void> {
  for (let sequence = 0; sequence <= lastSequence; sequence += 1) {
    const stale = sequence === 2;
    const result = await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: hostId,
      envelope: event(
        String(sequence),
        stale ? { assignmentId: staleAssignmentId, assignmentEpoch: 2 } : {},
      ),
    });

    expect(result.disposition).toBe(stale ? "stale_epoch" : "accepted");
    expect(result.contiguousThrough).toBe(String(sequence));
  }
}

describe("runtime event ingestion", () => {
  it("advances all context consumers past a confirmed content tombstone", async () => {
    const evidenceRunId = randomUUID();
    const evidenceAssignmentId = randomUUID();
    const evidenceHostId = randomUUID();
    const evidenceHostKey = `eh_${randomUUID().replace(/-/g, "")}`;
    const commandId = randomUUID();
    const objectId = randomUUID();
    const hostSessionId = randomUUID();
    const hostBootId = randomUUID();
    const evidenceStreamId = randomUUID();
    const sealedAt = "2026-09-04T00:00:00.000Z";
    const sha256 = "a".repeat(64);

    await testDatabase.db.insert(runs).values(
      scratchEventRun({
        id: evidenceRunId,
        projectId,
        status: "Running",
        flowRevision: "context-retention",
      }),
    );
    await testDatabase.pool.query(
      "INSERT INTO execution_hosts (id, host_key, kind, display_name, transport, retired_at) VALUES ($1,$2,'local_direct','context retirement fixture','{\"kind\":\"local_direct\"}',now())",
      [evidenceHostId, evidenceHostKey],
    );
    await testDatabase.pool.query(
      "INSERT INTO execution_assignments (id, run_id, execution_host_id, epoch, state, placement_reason) VALUES ($1,$2,$3,1,'active','launch')",
      [evidenceAssignmentId, evidenceRunId, evidenceHostId],
    );
    await testDatabase.pool.query(
      "UPDATE runs SET execution_assignment_id=$1 WHERE id=$2",
      [evidenceAssignmentId, evidenceRunId],
    );
    await testDatabase.pool.query(
      `INSERT INTO execution_commands
         (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch, kind, payload, state, max_attempts)
       VALUES ($1,$2,$3,$4,1,'session.create','{}','queued',3)`,
      [commandId, evidenceRunId, evidenceAssignmentId, evidenceHostId],
    );
    await testDatabase.pool.query(
      `INSERT INTO execution_runtime_objects
         (id, run_id, execution_host_id, execution_assignment_id, assignment_epoch, kind, logical_name, mime_type, generation, retention_class, state, size_bytes, sha256, sealed_at, deleted_at)
       VALUES ($1,$2,$3,$4,1,'raw_transcript','session-content.json','application/json',1,'run','deleted',10,$5,$6,$6)`,
      [
        objectId,
        evidenceRunId,
        evidenceHostId,
        evidenceAssignmentId,
        sha256,
        sealedAt,
      ],
    );
    const envelope = (sequence: number, overrides: Record<string, unknown>) =>
      event(String(sequence), {
        runId: evidenceRunId,
        assignmentId: evidenceAssignmentId,
        hostKey: evidenceHostKey,
        streamId: evidenceStreamId,
        hostBootId,
        hostSessionId,
        ...overrides,
      });
    const events = [
      envelope(0, {
        payload: {
          update: { sessionUpdate: "usage_update", used: 90, size: 100 },
        },
      }),
      envelope(1, {
        payloadSchema: "maister.session.content.v2",
        payload: {
          sessionName: "default",
          sourceMonotonicId: 1,
          contextType: "compaction_update",
          contentRef: {
            schema: "maister.session-content.v2",
            source: "session_update",
            commandId,
            hostSessionId,
            firstFrame: 1,
            frameCount: 1,
            objectId,
            kind: "raw_transcript",
            logicalName: "session-content.json",
            mimeType: "application/json",
            generation: 1,
            retentionClass: "run",
            state: "available",
            sizeBytes: 10,
            sha256,
            sealedAt,
            expiresAt: null,
          },
        },
      }),
      envelope(2, {
        payload: {
          update: { sessionUpdate: "usage_update", used: 35, size: 100 },
        },
      }),
    ];

    for (const evidence of events.slice(0, 2)) {
      expect(
        (
          await ingestRuntimeEvent({
            db: testDatabase.db,
            executionHostId: evidenceHostId,
            envelope: evidence,
          })
        ).disposition,
      ).toBe("accepted");
    }
    const { canonicalProjectors } = await import("../projection-runtime");
    const consumers = canonicalProjectors.filter(({ consumerName }) =>
      [
        "canonical-context-v1",
        "canonical-run-transcript-v2",
        "canonical-artifact-projector-v1",
      ].includes(consumerName),
    );

    expect(consumers).toHaveLength(3);
    for (const projector of consumers) {
      const result = await projectExecutionEvents({
        db: testDatabase.db,
        projector,
        runId: evidenceRunId,
      });

      expect(result.projected).toBe(2);
    }
    const usage = () =>
      testDatabase.pool.query(
        "SELECT used_tokens::text, coverage_incomplete, completed_compactions FROM run_context_usage WHERE run_id=$1",
        [evidenceRunId],
      );

    expect((await usage()).rows).toEqual([
      {
        used_tokens: null,
        coverage_incomplete: true,
        completed_compactions: 0,
      },
    ]);
    expect(
      (
        await ingestRuntimeEvent({
          db: testDatabase.db,
          executionHostId: evidenceHostId,
          envelope: events[2],
        })
      ).disposition,
    ).toBe("accepted");
    for (const projector of consumers) {
      expect(
        (
          await projectExecutionEvents({
            db: testDatabase.db,
            projector,
            runId: evidenceRunId,
          })
        ).projected,
      ).toBe(1);
    }
    expect((await usage()).rows).toEqual([
      {
        used_tokens: "35",
        coverage_incomplete: true,
        completed_compactions: 0,
      },
    ]);
  });

  it("projects exact usage before the incarnation binds and clears the sample once per compaction", async () => {
    const contextRunId = randomUUID();
    const contextHostId = randomUUID();
    const contextHostKey = `eh_${randomUUID().replace(/-/g, "")}`;
    const contextAssignmentId = randomUUID();
    const contextStreamId = randomUUID();
    const hostBootId = randomUUID();
    const hostSessionId = randomUUID();

    await testDatabase.db.insert(runs).values(
      scratchEventRun({
        id: contextRunId,
        projectId,
        status: "Running",
        flowRevision: "context",
      }),
    );
    await testDatabase.pool.query(
      "INSERT INTO execution_hosts (id, host_key, kind, display_name, transport, retired_at) VALUES ($1,$2,'local_direct','context fixture','{\"kind\":\"local_direct\"}',now())",
      [contextHostId, contextHostKey],
    );
    await testDatabase.pool.query(
      "INSERT INTO execution_assignments (id, run_id, execution_host_id, epoch, state, placement_reason) VALUES ($1,$2,$3,1,'active','launch')",
      [contextAssignmentId, contextRunId, contextHostId],
    );
    await testDatabase.pool.query(
      "UPDATE runs SET execution_assignment_id=$1 WHERE id=$2",
      [contextAssignmentId, contextRunId],
    );
    const sessionId = randomUUID();
    const updates = [
      { sessionUpdate: "usage_update", used: 72, size: 100 },
      { sessionUpdate: "usage_update", used: null, size: 100 },
      {
        sessionUpdate: "compaction_update",
        compactionId: "first",
        status: "in_progress",
      },
      {
        sessionUpdate: "compaction_update",
        compactionId: "first",
        status: "completed",
      },
      { sessionUpdate: "usage_update", used: 0, size: 100 },
      {
        sessionUpdate: "compaction_update",
        compactionId: "first",
        status: "completed",
      },
    ];
    const context = async () => {
      return testDatabase.pool.query<{ used_tokens: string | null }>(
        "SELECT used_tokens::text FROM run_context_usage WHERE run_id=$1 AND host_session_id=$2",
        [contextRunId, hostSessionId],
      );
    };
    const { canonicalProjectors } = await import("../projection-runtime");
    const { projectExecutionEvents } = await import("../projector");
    const { readContextSnapshot } = await import("@/lib/runs/context-reader");
    const projector = canonicalProjectors.find(
      (value) => value.consumerName === "canonical-context-v1",
    );

    expect(projector).toBeDefined();
    if (!projector) throw new Error("context projector is missing");
    for (const [index, update] of updates.entries()) {
      const result = await ingestRuntimeEvent({
        db: testDatabase.db,
        executionHostId: contextHostId,
        envelope: event(String(index), {
          runId: contextRunId,
          assignmentId: contextAssignmentId,
          hostBootId,
          hostKey: contextHostKey,
          streamId: contextStreamId,
          hostSessionId,
          payload: { update },
        }),
      });

      expect(result.disposition).toBe("accepted");
      await projectExecutionEvents({
        db: testDatabase.db,
        projector,
        runId: contextRunId,
      });
      if (index === 0) {
        expect(
          (await readContextSnapshot(testDatabase.db, contextRunId)).usage,
        ).toBeNull();

        await testDatabase.pool.query(
          "INSERT INTO run_sessions(id,run_id,session_name,execution_assignment_id,host_session_id) VALUES($1,$2,'default',$3,$4)",
          [sessionId, contextRunId, contextAssignmentId, hostSessionId],
        );
        await testDatabase.pool.query(
          "INSERT INTO run_session_incarnations(id,run_session_id,run_id,execution_assignment_id,assignment_epoch,execution_host_id,host_session_id,state,origin) VALUES($1,$2,$3,$4,1,$5,$6,'active','native')",
          [
            randomUUID(),
            sessionId,
            contextRunId,
            contextAssignmentId,
            contextHostId,
            hostSessionId,
          ],
        );
        expect(
          (await readContextSnapshot(testDatabase.db, contextRunId)).usage,
        ).toMatchObject({ used: 72, size: 100 });
      }
      expect((await context()).rows).toEqual([
        {
          used_tokens: ["72", "72", "72", null, "0", "0"][index],
        },
      ]);
    }
    const ledger = await testDatabase.pool.query(
      "SELECT status, count(*)::int AS count FROM run_context_compactions WHERE run_id=$1 AND host_session_id=$2 GROUP BY status",
      [contextRunId, hostSessionId],
    );

    expect(ledger.rows).toEqual([{ status: "completed", count: 1 }]);

    const resumedHostSessionId = randomUUID();
    const resumedIncarnationId = randomUUID();

    // The same logical session may resume its original ACP handle. Late frames
    // and history replay from that context must leave the new reading unknown.
    await testDatabase.pool.query(
      "UPDATE run_session_incarnations SET acp_session_id='retained-acp',state='exited' WHERE host_session_id=$1",
      [hostSessionId],
    );
    await testDatabase.pool.query(
      "UPDATE run_sessions SET acp_session_id='retained-acp',host_session_id=$1 WHERE id=$2",
      [resumedHostSessionId, sessionId],
    );
    await testDatabase.pool.query(
      "INSERT INTO run_session_incarnations (id,run_session_id,run_id,execution_assignment_id,assignment_epoch,execution_host_id,host_session_id,acp_session_id,state,origin) VALUES($1,$2,$3,$4,1,$5,$6,'retained-acp','active','native')",
      [
        resumedIncarnationId,
        sessionId,
        contextRunId,
        contextAssignmentId,
        contextHostId,
        resumedHostSessionId,
      ],
    );
    const replayEvents = [
      {
        hostSessionId: resumedHostSessionId,
        payload: { contextReplay: true, update: updates[0] },
      },
      { hostSessionId, payload: { update: updates[0] } },
    ];

    for (const [index, replay] of replayEvents.entries()) {
      await ingestRuntimeEvent({
        db: testDatabase.db,
        executionHostId: contextHostId,
        envelope: event(String(updates.length + index), {
          runId: contextRunId,
          assignmentId: contextAssignmentId,
          hostBootId,
          hostKey: contextHostKey,
          streamId: contextStreamId,
          ...replay,
        }),
      });
    }
    await Promise.all(
      [1, 2].map(() =>
        projectExecutionEvents({
          db: testDatabase.db,
          projector,
          runId: contextRunId,
        }),
      ),
    );
    expect(
      await readContextSnapshot(testDatabase.db, contextRunId),
    ).toMatchObject({
      incarnationId: resumedIncarnationId,
      usage: null,
      activeCompactions: 0,
      completedCompactions: 0,
    });
    const nextCompaction = event(String(updates.length + replayEvents.length), {
      runId: contextRunId,
      assignmentId: contextAssignmentId,
      hostBootId,
      hostKey: contextHostKey,
      streamId: contextStreamId,
      hostSessionId: resumedHostSessionId,
      payload: {
        update: {
          sessionUpdate: "compaction_update",
          compactionId: "first",
          status: "completed",
        },
      },
    });

    for (const envelope of [nextCompaction, nextCompaction]) {
      await ingestRuntimeEvent({
        db: testDatabase.db,
        executionHostId: contextHostId,
        envelope,
      });
    }
    await projectExecutionEvents({
      db: testDatabase.db,
      projector,
      runId: contextRunId,
    });
    expect(
      await readContextSnapshot(testDatabase.db, contextRunId),
    ).toMatchObject({
      incarnationId: resumedIncarnationId,
      usage: null,
      completedCompactions: 1,
    });
    const repeatedId = await testDatabase.pool.query(
      "SELECT count(*)::int AS count FROM run_context_compactions WHERE run_id=$1 AND compaction_id='first'",
      [contextRunId],
    );

    expect(repeatedId.rows).toEqual([{ count: 2 }]);

    // Let transcript enrichment commit first. Later numeric evidence for an
    // earlier source event must still invalidate this transcript snapshot.
    const sourceCommandId = randomUUID();
    const lateCompaction = {
      sessionUpdate: "compaction_update",
      compactionId: "\uE000".repeat(256),
    };
    const evidenceUpdates = [
      { sessionUpdate: "usage_update", used: 81, size: 100 },
      { ...lateCompaction, status: "in_progress" },
      { ...lateCompaction, status: "completed" },
      { sessionUpdate: "usage_update", used: 32, size: 100 },
      {
        ...lateCompaction,
        status: "completed",
        summary: [{ type: "text", text: "Late enrichment" }],
      },
    ];

    for (const [index, update] of evidenceUpdates.entries()) {
      const envelope = event(
        String(updates.length + replayEvents.length + 1 + index),
        {
          runId: contextRunId,
          assignmentId: contextAssignmentId,
          hostBootId,
          hostKey: contextHostKey,
          streamId: contextStreamId,
          hostSessionId: resumedHostSessionId,
          payload: { sourceCommandId, update },
        },
      );

      expect(
        (
          await ingestRuntimeEvent({
            db: testDatabase.db,
            executionHostId: contextHostId,
            envelope,
          })
        ).disposition,
      ).toBe("accepted");
    }
    const transcript = canonicalProjectors.find(
      ({ consumerName }) => consumerName === "canonical-run-transcript-v2",
    );

    if (!transcript) throw new Error("transcript projector is missing");
    await projectExecutionEvents({
      db: testDatabase.db,
      projector: transcript,
      runId: contextRunId,
    });
    const revision = async () => {
      const result = await testDatabase.pool.query<{
        revision: string;
        last_run_sequence: string;
      }>(
        "SELECT revision, last_run_sequence FROM run_context_transcript_revisions WHERE run_id=$1 AND node_attempt_id IS NULL",
        [contextRunId],
      );

      expect(result.rows).toHaveLength(1);

      return result.rows[0]!;
    };
    const before = await revision();

    await projectExecutionEvents({
      db: testDatabase.db,
      projector,
      runId: contextRunId,
    });
    expect(await revision()).toEqual({
      revision: String(BigInt(before.revision) + 2n),
      last_run_sequence: before.last_run_sequence,
    });
    const evidence = await testDatabase.pool.query(
      "SELECT before_usage, after_usage FROM run_context_compactions WHERE run_id=$1 AND compaction_id=$2",
      [contextRunId, lateCompaction.compactionId],
    );

    expect(evidence.rows).toEqual([
      {
        before_usage: { used: 81, size: 100 },
        after_usage: { used: 32, size: 100 },
      },
    ]);
    expect(
      await readContextSnapshot(testDatabase.db, contextRunId),
    ).toMatchObject({
      incarnationId: resumedIncarnationId,
      usage: { used: 32, size: 100 },
      activeCompactions: 0,
      completedCompactions: 2,
    });
  });

  it("replays a canonical session exclusively from manager-owned event rows", async () => {
    const canonicalRunId = randomUUID();
    const canonicalHostId = randomUUID();
    const canonicalAssignmentId = randomUUID();
    const canonicalHostKey = `eh_${randomUUID().replace(/-/g, "")}`;
    const canonicalStreamId = randomUUID();
    const hostSessionId = randomUUID();

    await testDatabase.db.insert(runs).values(
      scratchEventRun({
        id: canonicalRunId,
        projectId,
        status: "Pending",
        flowRevision: "canonical-stream",
      }),
    );
    await testDatabase.pool.query(
      `insert into execution_hosts (id, host_key, kind, display_name, transport, retired_at)
       values ($1, $2, 'local_direct', 'canonical stream host', '{"kind":"local_direct"}', now())`,
      [canonicalHostId, canonicalHostKey],
    );
    await testDatabase.pool.query(
      `insert into execution_assignments
        (id, run_id, execution_host_id, epoch, state, placement_reason)
       values ($1, $2, $3, 1, 'active', 'launch')`,
      [canonicalAssignmentId, canonicalRunId, canonicalHostId],
    );
    const envelopes = [
      {
        envelopeVersion: 1 as const,
        eventId: randomUUID(),
        hostKey: canonicalHostKey,
        hostBootId: randomUUID(),
        streamId: canonicalStreamId,
        sequence: "0",
        runId: canonicalRunId,
        assignmentId: canonicalAssignmentId,
        assignmentEpoch: 1,
        hostSessionId,
        eventType: "session.update" as const,
        occurredAt: "2026-09-04T00:00:00.000Z",
        payloadSchema: "maister.session.update.v1" as const,
        payload: {
          sourceMonotonicId: 12,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "durable" },
          },
        },
      },
      {
        envelopeVersion: 1 as const,
        eventId: randomUUID(),
        hostKey: canonicalHostKey,
        hostBootId: randomUUID(),
        streamId: canonicalStreamId,
        sequence: "1",
        runId: canonicalRunId,
        assignmentId: canonicalAssignmentId,
        assignmentEpoch: 1,
        hostSessionId,
        eventType: "session.exited" as const,
        occurredAt: "2026-09-04T00:00:01.000Z",
        payloadSchema: "maister.session.exited.v1" as const,
        payload: { sourceMonotonicId: 13, exitCode: 0, reason: "intentional" },
      },
    ];

    for (const envelope of envelopes) {
      await ingestRuntimeEvent({
        db: testDatabase.db,
        executionHostId: canonicalHostId,
        envelope,
      });
    }

    const replayed = [];

    for await (const event of streamCanonicalSessionEvents({
      db: testDatabase.db,
      runId: canonicalRunId,
      hostSessionId,
    })) {
      replayed.push(event);
    }

    expect(replayed).toEqual([
      expect.objectContaining({
        type: "session.update",
        sessionId: hostSessionId,
        monotonicId: 0,
      }),
      expect.objectContaining({
        type: "session.exited",
        sessionId: hostSessionId,
        monotonicId: 1,
        reason: "intentional",
      }),
    ]);
  });

  it("allocates one canonical sequence across concurrent host and manager events without a runtime file", async () => {
    const canonicalRunId = randomUUID();
    const canonicalHostId = randomUUID();
    const canonicalAssignmentId = randomUUID();
    const canonicalHostKey = `eh_${randomUUID().replace(/-/g, "")}`;
    const canonicalStreamId = randomUUID();

    await testDatabase.db.insert(runs).values(
      scratchEventRun({
        id: canonicalRunId,
        projectId,
        status: "Pending",
        flowRevision: "canonical",
      }),
    );
    await testDatabase.pool.query(
      `insert into execution_hosts
        (id, host_key, kind, display_name, transport, retired_at)
       values ($1, $2, 'local_direct', 'retired canonical fixture host', '{"kind":"local_direct"}', now())`,
      [canonicalHostId, canonicalHostKey],
    );
    await testDatabase.pool.query(
      `insert into execution_assignments
        (id, run_id, execution_host_id, epoch, state, placement_reason)
       values ($1, $2, $3, 1, 'active', 'launch')`,
      [canonicalAssignmentId, canonicalRunId, canonicalHostId],
    );

    const [manager, host] = await Promise.all([
      appendManagerRunStreamEvent(testDatabase.db, {
        runId: canonicalRunId,
        sourceKey: "needs-input:review:human",
        event: {
          type: "run.needs_input",
          data: { nodeId: "review", reason: "human" },
        },
      }),
      ingestRuntimeEvent({
        db: testDatabase.db,
        executionHostId: canonicalHostId,
        envelope: {
          envelopeVersion: 1,
          eventId: randomUUID(),
          hostKey: canonicalHostKey,
          hostBootId: randomUUID(),
          streamId: canonicalStreamId,
          sequence: "0",
          runId: canonicalRunId,
          assignmentId: canonicalAssignmentId,
          assignmentEpoch: 1,
          hostSessionId: randomUUID(),
          eventType: "session.update",
          occurredAt: "2026-09-04T00:00:00.000Z",
          payloadSchema: "maister.session.update.v1",
          payload: { update: { state: "working" } },
        },
      }),
    ]);
    const replay = await appendManagerRunStreamEvent(testDatabase.db, {
      runId: canonicalRunId,
      sourceKey: "needs-input:review:human",
      event: {
        type: "run.needs_input",
        data: { nodeId: "review", reason: "human" },
      },
    });
    const rows = await testDatabase.pool.query(
      `select source, source_key, run_sequence::text, event_type, payload
       from execution_events where run_id = $1 order by run_sequence`,
      [canonicalRunId],
    );

    expect(manager).toMatchObject({ mode: "canonical_events_v1" });
    expect(host).toMatchObject({ disposition: "accepted" });
    expect(replay).toEqual(manager);
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows.map((row) => row.run_sequence)).toEqual(["0", "1"]);
    expect(rows.rows.filter((row) => row.source === "manager")).toEqual([
      expect.objectContaining({
        source_key: "needs-input:review:human",
        event_type: "run.needs_input",
        payload: { nodeId: "review", reason: "human" },
      }),
    ]);
  });

  it("rejects unsafe manager event payloads before allocating canonical history", async () => {
    const canonicalRunId = randomUUID();

    await testDatabase.db.insert(runs).values(
      scratchEventRun({
        id: canonicalRunId,
        projectId,
        status: "Pending",
        flowRevision: "canonical",
      }),
    );

    await expect(
      appendManagerRunStreamEvent(testDatabase.db, {
        runId: canonicalRunId,
        sourceKey: "unsafe",
        event: { type: "run.needs_input", data: { token: "not-safe" } },
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
    const rows = await testDatabase.pool.query(
      "select count(*)::int as count from execution_events where run_id = $1",
      [canonicalRunId],
    );

    expect(rows.rows[0]?.count).toBe(0);
  });

  it("persists at-least-once delivery exactly once and promotes a held gap in host order", async () => {
    const later = event("1");
    const first = event("0");
    const held = await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: hostId,
      envelope: later,
    });
    const promoted = await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: hostId,
      envelope: first,
    });
    const duplicate = await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: hostId,
      envelope: first,
    });
    const stored = await testDatabase.pool.query(
      `select id, host_sequence::text, run_sequence::text, ingest_disposition
       from execution_events where run_id = $1 order by host_sequence`,
      [runId],
    );

    expect(held).toMatchObject({
      disposition: "pending_gap",
      contiguousThrough: null,
    });
    expect(promoted).toMatchObject({
      contiguousThrough: "1",
      acceptedCount: 2,
    });
    expect(duplicate).toMatchObject({
      disposition: "duplicate",
      contiguousThrough: "1",
    });
    expect(stored.rows).toEqual([
      {
        id: first.eventId,
        host_sequence: "0",
        run_sequence: "0",
        ingest_disposition: "accepted",
      },
      {
        id: later.eventId,
        host_sequence: "1",
        run_sequence: "1",
        ingest_disposition: "accepted",
      },
    ]);
  });

  it("advances stale epochs only as audited stream history, never as a run sequence", async () => {
    await seedStreamThrough(1);
    const stale = event("2", {
      assignmentId: staleAssignmentId,
      assignmentEpoch: 2,
    });
    const result = await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: hostId,
      envelope: stale,
    });
    const stored = await testDatabase.pool.query(
      `select run_sequence, ingest_disposition, ingest_error
       from execution_events where id = $1`,
      [stale.eventId],
    );

    expect(result).toMatchObject({
      disposition: "stale_epoch",
      contiguousThrough: "2",
      staleEpochCount: 1,
    });
    expect(stored.rows[0]).toEqual({
      run_sequence: null,
      ingest_disposition: "stale_epoch",
      ingest_error: { reason: "stale_assignment_epoch" },
    });
  });

  it("ACKs only after commit and reconciles an acknowledgement response loss from the durable watermark", async () => {
    await seedStreamThrough(2);
    const next = event("3");
    const acknowledgements: Array<{
      streamId: string;
      throughSequence: string;
    }> = [];
    const transport = {
      async *streamRuntimeEvents() {
        yield next;
      },
      async acknowledgeRuntimeEvents(input: {
        streamId: string;
        throughSequence: string;
      }) {
        acknowledgements.push(input);

        return {
          streamId: input.streamId,
          acknowledgedThrough: input.throughSequence,
        };
      },
    } as unknown as ExecutionHostTransport;
    const consumed = await consumeRuntimeEventStreamOnce({
      db: testDatabase.db,
      executionHostId: hostId,
      transport,
      owner: "test-consumer-a",
      maxEvents: 1,
    });

    await testDatabase.pool.query(
      `update execution_event_streams
       set last_ack_confirmed_sequence = null, claim_owner = null, claim_expires_at = null
       where execution_host_id = $1`,
      [hostId],
    );
    const replay = await consumeRuntimeEventStreamOnce({
      db: testDatabase.db,
      executionHostId: hostId,
      transport: {
        async *streamRuntimeEvents() {},
        async acknowledgeRuntimeEvents(input: {
          streamId: string;
          throughSequence: string;
        }) {
          acknowledgements.push(input);

          return {
            streamId: input.streamId,
            acknowledgedThrough: input.throughSequence,
          };
        },
      } as unknown as ExecutionHostTransport,
      owner: "test-consumer-b",
      maxEvents: 1,
    });
    const watermark = await testDatabase.pool.query(
      `select last_contiguous_sequence::text, last_ack_confirmed_sequence::text
       from execution_event_streams where execution_host_id = $1`,
      [hostId],
    );

    expect(consumed).toMatchObject({ received: 1, acknowledged: 2 });
    expect(replay).toMatchObject({ received: 0, acknowledged: 1 });
    expect(acknowledgements).toEqual([
      { streamId, throughSequence: "2" },
      { streamId, throughSequence: "3" },
      { streamId, throughSequence: "3" },
    ]);
    expect(watermark.rows[0]).toEqual({
      last_contiguous_sequence: "3",
      last_ack_confirmed_sequence: "3",
    });
  });

  it("isolates a poisoned projector cursor while an independent view and another host advance", async () => {
    await seedStreamThrough(3);
    const lifecycle = await projectExecutionEvents({
      db: testDatabase.db,
      runId,
      projector: { consumerName: "test-lifecycle", project: async () => {} },
      owner: "projector-lifecycle",
    });
    const poisonEvent = event("4");

    await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: hostId,
      envelope: poisonEvent,
    });
    const poisoned = await projectExecutionEvents({
      db: testDatabase.db,
      runId,
      projector: {
        consumerName: "test-lifecycle",
        project: async () => {
          throw new ExecutionEventProjectionError(
            "invalid lifecycle transition",
            true,
          );
        },
      },
      owner: "projector-lifecycle",
    });
    const browser = await projectExecutionEvents({
      db: testDatabase.db,
      runId,
      projector: { consumerName: "test-browser", project: async () => {} },
      owner: "projector-browser",
    });
    const otherHostId = randomUUID();
    const otherHostKey = `eh_${randomUUID().replaceAll("-", "")}`;
    const otherRunId = randomUUID();
    const otherAssignmentId = randomUUID();
    await testDatabase.db.transaction(async (tx) => {
      await declareExecutionHostRegistryWriter(tx);
      await tx.execute(sql`insert into execution_hosts (id,host_key,kind,display_name,transport)
        values (${otherHostId},${otherHostKey},'local_direct','independent event host','{"kind":"local_direct","role":"secondary"}')`);
      await tx.insert(runs).values(
        scratchEventRun({
          id: otherRunId,
          projectId,
          status: "Pending",
          flowRevision: "manual",
        }),
      );
      await tx.execute(sql`insert into execution_assignments (id,run_id,execution_host_id,epoch,state,placement_reason)
        values (${otherAssignmentId},${otherRunId},${otherHostId},1,'active','launch')`);
      await tx.execute(sql`update runs set execution_assignment_id=${otherAssignmentId} where id=${otherRunId}`);
    });
    try {
      const independentEvent = event("0", {
        hostKey: otherHostKey, streamId: randomUUID(), runId: otherRunId, assignmentId: otherAssignmentId,
      });
      await ingestRuntimeEvent({ db: testDatabase.db, executionHostId: otherHostId, envelope: independentEvent });
      const independent = await projectExecutionEvents({
        db: testDatabase.db, runId: otherRunId,
        projector: { consumerName: "test-lifecycle", project: async () => {} },
        owner: "projector-lifecycle",
      });
      expect(independent).toMatchObject({ projected: 1, poisoned: false, lastRunSequence: "0" });
    } finally {
      await testDatabase.db.transaction(async (tx) => {
        await releaseAssignmentForRun(tx, otherRunId, "run_terminal");
        await retireHost(tx, otherHostId);
      });
    }
    const cursors = await testDatabase.pool.query(
      `select consumer_name, state, last_run_sequence::text, poison_event_id
       from execution_event_consumers
       where run_id = $1 and consumer_name like 'test-%'
       order by consumer_name`,
      [runId],
    );

    expect(lifecycle).toMatchObject({ projected: 3, lastRunSequence: "2" });
    expect(poisoned).toMatchObject({ poisoned: true, lastRunSequence: "2" });
    expect(browser).toMatchObject({ projected: 4, lastRunSequence: "3" });
    expect(cursors.rows).toEqual([
      {
        consumer_name: "test-browser",
        state: "ready",
        last_run_sequence: "3",
        poison_event_id: null,
      },
      {
        consumer_name: "test-lifecycle",
        state: "poisoned",
        last_run_sequence: "2",
        poison_event_id: poisonEvent.eventId,
      },
    ]);
  });

  it("projects a canonical prompt terminal event exactly once and rejects a stale epoch from mutating it", async () => {
    await seedStreamThrough(4);
    const promptRunId = randomUUID();
    const promptAssignmentId = randomUUID();
    const commandId = randomUUID();

    await testDatabase.db.insert(runs).values(
      scratchEventRun({
        id: promptRunId,
        projectId,
        status: "Pending",
        flowRevision: "manual",
      }),
    );
    await testDatabase.pool.query(
      `insert into execution_assignments
         (id, run_id, execution_host_id, epoch, state, placement_reason)
       values ($1, $2, $3, 1, 'active', 'launch')`,
      [promptAssignmentId, promptRunId, hostId],
    );
    await testDatabase.pool.query(
      `update runs set execution_assignment_id = $1 where id = $2`,
      [promptAssignmentId, promptRunId],
    );
    await testDatabase.pool.query(
      // S2.12: a prompt row carries an owner; the constraint refuses it otherwise.
      `insert into execution_commands
         (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch, kind, payload, state, max_attempts,
          owner_kind, owner_ref, logical_operation_key, request_schema, request_sha256)
       values ($1, $2, $3, $4, 1, 'session.prompt', '{}', 'delivering', 3,
          'flow_node_attempt', jsonb_build_object('version', 1, 'variant', 'node', 'nodeAttemptId', gen_random_uuid()::text, 'promptOrdinal', 0, 'runId', $2::text, 'runSessionId', gen_random_uuid()::text, 'incarnationId', gen_random_uuid()::text, 'assignmentId', $3::text, 'assignmentEpoch', 1), 'flow_node_attempt:node:' || $1::text || ':0', 'maister.command.request.v1', repeat('a', 64))`,
      [commandId, promptRunId, promptAssignmentId, hostId],
    );
    const terminal = event("5", {
      eventType: "session.command",
      runId: promptRunId,
      assignmentId: promptAssignmentId,
      payloadSchema: "maister.session.command.v1",
      payload: {
        commandId,
        kind: "session.prompt",
        phase: "completed",
        status: "succeeded",
        result: { stopReason: "end_turn", meta: null },
      },
    });

    await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: hostId,
      envelope: terminal,
    });
    await depositPromptReceipt(testDatabase.db, commandId, {
      commandId,
      runId: promptRunId,
      kind: "session.prompt",
      assignmentEpoch: 1,
      phase: "completed",
      httpStatus: 200,
      body: { stopReason: "end_turn", meta: null },
      eventId: terminal.eventId as string,
      receivedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      inflight: false,
    });
    const projected = await projectCanonicalPromptCommands({
      db: testDatabase.db,
      runId: promptRunId,
    });
    const replayed = await projectCanonicalPromptCommands({
      db: testDatabase.db,
      runId: promptRunId,
    });
    const row = await testDatabase.pool.query(
      "select state, result from execution_commands where id = $1",
      [commandId],
    );

    expect(projected).toMatchObject({ projected: 1 });
    expect(replayed).toMatchObject({ projected: 0 });
    expect(row.rows[0]).toEqual({
      state: "succeeded",
      result: { stopReason: "end_turn", meta: null },
    });

    const stale = event("6", {
      assignmentId: staleAssignmentId,
      assignmentEpoch: 2,
      runId: promptRunId,
      eventType: "session.command",
      payloadSchema: "maister.session.command.v1",
      payload: {
        commandId,
        kind: "session.prompt",
        phase: "completed",
        status: "failed",
        error: { code: "PRECONDITION", message: "stale" },
      },
    });

    await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: hostId,
      envelope: stale,
    });
    await projectCanonicalPromptCommands({
      db: testDatabase.db,
      runId: promptRunId,
    });
    const afterStale = await testDatabase.pool.query(
      "select state, result from execution_commands where id = $1",
      [commandId],
    );

    expect(afterStale.rows[0]).toEqual(row.rows[0]);

    const hostSessionId = randomUUID();

    await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: hostId,
      envelope: event("7", {
        runId: promptRunId,
        assignmentId: promptAssignmentId,
        hostSessionId,
        eventType: "session.created",
        payloadSchema: "maister.session.created.v1",
        payload: {
          sessionName: "default",
          adapter: "claude",
          acpSessionId: "acp-canonical",
        },
      }),
    });
    await projectCanonicalSessionLifecycle({
      db: testDatabase.db,
      runId: promptRunId,
    });
    const activeIncarnation = await testDatabase.pool.query(
      `select state, host_session_id, acp_session_id
       from run_session_incarnations where run_id = $1`,
      [promptRunId],
    );

    expect(activeIncarnation.rows).toEqual([
      {
        state: "active",
        host_session_id: hostSessionId,
        acp_session_id: "acp-canonical",
      },
    ]);

    await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: hostId,
      envelope: event("8", {
        runId: promptRunId,
        assignmentId: promptAssignmentId,
        hostSessionId,
        eventType: "session.exited",
        payloadSchema: "maister.session.exited.v1",
        payload: { exitCode: 0, reason: "intentional" },
      }),
    });
    await projectCanonicalSessionLifecycle({
      db: testDatabase.db,
      runId: promptRunId,
    });
    const exitedIncarnation = await testDatabase.pool.query(
      "select state, ended_at is not null as ended from run_session_incarnations where run_id = $1",
      [promptRunId],
    );

    expect(exitedIncarnation.rows).toEqual([{ state: "exited", ended: true }]);
  });

  const crashProjectionScenarios = [
    "live projector",
    "0369 before old cursor advance",
  ] as const;

  async function verifyReleasedSessionCrash(
    mode: (typeof crashProjectionScenarios)[number],
  ): Promise<void> {
    const oldWriter = mode === "0369 before old cursor advance";
    const overlapRunId = randomUUID();
    const overlapHostId = randomUUID();
    const overlapAssignmentId = randomUUID();
    const overlapHostKey = `eh_${randomUUID().replace(/-/g, "")}`;
    const overlapStreamId = randomUUID();
    const nodeSessionId = randomUUID();
    const substepSessionId = randomUUID();
    const collidingSessionId = randomUUID();

    await testDatabase.pool.query(
      `insert into runs
         (id, project_id, run_kind, status, execution_data_plane_mode, flow_version, flow_revision)
       values ($1, $2, 'flow', 'Running', 'canonical_events_v1', '1.0.0', 'r1')`,
      [overlapRunId, projectId],
    );
    await testDatabase.pool.query(
      // `execution_hosts_local_active_uq` admits one live local host; this
      // fixture only needs an identity to attribute a stream to.
      `insert into execution_hosts
         (id, host_key, kind, display_name, transport, retired_at)
       values ($1, $2, 'local_direct', 'overlap host', '{"kind":"local_direct"}', now())`,
      [overlapHostId, overlapHostKey],
    );
    await testDatabase.pool.query(
      `insert into execution_assignments
         (id, run_id, execution_host_id, epoch, state, placement_reason)
       values ($1, $2, $3, 1, 'active', 'launch')`,
      [overlapAssignmentId, overlapRunId, overlapHostId],
    );
    await testDatabase.pool.query(
      `update runs set execution_assignment_id = $1 where id = $2`,
      [overlapAssignmentId, overlapRunId],
    );

    const created = (
      sequence: string,
      hostSessionId: string,
      sessionName: string,
    ) => ({
      envelopeVersion: 1,
      eventId: randomUUID(),
      hostKey: overlapHostKey,
      hostBootId: randomUUID(),
      streamId: overlapStreamId,
      sequence,
      runId: overlapRunId,
      assignmentId: overlapAssignmentId,
      assignmentEpoch: 1,
      hostSessionId,
      eventType: "session.created",
      occurredAt: "2026-09-15T00:00:00.000Z",
      payloadSchema: "maister.session.created.v1",
      payload: {
        sessionName,
        adapter: "claude",
        acpSessionId: hostSessionId,
      },
    });
    const project = () =>
      projectCanonicalSessionLifecycle({
        db: testDatabase.db,
        runId: overlapRunId,
      });
    const incarnations = async () =>
      (
        await testDatabase.pool.query(
          `select i.host_session_id, i.state, s.session_name
             from run_session_incarnations i
             join run_sessions s on s.id = i.run_session_id
            where i.run_id = $1
            order by s.session_name`,
          [overlapRunId],
        )
      ).rows;

    for (const envelope of [
      created("0", nodeSessionId, "default"),
      created("1", substepSessionId, "gate-judge"),
    ]) {
      await ingestRuntimeEvent({
        db: testDatabase.db,
        executionHostId: overlapHostId,
        envelope,
      });
    }

    expect(await project()).toMatchObject({ projected: 2, poisoned: false });
    expect(await incarnations()).toEqual([
      {
        host_session_id: nodeSessionId,
        state: "active",
        session_name: "default",
      },
      {
        host_session_id: substepSessionId,
        state: "active",
        session_name: "gate-judge",
      },
    ]);

    // The same substep under the run's own session name. Before ADR-167 D5
    // (2026-09-23) this was a SECOND non-terminal incarnation of one logical
    // session: the active-incarnation index refused it and the lifecycle cursor
    // wedged, stranding every later event of the run. The newer binding now
    // retires the older incarnation (`session_superseded`) in the same
    // transaction, so the stream keeps moving.
    await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: overlapHostId,
      envelope: created("2", collidingSessionId, "default"),
    });

    expect(await project()).toMatchObject({
      projected: 1,
      deferred: false,
      poisoned: false,
    });

    // The superseded session's own exit still projects behind it.
    await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: overlapHostId,
      envelope: {
        ...created("3", nodeSessionId, "default"),
        eventType: "session.exited",
        payloadSchema: "maister.session.exited.v1",
        payload: { exitCode: 0, reason: "intentional" },
      },
    });
    expect(await project()).toMatchObject({ projected: 1, poisoned: false });

    const rows = await incarnations();

    expect(rows).toHaveLength(3);
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          host_session_id: nodeSessionId,
          state: "exited",
          session_name: "default",
        },
        {
          host_session_id: collidingSessionId,
          state: "active",
          session_name: "default",
        },
        {
          host_session_id: substepSessionId,
          state: "active",
          session_name: "gate-judge",
        },
      ]),
    );

    // The crash arrives while the session owns epoch 1. The independent owner
    // can release it and install epoch 2 before the lifecycle cursor runs.
    const crashed = {
      ...created("4", collidingSessionId, "default"),
      eventType: "session.crashed",
      payloadSchema: "maister.session.crashed.v1",
      payload: { signal: "SIGKILL", exitCode: null },
    };

    expect(
      await ingestRuntimeEvent({
        db: testDatabase.db,
        executionHostId: overlapHostId,
        envelope: crashed,
      }),
    ).toMatchObject({ disposition: "accepted" });
    await testDatabase.pool.query(
      `update execution_assignments set state = 'released', ended_at = now(),
         released_reason = 'crashed' where id = $1`,
      [overlapAssignmentId],
    );
    const successorAssignmentId = randomUUID();
    const successorSessionId = randomUUID();

    await testDatabase.pool.query(
      `insert into execution_assignments
         (id, run_id, execution_host_id, epoch, state, placement_reason)
       values ($1, $2, $3, 2, 'active', 'launch')`,
      [successorAssignmentId, overlapRunId, overlapHostId],
    );
    await testDatabase.pool.query(
      `update runs set execution_assignment_id = $1 where id = $2`,
      [successorAssignmentId, overlapRunId],
    );
    await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: overlapHostId,
      envelope: {
        ...created("5", successorSessionId, "default"),
        assignmentId: successorAssignmentId,
        assignmentEpoch: 2,
      },
    });
    if (oldWriter) {
      await applyMainMigration(
        testDatabase.db,
        "0378_reconcile_skipped_session_crashes",
      );
      expect(
        await projectExecutionEvents({
          db: testDatabase.db,
          runId: overlapRunId,
          projector: {
            ...canonicalLifecycleProjector,
            project: async (tx, event) => {
              if (event.id !== crashed.eventId) {
                await canonicalLifecycleProjector.project(tx, event);
              }
            },
          },
        }),
      ).toMatchObject({ projected: 2, poisoned: false });
    } else {
      expect(await project()).toMatchObject({
        projected: 2,
        poisoned: false,
      });
    }
    expect(await incarnations()).toEqual(
      expect.arrayContaining([
        {
          host_session_id: collidingSessionId,
          state: oldWriter ? "lost" : "crashed",
          session_name: "default",
        },
        {
          host_session_id: successorSessionId,
          state: "active",
          session_name: "default",
        },
      ]),
    );

    // Recreate what the old code left after consuming the crash and advancing
    // its cursor. The forward repair must work after the successor is live.
    expect(
      await ingestRuntimeEvent({
        db: testDatabase.db,
        executionHostId: overlapHostId,
        envelope: {
          ...crashed,
          eventId: randomUUID(),
          sequence: "6",
          hostSessionId: substepSessionId,
        },
      }),
    ).toMatchObject({ disposition: "stale_epoch" });
    if (!oldWriter) {
      await testDatabase.pool.query(
        `update run_session_incarnations set state = 'lost',
       terminal_reason = '{"reason":"assignment_superseded"}'::jsonb
     where host_session_id = $1`,
        [collidingSessionId],
      );
      await testDatabase.pool.query(
        `update execution_events set run_session_incarnation_id = null where id = $1`,
        [crashed.eventId],
      );
    }
    const readEvidence = () =>
      testDatabase.pool.query(
        `select i.state, i.terminal_reason, i.id = e.run_session_incarnation_id as bound
     from run_session_incarnations i join execution_events e on e.id = $1
     where i.host_session_id = $2`,
        [crashed.eventId, collidingSessionId],
      );
    const readUntouched = () =>
      testDatabase.pool.query(
        `select * from run_session_incarnations where host_session_id in ($1, $2)
     order by host_session_id`,
        [successorSessionId, substepSessionId],
      );
    const untouchedBeforeRepair = await readUntouched();

    if (oldWriter) {
      expect((await readEvidence()).rows).toEqual([
        {
          state: "lost",
          terminal_reason: { reason: "assignment_superseded" },
          bound: null,
        },
      ]);
      expect(await project()).toMatchObject({
        projected: 0,
        poisoned: false,
      });
      const attempts = await Promise.all([
        reconcileSkippedSessionCrashes(testDatabase.db),
        reconcileSkippedSessionCrashes(testDatabase.db),
      ]);

      expect(attempts.sort()).toEqual([0, 1]);
    } else {
      await applyMainMigration(
        testDatabase.db,
        "0378_reconcile_skipped_session_crashes",
      );
      await applyMainMigration(
        testDatabase.db,
        "0378_reconcile_skipped_session_crashes",
      );
    }
    expect((await readEvidence()).rows).toEqual([
      { state: "crashed", terminal_reason: crashed.payload, bound: true },
    ]);
    expect((await readUntouched()).rows).toEqual(untouchedBeforeRepair.rows);
    expect(await project()).toMatchObject({ projected: 0, poisoned: false });
  }

  it.each(crashProjectionScenarios)(
    "keeps logical sessions distinct and settles the exact released crash (%s)",
    verifyReleasedSessionCrash,
  );

  it("accepts a late terminal event for its exact released-assignment command while quarantining unrelated stale events", async () => {
    const lateRunId = randomUUID();
    const lateHostId = randomUUID();
    const lateAssignmentId = randomUUID();
    const lateCommandId = randomUUID();
    const lateHostKey = `eh_${randomUUID().replace(/-/g, "")}`;
    const lateStreamId = randomUUID();
    const lateSessionId = randomUUID();

    await testDatabase.db.insert(runs).values(
      scratchEventRun({
        id: lateRunId,
        projectId,
        status: "Pending",
        flowRevision: "manual",
      }),
    );
    await testDatabase.pool.query(
      `insert into execution_hosts
         (id, host_key, kind, display_name, transport, retired_at)
       values ($1, $2, 'local_direct', 'late command host', '{"kind":"local_direct"}', now())`,
      [lateHostId, lateHostKey],
    );
    await testDatabase.pool.query(
      `insert into execution_assignments
         (id, run_id, execution_host_id, epoch, state, placement_reason, ended_at, released_reason)
       values ($1, $2, $3, 1, 'released', 'launch', now(), 'checkpointed')`,
      [lateAssignmentId, lateRunId, lateHostId],
    );
    await testDatabase.pool.query(
      `insert into execution_commands
         (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch,
          kind, target_session_id, payload, state, max_attempts,
          owner_kind, owner_ref, logical_operation_key, request_schema, request_sha256)
       values ($1, $2, $3, $4, 1, 'session.prompt', $5, '{}', 'accepted', 3,
          'flow_node_attempt', jsonb_build_object('version', 1, 'variant', 'node', 'nodeAttemptId', gen_random_uuid()::text, 'promptOrdinal', 0, 'runId', $2::text, 'runSessionId', gen_random_uuid()::text, 'incarnationId', gen_random_uuid()::text, 'assignmentId', $3::text, 'assignmentEpoch', 1), 'flow_node_attempt:node:' || $1::text || ':0', 'maister.command.request.v1', repeat('a', 64))`,
      [lateCommandId, lateRunId, lateAssignmentId, lateHostId, lateSessionId],
    );
    const terminal = {
      envelopeVersion: 1,
      eventId: randomUUID(),
      hostKey: lateHostKey,
      hostBootId: randomUUID(),
      streamId: lateStreamId,
      sequence: "0",
      runId: lateRunId,
      assignmentId: lateAssignmentId,
      assignmentEpoch: 1,
      hostSessionId: lateSessionId,
      eventType: "session.command",
      occurredAt: "2026-09-04T00:00:00.000Z",
      payloadSchema: "maister.session.command.v1",
      payload: {
        commandId: lateCommandId,
        kind: "session.prompt",
        phase: "completed",
        status: "succeeded",
        result: { stopReason: "cancelled" },
      },
    };

    const accepted = await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: lateHostId,
      envelope: terminal,
    });

    expect(accepted).toMatchObject({ disposition: "accepted" });
    await depositPromptReceipt(testDatabase.db, lateCommandId, {
      commandId: lateCommandId,
      runId: lateRunId,
      kind: "session.prompt",
      assignmentEpoch: 1,
      phase: "completed",
      httpStatus: 200,
      body: terminal.payload.result,
      eventId: terminal.eventId,
      receivedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      inflight: false,
    });
    await projectCanonicalPromptCommands({
      db: testDatabase.db,
      runId: lateRunId,
    });

    const unrelated = {
      ...terminal,
      eventId: randomUUID(),
      sequence: "1",
      payload: { ...terminal.payload, commandId: randomUUID() },
    };
    const stale = await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: lateHostId,
      envelope: unrelated,
    });
    const rows = await testDatabase.pool.query(
      `select id, run_sequence::text, ingest_disposition
       from execution_events where event_stream_id = (
         select id from execution_event_streams
         where execution_host_id = $1 and stream_id = $2
       ) order by host_sequence`,
      [lateHostId, lateStreamId],
    );
    const command = await testDatabase.pool.query(
      "select state, result from execution_commands where id = $1",
      [lateCommandId],
    );

    expect(stale).toMatchObject({ disposition: "stale_epoch" });
    expect(rows.rows).toEqual([
      {
        id: terminal.eventId,
        run_sequence: "0",
        ingest_disposition: "accepted",
      },
      {
        id: unrelated.eventId,
        run_sequence: null,
        ingest_disposition: "stale_epoch",
      },
    ]);
    expect(command.rows).toEqual([
      { state: "succeeded", result: { stopReason: "cancelled" } },
    ]);
  });

  it("promotes a pending runtime-object intent when availability arrives before the ACK", async () => {
    await seedStreamThrough(8);
    const objectRunId = randomUUID();
    const objectAssignmentId = randomUUID();
    const objectId = randomUUID();

    await testDatabase.db.insert(runs).values(
      scratchEventRun({
        id: objectRunId,
        projectId,
        status: "Pending",
        flowRevision: "manual",
      }),
    );
    await testDatabase.pool.query(
      `insert into execution_assignments
         (id, run_id, execution_host_id, epoch, state, placement_reason)
       values ($1, $2, $3, 1, 'active', 'launch')`,
      [objectAssignmentId, objectRunId, hostId],
    );
    await testDatabase.pool.query(
      `insert into execution_runtime_objects
       (id, run_id, execution_host_id, execution_assignment_id, assignment_epoch,
        kind, logical_name, mime_type, generation, retention_class, state)
       values ($1, $2, $3, $4, 1, 'evidence', 'verification.json', 'application/json', 1, 'run', 'pending')`,
      [objectId, objectRunId, hostId, objectAssignmentId],
    );
    await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: hostId,
      envelope: event("9", {
        runId: objectRunId,
        assignmentId: objectAssignmentId,
        hostSessionId: null,
        eventType: "runtime_object.available",
        payloadSchema: "maister.runtime-object.available.v1",
        payload: {
          objectId,
          kind: "evidence",
          logicalName: "verification.json",
          mimeType: "application/json",
          sizeBytes: 11,
          sha256: "a".repeat(64),
          generation: 1,
          retentionClass: "run",
          state: "available",
          expiresAt: null,
        },
      }),
    });
    const first = await projectCanonicalRuntimeObjects({
      db: testDatabase.db,
      runId: objectRunId,
    });
    const replay = await projectCanonicalRuntimeObjects({
      db: testDatabase.db,
      runId: objectRunId,
    });
    const rows = await testDatabase.pool.query(
      `select id, logical_name, mime_type, size_bytes::text, sha256, state
       from execution_runtime_objects where id = $1`,
      [objectId],
    );

    expect(first).toMatchObject({ projected: 1 });
    expect(replay).toMatchObject({ projected: 0 });
    expect(rows.rows).toEqual([
      {
        id: objectId,
        logical_name: "verification.json",
        mime_type: "application/json",
        size_bytes: "11",
        sha256: "a".repeat(64),
        state: "available",
      },
    ]);

    await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: hostId,
      envelope: event("10", {
        runId: objectRunId,
        assignmentId: objectAssignmentId,
        hostSessionId: null,
        eventType: "runtime_object.available",
        payloadSchema: "maister.runtime-object.available.v1",
        payload: {
          objectId,
          kind: "evidence",
          logicalName: "verification.json",
          mimeType: "application/json",
          sizeBytes: 12,
          sha256: "b".repeat(64),
          generation: 1,
          retentionClass: "run",
          state: "available",
          expiresAt: null,
        },
      }),
    });
    const conflicting = await projectCanonicalRuntimeObjects({
      db: testDatabase.db,
      runId: objectRunId,
    });

    expect(conflicting).toMatchObject({ projected: 0, poisoned: true });
    const poison = await testDatabase.pool.query(
      `select state, last_error->>'message' as message
       from execution_event_consumers
       where consumer_name = 'canonical-runtime-object-v1' and run_id = $1`,
      [objectRunId],
    );

    expect(poison.rows).toEqual([
      {
        state: "poisoned",
        message:
          "runtime object available event conflicts with immutable metadata",
      },
    ]);
    const preserved = await testDatabase.pool.query(
      `select size_bytes::text, sha256 from execution_runtime_objects where id = $1`,
      [objectId],
    );

    expect(preserved.rows).toEqual([
      { size_bytes: "11", sha256: "a".repeat(64) },
    ]);
  });

  it("rejects duplicate event IDs whose immutable envelope spine changed", async () => {
    await seedStreamThrough(10);
    const baseline = event("11");

    await ingestRuntimeEvent({
      db: testDatabase.db,
      executionHostId: hostId,
      envelope: baseline,
    });
    const mutations: ReadonlyArray<{
      label: string;
      values: Record<string, unknown>;
    }> = [
      { label: "host boot", values: { hostBootId: randomUUID() } },
      {
        label: "assignment",
        values: { assignmentId: staleAssignmentId, assignmentEpoch: 2 },
      },
      { label: "assignment epoch", values: { assignmentEpoch: 2 } },
      { label: "host session", values: { hostSessionId: randomUUID() } },
      {
        label: "event type and payload schema",
        values: {
          eventType: "session.line",
          payloadSchema: "maister.session.line.v1",
        },
      },
      {
        label: "occurrence time",
        values: { occurredAt: "2026-09-04T00:00:01.000Z" },
      },
    ];

    for (const mutation of mutations) {
      await expect(
        ingestRuntimeEvent({
          db: testDatabase.db,
          executionHostId: hostId,
          envelope: { ...baseline, ...mutation.values },
        }),
        mutation.label,
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "event_identity_conflict" },
      });
    }

    const stored = await testDatabase.pool.query(
      `select count(*)::int as count
       from execution_events where id = $1`,
      [baseline.eventId],
    );
    const watermark = await testDatabase.pool.query(
      `select last_contiguous_sequence::text as sequence
       from execution_event_streams
       where execution_host_id = $1 and stream_id = $2`,
      [hostId, streamId],
    );

    expect(stored.rows).toEqual([{ count: 1 }]);
    expect(watermark.rows).toEqual([{ sequence: "11" }]);
  });

  it("records an identity conflict against the selected outbound host", async () => {
    const outboundId = randomUUID();
    const outboundKey = `eh_${outboundId.replaceAll("-", "")}`;
    await testDatabase.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.execute(sql`insert into execution_hosts (id, host_key, kind, display_name, transport)
        values (${outboundId}, ${outboundKey}, 'outbound', 'selected host', '{"kind":"outbound"}')`);
    });

    await expect(
      ingestRuntimeEvent({
        db: testDatabase.db,
        executionHostId: outboundId,
        envelope: event("0"),
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "event_identity_conflict", hostId: outboundId },
    });
    const result = await testDatabase.pool.query(
      "select readiness, readiness_reason from execution_hosts where id = $1",
      [outboundId],
    );
    expect(result.rows).toEqual([
      { readiness: "unavailable", readiness_reason: "event_identity_conflict" },
    ]);
  });

  it("degrades a host rather than silently accepting a replacement stream", async () => {
    await seedStreamThrough(11);
    await expect(
      ingestRuntimeEvent({
        db: testDatabase.db,
        executionHostId: hostId,
        envelope: event("0", { streamId: randomUUID() }),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const host = await testDatabase.pool.query(
      "select readiness, readiness_reason from execution_hosts where id = $1",
      [hostId],
    );

    expect(host.rows[0]).toEqual({
      readiness: "unavailable",
      readiness_reason: "event_stream_identity_conflict",
    });
  });

  async function seedProjectionFailure(): Promise<{
    runId: string;
    eventId: string;
  }> {
    const failureRunId = randomUUID();

    await testDatabase.db.insert(runs).values(
      scratchEventRun({
        id: failureRunId,
        projectId,
        status: "Pending",
        flowRevision: "projection-failure",
      }),
    );
    const appended = await appendManagerRunStreamEvent(testDatabase.db, {
      runId: failureRunId,
      sourceKey: "first-event",
      event: { type: "run.needs_input", data: { reason: "human" } },
    });

    return { runId: failureRunId, eventId: appended.eventId };
  }

  it.each([true, false])(
    "AT-04: preserves an absent consumer's first failure (permanent=%s)",
    async (permanent) => {
      const seeded = await seedProjectionFailure();
      const now = new Date();
      const consumerName = `first-failure-${permanent}`;
      const summary = await projectExecutionEvents({
        db: testDatabase.db,
        runId: seeded.runId,
        now,
        projector: {
          consumerName,
          project: async () => {
            throw new ExecutionEventProjectionError(
              "original projection failure",
              permanent,
            );
          },
        },
      });
      const stored = await testDatabase.pool.query<{
        state: string;
        attempts: number;
        last_run_sequence: string | null;
        next_retry_at: Date | null;
        poison_event_id: string | null;
        last_error: { message: string; eventId: string };
      }>(
        `select state, attempts, last_run_sequence::text, next_retry_at, poison_event_id, last_error
       from execution_event_consumers where run_id = $1 and consumer_name = $2`,
        [seeded.runId, consumerName],
      );

      expect(summary).toMatchObject({
        projected: 0,
        poisoned: permanent,
        deferred: !permanent,
      });
      expect(stored.rows[0]).toMatchObject({
        state: permanent ? "poisoned" : "retrying",
        attempts: 1,
        last_run_sequence: null,
        poison_event_id: permanent ? seeded.eventId : null,
        last_error: {
          message: "original projection failure",
          eventId: seeded.eventId,
        },
      });
      expect(stored.rows[0].next_retry_at).toEqual(
        permanent ? null : new Date(now.getTime() + 1_000),
      );
    },
  );

  it("AT-04: a delayed failure recorder cannot poison a successor's cursor", async () => {
    const seeded = await seedProjectionFailure();
    const rolledBack = Promise.withResolvers<void>();
    const releaseFailure = Promise.withResolvers<void>();
    let acquisitions = 0;
    const delayedPool = new Proxy(testDatabase.pool, {
      get(target, key, receiver): unknown {
        if (key !== "connect") return Reflect.get(target, key, receiver);

        return async () => {
          acquisitions += 1;
          // Claim and apply use the first two connections. Delay the failure
          // recorder before acquiring its third connection, after rollback.
          if (acquisitions === 3) {
            rolledBack.resolve();
            await releaseFailure.promise;
          }

          return target.connect();
        };
      },
    });
    const delayedDb = new Proxy(testDatabase.db, {
      get(target, key, receiver): unknown {
        return key === "$client"
          ? delayedPool
          : Reflect.get(target, key, receiver);
      },
    });
    const consumerName = "delayed-failure";
    const pending = projectExecutionEvents({
      db: delayedDb,
      runId: seeded.runId,
      owner: "same-worker-label",
      projector: {
        consumerName,
        project: async () => {
          throw new ExecutionEventProjectionError("old failure", true);
        },
      },
    });

    try {
      await rolledBack.promise;
      await testDatabase.pool.query(
        `update execution_event_consumers set claim_expires_at = now() - interval '1 second'
         where run_id = $1 and consumer_name = $2`,
        [seeded.runId, consumerName],
      );
      const next = await projectExecutionEvents({
        db: testDatabase.db,
        runId: seeded.runId,
        owner: "same-worker-label",
        projector: { consumerName, project: async () => {} },
      });

      expect(next).toMatchObject({ projected: 1, lastRunSequence: "0" });
    } finally {
      releaseFailure.resolve();
    }
    expect(await pending).toMatchObject({
      projected: 0,
      poisoned: false,
      lastRunSequence: "0",
    });
    const state = await testDatabase.pool.query<{
      state: string;
      last_error: unknown;
    }>(
      "select state, last_error from execution_event_consumers where run_id = $1 and consumer_name = $2",
      [seeded.runId, consumerName],
    );

    expect(state.rows[0]).toEqual({ state: "ready", last_error: null });
  });

  it("AT-03: enforces a cumulative transaction deadline across multiple statements", async () => {
    const seeded = await seedProjectionFailure();
    const summary = await projectExecutionEvents({
      db: testDatabase.db,
      runId: seeded.runId,
      projector: {
        consumerName: "transaction-deadline",
        project: async (tx) => {
          await tx.execute(sql`SELECT pg_sleep(3)`);
          await tx.execute(sql`SELECT pg_sleep(3)`);
        },
      },
    });

    expect(summary).toMatchObject({
      projected: 0,
      deferred: true,
      lastRunSequence: null,
    });
  }, 10_000);

  it("AT-03: treats a lost projection connection as a service failure and retains its claim", async () => {
    const seeded = await seedProjectionFailure();
    const consumerName = "lost-projection-connection";

    await expect(
      projectExecutionEvents({
        db: testDatabase.db,
        runId: seeded.runId,
        projector: {
          consumerName,
          project: async (tx) => {
            const backend = await tx.execute<{ pid: number }>(
              sql`SELECT pg_backend_pid() AS pid`,
            );

            await testDatabase.pool.query("SELECT pg_terminate_backend($1)", [
              backend.rows[0].pid,
            ]);
            await tx.execute(sql`SELECT 1`);
          },
        },
      }),
    ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
    const state = await testDatabase.pool.query<{
      attempts: number;
      state: string;
      claimed: boolean;
    }>(
      "SELECT attempts, state, claim_owner IS NOT NULL AS claimed FROM execution_event_consumers WHERE run_id = $1 AND consumer_name = $2",
      [seeded.runId, consumerName],
    );

    expect(state.rows).toEqual([
      { attempts: 0, state: "ready", claimed: true },
    ]);
    const healthy = await projectExecutionEvents({
      db: testDatabase.db,
      runId: seeded.runId,
      projector: {
        consumerName: "after-lost-connection",
        project: async () => {},
      },
    });

    expect(healthy.projected).toBe(1);
  });

  it("AT-03: cancels a blocked statement and rolls back its domain writes", async () => {
    const seeded = await seedProjectionFailure();
    const blocker = await testDatabase.pool.connect();

    await blocker.query("BEGIN");
    // A non-key writer blocks the domain UPDATE while allowing the consumer's
    // run foreign-key check during the separately committed claim.
    await blocker.query("SELECT id FROM runs WHERE id = $1 FOR NO KEY UPDATE", [
      seeded.runId,
    ]);
    let releaseTimer: ReturnType<typeof setTimeout> | undefined;
    const released = new Promise<void>((resolve, reject) => {
      releaseTimer = setTimeout(() => {
        void blocker.query("ROLLBACK").then(() => resolve(), reject);
      }, 6_000);
    });

    try {
      const summary = await projectExecutionEvents({
        db: testDatabase.db,
        runId: seeded.runId,
        projector: {
          consumerName: "blocked-statement",
          project: async (tx) => {
            await tx.execute(
              sql`UPDATE runs SET status = 'Running' WHERE id = ${seeded.runId}`,
            );
          },
        },
      });

      expect(summary).toMatchObject({
        projected: 0,
        deferred: true,
        lastRunSequence: null,
      });
      await released;
      const row = await testDatabase.pool.query<{ status: string }>(
        "SELECT status FROM runs WHERE id = $1",
        [seeded.runId],
      );

      expect(row.rows[0].status).toBe("Pending");
      const healthy = await projectExecutionEvents({
        db: testDatabase.db,
        runId: seeded.runId,
        projector: {
          consumerName: "after-blocked-statement",
          project: async () => {},
        },
      });

      expect(healthy).toMatchObject({ projected: 1, lastRunSequence: "0" });
    } finally {
      if (releaseTimer) clearTimeout(releaseTimer);
      await blocker.query("ROLLBACK");
      blocker.release();
    }
  }, 10_000);

  // A foreign run's event used to abort ingest with PRECONDITION. The consumer
  // recorded the failure, reconnected, and the replay handed back the same
  // event — permanently, because a run id is never created retroactively. Every
  // later event of a LIVE run stayed locked behind it and prompt admission
  // stopped host-wide.
  it("steps over an event for a run it does not own instead of wedging the stream", async () => {
    await seedStreamThrough(11);
    const db = testDatabase.db;
    const foreignRunId = randomUUID();

    const skipped = await ingestRuntimeEvent({
      db,
      executionHostId: hostId,
      envelope: event("12", {
        runId: foreignRunId,
        assignmentId: randomUUID(),
        eventType: "runtime_object.state",
        payloadSchema: "maister.runtime-object.state.v1",
        payload: {
          objectId: randomUUID(),
          generation: 1,
          state: "pending",
          deletedAt: null,
        },
      }),
      now: new Date(),
    });

    expect(skipped.disposition).toBe("skipped_unknown_run");
    expect(skipped.skippedCount).toBe(1);

    const ledger = await db.execute(
      sql`select run_id, reason from execution_event_skips where host_sequence = 12`,
    );

    expect(ledger.rows[0]).toMatchObject({
      run_id: foreignRunId,
      reason: "unknown_run",
    });

    // The live run's next event must still land, and contiguity must have
    // advanced past the dropped sequence rather than stalling on the hole.
    const accepted = await ingestRuntimeEvent({
      db,
      executionHostId: hostId,
      envelope: event("13"),
      now: new Date(),
    });

    expect(accepted.disposition).toBe("accepted");
    expect(accepted.contiguousThrough).toBe("13");

    // A redelivery of the dropped event is a duplicate, not a second drop.
    const replay = await ingestRuntimeEvent({
      db,
      executionHostId: hostId,
      envelope: {
        ...(event("12") as Record<string, unknown>),
        eventId: (
          await db.execute(
            sql`select event_id from execution_event_skips where host_sequence = 12`,
          )
        ).rows[0]?.event_id as string,
      },
      now: new Date(),
    });

    expect(replay.disposition).toBe("duplicate");
  });
});
