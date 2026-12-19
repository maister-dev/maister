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
    } finally {
      await database.stop();
    }
  },
  180000,
);
