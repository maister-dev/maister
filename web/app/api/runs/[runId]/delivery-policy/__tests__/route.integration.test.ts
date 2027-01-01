// ADR-207: `set_task_resolution` freezes once delivery starts (C9, last clause).
import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { claimLifecycleOperation } from "@/lib/workbench-lifecycle/claims";
import * as authz from "@/lib/authz";
import * as fullSchema from "@/lib/db/schema";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: StartedPostgresTestDb["db"];
const sessionRef: { value: unknown } = { value: null };

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => sessionRef.value),
  signIn: vi.fn(),
  signOut: vi.fn(),
  handlers: {},
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

const fx = { projectId: "", memberId: "", viewerId: "" };

async function seedRun(
  opts: {
    withTask?: boolean;
    promotionState?: string;
    prNumber?: number | null;
    trigger?: string;
  } = {},
): Promise<string> {
  const runId = randomUUID();
  let taskId: string | null = null;

  if (opts.withTask !== false) {
    taskId = randomUUID();
    await db.insert(schema.tasks).values({
      id: taskId,
      projectId: fx.projectId,
      number: Math.trunc(Math.random() * 1e9) + 1,
      title: "t",
      prompt: "p",
      status: "InFlight",
    });
  }
  await db.insert(schema.runs).values({
    id: runId,
    projectId: fx.projectId,
    taskId,
    status: "Review",
    flowVersion: "v1.0.0",
    deliveryPolicySnapshot: {
      strategy: "pull_request",
      push: "on_success",
      trigger: opts.trigger ?? "manual",
      targetBranch: "main",
    },
  });
  await db.insert(schema.workspaces).values({
    id: randomUUID(),
    runId,
    projectId: fx.projectId,
    branch: `b-${runId.slice(0, 8)}`,
    worktreePath: `/tmp/${runId}`,
    parentRepoPath: "/tmp/repo",
    promotionMode: "pull_request",
    promotionState: opts.promotionState ?? "none",
    prNumber: opts.prNumber ?? null,
  });

  return runId;
}

async function patch(runId: string, body: unknown, userId = fx.memberId, origin = new URL(process.env.AUTH_URL || "http://localhost").origin) {
  sessionRef.value = { user: { id: userId } };
  const { PATCH } = await import("../route");
  const res = await PATCH(
    new NextRequest(`http://localhost/api/runs/${runId}/delivery-policy`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ runId }) },
  );

  return { status: res.status, body: await res.json() };
}

async function snapshotOf(runId: string) {
  const [row] = await db
    .select({ snapshot: schema.runs.deliveryPolicySnapshot })
    .from(schema.runs)
    .where(eq(schema.runs.id, runId));

  return row.snapshot as Record<string, unknown>;
}

const partial = { action: "set_task_resolution", resolvesTask: false };

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "delivery_policy_test",
  });
  db = testDatabase.db;
  fx.projectId = randomUUID();
  fx.memberId = randomUUID();
  fx.viewerId = randomUUID();
  await db.insert(schema.users).values(
    [fx.memberId, fx.viewerId].map((id) => ({
      id,
      email: `${id.slice(0, 8)}@example.test`,
      role: "member",
      accountStatus: "active",
      passwordHash: "x",
    })),
  );
  await db.insert(schema.projects).values({
    id: fx.projectId,
    slug: "delivery-policy",
    name: "delivery-policy",
    repoPath: "/tmp/delivery-policy",
    maisterYamlPath: "/tmp/delivery-policy/maister.yaml",
    taskKey: "DLP",
  });
  await db.insert(schema.projectMembers).values([
    { projectId: fx.projectId, userId: fx.memberId, role: "member" },
    { projectId: fx.projectId, userId: fx.viewerId, role: "viewer" },
  ]);
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

describe("PATCH /api/runs/{runId}/delivery-policy switch_to_manual", () => {
  const cancel = { action: "switch_to_manual" };

  it("switches an auto-on-ready Review run to manual with promoteRun authority and rejects a stale second switch", async () => {
    const runId = await seedRun({ trigger: "auto_on_ready" });
    const checkAction = vi.spyOn(authz, "requireProjectAction");

    try {
      expect((await patch(runId, cancel, fx.viewerId)).status).toBe(403);
      expect((await snapshotOf(runId)).trigger).toBe("auto_on_ready");
      checkAction.mockClear();
      expect(await patch(runId, cancel)).toMatchObject({
        status: 200,
        body: { deliveryPolicy: { trigger: "manual" } },
      });
      expect(checkAction).toHaveBeenCalledWith(fx.projectId, "promoteRun");
      expect((await snapshotOf(runId)).trigger).toBe("manual");
      expect(await patch(runId, cancel)).toMatchObject({
        status: 409,
        body: { code: "CONFLICT" },
      });
    } finally {
      checkAction.mockRestore();
    }
  });

  it("rejects missing action bodies as CONFIG before writing the run", async () => {
    const runId = await seedRun({ trigger: "auto_on_ready" });
    const runVersion = () => db
      .select({ version: sql<string>`xmin::text` })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));
    const before = await runVersion();

    expect(await patch(runId, {})).toMatchObject({
      status: 422,
      body: { code: "CONFIG" },
    });
    expect(await runVersion()).toEqual(before);
  });
});

describe("PATCH /api/runs/{runId}/delivery-policy set_task_resolution", () => {
  it("rejects cross-origin resolution before changing the snapshot", async () => {
    const id = await seedRun();

    expect(await patch(id, partial, fx.memberId, "https://other.example")).toMatchObject({
      status: 403, body: { details: { reason: "launch_interactive_origin_required" } },
    });
    expect((await snapshotOf(id)).resolvesTask).toBeUndefined();
  });

  it.each(["absent", "non_code_report"])("refuses %s delivery without manufacturing a mutable policy", async (kind) => {
    const id = await seedRun();
    const snapshot = kind === "absent" ? null : {
      ...(await snapshotOf(id)),
      deliveryObligation: kind,
    };

    await db.update(schema.runs).set({ deliveryPolicySnapshot: snapshot }).where(eq(schema.runs.id, id));
    expect(await patch(id, partial)).toMatchObject({
      status: 409, body: { details: { reason: "task_resolution_unavailable" } },
    });
    expect(await snapshotOf(id)).toEqual(snapshot);
  });

  it("refuses non-primary and superseded runs of the same task", async () => {
    const id = await seedRun();
    const [original] = await db.select().from(fullSchema.runs).where(eq(fullSchema.runs.id, id));
    const helper = randomUUID();
    const successor = randomUUID();

    await db.insert(schema.runs).values([
      { ...original, id: helper, runKind: "agent" },
      { ...original, id: successor, startedAt: new Date(original.startedAt.getTime() + 1_000) },
    ]);
    expect(await patch(helper, partial)).toMatchObject({
      status: 409, body: { details: { reason: "auxiliary_run_cannot_resolve_task" } },
    });
    expect(await patch(id, partial)).toMatchObject({
      status: 409, body: { details: { reason: "superseded_attempt_cannot_resolve_task" } },
    });
    expect((await snapshotOf(id)).resolvesTask).toBeUndefined();
    expect((await snapshotOf(helper)).resolvesTask).toBeUndefined();
  });

  it("freezes resolution while the provider is opening a Workbench PR", async () => {
    const runId = await seedRun();
    const [workspace] = await db.select().from(fullSchema.workspaces)
      .where(eq(fullSchema.workspaces.runId, runId));

    await claimLifecycleOperation({
      database: db,
      operation: "prOpen",
      workspaceId: workspace.id,
      runId,
      expectedRunStatus: "Review",
      actorUserId: fx.memberId,
    });

    expect(await patch(runId, partial)).toMatchObject({
      status: 409,
      body: { details: { reason: "delivery_already_started" } },
    });
    expect((await snapshotOf(runId)).resolvesTask).toBeUndefined();
  });

  it("records partial work before delivery starts", async () => {
    const runId = await seedRun();

    expect(await patch(runId, partial)).toMatchObject({
      status: 200,
      body: { deliveryPolicy: { resolvesTask: false } },
    });
    expect((await snapshotOf(runId)).resolvesTask).toBe(false);
  });

  it.each([
    ["a PR is recorded", { prNumber: 7 }],
    ["promotion is claiming", { promotionState: "claiming" }],
    ["promotion is done", { promotionState: "done" }],
  ])("refuses delivery_already_started when %s", async (_name, opts) => {
    const runId = await seedRun(opts);

    expect(await patch(runId, partial)).toMatchObject({
      status: 409,
      body: { details: { reason: "delivery_already_started" } },
    });
    expect((await snapshotOf(runId)).resolvesTask).toBeUndefined();
  });

  it("refuses a task-less run and a viewer", async () => {
    expect(
      await patch(await seedRun({ withTask: false }), partial),
    ).toMatchObject({
      status: 409,
      body: { details: { reason: "run_has_no_task" } },
    });
    expect((await patch(await seedRun(), partial, fx.viewerId)).status).toBe(
      403,
    );
  });

  it("switch_to_manual keeps a recorded resolvesTask", async () => {
    const runId = await seedRun({ trigger: "auto_on_ready" });

    await patch(runId, partial);
    await patch(runId, { action: "switch_to_manual" });

    expect(await snapshotOf(runId)).toMatchObject({
      trigger: "manual",
      resolvesTask: false,
    });
  });

  it("IT-DAD-07: resolves layered delivery defaults vs mandatory project restrictions, persists sparse link overrides, preserves explicit target origin before base fallback, and rejects inconsistent manual/auto-push combinations", async () => {
    const { resolveLayeredDeliveryPolicy } =
      await import("@/lib/runs/delivery-policy");
    const { updateAgentLink } = await import("@/lib/agents/project-links");
    const { readBindingImpact } = await import("@/lib/agents/binding-review");
    const { taskAgentAttachmentDigest } =
      await import("@/lib/tasks/agent-attachment-digest");
    const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");

    const pkgRoot = await mkdtemp(path.join(os.tmpdir(), "maister-dad07-"));

    try {
      await mkdir(path.join(pkgRoot, "maister-agents"), { recursive: true });
      await writeFile(
        path.join(pkgRoot, "maister-agents", "dev.md"),
        `---
name: Dev
description: Delivery test dev
workspace: worktree
mode: session
triggers:
  - manual
risk_tier: standard
---
Ship cleanly.
`,
        "utf8",
      );

      const pkgName = `dad07-${randomUUID().slice(0, 6)}`;
      const installId = randomUUID();
      const agentId = `${pkgName}:dev`;
      const linkId = randomUUID();

      await db.insert(schema.packageInstalls).values({
        id: installId,
        sourceUrl: `github.com/acme/${pkgName}`,
        name: pkgName,
        versionLabel: "v1.0.0",
        resolvedRevision: "1".repeat(40),
        manifest: {},
        manifestDigest: "1".repeat(64),
        installedPath: pkgRoot,
        packageStatus: "Installed",
        trustStatus: "trusted",
      });
      await db.insert(schema.projectPackageAttachments).values({
        id: randomUUID(),
        projectId: fx.projectId,
        packageInstallId: installId,
        packageName: pkgName,
      });
      await db.insert(schema.agents).values({
        id: agentId,
        packageName: pkgName,
        versionLabel: "v1.0.0",
        origin: "git",
        name: "Dev",
        description: "Delivery test dev",
        workspace: "worktree",
        mode: "session",
        triggers: ["manual"],
        riskTier: "standard",
        sourcePath: path.join(pkgRoot, "maister-agents", "dev.md"),
        enabled: true,
      });
      await db.insert(fullSchema.agentProjectLinks).values({
        id: linkId,
        agentId,
        projectId: fx.projectId,
        enabled: true,
      });

      // Set project default + mandatory restrictions separately on projects row.
      await db
        .update(schema.projects)
        .set({
          deliveryPolicyDefault: {
            strategy: "pull_request",
            push: "on_success",
            trigger: "manual",
            targetBranch: "release/v1",
          },
          deliveryPolicyRestrictions: {
            allowedStrategies: ["pull_request", "publish_branch"],
            allowAutoPush: true,
            allowAutoTrigger: true,
            allowedTargetBranches: ["main", "release/v1"],
            requirePullRequestForProtectedTargets: true,
          },
        })
        .where(eq(schema.projects.id, fx.projectId));

      const [baseLink] = await db
        .select()
        .from(fullSchema.agentProjectLinks)
        .where(eq(fullSchema.agentProjectLinks.id, linkId));
      const baseDigest = taskAgentAttachmentDigest(baseLink, {
        additionalMcpRefs: [],
      });

      // 1. Explicit target origin preserved BEFORE preparation-base fallback!
      const inheritedTarget = resolveLayeredDeliveryPolicy({
        projectDefault: {
          strategy: "pull_request",
          push: "on_success",
          trigger: "manual",
          targetBranch: "release/v1",
        },
        projectMainBranch: "main",
        baseFallbackBranch: "feature/prep-base",
        isDirectAgent: true,
      });

      expect(inheritedTarget.policy.targetBranch).toBe("release/v1");
      expect(inheritedTarget.origins.targetBranch).toBe("project_default");

      const baseDerivedTarget = resolveLayeredDeliveryPolicy({
        projectDefault: {
          strategy: "pull_request",
          push: "on_success",
          trigger: "manual",
          targetBranch: null,
        },
        projectMainBranch: "main",
        baseFallbackBranch: "feature/prep-base",
        isDirectAgent: true,
      });

      expect(baseDerivedTarget.policy.targetBranch).toBe("feature/prep-base");
      expect(baseDerivedTarget.origins.targetBranch).toBe("base_derived");

      // 2. Reject inconsistent publish_branch + manual/never combinations.
      expect(() =>
        resolveLayeredDeliveryPolicy({
          projectMainBranch: "main",
          linkOverride: {
            strategy: "publish_branch",
            trigger: "manual",
          },
          isDirectAgent: true,
        }),
      ).toThrow(/publish_branch requires/i);

      // A confirmed addressed continuation has no automatic push, even for branch-only delivery.
      const continued = resolveLayeredDeliveryPolicy({
        projectMainBranch: "main",
        projectRestrictions: { allowAutoPush: false },
        launchOverride: { strategy: "publish_branch", push: "on_success", trigger: "manual" },
        isBranchContinuation: true,
        isAddressedWorkspace: true,
        isDirectAgent: true,
      });

      expect(continued.policy.trigger).toBe("manual");

      // 3. Reject direct-agent auto-merge even without project restrictions.
      expect(() =>
        resolveLayeredDeliveryPolicy({
          projectMainBranch: "main",
          linkOverride: {
            strategy: "merge",
            trigger: "auto_on_ready",
          },
          isDirectAgent: true,
        }),
      ).toThrow(/does not allow automatic merge/i);

      // 4. Reject disallowed link override against mandatory project restrictions on save.
      const impact1 = await readBindingImpact(db, {
        projectId: fx.projectId,
        agentId,
      });

      await expect(
        updateAgentLink(
          {
            projectId: fx.projectId,
            agentId,
            review: impact1.guard,
            patch: {
              deliveryPolicyOverride: {
                strategy: "merge",
                targetBranch: "main",
              },
            },
          },
          db,
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "delivery_policy_restricted" },
      });

      // 5. Save valid sparse link override (publish_branch -> target main) and verify digest changes.
      const impact2 = await readBindingImpact(db, {
        projectId: fx.projectId,
        agentId,
      });

      await updateAgentLink(
        {
          projectId: fx.projectId,
          agentId,
          review: impact2.guard,
          patch: {
            deliveryPolicyOverride: {
              strategy: "publish_branch",
              push: "on_success",
              trigger: "auto_on_ready",
              targetBranch: "main",
            },
          },
        },
        db,
      );

      const [overriddenLink] = await db
        .select()
        .from(fullSchema.agentProjectLinks)
        .where(eq(fullSchema.agentProjectLinks.id, linkId));

      expect(overriddenLink.deliveryPolicyOverride).toEqual({
        strategy: "publish_branch",
        push: "on_success",
        trigger: "auto_on_ready",
        targetBranch: "main",
      });
      expect(
        taskAgentAttachmentDigest(overriddenLink, {
          additionalMcpRefs: [],
        }),
      ).not.toBe(baseDigest);

      // Cancel the captured policy through the session route. A subsequent
      // Review cannot promote under a now-disallowed target.
      const runId = await seedRun();

      await db.update(schema.runs)
        .set({ deliveryPolicySnapshot: overriddenLink.deliveryPolicyOverride })
        .where(eq(schema.runs.id, runId));
      expect(await patch(runId, { action: "switch_to_manual" })).toMatchObject({
        status: 200,
        body: { deliveryPolicy: { ...overriddenLink.deliveryPolicyOverride, trigger: "manual" } },
      });
      await db.update(schema.projects)
        .set({ deliveryPolicyRestrictions: { allowedTargetBranches: ["release/v1"] } })
        .where(eq(schema.projects.id, fx.projectId));
      const { POST } = await import("../../promote/route");
      const response = await POST(
        new NextRequest(`http://localhost/api/runs/${runId}/promote`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: new URL(process.env.AUTH_URL || "http://localhost").origin,
          },
          body: JSON.stringify({ deliveryPolicyOverride: await snapshotOf(runId) }),
        }),
        { params: Promise.resolve({ runId }) },
      );

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        details: { reason: "delivery_policy_restricted" },
      });
      const [workspace] = await db.select().from(fullSchema.workspaces)
        .where(eq(fullSchema.workspaces.runId, runId));

      expect(workspace.promotionAttemptId).toBeNull();

      // Restrictive project change later blocks the previously saved override.
      expect(() =>
        resolveLayeredDeliveryPolicy({
          projectMainBranch: "main",
          projectRestrictions: { allowAutoPush: false },
          linkOverride: overriddenLink.deliveryPolicyOverride,
          isDirectAgent: true,
        }),
      ).toThrow(/disallowed by project delivery restrictions/i);

      // 6. Clearing override to null restores inherited defaults and exact baseline digest.
      const impact3 = await readBindingImpact(db, {
        projectId: fx.projectId,
        agentId,
      });

      await updateAgentLink(
        {
          projectId: fx.projectId,
          agentId,
          review: impact3.guard,
          patch: {
            deliveryPolicyOverride: null,
          },
        },
        db,
      );

      const [restoredLink] = await db
        .select()
        .from(fullSchema.agentProjectLinks)
        .where(eq(fullSchema.agentProjectLinks.id, linkId));

      expect(restoredLink.deliveryPolicyOverride).toBeNull();
      expect(
        taskAgentAttachmentDigest(restoredLink, {
          additionalMcpRefs: [],
        }),
      ).toBe(baseDigest);
    } finally {
      await rm(pkgRoot, { recursive: true, force: true });
    }
  });

  it("enforces same-origin CSRF check before DB lookup (403 even for unknown run)", async () => {
    sessionRef.value = { user: { id: fx.memberId } };
    const { PATCH } = await import("../route");

    for (const badOrigin of [null, "https://evil.example"]) {
      const res = await PATCH(
        new NextRequest("http://localhost/api/runs/missing-run/delivery-policy", {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            ...(badOrigin === null ? {} : { origin: badOrigin }),
          },
          body: JSON.stringify(partial),
        }),
        { params: Promise.resolve({ runId: randomUUID() }) },
      );

      expect(res.status).toBe(403);
    }
  });
});
