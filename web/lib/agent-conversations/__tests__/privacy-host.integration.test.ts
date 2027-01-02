import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID, type UUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pino from "pino";
import { expect, it, vi } from "vitest";

import { POST } from "@/app/api/admin/execution-host/slots/[runId]/stop/route";
import * as schema from "@/lib/db/schema";
import { getAdminExecutionHostStatus } from "@/lib/execution-host/admin-status";
import { canonicalContextProjector } from "@/lib/execution-host/events/context-projector";
import { projectExecutionEvents } from "@/lib/execution-host/events/projector";
import {
  findStalledEventStreams,
  reportPoisonedConsumers,
} from "@/lib/execution-host/events/stream-health";
import {
  canonicalTranscriptProjector,
  projectTranscriptEvent,
} from "@/lib/execution-host/events/transcript-projector";
import { retireEligibleCommands } from "@/lib/execution-host/retirement";
import {
  authorizeRuntimeObjectActor,
  authorizeRuntimeObjectContentActor,
} from "@/lib/execution-host/runtime-object-access";
import { getRuntimeObjectForRun } from "@/lib/execution-host/runtime-objects";
import { canonicalArtifactProjector } from "@/lib/projector/artifact-projector";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import {
  commitConversationWrite,
  conversationFixture,
  writePair,
} from "@/test-support/project-agent-conversation";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

let current: StartedPostgresTestDb;
const admin = randomUUID();
const origin = "http://localhost";
const consumerName = "run_projection_v1";
const marker = "PRIVATE-EXECUTION-SENTINEL";

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => current.db,
}));

vi.mock("@/lib/authz", async (original) => ({
  ...(await original<typeof import("@/lib/authz")>()),
  requireGlobalRole: async () => ({ id: admin, role: "admin" }),
}));

vi.mock("@/lib/execution-host/platform-status", () => ({
  getPlatformStatus: async () => ({
    kind: "unavailable", reason: "supervisor_down", message: "offline", sessions: [],
  }),
}));

async function seedControls(
  database: StartedPostgresTestDb,
  fixture: Awaited<ReturnType<typeof conversationFixture>>,
  controls: readonly string[],
): Promise<void> {
  await database.pool.query(`INSERT INTO runs(id,project_id,run_kind,status,flow_version,
    flow_revision,started_at,isolation_capture_version,isolation_decisions)
    SELECT id,$1,'flow',CASE WHEN n=1 THEN 'Running' ELSE 'Done' END,
    'v1','manual',now(),1,$2 FROM unnest($3::text[]) WITH ORDINALITY AS control(id,n)`,
    [fixture.projectId,fixture.capture,controls]);
}

async function poison(database: StartedPostgresTestDb, runId: string): Promise<void> {
  const eventId = randomUUID();

  await database.pool.query(
    `WITH event AS (
       INSERT INTO execution_events (id,source,source_key,run_id,event_type,payload_schema,
         occurred_at,received_at,run_sequence,ingest_disposition)
       VALUES ($1,'manager',$1,$2,'session.update','maister.test.v1',now(),now(),1,'accepted')
       RETURNING run_id,id
     )
     INSERT INTO execution_event_consumers
       (consumer_name,run_id,poison_event_id,state,last_run_sequence,last_error)
     SELECT $3,run_id,id,'poisoned',0,$4::jsonb FROM event`,
    [eventId, runId, consumerName, { eventId, errorGeneration: randomUUID(), reason: "projection_failed" }],
  );
}

async function stop(runId: string): Promise<{ status: number; body: unknown }> {
  const response = await POST(
    new Request(`${origin}/api/admin/execution-host/slots/${runId}/stop`, {
      method: "POST", headers: { origin },
    }),
    { params: Promise.resolve({ runId }) },
  );

  return { status: response.status, body: await response.json() };
}

it("IT-EDGE-PAC-01 excludes private slots, poison cursors, commands and sweep output before ranking or counting", async () => {
  await withSelectedHostCase("private_host_diagnostics", async ({ database, root }) => {
    current = database;
    vi.stubEnv("AUTH_URL", origin);
    const fixture = await conversationFixture(database, root);
    const { db, pool } = database;
    const host = await seedLocalHost(db);
    const logs: string[] = [];
    const logger = pino({ level: "debug" }, { write: (entry) => { logs.push(entry); } });
    const now = new Date();
    const id = (index: number): UUID => `00000000-0000-4000-8000-${String(index).padStart(12,"0")}`;

    // Two boundaries at rows 20 and 40 exercise previousAfter as well as nextAfter.
    const controls = Array.from({ length: 41 }, (_, i) => id((i + 1) * 2));

    await seedControls(database, fixture, controls);
    for (const runId of controls) await poison(database, runId);

    const read = async (after?: string) => {
      const { activeSlots, lag, poisonCursor } = await getAdminExecutionHostStatus({
        db, now, viewerUserId: admin, logger,
        poisonAfter: after ? { runId: after, consumerName } : undefined,
      });

      if ("unavailable" in lag || !Array.isArray(activeSlots)) throw new Error("Missing host diagnostics");

      return { activeSlots, lag, poisonCursor };
    };
    await pool.query(`INSERT INTO execution_event_streams(id,execution_host_id,stream_id,state,last_error,last_seen_at)
      VALUES ($1,$2,$3,'active',$4,now()-interval '5 minutes')`, [randomUUID(), host.id, randomUUID(),
        { reason: "stream_stalled", message: marker, openCommands: 2 }]);
    const before = await read();
    const afterSecondPage = await read(id(80));

    expect(before.activeSlots.map((row) => row.runId)).toEqual([id(2)]);
    expect(before.lag.streams[0].lastError).toEqual({ reason: "stream_stalled" });
    expect(before.lag.poison).toMatchObject({ total: 41, nextAfter: { runId: id(40) } });
    expect(afterSecondPage.lag.poison.previousAfter?.runId).toBe(id(40));

    const privateIds = [id(39), id(79)];

    for (const runId of privateIds) {
      await commitConversationWrite(database, async (client) => {
        await writePair(client, { ...fixture, runId, conversationId: randomUUID(), sessionId: randomUUID() });
        await client.query("UPDATE runs SET started_at=now(), status='Running' WHERE id=$1", [runId]);
        await client.query(`UPDATE project_agent_conversation_turns SET disposition='running',
          exec_deadline_at=now()+interval '5 minutes' WHERE run_id=$1`, [runId]);
      });
      await poison(database, runId);
    }
    const [active, settled] = privateIds;

    await commitConversationWrite(database, async (client) => {
      await client.query("UPDATE runs SET status='Failed',ended_at=now() WHERE id=$1", [settled]);
      await client.query(`UPDATE project_agent_conversation_turns SET disposition='failed',
          settled_at=now() WHERE run_id=$1`, [settled]);
      await client.query(`WITH assignment AS (
          INSERT INTO execution_assignments(id,run_id,execution_host_id,epoch,state,placement_reason)
          VALUES($1,$2,$3,1,'active','launch') RETURNING *
        )
        INSERT INTO execution_commands(id,run_id,execution_assignment_id,execution_host_id,
          assignment_epoch,kind,target_session_id,payload,state,max_attempts,delivering_since,attempts)
        SELECT $4,run_id,id,execution_host_id,epoch,'session.cancel','session','{}','delivering',3,now(),1 FROM assignment`,
        [randomUUID(), active, host.id, randomUUID()]);
    });

    expect(await read()).toEqual(before);
    expect(await read(id(80))).toEqual(afterSecondPage);
    expect(await findStalledEventStreams({ db, now, stallSeconds: 30 })).toMatchObject([
      { executionHostId: host.id, openCommands: 1, visibleOpenCommands: 0 },
    ]);
    const forged = await read(active);

    expect(JSON.stringify(forged)).not.toContain(active);
    const sweep = await reportPoisonedConsumers({ db, logger });

    expect(sweep.count).toBe(41);
    expect(sweep.errors).toContain(`projection consumer ${consumerName} is poisoned for run ${id(2)}`);
    const missing = await stop(randomUUID());

    expect(missing).toMatchObject({ status: 404, body: { details: { reason: "run_unavailable" } } });
    for (const runId of privateIds) {
      expect(JSON.stringify({ logs, sweep })).not.toContain(runId);
      expect(await stop(runId)).toEqual(missing);
    }
    expect((await stop(id(4))).status).toBe(409);
    expect((await pool.query("SELECT status FROM runs WHERE id=$1", [active])).rows).toEqual([{ status: "Running" }]);

    // The system sweep still retires private commands. Its log cannot identify them or
    // count them in the public pass summary, including when a database error embeds a row ID.
    const privateCommand = randomUUID();
    const publicCommand = randomUUID();

    for (const [runId, commandId] of [
      [settled, privateCommand],
      [id(4), publicCommand],
    ]) {
      await pool.query(
        `WITH assignment AS (
          INSERT INTO execution_assignments(id,run_id,execution_host_id,epoch,state,placement_reason)
          VALUES($1,$2,$3,1,'active','launch') RETURNING *
        )
        INSERT INTO execution_commands(id,run_id,execution_assignment_id,execution_host_id,
          assignment_epoch,kind,target_session_id,payload,state,max_attempts,completed_at,attempts,transport_state)
        SELECT $4,run_id,id,execution_host_id,epoch,'session.cancel','session','{}','failed',3,now(),0,'not_sent' FROM assignment`,
        [randomUUID(), runId, host.id, commandId],
      );
    }
    expect(await retireEligibleCommands({ db, logger })).toMatchObject({
      examined: 2,
      protected: 2,
      reasons: { replay_grace: 2 },
    });
    await pool.query(`CREATE FUNCTION refuse_private_retirement() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION '${marker} %', NEW.id; END $$;
      CREATE TRIGGER refuse_private_retirement BEFORE UPDATE ON execution_commands
        FOR EACH ROW WHEN (NEW.id='${privateCommand}' AND NEW.retired_at IS NOT NULL)
        EXECUTE FUNCTION refuse_private_retirement()`);
    const pastGrace = new Date(Date.now() + 10 * 86_400_000);

    expect(
      await retireEligibleCommands({ db, logger, now: pastGrace }),
    ).toMatchObject({
      examined: 2,
      retired: 1,
      failed: 1,
      reasons: { manager_compaction_failed: 1 },
    });
    await pool.query(
      "DROP TRIGGER refuse_private_retirement ON execution_commands",
    );
    expect(
      await retireEligibleCommands({ db, logger, now: pastGrace }),
    ).toMatchObject({
      examined: 1,
      retired: 1,
      failed: 0,
    });
    const entries = logs.map((line): Record<string, unknown> =>
      JSON.parse(line),
    );

    for (const secret of [privateCommand, settled, marker])
      expect(logs.join("")).not.toContain(secret);
    expect(entries).toContainEqual(
      expect.objectContaining({
        msg: "command-retired",
        commandId: publicCommand,
        runId: id(4),
        requestSha256: null,
        terminalEvidenceSha256: null,
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        msg: "command-retirement-compaction-failed",
        code: "P0001",
      }),
    );
    const privateRetirement = entries.find(
      (entry) => entry.msg === "command-retired" && !("commandId" in entry),
    );

    expect(privateRetirement).toMatchObject({ phase: "rejected" });
    expect(privateRetirement).not.toHaveProperty("requestSha256");
    expect(privateRetirement).not.toHaveProperty("terminalEvidenceSha256");
    expect(
      entries.filter((entry) => entry.msg === "command-retirement-pass"),
    ).toMatchObject([
      { examined: 1, protected: 1, reasons: { replay_grace: 1 } },
      { examined: 1, retired: 1, failed: 0, reasons: {} },
    ]);
  });
}, 180_000);

it("IT-EDGE-PAC-01 advances private cursors without shared transcript, context, artifact or runtime object access", async () => {
  await withSelectedHostCase("private_host_projection", async ({ database, root }) => {
    current = database;
    const fixture = await conversationFixture(database, root);
    const { pool } = database;
    const db = drizzle(pool, { schema });
    const { runId, userId } = fixture;
    const control = randomUUID();
    const host = await seedLocalHost(database.db);
    const stream = randomUUID();
    const boot = randomUUID();

    await seedControls(database, fixture, [control]);
    await commitConversationWrite(database, (client) => writePair(client, fixture));
    await pool.query(`INSERT INTO execution_event_streams(id,execution_host_id,stream_id,state,last_boot_id)
      VALUES ($1,$2,$3,'active',$4)`, [stream, host.id, randomUUID(), boot]);

    for (const target of [control, runId]) {
      const assignment = randomUUID();
      const objectId = randomUUID();

      await pool.query(`INSERT INTO execution_assignments(id,run_id,execution_host_id,epoch,state,placement_reason)
        VALUES ($1,$2,$3,1,'active','launch')`, [assignment, target, host.id]);
      await pool.query(`INSERT INTO execution_runtime_objects(id,run_id,execution_host_id,execution_assignment_id,
        assignment_epoch,kind,logical_name,mime_type,generation,retention_class,state,size_bytes,sha256,sealed_at)
        VALUES ($1,$2,$3,$4,1,'raw_transcript','content.json','application/json',1,'run','available',10,$5,now())`,
        [objectId, target, host.id, assignment, "a".repeat(64)]);
      const updates = [
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: marker } },
        { sessionUpdate: "usage_update", used: 45, size: 100 },
        { sessionUpdate: "compaction_update", compactionId: "round-1", status: "in_progress" },
        {
          sessionUpdate: "tool_call", toolCallId: "preview", status: "completed", title: "Preview",
          content: [{ type: "resource_link", uri: "https://example.test/preview", name: "preview" }],
        },
      ];
      const sessionId = randomUUID();

      for (const [index, update] of updates.entries()) {
        await pool.query(`INSERT INTO execution_events(id,source,run_id,execution_host_id,execution_assignment_id,
          assignment_epoch,event_stream_id,host_sequence,host_boot_id,host_session_id,envelope_version,
          event_type,payload_schema,payload,occurred_at,received_at,run_sequence,ingest_disposition)
          VALUES ($1,'host',$2,$3,$4,1,$5,$6,$7,$8,1,'session.update','maister.session.update.v1',
          $9::jsonb,now(),now(),$10,'accepted')`, [
          randomUUID(), target, host.id, assignment, stream, index + (target === control ? 0 : updates.length),
          boot, sessionId, { update }, index,
        ]);
      }
      for (const projector of [canonicalTranscriptProjector, canonicalContextProjector, canonicalArtifactProjector]) {
        const result = await projectExecutionEvents({ db, projector, runId: target });

        expect(result).toMatchObject({ projected: 4, lastRunSequence: "3", poisoned: false });
      }
      if (target === runId) {
        const events = await db.select().from(schema.executionEvents)
          .where(eq(schema.executionEvents.runId, runId)).orderBy(schema.executionEvents.runSequence);

        expect(await db.transaction((tx) => projectTranscriptEvent(tx, events[0]))).toBe(false);
        const object = await getRuntimeObjectForRun({ db, runId, objectId });

        if (!object) throw new Error("Missing internal object witness");
        for (const authorize of [authorizeRuntimeObjectActor, authorizeRuntimeObjectContentActor]) {
          await expect(authorize(object, userId)).rejects.toMatchObject({
            details: { reason: "runtime_object_not_found" },
          });
        }
      }
    }

    for (const table of ["run_messages", "run_context_usage", "run_context_compactions", "artifact_instances"]) {
      const { rows } = await pool.query(`SELECT DISTINCT run_id FROM ${table}`);

      expect(rows, table).toEqual([{ run_id: control }]);
    }
  });
}, 180_000);
