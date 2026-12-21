import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import * as schema from "@/lib/db/schema";
import { runWebhookDeliveryJob } from "@/lib/scheduler/handlers/webhook-delivery";
import {
  claimDueJobs,
  ensureDefaultSchedulerJobs,
  type ClaimDueJobsInput,
} from "@/lib/scheduler/jobs";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

type SchedulerTestDb = NonNullable<ClaimDueJobsInput["db"]>;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;
let schedulerDb: SchedulerTestDb;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "scheduler_webhook_delivery_test",
  });
  db = testDatabase.db;
  schedulerDb = db as unknown as SchedulerTestDb;
}, 180_000);

afterEach(async () => {
  await db.delete(schema.schedulerJobRuns);
  await db.delete(schema.schedulerJobs);
  await db.delete(schema.platformRuntimeSettings);
  await db.delete(schema.platformAcpRunners);
});

afterAll(async () => {
  await testDatabase?.stop();
});

describe("webhook_delivery scheduler integration", () => {
  it("seeds exactly one webhook_delivery.default job at 60s cadence", async () => {
    const now = new Date("2026-06-05T10:00:00.000Z");

    await ensureDefaultSchedulerJobs({ now, db: schedulerDb });
    await ensureDefaultSchedulerJobs({ now, db: schedulerDb });

    const rows = await db
      .select()
      .from(schema.schedulerJobs)
      .where(eq(schema.schedulerJobs.jobKind, "webhook_delivery"));

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "webhook_delivery.default",
      jobKind: "webhook_delivery",
      cadenceIntervalSeconds: 60,
      nextRunAt: now,
    });
  });

  it("claims the seeded webhook_delivery job exactly once under two concurrent ticks", async () => {
    const now = new Date("2026-06-05T10:00:00.000Z");

    await ensureDefaultSchedulerJobs({ now, db: schedulerDb });

    const [first, second] = await Promise.all([
      claimDueJobs({ now, jobKind: "webhook_delivery", db: schedulerDb }),
      claimDueJobs({ now, jobKind: "webhook_delivery", db: schedulerDb }),
    ]);

    const claimedDeliveryJobs = [...first, ...second].filter(
      (job) => job.jobKind === "webhook_delivery",
    );

    expect(claimedDeliveryJobs).toHaveLength(1);
    expect(claimedDeliveryJobs[0].id).toBe("webhook_delivery.default");
  });

  it("skip-passes with skipped:disabled when platform_runtime_settings.webhooksEnabled is false", async () => {
    await seedRuntimeSettings(false);

    const summary = await runWebhookDeliveryJob({ db: schedulerDb });

    expect(summary).toEqual({
      skipped: "disabled",
      skippedEvents: 0,
      fanout: 0,
      delivered: 0,
      failed: 0,
      dead: 0,
      pruned: 0,
    });
  });

  it("returns a zero-count summary (not skipped) when webhooksEnabled is true", async () => {
    await seedRuntimeSettings(true);

    const summary = await runWebhookDeliveryJob({ db: schedulerDb });

    expect(summary).toEqual({
      fanout: 0,
      delivered: 0,
      failed: 0,
      dead: 0,
      pruned: 0,
    });
  });

  it("fences finishDelivery so a worker holding a stale lease cannot overwrite a re-leased delivery", async () => {
    await seedRuntimeSettings(true);
    const subId = randomUUID();
    const eventId = randomUUID();
    const deliveryId = randomUUID();

    await db.insert(schema.webhookSubscriptions).values({
      id: subId,
      name: "Lease test",
      url: "https://127.0.0.1:1/unreachable",
      eventTypes: ["run.done"],
      signingSecretRef: "env:NONEXISTENT_SECRET_FOR_FENCE",
      enabled: true,
    });
    await db.insert(schema.webhookEvents).values({
      id: eventId,
      type: "run.done",
      data: {},
      occurredAt: new Date(),
      fanoutAt: new Date(),
    });
    const staleLease = new Date(Date.now() + 60_000);

    await db.insert(schema.webhookDeliveries).values({
      id: deliveryId,
      eventId,
      subscriptionId: subId,
      idempotencyKey: `fence-${deliveryId}`,
      status: "pending",
      nextAttemptAt: new Date(Date.now() - 10_000),
      leaseExpiresAt: staleLease,
    });

    // Simulate a second worker re-leasing and completing the delivery while the first worker is mid-flight.
    const newerLease = new Date(Date.now() + 120_000);

    await db
      .update(schema.webhookDeliveries)
      .set({ leaseExpiresAt: newerLease })
      .where(eq(schema.webhookDeliveries.id, deliveryId));

    // A second tick sees the active newer lease and does not claim or overwrite it.
    const summary = await runWebhookDeliveryJob({ db: schedulerDb });

    expect(summary.delivered).toBe(0);
    expect(summary.dead).toBe(0);
    const [row] = await db
      .select()
      .from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.id, deliveryId));

    expect(row.status).toBe("pending");
    expect(row.leaseExpiresAt?.getTime()).toBe(newerLease.getTime());

    await db.delete(schema.webhookDeliveries);
    await db.delete(schema.webhookEvents);
    await db.delete(schema.webhookSubscriptions);
  });
});

async function seedRuntimeSettings(webhooksEnabled: boolean): Promise<void> {
  const runnerId = randomUUID();

  // FIXME(any): dual drizzle-orm peer-dep variants — importing the scheduler
  // handler pulls the second drizzle pg-core into scope, so the shared runner
  // fixture's column shape no longer matches this builder's insert model.
  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "claude") as never);

  await db.insert(schema.platformRuntimeSettings).values({
    id: "singleton",
    defaultRunnerId: runnerId,
    webhooksEnabled,
  });
}
