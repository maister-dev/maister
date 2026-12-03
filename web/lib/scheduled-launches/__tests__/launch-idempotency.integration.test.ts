import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import {
  claimScheduledLaunch,
  createScheduledLaunch,
  dispatchClaimedScheduledLaunch,
} from "@/lib/scheduled-launches/service";
import { dispatchDueScheduledLaunches } from "@/lib/scheduled-launches/dispatch";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schema>;
let flowAssets: string;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

type Fixture = {
  flowId: string;
  projectId: string;
  taskId: string;
  userId: string;
};

async function seedFixture(): Promise<Fixture> {
  const projectId = randomUUID();
  const taskId = randomUUID();
  const flowId = randomUUID();
  const revisionId = randomUUID();
  const userId = randomUUID();

  await db.insert(schema.users).values({
    id: userId,
    email: `${userId}@scheduled-claim.test`,
  });
  await db.insert(schema.projects).values({
    id: projectId,
    slug: `claim-${projectId.slice(0, 8)}`,
    name: "Claim test",
    repoPath: `/tmp/claim-${projectId}`,
    maisterYamlPath: `/tmp/claim-${projectId}/maister.yaml`,
    taskKey: `C${projectId.slice(0, 8)}`.toUpperCase(),
  });
  await db.insert(schema.flowRevisions).values({
    id: revisionId,
    flowRefId: "maintenance",
    source: "github.com/test/maintenance",
    versionLabel: "v1.0.0",
    resolvedRevision: revisionId.replaceAll("-", "").padEnd(40, "a"),
    manifestDigest: "digest",
    manifest: { schemaVersion: 1, name: "Maintenance", nodes: [] },
    schemaVersion: 1,
    installedPath: flowAssets,
    packageStatus: "Installed",
  });
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "maintenance",
    source: "github.com/test/maintenance",
    version: "v1.0.0",
    installedPath: flowAssets,
    manifest: { schemaVersion: 1, name: "Maintenance", nodes: [] },
    schemaVersion: 1,
    enabledRevisionId: revisionId,
    enablementState: "Enabled",
    trustStatus: "trusted",
  });
  await db.insert(schema.tasks).values({
    id: taskId,
    projectId,
    number: 1,
    title: "Claim exactly once",
    prompt: "claim test",
    flowId,
    status: "Backlog",
    attemptNumber: 0,
  });

  return { flowId, projectId, taskId, userId };
}

beforeAll(async () => {
  flowAssets = await mkdtemp(path.join(tmpdir(), "scheduled-placement-flow-"));
  testDatabase = await startMainPostgresTestDb({
    databaseName: "scheduled_launch_claim_test",
  });
  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
  if (flowAssets) await rm(flowAssets, { recursive: true, force: true });
});

describe("claimScheduledLaunch", () => {
  it("recovers the same fixed Auto reservation while the project has no eligible source host", async () => {
    const fixture = await seedFixture();
    await db.update(schema.projects).set({ executionHostAutoPlacement: true })
      .where(eq(schema.projects.id, fixture.projectId));
    const now = new Date();
    const created = await createScheduledLaunch({
      ...fixture,
      actorUserId: fixture.userId,
      idempotencyKey: "scheduled-auto-source",
      scheduledLocalTime: "2030-06-01T10:15",
      timezone: "UTC",
      launchRequest: { flowId: fixture.flowId },
      now,
      db,
    });
    const claim = await claimScheduledLaunch({
      scheduledLaunchId: created.intent.id,
      projectId: fixture.projectId,
      source: "run_now",
      now,
      db,
    });
    const dispatch = () => dispatchClaimedScheduledLaunch({ ...claim, projectId: fixture.projectId, now, db });
    const dispatched = await dispatch();
    const [intent] = await db.select({ errorCode: schema.scheduledTaskLaunches.errorCode, errorMessage: schema.scheduledTaskLaunches.errorMessage })
      .from(schema.scheduledTaskLaunches).where(eq(schema.scheduledTaskLaunches.id, created.intent.id));
    expect(dispatched, JSON.stringify(intent)).toEqual({ state: "Dispatching" });
    const readRequests = () => db.select().from(schema.taskLaunchRequests)
      .where(eq(schema.taskLaunchRequests.taskId, fixture.taskId));
    const [first] = await readRequests();
    expect(first).toMatchObject({
      policyVersion: 2, state: "pending_source", policyKind: "anyEligible", policyHostId: null,
      requestKey: claim.reservation.id, principalKind: "system",
    });
    expect(await dispatch()).toEqual({ state: "Dispatching" });
    await db.update(schema.scheduledTaskLaunches).set({ claimExpiresAt: new Date(0) })
      .where(eq(schema.scheduledTaskLaunches.id, created.intent.id));
    expect(await dispatchDueScheduledLaunches({ db })).toMatchObject({ recovered: 1, failed: 0 });
    expect(await readRequests()).toEqual([first]);
    const [reservation] = await db.select().from(schema.scheduledTaskLaunchAttempts)
      .where(eq(schema.scheduledTaskLaunchAttempts.id, claim.reservation.id));
    expect(reservation).toMatchObject({ runId: claim.reservation.runId, claimFence: 2, state: "Reserved" });
  });

  it("makes one durable reservation before either concurrent claimant can reach Git", async () => {
    const fixture = await seedFixture();
    const dueAt = new Date("2026-06-01T10:15:00.000Z");
    const created = await createScheduledLaunch({
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      actorUserId: fixture.userId,
      idempotencyKey: "concurrent-claim",
      scheduledLocalTime: "2026-06-01T10:15",
      timezone: "UTC",
      launchRequest: { flowId: fixture.flowId },
      now: new Date("2026-01-01T00:00:00.000Z"),
      db,
    });

    const claims = await Promise.allSettled(
      ["tick", "run_now"].map((source) =>
        claimScheduledLaunch({
          scheduledLaunchId: created.intent.id,
          projectId: fixture.projectId,
          source: source as "tick" | "run_now",
          now: dueAt,
          db,
        }),
      ),
    );

    const fulfilled = claims.filter(
      (
        claim,
      ): claim is PromiseFulfilledResult<
        Awaited<ReturnType<typeof claimScheduledLaunch>>
      > => claim.status === "fulfilled",
    );

    expect(fulfilled).toHaveLength(1);
    expect(claims.filter((claim) => claim.status === "rejected")).toHaveLength(
      1,
    );

    const reservation = fulfilled[0]?.value.reservation;

    expect(reservation).toMatchObject({
      scheduledLaunchId: created.intent.id,
      taskId: fixture.taskId,
      taskAttemptNumber: 1,
      claimFence: 1,
    });
    expect(reservation?.runId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    const attempts = await db
      .select()
      .from(schema.scheduledTaskLaunchAttempts)
      .where(
        eq(
          schema.scheduledTaskLaunchAttempts.scheduledLaunchId,
          created.intent.id,
        ),
      );
    const intentRows = await db
      .select()
      .from(schema.scheduledTaskLaunches)
      .where(eq(schema.scheduledTaskLaunches.id, created.intent.id));

    expect(attempts).toHaveLength(1);
    expect(intentRows).toMatchObject([
      {
        state: "Dispatching",
        attemptCount: 1,
        claimId: expect.any(String),
        claimFence: 1,
      },
    ]);
  });
});
