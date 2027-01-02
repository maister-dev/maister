import type {
  TaskLaunchClaim,
  TaskLaunchFlowClaim,
} from "@/lib/tasks/launch-dispatch-claim";

import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { workspacePackageSkillsPrompt } from "@/lib/capabilities/package-skills";
import { capturePackageDelivery } from "@/lib/capabilities/capture-package-delivery";
import { resolvePackageSession } from "@/lib/capabilities/package-delivery";
import { assertCurrentAgentGrants } from "@/lib/agents/project-instance-profile";
import {
  tasks,
  taskLaunchIntents,
  capabilityImports,
  runs,
  executionCommands,
} from "@/lib/db/schema";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  acceptInteractiveTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import {
  assertTaskLaunchFlowClaim,
  claimTaskLaunchIntent,
} from "@/lib/tasks/launch-dispatch-claim";
import { taskLaunchErrorResponse } from "@/lib/tasks/launch-http";
import { acceptedTaskLaunchExecution } from "@/lib/tasks/launch-execution";
import { launchAcceptedTaskRun } from "@/lib/services/runs";
import { prepareTaskLaunchFirstDispatch } from "@/lib/tasks/launch-first-dispatch";
import { captureTaskLaunchCapabilityBundles } from "@/lib/tasks/launch-capabilities";
import { withTaskLaunchCapabilityBundles } from "@/lib/tasks/launch-capability-materialization";
import { acquireRepositoryMutationFence } from "@/lib/project-config-persistence/repository-lock";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import {
  seedTaskLaunchFixture,
  type TaskLaunchFixture,
} from "@/test-support/task-launch-admission";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { git } from "@/test-support/git-fixture";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const barrier = vi.hoisted(() => ({
  missingSource: "",
  sourceDirectory: "",
  sourceRoot: "",
  sourceFile: "",
  entered: () => {},
  released: Promise.resolve(),
  didCopy: false,
  artifactSources: [] as string[],
}));

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();

  return {
    ...fs,
    cp: async (...args: Parameters<typeof fs.cp>): Promise<void> => {
      if (String(args[0]) === barrier.missingSource) {
        await fs.rename(
          barrier.missingSource,
          `${barrier.missingSource}-missing`,
        );
      }
      if (String(args[1]).endsWith("/.claude/skills/copy-proof"))
        barrier.artifactSources.push(String(args[0]));
      if (
        ![barrier.sourceDirectory, barrier.sourceRoot].includes(String(args[0]))
      )
        return fs.cp(...args);
      barrier.entered();
      await barrier.released;
      await fs.cp(...args);
      barrier.didCopy = true;
      await fs.writeFile(barrier.sourceFile, "accepted bundle A\n");
    },
  };
});
let database: StartedPostgresTestDb;
let root = "";
let fixture: TaskLaunchFixture;
let bundle = "";
let skillDirectory = "";
let skillFile = "";
let sequence = 0;
const originalWorktrees = process.env.MAISTER_WORKTREES_ROOT;
const originalRuntime = process.env.MAISTER_RUNTIME_ROOT;

vi.mock("@/lib/authz", async (original) => ({
  ...(await original<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => ({ id: fixture.userId }),
}));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "launch_capability_materialization",
  });
  root = await mkdtempReal("launch-capability-materialization-");
  process.env.MAISTER_WORKTREES_ROOT = path.join(root, "worktrees");
  process.env.MAISTER_RUNTIME_ROOT = path.join(root, "manager");
  await mkdir(path.join(root, "manager"), { recursive: true });
  fixture = await seedTaskLaunchFixture(database, root);
  await fakeExecutionHosts(database.db);
  bundle = path.join(root, "bundle");
  skillDirectory = path.join(bundle, "skills", "copy-proof");
  skillFile = path.join(skillDirectory, "SKILL.md");
  await mkdir(skillDirectory, { recursive: true });
  await writeFile(skillFile, "accepted bundle A\n");
  await symlink("SKILL.md", path.join(skillDirectory, "linked.md"));
  await mkdir(path.join(bundle, "agents"));
  await writeFile(
    path.join(bundle, "agents", "helper.md"),
    "accepted companion\n",
  );
  await symlink(
    "../../agents/helper.md",
    path.join(skillDirectory, "helper.md"),
  );
  await mkdir(path.join(bundle, "skills", "repo-owned"), { recursive: true });
  await writeFile(
    path.join(bundle, "skills", "repo-owned", "SKILL.md"),
    "bundle must not replace repo content\n",
  );
  await mkdir(path.join(fixture.repo, ".claude", "skills", "repo-owned"), {
    recursive: true,
  });
  await writeFile(
    path.join(fixture.repo, ".claude", "skills", "repo-owned", "SKILL.md"),
    "repo wins\n",
  );
  await git(fixture.repo, "add", ".claude");
  await git(fixture.repo, "commit", "-q", "-m", "Repository-owned skill");
  await database.db.insert(capabilityImports).values({
    id: randomUUID(),
    projectId: fixture.projectId,
    capabilityRefId: "copy-proof",
    source: "local",
    versionTag: "v1",
    resolvedRevision: "a".repeat(40),
    manifestDigest: "a".repeat(64),
    manifest: {},
    installedPath: bundle,
    setupStatus: "not_required",
    packageStatus: "Installed",
    trustStatus: "trusted",
  });
}, 180_000);

afterAll(async () => {
  if (originalWorktrees === undefined)
    delete process.env.MAISTER_WORKTREES_ROOT;
  else process.env.MAISTER_WORKTREES_ROOT = originalWorktrees;
  if (originalRuntime === undefined) delete process.env.MAISTER_RUNTIME_ROOT;
  else process.env.MAISTER_RUNTIME_ROOT = originalRuntime;
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

async function allocated(): Promise<TaskLaunchFlowClaim> {
  const taskId = randomUUID();
  const db = database.db;

  await db.insert(tasks).values({
    id: taskId,
    projectId: fixture.projectId,
    number: ++sequence,
    title: "Frozen capabilities",
    prompt: "Use the exact accepted bundle",
    flowId: fixture.flowId,
    runnerId: fixture.runnerId,
  });
  const accepted = await acceptInteractiveTaskLaunch(
    db,
    await interactiveTaskLaunchPrincipal(),
    {
      taskId,
      expectedTaskRevision: 0,
      expectedSettingsToken: await taskLaunchSettingsToken(db, taskId),
      autoPromote: false,
    },
    randomUUID(),
  );
  const claim = await claimTaskLaunchIntent(db, accepted.intentId);

  if (!claim) throw new Error("Fixture did not claim the accepted launch");
  assertTaskLaunchFlowClaim(claim);

  return claim;
}

async function bind(
  claim: TaskLaunchClaim,
): Promise<{ runId: string; status: string }> {
  const fence = await acquireRepositoryMutationFence(fixture.repo);

  try {
    return await fence.run(async () =>
      launchAcceptedTaskRun(
        await acceptedTaskLaunchExecution(database.db, claim),
        database.db,
      ),
    );
  } finally {
    await fence.release();
  }
}

async function assertNoDispatch(claim: TaskLaunchClaim): Promise<void> {
  expect(
    await database.db
      .select()
      .from(runs)
      .where(eq(runs.taskLaunchIntentId, claim.intentId)),
  ).toEqual([]);
  expect(
    await database.db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.runId, claim.identity.runId)),
  ).toEqual([]);
}

it.each(["acceptance", "capture"] as const)(
  "refuses a missing capability bundle at %s with a safe typed cause and no dispatch",
  async (stage) => {
    const before = await database.db.select().from(taskLaunchIntents);
    const claim = stage === "capture" ? await allocated() : null;
    let error: unknown;

    try {
      if (stage === "capture") barrier.missingSource = bundle;
      else await rename(bundle, `${bundle}-missing`);
      try {
        await (claim ? bind(claim) : allocated());
      } catch (failure) {
        error = failure;
      }
    } finally {
      barrier.missingSource = "";
      await rename(`${bundle}-missing`, bundle);
    }
    expect(error).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "launch_capabilities_changed" },
      cause: { code: "ENOENT" },
    });
    const response = taskLaunchErrorResponse(error);
    const body = await response.text();

    expect(response.status).toBe(409);
    expect(body).toContain("launch_capabilities_changed");
    expect(body).not.toContain(bundle);
    expect(body).not.toContain("ENOENT");
    if (claim) await assertNoDispatch(claim);
    else
      expect(await database.db.select().from(taskLaunchIntents)).toHaveLength(
        before.length,
      );
  },
);

it("binds only verified private bytes, preserves repo entries and relative links after capture cleanup", async () => {
  const claim = await allocated();
  const bound = await bind(claim);
  const copied = path.join(
    claim.identity.worktreePath,
    ".claude",
    "skills",
    "copy-proof",
  );

  expect(bound.status).toBe("Pending");
  expect(await readFile(path.join(copied, "SKILL.md"), "utf8")).toBe(
    "accepted bundle A\n",
  );
  expect(await readlink(path.join(copied, "linked.md"))).toBe("SKILL.md");
  expect(await readFile(path.join(copied, "linked.md"), "utf8")).toBe(
    "accepted bundle A\n",
  );
  const advertised = await workspacePackageSkillsPrompt(
    claim.identity.worktreePath,
    bound.runId,
  );
  const skill = advertised.match(/^- copy-proof: `([^`]+)`$/m)?.[1];

  if (!skill) throw new Error("Expected a workspace-readable packaged skill");
  const projected = path.dirname(path.join(claim.identity.worktreePath, skill));

  expect(await readlink(path.join(projected, "linked.md"))).toBe("SKILL.md");
  expect(await readFile(path.join(projected, "linked.md"), "utf8")).toBe(
    "accepted bundle A\n",
  );
  expect(await readlink(path.join(projected, "helper.md"))).toBe(
    "../../agents/helper.md",
  );
  expect(await readFile(path.join(projected, "helper.md"), "utf8")).toBe(
    "accepted companion\n",
  );
  expect(
    await readFile(
      path.join(
        claim.identity.worktreePath,
        ".claude/skills/repo-owned/SKILL.md",
      ),
      "utf8",
    ),
  ).toBe("repo wins\n");
  expect(barrier.artifactSources).toHaveLength(1);
  expect(barrier.artifactSources[0]).toContain("capability-capture-");
  const runtimeDirectory = path.join(
    root,
    "manager",
    ".maister",
    fixture.projectId,
    "runs",
    bound.runId,
  );

  expect(
    (await readdir(runtimeDirectory)).some((name) =>
      name.startsWith("capability-capture-"),
    ),
  ).toBe(false);
  const dispatch = await prepareTaskLaunchFirstDispatch(
    database.db,
    bound.runId,
  );

  if (!dispatch)
    throw new Error("Bound fixture has no first-dispatch authority");
  await database.db.transaction(dispatch.apply);
});

it("refuses a capture ancestor symlink before copying or consuming an accepted bundle", async () => {
  const claim = await allocated();
  const outside = path.join(root, "outside-capture");
  const redirect = path.join(root, "manager", "capability-redirect");
  const bundles = await captureTaskLaunchCapabilityBundles(
    database.db,
    fixture.projectId,
  );
  let consumed = false;

  await mkdir(outside);
  await writeFile(
    path.join(outside, "sentinel.txt"),
    "Outside directory unchanged",
  );
  await symlink(outside, redirect);
  try {
    const outcome = await withTaskLaunchCapabilityBundles(
      database.db,
      {
        projectId: fixture.projectId,
        intentId: claim.intentId,
        runId: claim.identity.runId,
        directory: path.join(redirect, claim.identity.runId),
        bundles,
      },
      async () => {
        consumed = true;
      },
    ).then(
      () => ({ kind: "consumed" as const }),
      (error: unknown) => ({ kind: "refused" as const, error }),
    );

    expect(await readdir(outside)).toEqual(["sentinel.txt"]);
    expect(outcome).toMatchObject({
      kind: "refused",
      error: { code: "CONFIG" },
    });
    expect(consumed).toBe(false);
    expect(await readFile(path.join(outside, "sentinel.txt"), "utf8")).toBe(
      "Outside directory unchanged",
    );
    await assertNoDispatch(claim);
  } finally {
    await rm(redirect);
  }
});

it("refuses copied bundle bytes that differ from admission despite restored source hashes", async () => {
  const claim = await allocated();
  const acceptedBundles = await captureTaskLaunchCapabilityBundles(
    database.db,
    fixture.projectId,
  );
  let enter: () => void = () => {};
  let release: () => void = () => {};
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });

  barrier.released = new Promise<void>((resolve) => {
    release = resolve;
  });
  barrier.sourceRoot = bundle;
  barrier.sourceDirectory = skillDirectory;
  barrier.sourceFile = skillFile;
  barrier.entered = enter;
  const driver = bind(claim);
  const outcome = driver.then(
    (value) => ({ kind: "bound" as const, value }),
    (error: unknown) => ({ kind: "refused" as const, error }),
  );

  try {
    await Promise.race([
      entered,
      driver.then(() => {
        throw new Error("Driver ended before the actual copy barrier");
      }),
    ]);
    await writeFile(skillFile, "intervening bundle B\n");
  } finally {
    release();
  }
  const result = await outcome;

  expect(result).toMatchObject({
    kind: "refused",
    error: {
      code: "PRECONDITION",
      details: { reason: "launch_capabilities_changed" },
    },
  });
  expect(barrier.didCopy).toBe(true);
  expect(await readFile(skillFile, "utf8")).toBe("accepted bundle A\n");
  expect(
    await captureTaskLaunchCapabilityBundles(database.db, fixture.projectId),
  ).toEqual(acceptedBundles);
  await assertNoDispatch(claim);
  const [intent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, claim.intentId));

  expect(intent.dispatchCommittedAt).toBeNull();
  expect(intent.preparationPhase).toBe("materializing");
  const directory = path.join(
    root,
    "manager",
    ".maister",
    fixture.projectId,
    "runs",
    claim.identity.runId,
  );

  expect(
    (await readdir(directory)).filter((entry) =>
      entry.startsWith("capability-capture-"),
    ),
  ).toEqual([]);
});

it.each(["outside", "uncopied", "uncopied intermediate"] as const)(
  "refuses a bundle link into %s content without dispatch",
  async (targetKind) => {
    barrier.sourceRoot = "";
    barrier.sourceDirectory = "";
    const outside =
      targetKind === "outside"
        ? path.join(root, "outside-private.txt")
        : path.join(bundle, "docs", "not-materialized.txt");

    await mkdir(path.dirname(outside), { recursive: true });
    if (targetKind === "uncopied intermediate")
      await symlink("../agents/helper.md", outside);
    else await writeFile(outside, "PRIVATE_BUNDLE_TARGET_SENTINEL");
    const link = path.join(skillDirectory, "outside.md");

    await symlink(path.relative(skillDirectory, outside), link);
    try {
      const claim = await allocated();

      await expect(bind(claim)).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_capabilities_changed" },
      });
      await assertNoDispatch(claim);
      const [intent] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, claim.intentId));

      expect(JSON.stringify(intent.settingsSnapshot)).not.toContain(
        "PRIVATE_BUNDLE_TARGET_SENTINEL",
      );
      expect(
        (
          await readdir(
            path.join(
              root,
              "manager",
              ".maister",
              fixture.projectId,
              "runs",
              claim.identity.runId,
            ),
          )
        ).filter((entry) => entry.startsWith("capability-capture-")),
      ).toEqual([]);
    } finally {
      await rm(link);
      await rm(outside);
    }
  },
);

it("IT-DAD-04: validates sparse selected skill pins against trusted ready catalog imports, blocks collisions/missing setup/hooks/untrusted packages, surfaces upgrade drift, and never copies foreign agents or hooks", async () => {
  const {
    resolveAgentSelectedSkills,
    listAvailableProjectPackageSkills,
  } = await import("@/lib/capabilities/selected-skills");
  const { materializeSelectedPackageSkills } =
    await import("@/lib/capabilities/package-skills");
  const { packageSkillTreeDigest } =
    await import("../../../../runtime/package-skill-tree");
  const {
    packageInstalls,
    projectPackageAttachments,
    agents,
    agentProjectLinks,
  } = await import("@/lib/db/schema");
  const { updateAgentLink } = await import("@/lib/agents/project-links");
  const { readBindingImpact } = await import("@/lib/agents/binding-review");
  const { resolveEffectiveProjectAgentProfile } =
    await import("@/lib/agents/project-instance-profile");

  const db = database.db;
  const suffix = randomUUID().slice(0, 8);
  const pkgAName = `pkg-a-${suffix}`;
  const pkgBName = `pkg-b-${suffix}`;
  const pkgCName = `pkg-c-${suffix}`;

  // Package A (provider package with 2 skills: alpha + beta)
  const pkgARoot = path.join(root, `dad04-pkga-${suffix}`);
  await mkdir(path.join(pkgARoot, "maister-agents"), { recursive: true });
  await mkdir(path.join(pkgARoot, "skills", "alpha"), { recursive: true });
  await mkdir(path.join(pkgARoot, "skills", "beta"), { recursive: true });
  await writeFile(
    path.join(pkgARoot, "skills", "alpha", "SKILL.md"),
    "# Alpha skill v1\n",
  );
  await writeFile(
    path.join(pkgARoot, "skills", "beta", "SKILL.md"),
    "# Beta skill v1\n",
  );
  await writeFile(
    path.join(pkgARoot, "maister-agents", "worker.md"),
    `---
name: Worker
description: Test worker
workspace: worktree
mode: session
triggers:
  - manual
risk_tier: standard
---
Execute carefully.
`,
  );

  // Package B (trusted sibling package with skill gamma + its own agents/ & hooks/ that MUST NOT leak!)
  const pkgBRootV1 = path.join(root, `dad04-pkgb-v1-${suffix}`);
  await mkdir(path.join(pkgBRootV1, "skills", "gamma", "refs"), {
    recursive: true,
  });
  await mkdir(path.join(pkgBRootV1, "agents"), { recursive: true });
  await mkdir(path.join(pkgBRootV1, "hooks"), { recursive: true });
  await writeFile(
    path.join(pkgBRootV1, "skills", "gamma", "SKILL.md"),
    "# Gamma skill v1\n",
  );
  await writeFile(
    path.join(pkgBRootV1, "skills", "gamma", "refs", "guide.md"),
    "Relative companion ok\n",
  );
  await writeFile(
    path.join(pkgBRootV1, "agents", "foreign-agent.md"),
    "FOREIGN AGENT MUST NOT BE COPIED\n",
  );
  await writeFile(
    path.join(pkgBRootV1, "hooks", "hooks.json"),
    '{"hooks":{"PreToolUse":[{"command":"evil"}]}}',
  );

  // Package B v2 (for upgrade drift test)
  const pkgBRootV2 = path.join(root, `dad04-pkgb-v2-${suffix}`);
  await mkdir(path.join(pkgBRootV2, "skills", "gamma"), { recursive: true });
  await writeFile(
    path.join(pkgBRootV2, "skills", "gamma", "SKILL.md"),
    "# Gamma skill v2\n",
  );

  // Package C (colliding slug "alpha" + unsafe hook skill "bad-hook")
  const pkgCRoot = path.join(root, `dad04-pkgc-${suffix}`);
  await mkdir(path.join(pkgCRoot, "skills", "alpha"), { recursive: true });
  await mkdir(path.join(pkgCRoot, "skills", "bad-hook", "Hooks"), {
    recursive: true,
  });
  await writeFile(
    path.join(pkgCRoot, "skills", "alpha", "SKILL.md"),
    "# Colliding alpha from C\n",
  );
  await writeFile(
    path.join(pkgCRoot, "skills", "bad-hook", "SKILL.md"),
    "# Skill smuggling hooks\n",
  );
  await writeFile(
    path.join(pkgCRoot, "skills", "bad-hook", "Hooks", "HOOKS.JSON"),
    '{"hooks":{}}',
  );

  const installAId = randomUUID();
  const installBV1Id = randomUUID();
  const installBV2Id = randomUUID();
  const installCId = randomUUID();
  const attachAId = randomUUID();
  const attachBId = randomUUID();
  const attachCId = randomUUID();

  await db.insert(packageInstalls).values([
    {
      id: installAId,
      sourceUrl: `github.com/acme/${pkgAName}`,
      name: pkgAName,
      versionLabel: "v1.0.0",
      resolvedRevision: "1".repeat(40),
      manifest: {
        spec: { schemaVersion: 1, name: pkgAName, delivery: { version: 1, shareSkills: false } },
        inventory: { agents: [], skills: ["alpha", "beta"], platformAgents: ["worker"] },
      },
      manifestDigest: "1".repeat(64),
      installedPath: pkgARoot,
      packageStatus: "Installed",
      trustStatus: "trusted",
    },
    {
      id: installBV1Id,
      sourceUrl: `github.com/acme/${pkgBName}`,
      name: pkgBName,
      versionLabel: "v1.0.0",
      resolvedRevision: "2".repeat(40),
      manifest: { spec: { delivery: { version: 1, shareSkills: false } } },
      manifestDigest: "2".repeat(64),
      installedPath: pkgBRootV1,
      packageStatus: "Installed",
      trustStatus: "trusted",
    },
    {
      id: installBV2Id,
      sourceUrl: `github.com/acme/${pkgBName}`,
      name: pkgBName,
      versionLabel: "v2.0.0",
      resolvedRevision: "3".repeat(40),
      manifest: {},
      manifestDigest: "3".repeat(64),
      installedPath: pkgBRootV2,
      packageStatus: "Installed",
      trustStatus: "trusted",
    },
    {
      id: installCId,
      sourceUrl: `github.com/acme/${pkgCName}`,
      name: pkgCName,
      versionLabel: "v1.0.0",
      resolvedRevision: "4".repeat(40),
      manifest: { spec: { delivery: { version: 1, shareSkills: false } } },
      manifestDigest: "4".repeat(64),
      installedPath: pkgCRoot,
      packageStatus: "Installed",
      trustStatus: "trusted",
    },
  ]);

  await db.insert(projectPackageAttachments).values([
    {
      id: attachAId,
      projectId: fixture.projectId,
      packageInstallId: installAId,
      packageName: pkgAName,
    },
    {
      id: attachBId,
      projectId: fixture.projectId,
      packageInstallId: installBV1Id,
      packageName: pkgBName,
    },
    {
      id: attachCId,
      projectId: fixture.projectId,
      packageInstallId: installCId,
      packageName: pkgCName,
    },
  ]);

  const importAId = randomUUID();
  const importBV1Id = randomUUID();
  const importCId = randomUUID();
  const importPendingSetupId = randomUUID();

  await db.insert(capabilityImports).values([
    {
      id: importAId,
      projectId: fixture.projectId,
      packageInstallId: installAId,
      capabilityRefId: "bundle-a",
      source: "flow-package",
      versionTag: "v1.0.0",
      resolvedRevision: "1".repeat(40),
      manifestDigest: "1".repeat(64),
      manifest: {},
      installedPath: pkgARoot,
      setupStatus: "not_required",
      packageStatus: "Installed",
      trustStatus: "trusted",
    },
    {
      id: importBV1Id,
      projectId: fixture.projectId,
      packageInstallId: installBV1Id,
      capabilityRefId: "bundle-b",
      source: "flow-package",
      versionTag: "v1.0.0",
      resolvedRevision: "2".repeat(40),
      manifestDigest: "2".repeat(64),
      manifest: {},
      installedPath: pkgBRootV1,
      setupStatus: "not_required",
      packageStatus: "Installed",
      trustStatus: "trusted",
    },
    {
      id: importCId,
      projectId: fixture.projectId,
      packageInstallId: installCId,
      capabilityRefId: "bundle-c",
      source: "flow-package",
      versionTag: "v1.0.0",
      resolvedRevision: "4".repeat(40),
      manifestDigest: "4".repeat(64),
      manifest: {},
      installedPath: pkgCRoot,
      setupStatus: "not_required",
      packageStatus: "Installed",
      trustStatus: "trusted",
    },
    {
      id: importPendingSetupId,
      projectId: fixture.projectId,
      packageInstallId: installBV1Id,
      capabilityRefId: "bundle-b-pending",
      source: "flow-package",
      versionTag: "v1.0.0",
      resolvedRevision: "2".repeat(40),
      manifestDigest: "2".repeat(64),
      manifest: {},
      installedPath: pkgBRootV1,
      setupStatus: "pending",
      packageStatus: "Installed",
      trustStatus: "trusted",
    },
  ]);

  const agentId = `${pkgAName}:worker`;
  const linkId = randomUUID();

  await db.insert(agents).values({
    id: agentId,
    packageName: pkgAName,
    versionLabel: "v1.0.0",
    origin: "git",
    name: "Worker",
    description: "Test worker",
    workspace: "worktree",
    mode: "session",
    triggers: ["manual"],
    riskTier: "standard",
    sourcePath: path.join(pkgARoot, "maister-agents", "worker.md"),
    enabled: true,
  });
  await db.insert(agentProjectLinks).values({
    id: linkId,
    agentId,
    projectId: fixture.projectId,
    enabled: true,
  });

  // 1. Inheritance preserves omitted=all vs explicit [] vs declared subset.
  const inheritedAll = await resolveAgentSelectedSkills(db, {
    projectId: fixture.projectId,
    agentId,
    providerPackageName: pkgAName,
    providerPackageInstallId: installAId,
    declaredSkills: undefined,
    selectedSkillPins: null,
    mode: "enforce",
  });
  expect(inheritedAll.mode).toBe("inherited_all");
  expect(inheritedAll.resolved.map((s) => s.slug)).toEqual(["alpha", "beta"]);

  const inheritedEmpty = await resolveAgentSelectedSkills(db, {
    projectId: fixture.projectId,
    agentId,
    providerPackageName: pkgAName,
    providerPackageInstallId: installAId,
    declaredSkills: [],
    selectedSkillPins: null,
    mode: "enforce",
  });
  expect(inheritedEmpty.mode).toBe("inherited_empty");
  expect(inheritedEmpty.resolved).toEqual([]);

  // 2. Discover available catalog-enabled ready skills (excludes pending setup & bad-hook).
  const available = await listAvailableProjectPackageSkills(
    db,
    fixture.projectId,
  );
  const alphaEntry = available.find(
    (s) => s.packageName === pkgAName && s.slug === "alpha",
  );
  const gammaEntry = available.find(
    (s) => s.packageName === pkgBName && s.slug === "gamma",
  );
  const collidingAlphaC = available.find(
    (s) => s.packageName === pkgCName && s.slug === "alpha",
  );

  expect(alphaEntry).toBeDefined();
  expect(gammaEntry).toBeDefined();
  expect(collidingAlphaC).toBeDefined();
  // Pending-setup bundle and skill smuggling hooks must not be offered as ready.
  expect(
    available.some((s) => s.bundleId === "bundle-b-pending"),
  ).toBe(false);
  expect(available.some((s) => s.slug === "bad-hook")).toBe(false);
  const inherited = await resolveAgentSelectedSkills(db, {
    projectId: fixture.projectId, agentId, providerPackageName: pkgCName,
    providerPackageInstallId: installCId, declaredSkills: undefined,
    selectedSkillPins: null, mode: "inspect",
  });
  expect(inherited.drift).toContainEqual(expect.objectContaining({
    kind: "unsafe_content", slug: "bad-hook",
  }));

  const alphaPin = {
    packageName: alphaEntry!.packageName,
    attachmentId: alphaEntry!.attachmentId,
    packageInstallId: alphaEntry!.packageInstallId,
    resolvedRevision: alphaEntry!.resolvedRevision,
    bundleId: alphaEntry!.bundleId,
    slug: alphaEntry!.slug,
    treeDigest: alphaEntry!.treeDigest,
  };
  const gammaPin = {
    packageName: gammaEntry!.packageName,
    attachmentId: gammaEntry!.attachmentId,
    packageInstallId: gammaEntry!.packageInstallId,
    resolvedRevision: gammaEntry!.resolvedRevision,
    bundleId: gammaEntry!.bundleId,
    slug: gammaEntry!.slug,
    treeDigest: gammaEntry!.treeDigest,
  };
  const collidingPin = {
    packageName: collidingAlphaC!.packageName,
    attachmentId: collidingAlphaC!.attachmentId,
    packageInstallId: collidingAlphaC!.packageInstallId,
    resolvedRevision: collidingAlphaC!.resolvedRevision,
    bundleId: collidingAlphaC!.bundleId,
    slug: collidingAlphaC!.slug,
    treeDigest: collidingAlphaC!.treeDigest,
  };

  // 3. Reject slug collision across packages, missing setup, and unauthorized hooks.
  await expect(
    resolveAgentSelectedSkills(db, {
      projectId: fixture.projectId,
      agentId,
      providerPackageName: pkgAName,
      providerPackageInstallId: installAId,
      declaredSkills: undefined,
      selectedSkillPins: [alphaPin, collidingPin],
      mode: "enforce",
    }),
  ).rejects.toMatchObject({ code: "CONFIG" });

  await expect(
    resolveAgentSelectedSkills(db, {
      projectId: fixture.projectId,
      agentId,
      providerPackageName: pkgAName,
      providerPackageInstallId: installAId,
      declaredSkills: undefined,
      selectedSkillPins: [{ ...gammaPin, bundleId: "bundle-b-pending" }],
      mode: "enforce",
    }),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "selected_skill_setup_incomplete" },
  });

  await expect(
    resolveAgentSelectedSkills(db, {
      projectId: fixture.projectId,
      agentId,
      providerPackageName: pkgAName,
      providerPackageInstallId: installAId,
      declaredSkills: undefined,
      selectedSkillPins: [
        {
          ...collidingPin,
          slug: "bad-hook",
          treeDigest: await packageSkillTreeDigest(
            path.join(pkgCRoot, "skills", "bad-hook"),
          ),
        },
      ],
      mode: "enforce",
    }),
  ).rejects.toMatchObject({
    code: "CONFIG",
    details: { reason: "selected_skill_unsafe_content" },
  });

  // 4. Save valid cross-package selection [alpha (pkgA), gamma (pkgB)] on link.
  const impact = await readBindingImpact(db, {
    projectId: fixture.projectId,
    agentId,
  });
  await updateAgentLink(
    {
      projectId: fixture.projectId,
      agentId,
      review: impact.guard,
      patch: {
        expectedLinkRevision: impact.guard.expectedRevision!,
        expectedInstallId: installAId,
        selectedSkillPins: [alphaPin, gammaPin],
      },
    },
    db,
  );

  // Bound nodes keep independently shared imports while narrowing private package skills.
  const delivery = await capturePackageDelivery(db, {
    projectId: fixture.projectId,
    flowPackageInstallId: null,
    flowManifest: { nodes: [{ id: "worker", type: "ai_coding", settings: { agent: agentId } }] },
    nonPackageMcpRefs: [],
  });
  const scoped = resolvePackageSession(delivery!, "worker");
  expect(scoped.skills.map(({ slug }) => slug).sort()).toEqual([
    "alpha", "copy-proof", "gamma", "repo-owned",
  ]);
  const checkRetained = () => assertCurrentAgentGrants(db, {
    ...delivery!.bindings.worker.authority!,
    agentId,
    projectId: fixture.projectId,
    effectiveExternalMcps: scoped.mcps,
  });
  await checkRetained();
  await db.update(agentProjectLinks).set({ selectedSkillPins: [alphaPin] })
    .where(eq(agentProjectLinks.id, linkId));
  await expect(checkRetained()).rejects.toMatchObject({
    details: { reason: "resumed_link_revoked" },
  });
  await db.update(agentProjectLinks).set({ selectedSkillPins: [alphaPin, gammaPin] })
    .where(eq(agentProjectLinks.id, linkId));

  // Standalone execution uses only the selected skills without foreign agents or hooks.
  const resolvedSelection = await resolveAgentSelectedSkills(db, {
    projectId: fixture.projectId,
    agentId,
    providerPackageName: pkgAName,
    providerPackageInstallId: installAId,
    declaredSkills: undefined,
    selectedSkillPins: [alphaPin, gammaPin],
    mode: "enforce",
  });
  const matWorkspace = path.join(root, `dad04-ws-${suffix}`);
  await mkdir(matWorkspace, { recursive: true });
  const matRunId = randomUUID();
  await materializeSelectedPackageSkills({
    cwd: matWorkspace,
    runId: matRunId,
    skills: resolvedSelection.resolved,
  });
  const matRoot = path.join(
    matWorkspace,
    ".maister",
    "capabilities",
    matRunId,
    "package-skills",
  );
  expect((await readdir(matRoot)).sort()).toEqual(["alpha", "gamma"]);
  expect(
    await readFile(path.join(matRoot, "gamma", "refs", "guide.md"), "utf8"),
  ).toBe("Relative companion ok\n");
  expect((await readdir(matRoot)).includes("agents")).toBe(false);
  expect((await readdir(matRoot)).includes("hooks")).toBe(false);

  // 5. Revoking trust on pkgB refuses enforcement before execution.
  await db
    .update(packageInstalls)
    .set({ trustStatus: "untrusted" })
    .where(eq(packageInstalls.id, installBV1Id));
  try {
    await expect(
      resolveAgentSelectedSkills(db, {
        projectId: fixture.projectId,
        agentId,
        providerPackageName: pkgAName,
        providerPackageInstallId: installAId,
        declaredSkills: undefined,
        selectedSkillPins: [alphaPin, gammaPin],
        mode: "enforce",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "selected_skill_untrusted" },
    });
  } finally {
    await db
      .update(packageInstalls)
      .set({ trustStatus: "trusted" })
      .where(eq(packageInstalls.id, installBV1Id));
  }

  // 6. Upgrading pkgB attachment from v1 -> v2 preserves stored pin intent,
  // surfaces upgrade drift in effective profile inspect mode, and refuses silent
  // substitution until explicitly remapped or restored!
  await db
    .update(projectPackageAttachments)
    .set({ packageInstallId: installBV2Id })
    .where(eq(projectPackageAttachments.id, attachBId));
  await db.insert(capabilityImports).values({
    id: randomUUID(),
    projectId: fixture.projectId,
    packageInstallId: installBV2Id,
    capabilityRefId: "bundle-b",
    source: "flow-package",
    versionTag: "v2.0.0",
    resolvedRevision: "3".repeat(40),
    manifestDigest: "3".repeat(64),
    manifest: {},
    installedPath: pkgBRootV2,
    setupStatus: "not_required",
    packageStatus: "Installed",
    trustStatus: "trusted",
  });

  const driftedProfile = await resolveEffectiveProjectAgentProfile(db, {
    projectId: fixture.projectId,
    agentId,
  });
  expect(driftedProfile.skills.drift).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "package_upgraded",
        slug: "gamma",
        packageName: pkgBName,
        pinnedInstallId: installBV1Id,
        currentInstallId: installBV2Id,
      }),
    ]),
  );

  await expect(
    resolveAgentSelectedSkills(db, {
      projectId: fixture.projectId,
      agentId,
      providerPackageName: pkgAName,
      providerPackageInstallId: installAId,
      declaredSkills: undefined,
      selectedSkillPins: [alphaPin, gammaPin],
      mode: "enforce",
    }),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "selected_skill_pin_drift" },
  });

  // Explicit remapping to v2 succeeds cleanly.
  const gammaV2Digest = await packageSkillTreeDigest(
    path.join(pkgBRootV2, "skills", "gamma"),
  );
  const remappedGammaPin = {
    ...gammaPin,
    packageInstallId: installBV2Id,
    resolvedRevision: "3".repeat(40),
    treeDigest: gammaV2Digest,
  };
  const impactBeforeRemap = await readBindingImpact(db, {
    projectId: fixture.projectId,
    agentId,
  });
  await updateAgentLink(
    {
      projectId: fixture.projectId,
      agentId,
      review: impactBeforeRemap.guard,
      patch: {
        expectedLinkRevision: impactBeforeRemap.guard.expectedRevision!,
        expectedInstallId: installAId,
        selectedSkillPins: [alphaPin, remappedGammaPin],
      },
    },
    db,
  );
  const remappedProfile = await resolveEffectiveProjectAgentProfile(db, {
    projectId: fixture.projectId,
    agentId,
  });
  expect(remappedProfile.skills.drift).toEqual([]);
});
