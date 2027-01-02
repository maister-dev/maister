import type { Notification, PoolClient } from "pg";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import {
  emitDomainEvent,
  emitSpecialistAssignmentChange,
} from "@/lib/domain-events/outbox";
import { RUN_ISOLATION_CHANGED } from "@/lib/execution-isolation/run-projection-contract";
import { publishRunIsolationChanged } from "@/lib/execution-isolation/run-projection-events";
import { insertPersonalTarget } from "@/lib/notifications/subscriptions";
import {
  notifyAutonomousDecisionChanged,
  notifyContinuationAttentionChanged,
  notifyNodeQuestionChanged,
  notifyOutputRepairChanged,
  notifyRunIsolationChanged,
  notifyWaitChanged,
} from "@/lib/runs/peek-wake";
import { issueUserAccessToken } from "@/lib/tokens/issue";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import {
  commitConversationWrite,
  conversationFixture,
  writePair,
} from "@/test-support/project-agent-conversation";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

async function listen(
  database: StartedPostgresTestDb,
  resources: AsyncDisposableStack,
) {
  const listener = await database.pool.connect();
  const frames: Array<{ channel: string; body: unknown }> = [];
  const receive = (msg: Notification) => {
    if (msg.channel !== "emission_barrier") {
      frames.push({ channel: msg.channel, body: JSON.parse(msg.payload!) });
    }
  };

  resources.defer(async () => {
    listener.off("notification", receive);
    try {
      await listener.query("UNLISTEN *");
    } finally {
      listener.release();
    }
  });
  listener.on("notification", receive);
  await listener.query(`LISTEN maister_run_peek; LISTEN maister_run_inspector;
    LISTEN maister_librarian_wake; LISTEN maister_attention_wake;
    LISTEN maister_attention_activity_scope; LISTEN maister_run_graph;
    LISTEN maister_flow_question_prompt; LISTEN emission_barrier`);

  // The barrier follows the committed writer transaction, even when no hints exist.
  return async () => {
    const token = randomUUID();
    const barrier = Promise.withResolvers<void>();
    const drain = (msg: Notification) => {
      if (msg.channel === "emission_barrier" && msg.payload === token)
        barrier.resolve();
    };

    listener.on("notification", drain);
    try {
      await database.pool.query("SELECT pg_notify('emission_barrier', $1)", [
        token,
      ]);
      await barrier.promise;

      return frames.splice(0);
    } finally {
      listener.off("notification", drain);
    }
  };
}

async function subscribe(
  database: StartedPostgresTestDb,
  userId: string,
  runIds: string[],
) {
  const { tokenId } = await issueUserAccessToken(
    {
      ownerUserId: userId,
      name: "status",
      scopes: [
        "notifications:subscriptions",
        "notifications:events",
        "runs:read",
        "hitl:read",
      ],
    },
    database.db,
  );

  await insertPersonalTarget(database.db, userId, {
    purpose: "reference",
    enabled: true,
    issuerTokenId: tokenId,
    webhook: {
      url: "https://example.org/events",
      signingSecretRef: "env:WH_TEST_SECRET",
    },
    eventTypes: [],
    filters: {
      events: ["launch.changed", "result.changed", "hitl.delivery_changed"],
      projectIds: [],
    },
  });
  const { pool } = database;

  await pool.query(
    "INSERT INTO librarian_conversations(id,user_id) VALUES($1,$1)",
    [userId],
  );
  await pool.query(
    "INSERT INTO librarian_segments(id,conversation_id,ordinal,started_at) VALUES($1,$1,0,now())",
    [userId],
  );
  await pool.query(
    `INSERT INTO librarian_cards
      (id,conversation_id,segment_id,kind,status,target,payload,payload_digest,requires_owner,expires_at)
    SELECT id,$1,$1,'confirmation','pending',jsonb_build_object('runId',id,'hitlRequestId','ask-'||id),
      '{}','test',true,now()+interval '1 hour'
    FROM unnest($2::text[]) AS run(id)`,
    [userId, runIds],
  );

  return tokenId;
}

// Exercise the database boundary even if a future writer projects shared children by mistake.
async function writeChildren(
  client: PoolClient,
  runId: string,
  hostId: string,
) {
  await client.query(
    `UPDATE runs SET status='Running',
    knowledge_access='{"schemaVersion":1,"state":"complete","generation":1,"restrictions":[]}'
    WHERE id=$1`,
    [runId],
  );
  await client.query(
    `INSERT INTO run_messages(id,run_id,sequence,role,content)
    VALUES ($1,$1,1,'assistant','body'),('keep-'||$1,$1,2,'assistant','cascade')`,
    [runId],
  );
  await client.query(
    `INSERT INTO node_attempts(id,run_id,node_id,node_type,attempt,status)
    VALUES ($1,$1,'node','ai_coding',1,'Running')`,
    [runId],
  );
  await client.query(
    `INSERT INTO hitl_requests(id,run_id,step_id,kind,prompt)
    VALUES ('ask-'||$1,$1,'ask','human','question')`,
    [runId],
  );
  await client.query(
    "UPDATE hitl_requests SET delivery_attempt_count=1 WHERE run_id=$1",
    [runId],
  );
  await client.query(
    `INSERT INTO run_results
    (id,run_id,revision,validity,schema_ref,schema_version,schema_sha256,value,value_bytes,producer_kind,producer_ref,engine_version)
    VALUES ($1,$1,1,'valid','result',1,repeat('a',64),'{}',2,'flow_node','node','3.10.0')`,
    [runId],
  );
  await client.query(
    `INSERT INTO execution_events
    (id,source,source_key,run_id,event_type,payload_schema,payload,occurred_at,run_sequence,ingest_disposition)
    VALUES ($1,'manager',$1,$1,'usage.recorded','usage.recorded.v1','{}',now(),1,'accepted'),
      ('gap-'||$1,'manager','gap-'||$1,$1,'session.exited','session.exited.v1','{}',now(),NULL,'pending_gap')`,
    [runId],
  );
  await client.query(
    `UPDATE execution_events SET ingest_disposition='accepted',run_sequence=2
    WHERE run_id=$1 AND ingest_disposition='pending_gap'`,
    [runId],
  );
  await client.query(
    `INSERT INTO run_session_incarnations
    (id,run_session_id,run_id,execution_host_id,host_session_id,state,origin)
    SELECT $1,id,$1,$2,$1,'created','native' FROM run_sessions WHERE run_id=$1`,
    [runId, hostId],
  );
  await client.query(
    `UPDATE run_session_incarnations SET state='crashed',ended_at=now() WHERE run_id=$1`,
    [runId],
  );
}

it("keeps private Run changes and cascade purges off shared channels and reference outboxes", async () => {
  await withSelectedHostCase(
    "private_agent_emissions",
    async ({ database, root, resources }) => {
      const fixture = await conversationFixture(database, root);
      const { runId, projectId, userId } = fixture;
      const { id: hostId } = await seedLocalHost(database.db);
      const ordinary = randomUUID();
      const tokenId = await subscribe(database, userId, [runId, ordinary]);
      const take = await listen(database, resources);
      const { pool } = database;
      const peek = (source: string) => ({
        channel: "maister_run_peek",
        body: expect.objectContaining({ source, runId: ordinary }),
      });
      const librarian = {
        channel: "maister_librarian_wake",
        body: { kind: "work", ownerId: userId },
      };
      const activity = {
        channel: "maister_attention_wake",
        body: { kind: "activity", projectId, runId: ordinary },
      };

      await commitConversationWrite(database, (client) =>
        writePair(client, fixture),
      );
      expect.soft(await take(), "private Run admission").toEqual([]);
      await commitConversationWrite(database, async (client) => {
        await client.query(
          `INSERT INTO runs SELECT (jsonb_populate_record(NULL::runs,
        to_jsonb(r)||jsonb_build_object('id',$1::text,'agent_conversation_id',null))).*
        FROM runs r WHERE r.id=$2`,
          [ordinary, runId],
        );
        await client.query(
          `INSERT INTO run_sessions SELECT (jsonb_populate_record(NULL::run_sessions,
        to_jsonb(s)||jsonb_build_object('id',$1::text,'run_id',$1::text))).*
        FROM run_sessions s WHERE s.run_id=$2`,
          [ordinary, runId],
        );
      });
      expect(await take()).toEqual(
        expect.arrayContaining([peek("runs"), activity, librarian]),
      );

      await commitConversationWrite(database, (client) =>
        writeChildren(client, runId, hostId),
      );
      expect
        .soft(await take(), "private Run change and child projections")
        .toEqual([]);
      await commitConversationWrite(database, (client) =>
        writeChildren(client, ordinary, hostId),
      );
      expect(await take()).toEqual(
        expect.arrayContaining([
          peek("runs"),
          peek("run_messages"),
          peek("execution_events"),
          peek("run_results"),
          peek("node_attempts"),
          activity,
          librarian,
          { channel: "maister_attention_wake", body: { kind: "policy" } },
          {
            channel: "maister_attention_wake",
            body: { kind: "project", projectId },
          },
          { channel: "maister_run_graph", body: { runId: ordinary } },
          {
            channel: "maister_flow_question_prompt",
            body: {
              source: "run_session_incarnations",
              id: ordinary,
              runId: ordinary,
            },
          },
          {
            channel: "maister_run_inspector",
            body: { kind: "usage", runId: ordinary, sharedRoot: null },
          },
          {
            channel: "maister_run_inspector",
            body: { kind: "workspace", runId: ordinary, sharedRoot: ordinary },
          },
        ]),
      );
      const { rows: activityEvents } = await pool.query(
        `SELECT run_id FROM domain_events
      WHERE kind='agent.activity_changed' AND project_id=$1`,
        [projectId],
      );

      expect
        .soft(activityEvents)
        .toEqual([{ run_id: ordinary }, { run_id: ordinary }]);
      const { rows: receipts } =
        await pool.query(`SELECT e.type,n.source_reference->>'runId' AS id
      FROM webhook_events e LEFT JOIN notification_delivery_receipts n ON n.event_id=e.id ORDER BY e.type`);

      expect
        .soft(receipts)
        .toEqual(
          [
            "hitl.delivery_changed",
            "launch.changed",
            "launch.changed",
            "result.changed",
          ].map((type) => ({ type, id: ordinary })),
        );
      const { rows: targets } = await pool.query(
        `SELECT notification_reference_target($1,$2,'launch.changed',
        jsonb_build_object('projectId',$3::text,'runId',id,'resourceId',id))->>'runId' AS id
      FROM runs WHERE id IN ($4,$5) ORDER BY id NULLS LAST`,
        [userId, tokenId, projectId, ordinary, runId],
      );

      expect.soft(targets).toEqual([{ id: ordinary }, { id: null }]);

      const { db } = database;
      const denied = {
        code: "PRECONDITION",
        details: { reason: "run_unavailable" },
      };
      const event = {
        db,
        projectId,
        runId,
        kind: "run.done",
        parentRunId: null,
        payload: {},
      } as const;
      const webhook = {
        db,
        projectId,
        runId,
        type: "run.done",
        data: {},
      } as const;

      await expect.soft(emitDomainEvent(event)).rejects.toMatchObject(denied);
      await expect
        .soft(
          emitDomainEvent({ ...event, runId: ordinary, parentRunId: runId }),
        )
        .rejects.toMatchObject(denied);
      await expect
        .soft(emitWebhookEvent(webhook))
        .rejects.toMatchObject(denied);
      await expect
        .soft(
          emitSpecialistAssignmentChange({
            db,
            owner: { kind: "project", projectId },
            assignmentId: randomUUID(),
            revision: 1,
            previousStatus: null,
            status: "queued",
            cause: "created",
            actor: { type: "system", id: null },
            originExecution: { runId, nodeAttemptId: null },
          }),
        )
        .rejects.toMatchObject(denied);
      expect.soft(await take(), "private application outboxes").toEqual([]);
      await emitDomainEvent({ ...event, runId: ordinary });
      const eventId = await emitWebhookEvent({ ...webhook, runId: ordinary });

      expect(await take()).toContainEqual(activity);
      expect(
        (
          await pool.query(
            `SELECT id,run_id FROM webhook_events WHERE type='run.done'`,
          )
        ).rows,
      ).toEqual([{ id: eventId, run_id: ordinary }]);
      expect(
        (
          await pool.query(`SELECT run_id FROM domain_events
      WHERE kind IN ('run.done','specialist.assignment_changed')`)
        ).rows,
      ).toEqual([{ run_id: ordinary }]);

      const emitRunSignals = async (targetRunId: string) => {
        await notifyContinuationAttentionChanged(db, targetRunId);
        await notifyRunIsolationChanged(db, targetRunId);
        await notifyNodeQuestionChanged(db, targetRunId);
        await notifyWaitChanged(db, targetRunId);
        await notifyAutonomousDecisionChanged(db, targetRunId);
        await notifyOutputRepairChanged(db, targetRunId);
        await publishRunIsolationChanged(
          db,
          targetRunId,
          randomUUID(),
          "applied",
        );
      };

      await emitRunSignals(runId);
      expect
        .soft(await take(), "private Run peek-wake and isolation signals")
        .toEqual([]);
      expect(
        (
          await pool.query(
            `SELECT id FROM execution_events
             WHERE run_id=$1 AND event_type=$2`,
            [runId, RUN_ISOLATION_CHANGED],
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await pool.query(
            `SELECT consumer_name FROM execution_event_consumers WHERE run_id=$1`,
            [runId],
          )
        ).rows,
      ).toEqual([]);

      await emitRunSignals(ordinary);
      const sharedSignals = await take();

      expect(sharedSignals).toEqual(
        expect.arrayContaining([
          peek("agent_continuation_episodes"),
          peek("hitl_requests"),
          peek("run_waits"),
          peek("run_autonomous_decisions"),
          peek("node_attempts"),
          {
            channel: "maister_run_inspector",
            body: { kind: "isolation", runId: ordinary, sharedRoot: null },
          },
        ]),
      );
      expect(
        (
          await pool.query(
            `SELECT event_type FROM execution_events
             WHERE run_id=$1 AND event_type=$2`,
            [ordinary, RUN_ISOLATION_CHANGED],
          )
        ).rows,
      ).toEqual([{ event_type: RUN_ISOLATION_CHANGED }]);

      for (const target of [ordinary, runId]) {
        await pool.query(
          "UPDATE run_messages SET run_id=$1,sequence=3 WHERE id=$2",
          [target, runId],
        );
        expect
          .soft(await take(), "only the public side of a moved child")
          .toEqual([peek("run_messages")]);
      }
      await pool.query("DELETE FROM run_messages WHERE id=$1", [runId]);
      expect.soft(await take(), "explicit child removal").toEqual([]);
      await pool.query("DELETE FROM run_messages WHERE id=$1", [ordinary]);
      expect(await take()).toEqual([peek("run_messages")]);

      await commitConversationWrite(database, async (client) => {
        await client.query("DELETE FROM runs WHERE id=$1", [runId]);
        await client.query(
          "DELETE FROM project_agent_conversation_turns WHERE run_id=$1",
          [runId],
        );
      });
      expect.soft(await take(), "private parent and child cascade").toEqual([]);
      expect(
        (
          await pool.query("SELECT id FROM run_messages WHERE run_id=$1", [
            runId,
          ])
        ).rowCount,
      ).toBe(0);
      await commitConversationWrite(database, (client) =>
        client.query("DELETE FROM runs WHERE id=$1", [ordinary]),
      );
      const removed = await take();

      expect(removed).toEqual(
        expect.arrayContaining([peek("runs"), librarian]),
      );
      expect(
        removed.filter((frame) => frame.channel === "maister_run_peek"),
      ).toEqual([peek("runs")]);
    },
  );
}, 180000);
