import { randomUUID } from "node:crypto";

import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, it } from "vitest";

import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import { startMainPostgresTestDbUpTo } from "@/test-support/pg-container";

it.each([
  "0505_stage_d_browser_authorization_indexes",
  "0525_remote_project_guard_parity",
  "0535_run_schedule_attempts",
])(
  "IT-EDGE-EXSG-03 drains live leases, upgrades proven targets and quarantines ambiguous deliveries from %s",
  async (predecessor) => {
    const database = await startMainPostgresTestDbUpTo(
      { databaseName: "notification_upgrade" },
      predecessor,
    );
    const { pool } = database;

    try {
      const safe = randomUUID(),
        ambiguous = randomUUID();

      for (const owner of [safe, ambiguous]) {
        await pool.query(
          "INSERT INTO users(id,email,role,account_status,password_hash) VALUES ($1,$2,'member','active','test')",
          [owner, owner + "@test.local"],
        );
        await pool.query(
          `INSERT INTO notification_subscriptions(id,owner_user_id,transport,event_types)
       VALUES ($1,$1,'webhook','["attention.digest"]')`,
          [owner],
        );
        await pool.query(
          `INSERT INTO webhook_subscriptions(id,owner_user_id,name,url,event_types,signing_secret_ref)
       VALUES ($1,$1,'Personal notifications','https://example.org/owner','["attention.digest"]','env:OWNER'),
       ($2,$1,'Assignment','https://example.org/specialist',$3::jsonb,'env:SPECIALIST')`,
          [
            owner,
            randomUUID(),
            JSON.stringify(
              owner === safe
                ? ["assignment.result_available"]
                : ["attention.digest"],
            ),
          ],
        );
      }
      await pool.query(`INSERT INTO webhook_events(id,type,data,occurred_at,fanout_at)
      VALUES ('prior','attention.digest','{}',now(),now())`);
      await pool.query(
        `INSERT INTO webhook_deliveries(id,event_id,subscription_id,idempotency_key,next_attempt_at,lease_expires_at)
      VALUES('prior-send','prior',$1,'pre-cutover',now(),now()+interval '5 minutes')`,
        [safe],
      );
      await expect(
        upgradeMainTestDb(database, predecessor),
      ).rejects.toMatchObject({
        cause: {
          message: expect.stringContaining("Drain personal delivery workers"),
        },
      });
      expect(
        (
          await pool.query(
            "SELECT status FROM webhook_deliveries WHERE id='prior-send'",
          )
        ).rows,
      ).toEqual([{ status: "pending" }]);
      await pool.query(
        "UPDATE webhook_deliveries SET lease_expires_at=NULL WHERE id='prior-send'",
      );
      await migrate(database.db, { migrationsFolder: "./lib/db/migrations" });
      expect(
        (
          await pool.query(
            "SELECT status,last_error_message FROM webhook_deliveries WHERE id='prior-send'",
          )
        ).rows,
      ).toEqual([
        { status: "dead", last_error_message: "unproven_legacy_destination" },
      ]);
      const rows = await pool.query(
        "SELECT owner_user_id,webhook_subscription_id,enabled,held_reason FROM notification_subscriptions",
      );

      expect(rows.rows).toEqual(
        expect.arrayContaining([
          {
            owner_user_id: safe,
            webhook_subscription_id: safe,
            enabled: true,
            held_reason: null,
          },
          {
            owner_user_id: ambiguous,
            webhook_subscription_id: null,
            enabled: false,
            held_reason: "unproven_legacy_destination",
          },
        ]),
      );
      expect(
        (
          await pool.query(
            "SELECT id FROM webhook_subscriptions WHERE name='Assignment' AND purpose IS NULL AND enabled",
          )
        ).rowCount,
      ).toBe(2);
      await expect(
        pool.query(
          `INSERT INTO notification_subscriptions(id,owner_user_id,transport,event_types)
      VALUES('legacy',$1,'web_push','[]') ON CONFLICT(owner_user_id,transport) DO UPDATE SET enabled=true`,
          [safe],
        ),
      ).rejects.toMatchObject({ code: "42P10" });

      // Verify new production indexes exist and are planner-eligible
      const explainClient = await pool.connect();

      try {
        await explainClient.query("BEGIN; SET LOCAL enable_seqscan = off");
        const historyPlan = JSON.stringify(
          (
            await explainClient.query(
              "EXPLAIN (FORMAT JSON) SELECT delivery_id FROM notification_delivery_receipts WHERE owner_user_id=$1 AND subscription_id=$2 ORDER BY created_at DESC, delivery_id DESC LIMIT 25",
              [safe, safe],
            )
          ).rows,
        );

        expect(historyPlan).toContain("notification_receipt_history_idx");
        const queuedPlan = JSON.stringify(
          (
            await explainClient.query(
              "EXPLAIN (FORMAT JSON) SELECT delivery_id FROM notification_delivery_receipts WHERE event_id='evt-1' AND state='queued'",
            )
          ).rows,
        );

        expect(queuedPlan).toContain("notification_receipt_queued_event_idx");
        const refSubPlan = JSON.stringify(
          (
            await explainClient.query(
              "EXPLAIN (FORMAT JSON) SELECT id FROM notification_subscriptions WHERE purpose='reference' AND enabled",
            )
          ).rows,
        );

        expect(refSubPlan).toContain(
          "notification_subscriptions_reference_enabled_idx",
        );
        const draftExpiryPlan = JSON.stringify(
          (
            await explainClient.query(
              "EXPLAIN (FORMAT JSON) SELECT id FROM external_scratch_input_drafts WHERE expires_at <= now() AND consumed_at IS NULL AND (bytes IS NOT NULL OR status IN ('reserved','staged','sealed'))",
            )
          ).rows,
        );

        expect(draftExpiryPlan).toContain(
          "external_scratch_input_drafts_expiry_idx",
        );
        const draftPrunePlan = JSON.stringify(
          (
            await explainClient.query(
              "EXPLAIN (FORMAT JSON) SELECT id FROM external_scratch_input_drafts WHERE updated_at < now() AND bytes IS NULL AND (status IN ('expired','failed') OR consumed_at IS NOT NULL)",
            )
          ).rows,
        );

        expect(draftPrunePlan).toContain(
          "external_scratch_input_drafts_prune_idx",
        );
        const receiptRetentionPlan = JSON.stringify(
          (
            await explainClient.query(
              "EXPLAIN (FORMAT JSON) SELECT delivery_id FROM notification_delivery_receipts WHERE state IN ('sent','failed','cancelled') AND updated_at < now()",
            )
          ).rows,
        );

        expect(receiptRetentionPlan).toContain(
          "notification_receipt_retention_idx",
        );
        await explainClient.query("ROLLBACK");
      } finally {
        explainClient.release();
      }

      // Verify retention sweep prunes terminal receipts >30d and expired destination reviews,
      // while preserving aged non-terminal ('queued', 'unknown') receipts.
      const { sweepNotificationDeliveryRetention } =
        await import("@/lib/notifications/delivery-retention");
      const oldReceiptId = randomUUID();
      const freshReceiptId = randomUUID();
      const agedQueuedReceiptId = randomUUID();
      const agedUnknownReceiptId = randomUUID();
      const oldConsentDigest = "c".repeat(64);

      await pool.query(
        `INSERT INTO notification_delivery_receipts
          (delivery_id,owner_user_id,subscription_id,target_id,connection_id,event_id,purpose,destination_revision,intent_revision,event_type,source_reference,state,occurred_at,created_at,updated_at)
         VALUES
          ($1,$5,$5,$5,'conn-1','evt-old','reference',1,1,'task.changed','{"taskId":"t1"}'::jsonb,'sent',now()-interval '40 days',now()-interval '40 days',now()-interval '40 days'),
          ($2,$5,$5,$5,'conn-1','evt-new','reference',1,1,'task.changed','{"taskId":"t2"}'::jsonb,'sent',now()-interval '1 day',now()-interval '1 day',now()-interval '1 day'),
          ($3,$5,$5,$5,'conn-1','evt-queued','reference',1,1,'task.changed','{"taskId":"t3"}'::jsonb,'queued',now()-interval '40 days',now()-interval '40 days',now()-interval '40 days'),
          ($4,$5,$5,$5,'conn-1','evt-unknown','reference',1,1,'task.changed','{"taskId":"t4"}'::jsonb,'unknown',now()-interval '40 days',now()-interval '40 days',now()-interval '40 days')`,
        [
          oldReceiptId,
          freshReceiptId,
          agedQueuedReceiptId,
          agedUnknownReceiptId,
          safe,
        ],
      );
      await pool.query(
        `INSERT INTO notification_destination_reviews
          (consent_digest,owner_user_id,issuer_token_id,input_digest,expires_at)
         VALUES
          ($1,$2,'tok-1',repeat('d',64),now()-interval '2 hours')`,
        [oldConsentDigest, safe],
      );
      const swept = await sweepNotificationDeliveryRetention(database.db);

      expect(swept.receiptsDeleted).toBeGreaterThanOrEqual(1);
      expect(swept.reviewsDeleted).toBeGreaterThanOrEqual(1);
      const survivingIds = (
        await pool.query(
          "SELECT delivery_id FROM notification_delivery_receipts WHERE delivery_id IN ($1,$2,$3,$4)",
          [
            oldReceiptId,
            freshReceiptId,
            agedQueuedReceiptId,
            agedUnknownReceiptId,
          ],
        )
      ).rows
        .map((r: { delivery_id: string }) => r.delivery_id)
        .sort();

      expect(survivingIds).toEqual(
        [freshReceiptId, agedQueuedReceiptId, agedUnknownReceiptId].sort(),
      );
      expect(
        (
          await pool.query(
            "SELECT consent_digest FROM notification_destination_reviews WHERE consent_digest=$1",
            [oldConsentDigest],
          )
        ).rowCount,
      ).toBe(0);

      // Verify 0538 trigger silence on non-semantic telemetry updates:
      // agent_schedules.updated_at and hitl_requests.flow_reconciled_at must NOT emit receipts,
      // while a semantic config change (agent_schedules.enabled) DOES emit schedule.changed.
      const projId = randomUUID();
      const agentId = "trig:test";
      const schedId = randomUUID();
      const runId = randomUUID();
      const hitlId = randomUUID();
      const { issueUserAccessToken } = await import("@/lib/tokens/issue");
      const { insertPersonalTarget } =
        await import("@/lib/notifications/subscriptions");

      await pool.query(
        "INSERT INTO projects(id,slug,name,repo_path,task_key) VALUES ($1,$2,'Trig','/tmp/trig','TRG')",
        [projId, "trig-" + projId.slice(0, 8)],
      );
      await pool.query(
        "INSERT INTO project_members(id,project_id,user_id,role) VALUES ($1,$2,$3,'owner')",
        [randomUUID(), projId, safe],
      );
      const refIssuer = await issueUserAccessToken(
        {
          ownerUserId: safe,
          name: "trig-watch",
          scopes: [
            "notifications:subscriptions",
            "notifications:events",
            "schedules:read",
            "hitl:read",
          ],
        },
        database.db,
      );

      await insertPersonalTarget(database.db, safe, {
        purpose: "reference",
        enabled: true,
        issuerTokenId: refIssuer.tokenId,
        webhook: {
          url: "https://example.org/trig-watch",
          signingSecretRef: "env:WH_TEST_SECRET",
        },
        eventTypes: [],
        filters: {
          events: ["schedule.changed", "hitl.delivery_changed"],
          projectIds: [],
        },
      });
      await pool.query(
        `INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path)
         VALUES ($1,'trig','1.0','git','Trig','Test','none','session','["cron"]','read_only','/tmp/a.md')`,
        [agentId],
      );
      await pool.query(
        `INSERT INTO agent_schedules(id,project_id,agent_id,trigger_type,event_match)
         VALUES ($1,$2,$3,'event','{"kinds":["task.created"]}')`,
        [schedId, projId, agentId],
      );
      await pool.query("SET maister.task_launch_writer='v3'");
      await pool.query(
        `INSERT INTO runs(id,project_id,run_kind,flow_version)
         VALUES ($1,$2,'flow','1')`,
        [runId, projId],
      );
      const nodeAttemptId = randomUUID();

      await pool.query(
        `INSERT INTO node_attempts(id,run_id,node_id,node_type,attempt,status)
         VALUES ($1,$2,'n1','ai_coding',1,'Running')`,
        [nodeAttemptId, runId],
      );
      await pool.query(
        `INSERT INTO hitl_requests(id,run_id,step_id,kind,prompt,activation_state,flow_node_attempt_id,flow_request_key,schema)
         VALUES ($1,$2,'s1','agent_question','Check?','active',$3,'req-1',$4::jsonb)`,
        [
          hitlId,
          runId,
          nodeAttemptId,
          JSON.stringify({
            flowQuestion: {
              promptOrdinal: 1,
              nodeAttemptId,
              commandId: "cmd-1",
              assignmentId: "asgn-1",
              incarnationId: "inc-1",
            },
            supervisorSessionId: "sess-1",
            tokenId: "tok-1",
            requestDigest: "a".repeat(64),
          }),
        ],
      );
      const receiptsBefore = Number(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM notification_delivery_receipts WHERE owner_user_id = $1 AND event_type IN ('schedule.changed','hitl.delivery_changed')",
            [safe],
          )
        ).rows[0].n,
      );

      await pool.query(
        "UPDATE agent_schedules SET updated_at = now() + interval '1 minute' WHERE id = $1",
        [schedId],
      );
      await pool.query(
        "UPDATE hitl_requests SET flow_reconciled_at = now() WHERE id = $1",
        [hitlId],
      );
      const receiptsAfterTelemetry = Number(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM notification_delivery_receipts WHERE owner_user_id = $1 AND event_type IN ('schedule.changed','hitl.delivery_changed')",
            [safe],
          )
        ).rows[0].n,
      );

      expect(receiptsAfterTelemetry).toBe(receiptsBefore);

      // Config change (enabled) MUST emit schedule.changed.
      await pool.query(
        "UPDATE agent_schedules SET enabled = false WHERE id = $1",
        [schedId],
      );
      const receiptsAfterConfig = Number(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM notification_delivery_receipts WHERE owner_user_id = $1 AND event_type = 'schedule.changed' AND source_reference->>'resourceId' = $2",
            [safe, schedId],
          )
        ).rows[0].n,
      );

      expect(receiptsAfterConfig).toBeGreaterThanOrEqual(1);
    } finally {
      await database.stop();
    }
  },
  180000,
);

it("refuses personal-destination-additive migration stage when 0529 prerequisite is not yet applied", async () => {
  const { planMigrationStage } = await import("@/lib/db/migration-stages");
  const journal = [
    { idx: 1, tag: "0528_agent_event_claims", when: 1000 },
    { idx: 2, tag: "0529_agent_event_writer_cutover", when: 2000 },
    { idx: 3, tag: "0536_notification_destinations", when: 3000 },
  ];

  expect(
    planMigrationStage({
      stage: "personal-destination-additive",
      journal,
      pending: [
        "0529_agent_event_writer_cutover",
        "0536_notification_destinations",
      ],
      ledgerHighWater: 1000,
    }),
  ).toMatchObject({
    outcome: "refused",
    reason: "stage_out_of_order",
    blockedTags: ["0529_agent_event_writer_cutover"],
  });
});
