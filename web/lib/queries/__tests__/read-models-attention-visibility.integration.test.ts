import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";

import { eq, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import * as fullSchema from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { MaisterError } from "@/lib/errors";
import {
  buildAttentionConsumer,
  emitDecisionsDelta,
} from "@/lib/notifications/attention-consumer";
import {
  readAttentionDecisionSnapshot,
  scanChangedProjects,
} from "@/lib/notifications/attention-publication";
import { runDigestTrigger } from "@/lib/notifications/digest-trigger";
import { getCrossProjectActivityFeed } from "@/lib/queries/activity-feed";
import { computeDecisionsQueue } from "@/lib/queries/decisions";
import { getNowTileCounts } from "@/lib/queries/digest";
import { getHitlInbox } from "@/lib/queries/hitl";
import {
  getCrossProjectHitlInbox,
  getPortfolio,
  getRailWorkspaceGroups,
} from "@/lib/queries/portfolio";
import { getProjectBySlug, getProjectPageData } from "@/lib/queries/project";
import { listRunsPage } from "@/lib/queries/runs-list";
import { getUpdatesCount } from "@/lib/queries/updates";
import { runWebhookDeliveryJob } from "@/lib/scheduler/handlers/webhook-delivery";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { seedScratchRun } from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/authz", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/authz")>()),
  requireActiveSession: vi.fn(async () => {
    throw new MaisterError("UNAUTHENTICATED", "not used in direct helper test");
  }),
  requireActiveUserById: vi.fn(async () => {
    throw new MaisterError("UNAUTHENTICATED", "not used in direct helper test");
  }),
}));

const WH_SECRET = "whsec_vis_09_test_secret_123456";

async function startStub(): Promise<{
  url: string;
  requests: Array<{ body: Record<string, unknown> }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ body: Record<string, unknown> }> = [];
  const server: Server = createServer((req, res) => {
    req.setEncoding("utf8");
    let raw = "";

    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      try {
        requests.push({ body: JSON.parse(raw) as Record<string, unknown> });
      } catch {
        requests.push({ body: { raw } });
      }
      res.statusCode = 200;
      res.end("ok");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}/hook`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "read_models_attention_vis",
  });
  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  await db.execute(sql`
    TRUNCATE
      attention_publication_states,
      notification_subscriptions,
      webhook_deliveries,
      webhook_events,
      webhook_subscriptions,
      domain_events,
      hitl_requests,
      node_attempts,
      run_cost_rollups,
      workspaces,
      scratch_runs,
      run_sessions,
      runs,
      tasks,
      flows,
      project_members,
      projects,
      users
    RESTART IDENTITY CASCADE
  `);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function seedUser(opts: {
  role: "admin" | "member" | "viewer";
  label: string;
}): Promise<string> {
  const id = randomUUID();

  await db.insert(schema.users).values({
    id,
    name: opts.label,
    email: `${opts.label.toLowerCase().replace(/\s+/g, "-")}-${id.slice(0, 6)}@vis.test`,
    passwordHash: "x",
    role: opts.role,
    accountStatus: "active",
  });

  return id;
}

async function seedProject(
  name: string,
): Promise<{ id: string; slug: string }> {
  const id = randomUUID();
  const slug = `vis-${id.slice(0, 8)}`;

  await db.insert(schema.projects).values({
    id,
    taskKey: `V${id.replace(/-/g, "").slice(0, 6)}`.toUpperCase(),
    slug,
    name,
    repoPath: `/repos/${slug}`,
    maisterYamlPath: `/repos/${slug}/maister.yaml`,
  });

  return { id, slug };
}

async function addMember(
  userId: string,
  projectId: string,
  role: "owner" | "admin" | "member" | "viewer" = "member",
): Promise<void> {
  await db.insert(schema.projectMembers).values({
    id: randomUUID(),
    userId,
    projectId,
    role,
  });
}

describe("VIS-08 / VIS-09 / EDGE-VIS-13: Read models, attention & webhooks visibility", () => {
  it("author sees own private scratch while teammate AND global admin are excluded across all Engineering & attention read models", async () => {
    const authorId = await seedUser({ role: "member", label: "Author Member" });
    const teammateId = await seedUser({
      role: "member",
      label: "Teammate Member",
    });
    const adminId = await seedUser({ role: "admin", label: "Global Admin" });

    const privateProj = await seedProject("Private Scratch Only");
    const sharedProj = await seedProject("Shared Scratch Control");

    await addMember(authorId, privateProj.id, "member");
    await addMember(teammateId, privateProj.id, "member");
    await addMember(adminId, privateProj.id, "owner");

    await addMember(authorId, sharedProj.id, "member");
    await addMember(teammateId, sharedProj.id, "member");

    const now = new Date();
    const sinceDate = new Date(now.getTime() - 60_000);
    const sinceIso = sinceDate.toISOString();
    const eventTime = new Date(now.getTime() - 10_000);

    // 1. Private scratch in privateProj (author only)
    const { runId: privateRunId } = await seedScratchRun(db, {
      projectId: privateProj.id,
      createdByUserId: authorId,
      visibility: "private",
      status: "NeedsInput",
      dialogStatus: "NeedsInput",
      name: "CANARY_PRIVATE_TITLE_101",
      initialPrompt: "CANARY_PRIVATE_PROMPT_101",
      worktreePath: `/wt/priv-${randomUUID().slice(0, 8)}`,
      repoPath: `/repos/${privateProj.slug}`,
    });

    await db.insert(schema.runSessions).values({
      id: randomUUID(),
      runId: privateRunId,
      sessionName: "default",
      capabilityAgent: "claude",
      runnerSnapshot: testRunnerSnapshot(privateRunId, "claude"),
    });
    await db.insert(schema.hitlRequests).values({
      id: randomUUID(),
      runId: privateRunId,
      stepId: "scratch",
      kind: "permission",
      prompt: "CANARY_PRIVATE_HITL_101",
      createdAt: eventTime,
    });
    await db.insert(schema.nodeAttempts).values({
      id: randomUUID(),
      runId: privateRunId,
      nodeId: "scratch",
      nodeType: "ai_coding",
      attempt: 1,
      status: "running",
      startedAt: eventTime,
    });
    await emitDomainEvent({
      db,
      kind: "run.crashed",
      projectId: privateProj.id,
      runId: privateRunId,
      parentRunId: null,
      cause: { code: "CRASH", reason: "session_crashed", source: "scratch" },
      actor: { type: "system", id: null },
      payload: { reason: "canary_private_crash" },
      occurredAt: eventTime,
    });

    const privateWebhookEventId = await emitWebhookEvent({
      db,
      type: "run.needs_input",
      projectId: privateProj.id,
      runId: privateRunId,
      data: { reason: "permission", secret: "CANARY_PRIVATE_WH_101" },
      occurredAt: eventTime,
    });

    // Also seed a delivered webhook_delivery row for privateRunId to exercise activity feed & scanChangedProjects
    const privateSubId = randomUUID();

    await db.insert(schema.webhookSubscriptions).values({
      id: privateSubId,
      projectId: privateProj.id,
      ownerUserId: null,
      name: "PrivSub",
      url: "http://127.0.0.1:9999/unused",
      eventTypes: ["*"],
      signingSecretRef: "env:UNUSED",
      enabled: true,
    });
    await db.insert(schema.webhookDeliveries).values({
      id: randomUUID(),
      eventId: privateWebhookEventId,
      subscriptionId: privateSubId,
      status: "delivered",
      attemptCount: 1,
      nextAttemptAt: eventTime,
      idempotencyKey: `k-${randomUUID()}`,
      createdAt: eventTime,
      updatedAt: eventTime,
    });

    // 2. Second private scratch in privateProj that is Running + Promoted + has token rollup
    const { runId: privateRunningRunId } = await seedScratchRun(db, {
      projectId: privateProj.id,
      createdByUserId: authorId,
      visibility: "private",
      status: "Running",
      dialogStatus: "Running",
      name: "CANARY_PRIVATE_RUNNING_102",
      initialPrompt: "CANARY_PRIVATE_RUNNING_PROMPT",
      worktreePath: `/wt/priv-run-${randomUUID().slice(0, 8)}`,
      repoPath: `/repos/${privateProj.slug}`,
    });

    await db
      .update(schema.workspaces)
      .set({ promotedAt: eventTime })
      .where(eq(schema.workspaces.runId, privateRunningRunId));
    await db.insert(schema.runCostRollups).values({
      runId: privateRunningRunId,
      projectId: privateProj.id,
      inputTokens: 400,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });

    // 3. Positive control: project-visible scratch in sharedProj
    const { runId: sharedRunId } = await seedScratchRun(db, {
      projectId: sharedProj.id,
      createdByUserId: authorId,
      visibility: "project",
      status: "NeedsInput",
      dialogStatus: "NeedsInput",
      name: "Shared Scratch Title",
      initialPrompt: "Shared prompt",
      worktreePath: `/wt/shared-${randomUUID().slice(0, 8)}`,
      repoPath: `/repos/${sharedProj.slug}`,
    });

    await db.insert(schema.hitlRequests).values({
      id: randomUUID(),
      runId: sharedRunId,
      stepId: "scratch",
      kind: "permission",
      prompt: "Shared permission",
      createdAt: eventTime,
    });

    // --- Portfolio & Rail ---
    const authorPortfolio = await getPortfolio(authorId, "member");
    const teammatePortfolio = await getPortfolio(teammateId, "member");
    const adminPortfolio = await getPortfolio(adminId, "admin");

    const authorPrivProj = authorPortfolio.projects.find(
      (p) => p.id === privateProj.id,
    );
    const teammatePrivProj = teammatePortfolio.projects.find(
      (p) => p.id === privateProj.id,
    );
    const adminPrivProj = adminPortfolio.projects.find(
      (p) => p.id === privateProj.id,
    );

    expect(authorPrivProj?.activeWorkspaces.map((w) => w.runId)).toEqual(
      expect.arrayContaining([privateRunId, privateRunningRunId]),
    );
    expect(authorPrivProj?.pendingHitlCount).toBe(1);
    expect(authorPrivProj?.need?.runId).toBe(privateRunId);

    expect(teammatePrivProj?.activeWorkspaces).toEqual([]);
    expect(teammatePrivProj?.pendingHitlCount).toBe(0);
    expect(teammatePrivProj?.need).toBeNull();

    expect(adminPrivProj?.activeWorkspaces).toEqual([]);
    expect(adminPrivProj?.pendingHitlCount).toBe(0);
    expect(adminPrivProj?.need).toBeNull();

    const authorRail = await getRailWorkspaceGroups(authorId, "member");
    const teammateRail = await getRailWorkspaceGroups(teammateId, "member");
    const adminRail = await getRailWorkspaceGroups(adminId, "admin");

    expect(
      authorRail.find((g) => g.projectId === privateProj.id)?.workspaces.length,
    ).toBe(2);
    expect(
      teammateRail.find((g) => g.projectId === privateProj.id),
    ).toBeUndefined();
    expect(
      adminRail.find((g) => g.projectId === privateProj.id),
    ).toBeUndefined();

    // --- Project Page Data ---
    const privProjectRow = (await getProjectBySlug(privateProj.slug))!;
    const authorPage = await getProjectPageData(privProjectRow, authorId);
    const teammatePage = await getProjectPageData(privProjectRow, teammateId);
    const adminPage = await getProjectPageData(privProjectRow, adminId);

    expect(authorPage.activeWorkspaces.length).toBe(2);
    expect(authorPage.executingCount).toBe(1);

    expect(teammatePage.activeWorkspaces).toEqual([]);
    expect(teammatePage.executingCount).toBe(0);
    expect(adminPage.activeWorkspaces).toEqual([]);
    expect(adminPage.executingCount).toBe(0);

    // --- /runs ledger ---
    const authorRuns = await listRunsPage({
      db: db as never,
      filters: { page: 1, projectSlug: privateProj.slug },
      user: { id: authorId, role: "member" },
    });
    const teammateRuns = await listRunsPage({
      db: db as never,
      filters: { page: 1, projectSlug: privateProj.slug },
      user: { id: teammateId, role: "member" },
    });
    const adminRuns = await listRunsPage({
      db: db as never,
      filters: { page: 1, projectSlug: privateProj.slug },
      user: { id: adminId, role: "admin" },
    });

    expect(authorRuns.totalRows).toBe(2);
    expect(teammateRuns.totalRows).toBe(0);
    expect(teammateRuns.rows).toEqual([]);
    expect(adminRuns.totalRows).toBe(0);
    expect(adminRuns.rows).toEqual([]);

    // --- HITL Inbox (project + cross-project) ---
    const authorProjHitl = await getHitlInbox(privateProj.id, {
      db: db as never,
      recipient: { kind: "user", userId: authorId },
    });
    const teammateProjHitl = await getHitlInbox(privateProj.id, {
      db: db as never,
      recipient: { kind: "user", userId: teammateId },
    });
    const adminProjHitl = await getHitlInbox(privateProj.id, {
      db: db as never,
      recipient: { kind: "user", userId: adminId },
    });

    expect(authorProjHitl.count).toBe(1);
    expect(teammateProjHitl.count).toBe(0);
    expect(adminProjHitl.count).toBe(0);

    const authorCrossHitl = await getCrossProjectHitlInbox(authorId, "member", {
      projectIds: [privateProj.id],
    });
    const teammateCrossHitl = await getCrossProjectHitlInbox(
      teammateId,
      "member",
      { projectIds: [privateProj.id] },
    );
    const adminCrossHitl = await getCrossProjectHitlInbox(adminId, "admin", {
      projectIds: [privateProj.id],
    });

    expect(authorCrossHitl.count).toBe(1);
    expect(teammateCrossHitl.count).toBe(0);
    expect(adminCrossHitl.count).toBe(0);

    // --- Decisions Queue ---
    const authorDecisions = await computeDecisionsQueue(
      authorId,
      "member",
      { projectId: privateProj.id },
      db as never,
    );
    const teammateDecisions = await computeDecisionsQueue(
      teammateId,
      "member",
      { projectId: privateProj.id },
      db as never,
    );
    const adminDecisions = await computeDecisionsQueue(
      adminId,
      "admin",
      { projectId: privateProj.id },
      db as never,
    );

    expect(authorDecisions.count).toBe(1);
    expect(teammateDecisions.count).toBe(0);
    expect(adminDecisions.count).toBe(0);

    // --- Updates Count ---
    const authorUpdates = await getUpdatesCount(authorId, "member", now);
    const teammateUpdates = await getUpdatesCount(teammateId, "member", now);
    const adminUpdates = await getUpdatesCount(adminId, "admin", now);

    expect(authorUpdates).toBeGreaterThanOrEqual(1);
    expect(teammateUpdates).toBe(0);
    expect(adminUpdates).toBe(0);

    // --- Cross-project Activity Feed ---
    const authorFeed = await getCrossProjectActivityFeed(
      { id: authorId, role: "member" },
      { projectId: privateProj.id, limit: 20 },
    );
    const teammateFeed = await getCrossProjectActivityFeed(
      { id: teammateId, role: "member" },
      { projectId: privateProj.id, limit: 20 },
    );
    const adminFeed = await getCrossProjectActivityFeed(
      { id: adminId, role: "admin" },
      { projectId: privateProj.id, limit: 20 },
    );

    expect(authorFeed.rows.length).toBe(2); // domain_event + webhook_delivery
    expect(teammateFeed.rows).toEqual([]);
    expect(adminFeed.rows).toEqual([]);

    // --- AttentionStream scanChangedProjects (all 5 run-bearing branches) ---
    const authorScan = await scanChangedProjects(
      [privateProj.id],
      sinceIso,
      authorId,
    );
    const teammateScan = await scanChangedProjects(
      [privateProj.id],
      sinceIso,
      teammateId,
    );
    const adminScan = await scanChangedProjects(
      [privateProj.id],
      sinceIso,
      adminId,
    );

    expect(authorScan.map((r) => r.projectId)).toEqual([privateProj.id]);
    expect(teammateScan).toEqual([]);
    expect(adminScan).toEqual([]);

    // --- Attention Consumer / Publication ---
    const authorSnap = await readAttentionDecisionSnapshot(
      db as never,
      authorId,
      "member",
    );
    const teammateSnap = await readAttentionDecisionSnapshot(
      db as never,
      teammateId,
      "member",
    );
    const adminSnap = await readAttentionDecisionSnapshot(
      db as never,
      adminId,
      "admin",
    );

    expect(authorSnap.decisions).toBe(2); // privateRunId + sharedRunId
    expect(teammateSnap.decisions).toBe(1); // sharedRunId only
    expect(adminSnap.decisions).toBe(1); // sharedRunId only (admin NOT member of sharedProj? wait: admin sees sharedProj via globalRole admin!)

    const authorNotified = await emitDecisionsDelta(
      db,
      authorId,
      "member",
      (uid, role, tx) =>
        readAttentionDecisionSnapshot((tx ?? db) as never, uid, role),
    );
    const teammateNotified = await emitDecisionsDelta(
      db,
      teammateId,
      "member",
      (uid, role, tx) =>
        readAttentionDecisionSnapshot((tx ?? db) as never, uid, role),
    );
    const adminNotified = await emitDecisionsDelta(
      db,
      adminId,
      "admin",
      (uid, role, tx) =>
        readAttentionDecisionSnapshot((tx ?? db) as never, uid, role),
    );

    expect(authorNotified).toBe(true);
    expect(teammateNotified).toBe(true);
    expect(adminNotified).toBe(true);

    // Delete sharedProj HITL so only privateProj remains; now buildAttentionConsumer on privateRunId event must NOT notify teammate or admin
    await db
      .delete(schema.hitlRequests)
      .where(eq(schema.hitlRequests.runId, sharedRunId));
    await db.execute(sql`TRUNCATE attention_publication_states`);

    const consumer = buildAttentionConsumer({ db });

    await consumer.handle([
      {
        id: 1,
        kind: "run.crashed",
        projectId: privateProj.id,
        taskId: null,
        runId: privateRunId,
        actorType: "system",
        actorId: null,
        payload: {},
        occurredAt: now,
        createdAt: now,
        txId: "1",
      },
    ]);

    const pubRows = await db.execute(
      sql`SELECT owner_user_id, decisions, notification_event_id FROM attention_publication_states`,
    );
    const byOwner = new Map(
      (
        pubRows.rows as Array<{
          owner_user_id: string;
          decisions: number;
          notification_event_id: string | null;
        }>
      ).map((r) => [r.owner_user_id, r]),
    );

    expect(byOwner.get(authorId)?.decisions).toBe(1);
    expect(byOwner.get(authorId)?.notification_event_id).not.toBeNull();
    expect(byOwner.get(teammateId)?.decisions).toBe(0);
    expect(byOwner.get(teammateId)?.notification_event_id).toBeNull();
    expect(byOwner.get(adminId)?.decisions).toBe(0);
    expect(byOwner.get(adminId)?.notification_event_id).toBeNull();

    // --- Digest Trigger (promoted/crashed/decisions/events/tokens) ---
    // Clear notification_subscriptions and add digest subs for author & admin & teammate
    // Remove privateProj from sharedProj contamination by checking privateProj-only users or deleting sharedProj
    await db
      .delete(schema.projects)
      .where(eq(schema.projects.id, sharedProj.id));
    await db.insert(schema.notificationSubscriptions).values([
      {
        id: randomUUID(),
        ownerUserId: authorId,
        transport: "web_push",
        eventTypes: ["attention.digest"],
        enabled: true,
      },
      {
        id: randomUUID(),
        ownerUserId: teammateId,
        transport: "web_push",
        eventTypes: ["attention.digest"],
        enabled: true,
      },
      {
        id: randomUUID(),
        ownerUserId: adminId,
        transport: "web_push",
        eventTypes: ["attention.digest"],
        enabled: true,
      },
    ]);

    const digestSummary = await runDigestTrigger({ db, now });

    expect(digestSummary.candidates).toBe(3);
    expect(digestSummary.emitted).toBe(1); // author only!
    expect(digestSummary.skippedEmpty).toBe(2); // teammate + admin!

    const digestEvents = await db.execute(
      sql`SELECT data->>'ownerUserId' AS owner_id FROM webhook_events WHERE type = 'attention.digest'`,
    );

    expect(
      (digestEvents.rows as Array<{ owner_id: string }>).map((r) => r.owner_id),
    ).toEqual([authorId]);

    const authorTiles = await getNowTileCounts(
      { id: authorId, role: "member" },
      now,
      { client: db as never },
    );
    const teammateTiles = await getNowTileCounts(
      { id: teammateId, role: "member" },
      now,
      { client: db as never },
    );
    const adminTiles = await getNowTileCounts(
      { id: adminId, role: "admin" },
      now,
      { client: db as never },
    );
    const tileMap = (tiles: typeof authorTiles.tiles) =>
      Object.fromEntries(tiles.map((t) => [t.id, t.value]));

    expect(tileMap(authorTiles.tiles)).toMatchObject({
      promoted: 1,
      crashed: 1,
      tokens: 500,
    });
    expect(tileMap(teammateTiles.tiles)).toEqual({
      promoted: 0,
      crashed: 0,
      decisions: 0,
      events: 0,
      tokens: 0,
    });
    expect(tileMap(adminTiles.tiles)).toEqual({
      promoted: 0,
      crashed: 0,
      decisions: 0,
      events: 0,
      tokens: 0,
    });
  });

  it("VIS-09: outbound webhooks redact private scratch data/branch and emit zero deliveries (including project->private hide race)", async () => {
    vi.stubEnv("MAISTER_WEBHOOK_ALLOW_HOSTS", "127.0.0.1");
    vi.stubEnv("WH_TEST_SECRET", WH_SECRET);

    const stub = await startStub();

    try {
      const authorId = await seedUser({ role: "member", label: "WH Author" });
      const project = await seedProject("Webhook Project");

      await addMember(authorId, project.id, "member");

      // Project subscription + platform subscription
      await db.insert(schema.webhookSubscriptions).values([
        {
          id: randomUUID(),
          projectId: project.id,
          ownerUserId: null,
          name: "Project Hook",
          url: stub.url,
          eventTypes: ["*"],
          signingSecretRef: "env:WH_TEST_SECRET",
          enabled: true,
        },
        {
          id: randomUUID(),
          projectId: null,
          ownerUserId: null,
          name: "Platform Hook",
          url: stub.url,
          eventTypes: ["*"],
          signingSecretRef: "env:WH_TEST_SECRET",
          enabled: true,
        },
      ]);

      // 1. Private scratch
      const { runId: privRunId } = await seedScratchRun(db, {
        projectId: project.id,
        createdByUserId: authorId,
        visibility: "private",
        status: "Crashed",
        dialogStatus: "Crashed",
        name: "Secret Scratch",
        initialPrompt: "Secret prompt",
      });

      await db.insert(schema.workspaces).values({
        id: randomUUID(),
        runId: privRunId,
        projectId: project.id,
        branch: "maister/secret-private-branch",
        worktreePath: `/wt/priv-${privRunId.slice(0, 8)}`,
        parentRepoPath: `/repos/${project.slug}`,
      });

      // 2. Project scratch (positive control)
      const { runId: pubRunId } = await seedScratchRun(db, {
        projectId: project.id,
        createdByUserId: authorId,
        visibility: "project",
        status: "Crashed",
        dialogStatus: "Crashed",
        name: "Public Scratch",
        initialPrompt: "Public prompt",
      });

      await db.insert(schema.workspaces).values({
        id: randomUUID(),
        runId: pubRunId,
        projectId: project.id,
        branch: "maister/public-project-branch",
        worktreePath: `/wt/pub-${pubRunId.slice(0, 8)}`,
        parentRepoPath: `/repos/${project.slug}`,
      });

      // 3. Race: emitted while project, then hidden to private BEFORE fanout/drain
      const { runId: raceRunId } = await seedScratchRun(db, {
        projectId: project.id,
        createdByUserId: authorId,
        visibility: "project",
        status: "Crashed",
        dialogStatus: "Crashed",
        name: "Race Scratch",
        initialPrompt: "Race prompt",
      });

      await db.insert(schema.workspaces).values({
        id: randomUUID(),
        runId: raceRunId,
        projectId: project.id,
        branch: "maister/race-hidden-branch",
        worktreePath: `/wt/race-${raceRunId.slice(0, 8)}`,
        parentRepoPath: `/repos/${project.slug}`,
      });

      const privEventId = await emitWebhookEvent({
        db,
        type: "run.crashed",
        projectId: project.id,
        runId: privRunId,
        data: { errorCode: "PRIVATE_DETAIL_99" },
      });
      const pubEventId = await emitWebhookEvent({
        db,
        type: "run.crashed",
        projectId: project.id,
        runId: pubRunId,
        data: { errorCode: "PUBLIC_DETAIL_11" },
      });
      const raceEventId = await emitWebhookEvent({
        db,
        type: "run.crashed",
        projectId: project.id,
        runId: raceRunId,
        data: { errorCode: "RACE_HIDDEN_DETAIL_77" },
      });

      // Flip raceRunId to private BEFORE fanout runs
      await db
        .update(schema.scratchRuns)
        .set({ visibility: "private" })
        .where(eq(schema.scratchRuns.runId, raceRunId));

      await runWebhookDeliveryJob({ db });

      const eventsRes = await db.execute(sql`
        SELECT id, data, payload, fanout_at
        FROM webhook_events
        WHERE id IN (${privEventId}, ${pubEventId}, ${raceEventId})
      `);
      const byId = new Map(
        (
          eventsRes.rows as Array<{
            id: string;
            data: Record<string, unknown>;
            payload: {
              data?: Record<string, unknown>;
              run?: { branch: string | null } | null;
            } | null;
            fanout_at: Date | null;
          }>
        ).map((r) => [r.id, r]),
      );

      const privRow = byId.get(privEventId)!;
      const raceRow = byId.get(raceEventId)!;
      const pubRow = byId.get(pubEventId)!;

      expect(privRow.fanout_at).not.toBeNull();
      expect(privRow.data).toEqual({ contentState: "source_restricted" });
      expect(privRow.payload?.data).toEqual({
        contentState: "source_restricted",
      });
      expect(privRow.payload?.run?.branch).toBeNull();

      expect(raceRow.fanout_at).not.toBeNull();
      expect(raceRow.payload?.data).toEqual({
        contentState: "source_restricted",
      });
      expect(raceRow.payload?.run?.branch).toBeNull();

      expect(pubRow.fanout_at).not.toBeNull();
      expect(pubRow.data).toEqual({ errorCode: "PUBLIC_DETAIL_11" });
      expect(pubRow.payload?.run?.branch).toBe("maister/public-project-branch");

      const deliveriesRes = await db.execute(sql`
        SELECT event_id FROM webhook_deliveries
        WHERE event_id IN (${privEventId}, ${pubEventId}, ${raceEventId})
      `);
      const deliveryEventIds = (
        deliveriesRes.rows as Array<{ event_id: string }>
      ).map((r) => r.event_id);

      expect(deliveryEventIds.filter((id) => id === privEventId)).toHaveLength(
        0,
      );
      expect(deliveryEventIds.filter((id) => id === raceEventId)).toHaveLength(
        0,
      );
      expect(deliveryEventIds.filter((id) => id === pubEventId)).toHaveLength(
        2,
      ); // project + platform subs

      // Only the project-visible scratch reached HTTP stub
      expect(stub.requests).toHaveLength(2);
      const serialized = JSON.stringify(stub.requests);

      expect(serialized).not.toContain("PRIVATE_DETAIL_99");
      expect(serialized).not.toContain("secret-private-branch");
      expect(serialized).not.toContain("RACE_HIDDEN_DETAIL_77");
      expect(serialized).not.toContain("race-hidden-branch");
      expect(serialized).toContain("PUBLIC_DETAIL_11");
    } finally {
      await stub.close();
    }
  });

  it("VIS-09 defense-in-depth: suppresses pre-queued pending delivery if scratch flips project->private before drain", async () => {
    vi.stubEnv("MAISTER_WEBHOOK_ALLOW_HOSTS", "127.0.0.1");
    vi.stubEnv("WH_TEST_SECRET", WH_SECRET);

    const stub = await startStub();

    try {
      const authorId = await seedUser({
        role: "member",
        label: "Drain Author",
      });
      const project = await seedProject("Drain Race Project");

      await addMember(authorId, project.id, "member");

      const subId = randomUUID();

      await db.insert(schema.webhookSubscriptions).values({
        id: subId,
        projectId: project.id,
        ownerUserId: null,
        name: "Project Hook",
        url: stub.url,
        eventTypes: ["*"],
        signingSecretRef: "env:WH_TEST_SECRET",
        enabled: true,
      });

      const { runId } = await seedScratchRun(db, {
        projectId: project.id,
        createdByUserId: authorId,
        visibility: "project",
        status: "Crashed",
        dialogStatus: "Crashed",
        name: "Pre-fanned Scratch",
        initialPrompt: "Pre-fanned prompt",
      });

      const eventId = await emitWebhookEvent({
        db,
        type: "run.crashed",
        projectId: project.id,
        runId,
        data: { errorCode: "PRE_FANNED_DETAIL" },
      });

      // Simulate already-fanned event + pending delivery before hide
      await db.execute(sql`
        UPDATE webhook_events
        SET fanout_at = now(),
            payload = ${JSON.stringify({
              eventId,
              type: "run.crashed",
              occurredAt: new Date().toISOString(),
              project: {
                id: project.id,
                slug: project.slug,
                name: "Drain Race Project",
              },
              run: {
                id: runId,
                taskId: null,
                flowId: null,
                branch: "maister/pre-fanned",
                status: "Crashed",
              },
              data: { errorCode: "PRE_FANNED_DETAIL" },
            })}::jsonb
        WHERE id = ${eventId}
      `);
      const deliveryId = randomUUID();

      await db.insert(schema.webhookDeliveries).values({
        id: deliveryId,
        eventId,
        subscriptionId: subId,
        status: "pending",
        attemptCount: 0,
        nextAttemptAt: new Date(Date.now() - 1000),
        idempotencyKey: `pre-${deliveryId}`,
      });

      // Author hides scratch before drain runs
      await db
        .update(schema.scratchRuns)
        .set({ visibility: "private" })
        .where(eq(schema.scratchRuns.runId, runId));

      await runWebhookDeliveryJob({ db });

      expect(stub.requests).toHaveLength(0);

      const [deliveryRow] = (
        await db.execute(
          sql`SELECT status, last_error_message FROM webhook_deliveries WHERE id = ${deliveryId}`,
        )
      ).rows as Array<{ status: string; last_error_message: string | null }>;

      expect(deliveryRow.status).toBe("dead");
      expect(deliveryRow.last_error_message).toBe("private_scratch_suppressed");
    } finally {
      await stub.close();
    }
  });
});
