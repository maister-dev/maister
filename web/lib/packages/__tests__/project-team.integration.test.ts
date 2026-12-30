// Phase 10 / T49 (IT-DAD-11) & T51 (IT-DAD-12): reference `project-team` package
// qualification through real install/trust/attach/upgrade and operational
// finalization boundaries against real PostgreSQL.
//
// Hermetic CI consumes the owned immutable fixtures:
//   - `web/test-support/fixtures/project-team-prototype-v0` (preserved pre-T48 bytes)
//   - `web/test-support/fixtures/project-team` (mirrored clean team bytes)
//
// Explicit clean-checkout qualification accepts BOTH env vars together:
//   PROJECT_TEAM_CANDIDATE=/path/to/maister-plugins/packages/project-team
//   PROJECT_TEAM_VERSION=v1.0.0   (or project-team/v1.0.0)
// Setting only one or pointing at a missing/mismatched directory fails fast.

import type { OperationalResultV1 } from "@/lib/run-results/operational-types";
import type { AgentTaskResultV1 } from "@/lib/run-results/agent-task-schema";
import type { Db } from "@/lib/execution-host/db";

import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  parseAgentMemoryMutation,
  parseAgentMemoryView,
} from "@/lib/agent-memory-vault/commands";
import { agentMemoryVaultLimits } from "@/lib/agent-memory-vault/limits";
import { ensureProjectVault } from "@/lib/agent-memory-vault/project-access";
import { applyVaultMutation } from "@/lib/agent-memory-vault/store";
import { viewAgentMemory } from "@/lib/agent-memory-vault/view";
import { stageProjectAgentMemory } from "@/lib/agent-memory-vault/injection";
import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { finalizeAgentRun } from "@/lib/agents/finalization";
import { launchAgentRun, startAgentSession } from "@/lib/agents/launch";
import { buildOperationalContract } from "@/lib/agents/launch-contract";
import { operationalWorkspace } from "@/lib/agents/operational-context";
import {
  captureOperationalBaseline,
  captureOperationalGeneration,
} from "@/lib/agents/operational-integrity";
import { attachAgent } from "@/lib/agents/project-links";
import { registerPackageAgents } from "@/lib/agents/registry";
import {
  agentProjectLinks,
  agents,
  artifactInstances,
  packageInstalls,
  platformAcpRunners,
  projectPackageAttachments,
  projects,
  runResults,
  runs,
  taskLaunchIntents,
  tasks,
  users,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { mintAssignment } from "@/lib/execution-host/assignments";
import {
  attachPackage,
  installPackageRevision,
  trustPackageRevision,
  upgradeAttachment,
} from "@/lib/packages/attach";
import {
  computeBoundResultArtifactSetToken,
  computeRetainedResultDigest,
} from "@/lib/run-results/retained-result-digest";
import { loadRunPublicResult } from "@/lib/runs/run-result-dto";
import { completeTaskInTransaction } from "@/lib/services/task-completion";
import { evaluateAttachmentTaskEligibility } from "@/lib/tasks/execution-target";
import { tryStartRun } from "@/lib/scheduler";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { acceptInteractiveTaskLaunch } from "@/lib/tasks/launch-intent";
import { taskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import {
  fakeExecutionHosts,
  scriptAgentTurn,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import { git, initRepo } from "@/test-support/git-fixture";
import {
  operationalBlockedFixture,
  operationalSuccessFixture,
} from "@/test-support/operational-agent";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const PROTOTYPE_FIXTURE = path.resolve(
  "test-support/fixtures/project-team-prototype-v0",
);
const PROTOTYPE_DIGEST_PATH = path.resolve(
  "test-support/fixtures/project-team-prototype-v0.digest.json",
);
const TEAM_HERMETIC_FIXTURE = path.resolve(
  "test-support/fixtures/project-team",
);

async function computePackageTreeDigest(rootDir: string): Promise<{
  files: Array<{ path: string; sha256: string; bytes: number }>;
  treeSha256: string;
}> {
  async function walk(dir: string, prefix = ""): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true });
    const out: string[] = [];

    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        out.push(...(await walk(path.join(dir, entry.name), rel)));
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }

    return out;
  }

  const relFiles = (await walk(rootDir)).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const files: Array<{ path: string; sha256: string; bytes: number }> = [];
  const treeHash = createHash("sha256");

  for (const rel of relFiles) {
    const bytes = await readFile(path.join(rootDir, rel));
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    files.push({ path: rel, sha256, bytes: bytes.length });
    treeHash.update(`${rel}\0${sha256}\n`);
  }

  return { files, treeSha256: treeHash.digest("hex") };
}

async function resolveProjectTeamCandidateInput(): Promise<{
  source: string;
  version: string;
  explicit: boolean;
}> {
  const envSource = process.env.PROJECT_TEAM_CANDIDATE?.trim();
  const envVersion = process.env.PROJECT_TEAM_VERSION?.trim();

  if (envSource || envVersion) {
    if (!envSource || !envVersion) {
      throw new Error(
        "Explicit candidate runs require both PROJECT_TEAM_CANDIDATE and PROJECT_TEAM_VERSION",
      );
    }
    const normalizedVersion = envVersion.startsWith("project-team/")
      ? envVersion
      : `project-team/${envVersion}`;

    if (!/^project-team\/v\d+\.\d+\.\d+/.test(normalizedVersion)) {
      throw new Error(
        `PROJECT_TEAM_VERSION must start with v (or project-team/v): got ${envVersion}`,
      );
    }
    const manifestStat = await stat(
      path.join(envSource, "maister-package.yaml"),
    );

    if (!manifestStat.isFile()) {
      throw new Error(`Missing maister-package.yaml in ${envSource}`);
    }

    return {
      source: path.resolve(envSource),
      version: normalizedVersion,
      explicit: true,
    };
  }

  return {
    source: TEAM_HERMETIC_FIXTURE,
    version: "project-team/v1.0.0",
    explicit: false,
  };
}

let database: StartedPostgresTestDb;
let db: Db;
let root: string;
let repoRoles: string;
let repoUpgrade: string;
let runnerId: string;
let fake: FakeExecutionHost;
let hostId: string;
const userId = randomUUID();
const originalRuntimeRoot = process.env.MAISTER_RUNTIME_ROOT;
const originalHome = process.env.HOME;
const originalWorktrees = process.env.MAISTER_WORKTREES_ROOT;

vi.mock("@/lib/authz", async (original) => ({
  ...(await original<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => ({ id: userId }),
}));
vi.mock("@/lib/tasks/launch-wake", () => ({
  wakeAcceptedTaskLaunch: vi.fn(),
  wakeTaskLaunchQueue: vi.fn(),
}));
vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => db,
}));
vi.mock("@/lib/scheduler/start-allocated-run", () => ({
  startAllocatedRun: vi.fn(async () => ({ started: false, queuePosition: 1 })),
}));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "project_team_pkg",
  });
  db = database.db;
  root = await mkdtemp(path.join(os.tmpdir(), "project-team-pkg-"));
  process.env.HOME = root;
  process.env.MAISTER_WORKTREES_ROOT = path.join(root, "worktrees");
  process.env.MAISTER_RUNTIME_ROOT = root;
  ({ fake, hostId } = await fakeExecutionHosts(db));
  await db.insert(users).values({
    id: userId,
    email: `${userId}@test.local`,
    role: "admin",
    accountStatus: "active",
    mustChangePassword: false,
  });
  repoUpgrade = await initRepo(path.join(root, "repository-upgrade"));
  repoRoles = await initRepo(path.join(root, "repository-roles"));

  runnerId = randomUUID();
  await db
    .insert(platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "claude"));
  await database.pool.query(
    `INSERT INTO platform_runtime_settings (id, default_runner_id)
     VALUES ('singleton', $1)
     ON CONFLICT (id) DO UPDATE SET default_runner_id = $1`,
    [runnerId],
  );
  await database.pool.query(
    "INSERT INTO agent_memory_cutover(generation) VALUES (1) ON CONFLICT DO NOTHING",
  );
}, 180_000);

afterAll(async () => {
  await fake?.waitForCanonicalEvents();
  if (originalRuntimeRoot === undefined)
    delete process.env.MAISTER_RUNTIME_ROOT;
  else process.env.MAISTER_RUNTIME_ROOT = originalRuntimeRoot;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalWorktrees === undefined)
    delete process.env.MAISTER_WORKTREES_ROOT;
  else process.env.MAISTER_WORKTREES_ROOT = originalWorktrees;
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

describe("project-team reference package through real install, trust, upgrade, and operational boundaries", () => {
  it("IT-DAD-12 verifies unmodified prototype fixture digest, untrusted refusal -> trust -> activation, prototype-to-team pin upgrade preserving agent IDs & vault keys, and complete consumed tree/skill digest equality", async () => {
    // 1. Verify the preserved unmodified pre-T48 prototype fixture matches its recorded digest
    // and contains ONLY the original 4 prototype files (zero root README leakage).
    const recordedProtoDigest = JSON.parse(
      await readFile(PROTOTYPE_DIGEST_PATH, "utf8"),
    ) as {
      files: Array<{ path: string; sha256: string; bytes: number }>;
      treeSha256: string;
    };
    const actualProtoDigest = await computePackageTreeDigest(PROTOTYPE_FIXTURE);

    expect(actualProtoDigest.treeSha256).toBe(recordedProtoDigest.treeSha256);
    expect(actualProtoDigest.files.map((f) => f.path)).toEqual([
      "README.md",
      "maister-agents/developer.md",
      "maister-agents/github-feedback.md",
      "maister-package.yaml",
    ]);

    const candidate = await resolveProjectTeamCandidateInput();
    const expectedCandidateTree = await computePackageTreeDigest(
      candidate.source,
    );

    expect(expectedCandidateTree.files.map((f) => f.path)).toContain(
      "capability/skills/verified-corrections/SKILL.md",
    );
    expect(expectedCandidateTree.files.map((f) => f.path)).toContain(
      "maister-agents/developer-complex.md",
    );

    // 2. Seed a clean project and install the unmodified prototype FIRST as UNTRUSTED.
    const projectId = randomUUID();
    const projectSlug = `team-upgrade-${projectId.slice(0, 8)}`;

    await db.insert(projects).values({
      id: projectId,
      slug: projectSlug,
      name: "Team Upgrade Project",
      repoPath: repoUpgrade,
      maisterYamlPath: path.join(root, "maister-upgrade.yaml"),
      taskKey: "TEAMU",
    });

    const protoInstall = await installPackageRevision({
      source: PROTOTYPE_FIXTURE,
      version: "project-team/v0.1.0",
      trustStatus: "untrusted",
      db,
    });

    await registerPackageAgents(protoInstall.id, db);
    await attachPackage({
      db,
      projectId,
      projectSlug,
      packageInstallId: protoInstall.id,
      workspaceRoot: root,
    });

    // 3. Untrusted refusal: attaching or launching an agent from an untrusted
    // package fails PRECONDITION with zero links and zero runs created!
    await expect(
      attachAgent(
        {
          projectId,
          agentId: "project-team:developer",
          runnerOverrideId: runnerId,
          taskParticipation: "manual",
        },
        db,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isMaisterError(err) &&
        err.code === "PRECONDITION" &&
        err.message.includes("not trusted"),
    );
    await expect(
      launchAgentRun({
        agentId: "project-team:developer",
        projectId,
        trigger: { source: "manual" },
        db,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => isMaisterError(err) && err.code === "PRECONDITION",
    );
    const runsWhileUntrusted = await db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.projectId, projectId));

    expect(runsWhileUntrusted).toEqual([]);

    // 4. Reviewed trust -> activation succeeds, agents attach cleanly, and vault note persists.
    const trustedProto = await trustPackageRevision({
      packageInstallId: protoInstall.id,
      db,
    });

    expect(trustedProto?.trusted).toBe(true);

    const devLinkBefore = await attachAgent(
      {
        projectId,
        agentId: "project-team:developer",
        runnerOverrideId: runnerId,
        taskParticipation: "manual",
      },
      db,
    );

    await attachAgent(
      { projectId, agentId: "project-team:github-feedback" },
      db,
    );

    const vaultIdBefore = await ensureProjectVault(
      db,
      projectId,
      "project-team:developer",
    );

    await applyVaultMutation(
      db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/notes/pre-upgrade-lesson.md",
        file_text:
          "# Pre-upgrade lesson\nKeep runner choices in project settings.\n",
        ifRevisionId: null,
        ifHash: null,
        requestKey: "dad12-pre-upgrade-1",
      }),
      async () => ({
        vaultId: vaultIdBefore,
        principalKey: "user:operator",
        actor: { kind: "human", userId: "operator" },
        sourceProjectIds: [projectId],
        sourceRestrictions: [],
        writeAdmission: "apply",
        canRead: async () => true,
        capture: async () => {},
      }),
      agentMemoryVaultLimits(),
    );

    // 5. Install the upgraded candidate team bytes as UNTRUSTED, verify untrusted state,
    // review & trust it, register agents, and upgrade the project's package pin!
    const teamInstall = await installPackageRevision({
      source: candidate.source,
      version: candidate.version,
      trustStatus: "untrusted",
      db,
    });

    const [teamRowBeforeTrust] = await db
      .select({ trustStatus: packageInstalls.trustStatus })
      .from(packageInstalls)
      .where(eq(packageInstalls.id, teamInstall.id));

    expect(teamRowBeforeTrust?.trustStatus).toBe("untrusted");

    const trustedTeam = await trustPackageRevision({
      packageInstallId: teamInstall.id,
      db,
    });

    expect(trustedTeam?.trusted).toBe(true);

    await registerPackageAgents(teamInstall.id, db);

    const [attachmentRow] = await db
      .select()
      .from(projectPackageAttachments)
      .where(
        and(
          eq(projectPackageAttachments.projectId, projectId),
          eq(projectPackageAttachments.packageName, "project-team"),
        ),
      );

    if (!attachmentRow)
      throw new Error("Expected prototype package attachment");

    const upgradeResult = await upgradeAttachment({
      projectId,
      projectSlug,
      attachmentId: attachmentRow.id,
      packageInstallId: teamInstall.id,
      workspaceRoot: root,
      db,
    });

    expect(upgradeResult?.upgraded).toBe(true);

    // 6. Complete consumed tree digest equality (including shared skill & relative resources).
    const [storedTeamInstall] = await db
      .select()
      .from(packageInstalls)
      .where(eq(packageInstalls.id, teamInstall.id));
    const consumedTree = await computePackageTreeDigest(
      storedTeamInstall.installedPath,
    );

    expect(consumedTree.treeSha256).toBe(expectedCandidateTree.treeSha256);
    expect(consumedTree.files).toEqual(expectedCandidateTree.files);

    // 7. Existing agent IDs, project link settings, and private vault key/notes survive upgrade!
    const [devLinkAfter] = await db
      .select()
      .from(agentProjectLinks)
      .where(eq(agentProjectLinks.id, devLinkBefore.linkId));

    expect(devLinkAfter).toMatchObject({
      id: devLinkBefore.linkId,
      agentId: "project-team:developer",
      runnerOverrideId: runnerId,
      memoryEnabled: true,
      taskParticipation: "manual",
    });

    const vaultIdAfter = await ensureProjectVault(
      db,
      projectId,
      "project-team:developer",
    );

    expect(vaultIdAfter).toBe(vaultIdBefore);
    const persistedNote = await viewAgentMemory(
      db,
      parseAgentMemoryView({
        command: "view",
        path: "/memories/notes/pre-upgrade-lesson.md",
      }),
      async () => ({
        vaultId: vaultIdAfter,
        principalKey: "user:operator",
        actor: { kind: "human", userId: "operator" },
        sourceProjectIds: [projectId],
        sourceRestrictions: [],
        writeAdmission: "apply",
        canRead: async () => true,
        capture: async () => {},
      }),
    );

    expect(persistedNote.kind).toBe("note");
    if (persistedNote.kind !== "note") throw new Error("Expected note view");
    expect(persistedNote.content).toContain(
      "Keep runner choices in project settings",
    );

    // 8. Upgraded developer carries the new route_when + verified-corrections skill,
    // and the new stems (developer-complex, designer, ops) are registered & attachable.
    const upgradedDev = await resolveEffectiveAgentDefinition(
      { projectId, agentId: "project-team:developer" },
      db,
    );

    expect(upgradedDev.parsed.routeWhen).toBeTruthy();
    expect(upgradedDev.parsed.capabilityProfile?.skills).toEqual([
      "verified-corrections",
    ]);

    const complexLink = await attachAgent(
      {
        projectId,
        agentId: "project-team:developer-complex",
        runnerOverrideId: runnerId,
        taskParticipation: "manual",
      },
      db,
    );
    const complexVaultId = await ensureProjectVault(
      db,
      projectId,
      "project-team:developer-complex",
    );

    expect(complexLink.linkId).toBeTruthy();
    expect(complexVaultId).not.toBe(vaultIdAfter);

    const catalogRows = await db
      .select({ id: agents.id })
      .from(agents)
      .where(eq(agents.packageName, "project-team"));
    const catalogIds = catalogRows.map((r) => r.id).sort();

    expect(catalogIds).toEqual([
      "project-team:designer",
      "project-team:developer",
      "project-team:developer-complex",
      "project-team:github-feedback",
      "project-team:ops",
    ]);
  });

  it("IT-DAD-11 enforces installation-neutral bounded team roles (developer, developer-complex, designer, ops, github-feedback) with zero site leakage and bounded read-only ops settlement", async () => {
    const candidate = await resolveProjectTeamCandidateInput();
    const projectId = randomUUID();
    const projectSlug = `team-roles-${projectId.slice(0, 8)}`;

    await db.insert(projects).values({
      id: projectId,
      slug: projectSlug,
      name: "Team Roles Project",
      repoPath: repoRoles,
      maisterYamlPath: path.join(root, "maister-roles.yaml"),
      taskKey: "TEAMR",
    });

    const installed = await installPackageRevision({
      source: candidate.source,
      version: candidate.version,
      trustStatus: "trusted",
      db,
    });

    expect(installed.manifest.spec.name).toBe("project-team");
    expect(installed.manifest.spec.compat?.engine_min).toBe("3.19.0");
    expect(installed.manifest.spec.flows).toEqual([]);
    expect(installed.manifest.spec.mcps).toEqual([]);

    await registerPackageAgents(installed.id, db);
    await attachPackage({
      db,
      projectId,
      projectSlug,
      packageInstallId: installed.id,
      workspaceRoot: root,
    });

    const expectedAgentIds = [
      "project-team:developer",
      "project-team:developer-complex",
      "project-team:designer",
      "project-team:ops",
      "project-team:github-feedback",
    ] as const;

    const effectiveById = new Map<
      string,
      Awaited<ReturnType<typeof resolveEffectiveAgentDefinition>>
    >();

    const linkIdByAgent = new Map<string, string>();

    for (const agentId of expectedAgentIds) {
      const attached = await attachAgent(
        agentId === "project-team:designer"
          ? {
              projectId,
              agentId,
              runnerOverrideId: runnerId,
              taskParticipation: "manual",
            }
          : { projectId, agentId },
        db,
      );

      linkIdByAgent.set(agentId, attached.linkId);
      const effective = await resolveEffectiveAgentDefinition(
        { projectId, agentId },
        db,
      );

      effectiveById.set(agentId, effective);
      // Zero site-specific runner IDs, schedules, or delivery overrides in definitions.
      expect(effective.parsed.runner).toBeNull();
      expect(effective.parsed.recommended?.runner).toBeUndefined();
      expect(effective.parsed.recommended?.cron).toBeUndefined();
      expect(effective.parsed.flow).toBeNull();
    }

    // Installation neutrality: verify no site-specific URLs, hardcoded credentials,
    // runner IDs, or schedules appear in the manifest or agent definitions.
    const manifestYaml = await readFile(
      path.join(candidate.source, "maister-package.yaml"),
      "utf8",
    );

    expect(manifestYaml).not.toMatch(/https?:\/\/|ghp_|glpat-|sk-|cron:|0 \*/i);

    // 1. github-feedback stays strictly read-only, platform_mcp=false, paginated.
    const ghFeedback = effectiveById.get("project-team:github-feedback")!;

    expect(ghFeedback.parsed).toMatchObject({
      kind: "operational",
      completion: { contract: "operational_v1" },
      workspace: "none",
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      platformMcp: false,
      memory: "none",
      capabilityProfile: { mcps: ["github-review"] },
    });
    expect(ghFeedback.parsed.prompt).toContain("through all pages");
    expect(ghFeedback.parsed.prompt).toContain("Recheck the\n   PR identity");

    // 2. designer is a launchable repo_read non-code specification/review agent (F24).
    const designer = effectiveById.get("project-team:designer")!;

    expect(designer.parsed).toMatchObject({
      kind: "code_delivery",
      workspace: "repo_read",
      workspaceRef: null,
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      platformMcp: true,
      memory: "enabled",
    });
    expect(designer.parsed.routeWhen).toBeTruthy();
    expect(designer.parsed.prompt).toContain("non-code");
    expect(designer.parsed.prompt).not.toMatch(
      /when explicitly launched with a writable\s+worktree/i,
    );

    // 2b. Qualify real Designer launch resolution, non-code agent_task result
    // finalization, and exact-evidence human acceptance (F24).
    const designerLinkId = linkIdByAgent.get("project-team:designer")!;
    const designerEligibility = await evaluateAttachmentTaskEligibility(db, {
      projectId,
      linkId: designerLinkId,
      requireOptIn: true,
    });

    expect(designerEligibility.eligible).toBe(true);
    expect(designerEligibility.blockers).toEqual([]);

    const designerTaskId = randomUUID();
    const [designerTask] = await db
      .insert(tasks)
      .values({
        id: designerTaskId,
        projectId,
        number: 1,
        title: "Design checkout empty-state spec",
        prompt: "Produce a bounded UI/a11y specification report.",
        assignedAgentLinkId: designerLinkId,
        targetRevision: 1,
        targetSource: "explicit",
      })
      .returning();
    const principal = await interactiveTaskLaunchPrincipal();
    const preview = await taskLaunchOptionsSnapshot(db, projectId, {
      taskId: designerTaskId,
    });
    const request = {
      taskId: designerTaskId,
      expectedTaskRevision: designerTask.revision,
      expectedTargetRevision: designerTask.targetRevision,
      expectedSettingsToken: preview.settingsToken,
    };

    // A parent-checkout reader cannot execute the accepted main revision on a
    // different local HEAD. Reject before binding a primary run.
    await git(repoRoles, "switch", "-c", "other");
    await git(repoRoles, "commit", "--allow-empty", "-m", "divergent checkout");
    await expect(
      acceptInteractiveTaskLaunch(db, principal, request, randomUUID()),
    ).rejects.toMatchObject({
      details: { reason: "launch_workspace_changed" },
    });
    await git(repoRoles, "switch", "main");
    const receipt = await acceptInteractiveTaskLaunch(
      db,
      principal,
      request,
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(db, receipt.intentId);

    expect(bound.state).toBe("run_bound");
    if (!bound.runId) throw new Error("Designer primary Run was not bound");
    const designerRunId = bound.runId;
    const [designerRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, designerRunId));

    expect(designerRun).toMatchObject({
      agentId: "project-team:designer",
      agentWorkspace: "repo_read",
      executionRole: "primary",
      taskLaunchIntentId: receipt.intentId,
      deliveryPolicySnapshot: {
        push: "never",
        trigger: "manual",
        deliveryObligation: "non_code_report",
      },
    });
    expect((await tryStartRun(designerRunId, { db })).started).toBe(true);

    const designerReportArtifactId = randomUUID();
    const reportText = "# Checkout empty-state design spec\n";
    const designerReportSha = createHash("sha256")
      .update(reportText)
      .digest("hex");

    await db.insert(artifactInstances).values({
      id: designerReportArtifactId,
      runId: designerRunId,
      kind: "human_note",
      producer: "runner",
      locator: {
        kind: "inline",
        text: reportText,
      },
      hash: designerReportSha,
      sizeBytes: Buffer.byteLength(reportText),
      validity: "current",
    });

    const designerOutput: AgentTaskResultV1 = {
      schemaVersion: 1,
      outcome: "complete",
      summary:
        "Delivered bounded checkout empty-state UI specification and a11y matrix.",
      work: {
        summary:
          "Reviewed existing cart states and documented focus/ARIA flow.",
      },
      verification: {
        reportedChecks: [{ name: "a11y-checklist", status: "passed" }],
        observedChecks: [],
      },
      limitations: [],
      evidenceReferences: [
        {
          kind: "artifact",
          artifactId: designerReportArtifactId,
          sha256: designerReportSha,
        },
      ],
    };
    const { prompts } = scriptAgentTurn(fake, {
      text: `\`\`\`json maister:output\n${JSON.stringify(designerOutput)}\n\`\`\``,
    });

    await startAgentSession(designerRunId, { db });
    await fake.waitForCanonicalEvents();
    expect(prompts).toHaveLength(1);
    expect(await readdir(repoRoles)).not.toContain(".gitignore");
    const [dispatched] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, receipt.intentId));

    expect(dispatched.dispatchCommittedAt).not.toBeNull();
    expect(dispatched.settingsSnapshot).toMatchObject({
      workspace: "repo_read",
      agentSnapshot: { workspaceRef: null },
      baseCommit: await git(repoRoles, "rev-parse", "HEAD"),
    });
    const [finalizedDesigner] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, designerRunId));

    expect(finalizedDesigner.status).toBe("Done");
    const [storedDesignerResult] = await db
      .select()
      .from(runResults)
      .where(eq(runResults.runId, designerRunId));

    expect(storedDesignerResult?.validity).toBe("valid");
    const resultSha = computeRetainedResultDigest({
      runId: designerRunId,
      revision: storedDesignerResult.revision,
      schemaSha256: storedDesignerResult.schemaSha256,
      value: storedDesignerResult.value,
    });
    const boundArtifactCheck = computeBoundResultArtifactSetToken(
      [{ artifactId: designerReportArtifactId, sha256: designerReportSha }],
      [
        {
          id: designerReportArtifactId,
          kind: "human_note",
          validity: "current",
          hash: designerReportSha,
        },
      ],
    );

    expect(boundArtifactCheck.ok).toBe(true);
    if (!boundArtifactCheck.ok) {
      throw new Error("Expected bound artifact check to succeed");
    }

    const acceptedDesigner = await db.transaction((tx) =>
      completeTaskInTransaction(
        designerTaskId,
        projectId,
        {
          actor: { type: "user", id: userId },
          sessionConfirmed: true,
          nonCodeAcceptance: {
            runId: designerRunId,
            targetRevision: 1,
            resultRevision: storedDesignerResult.revision,
            resultSha256: resultSha,
            artifactVersion: boundArtifactCheck.token,
          },
        },
        tx,
      ),
    );

    expect(acceptedDesigner.status).toBe("Done");
    expect(acceptedDesigner.runId).toBe(designerRunId);

    // 2c. Subsequent developer session stages approved private vault memory while
    // developer-complex in the same project stays strictly isolated (F24).
    const devVaultId = await ensureProjectVault(
      db,
      projectId,
      "project-team:developer",
    );

    await applyVaultMutation(
      db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/notes/designer-a11y-handoff.md",
        file_text: "# A11y handoff\nAlways keep dialog focus trapped.\n",
        ifRevisionId: null,
        ifHash: null,
        requestKey: "dad11-dev-note-1",
      }),
      async () => ({
        vaultId: devVaultId,
        principalKey: "user:operator",
        actor: { kind: "human", userId: "operator" },
        sourceProjectIds: [projectId],
        sourceRestrictions: [],
        writeAdmission: "apply",
        canRead: async () => true,
        capture: async () => {},
      }),
      agentMemoryVaultLimits(),
    );
    const devFollowupRunId = randomUUID();
    const complexFollowupRunId = randomUUID();

    await db.insert(runs).values([
      {
        id: devFollowupRunId,
        projectId,
        agentId: "project-team:developer",
        runKind: "agent",
        status: "Running",
        flowVersion: "agent",
      },
      {
        id: complexFollowupRunId,
        projectId,
        agentId: "project-team:developer-complex",
        runKind: "agent",
        status: "Running",
        flowVersion: "agent",
      },
    ]);
    const [devAssignment, complexAssignment] = await db.transaction(
      async (tx) => [
        await mintAssignment(tx, {
          runId: devFollowupRunId,
          hostId,
          reason: "launch",
        }),
        await mintAssignment(tx, {
          runId: complexFollowupRunId,
          hostId,
          reason: "launch",
        }),
      ],
    );
    const devStaged = await stageProjectAgentMemory(
      db,
      {
        runId: devFollowupRunId,
        projectId,
        agentId: "project-team:developer",
        sessionKey: devAssignment.id,
      },
      false,
    );
    const complexStaged = await stageProjectAgentMemory(
      db,
      {
        runId: complexFollowupRunId,
        projectId,
        agentId: "project-team:developer-complex",
        sessionKey: complexAssignment.id,
      },
      false,
    );

    expect(devStaged.mode).toBe("vault");
    if (devStaged.mode === "vault") {
      expect(devStaged.text).toContain(
        "/memories/notes/designer-a11y-handoff.md",
      );
    }
    expect(complexStaged.mode).toBe("vault");
    if (complexStaged.mode === "vault") {
      expect(complexStaged.text ?? "").not.toContain(
        "/memories/notes/designer-a11y-handoff.md",
      );
    }

    // 3. ops uses read-only operational_v1 with no built-in schedule and no external writes.
    const ops = effectiveById.get("project-team:ops")!;

    expect(ops.parsed).toMatchObject({
      kind: "operational",
      completion: { contract: "operational_v1" },
      workspace: "none",
      mode: "session",
      triggers: ["manual", "cron"],
      riskTier: "read_only",
      platformMcp: false,
      memory: "none",
      capabilityProfile: { mcps: ["ops-telemetry"] },
    });
    expect(ops.parsed.prompt).toContain("never write");
    expect(ops.parsed.prompt).toContain("restart");

    const opsContract = buildOperationalContract(ops);

    expect(opsContract.required).toBe(true);
    expect(opsContract.provenance.resolvedRevision).toBe(
      installed.resolvedRevision,
    );

    // 4a. Missing/revoked ops-telemetry binding -> explicit blocked outcome with zero external writes.
    const blockedRunId = randomUUID();
    const blockedWs = await operationalWorkspace(db, {
      id: blockedRunId,
      projectId,
      agentWorkspace: "none",
      resultContract: opsContract,
    });

    await mkdir(blockedWs.cwd, { recursive: true });
    const blockedBaseline = await captureOperationalGeneration(
      db,
      blockedWs.cwd,
      await captureOperationalBaseline(db, blockedWs.cwd, "plain_directory"),
      [],
    );

    await db.insert(runs).values({
      id: blockedRunId,
      projectId,
      agentId: "project-team:ops",
      sourceAgentId: "project-team:ops",
      runKind: "agent",
      agentKind: "operational",
      agentWorkspace: "none",
      status: "Running",
      flowVersion: "agent",
      launchedAt: new Date(),
      activitySortAt: new Date(),
      activityTimestampProvenance: "launch",
      agentActivitySnapshot: buildAgentActivitySnapshot(
        "project-team:ops",
        ops,
      ),
      resultContract: opsContract,
      operationalIntegrityBaseline: blockedBaseline,
    });
    const missingBindingReport: OperationalResultV1 = {
      ...operationalBlockedFixture(),
      summary:
        "Required read-only ops-telemetry MCP binding is not configured for this project; no live check executed.",
      diagnostics: [
        {
          code: "missing_mcp_binding",
          severity: "error",
          operation: "ops-telemetry",
          message:
            "Project has no trusted read-only ops-telemetry MCP binding.",
          retryable: false,
          remediation:
            "Bind ops-telemetry to a project-approved read-only telemetry MCP in Project Settings.",
        },
      ],
    };
    const blockedRes = await finalizeAgentRun(blockedRunId, "Done", {
      db,
      finalText: `\`\`\`json maister:output\n${JSON.stringify(missingBindingReport)}\n\`\`\``,
    });

    expect(blockedRes.status).toBe("Failed");
    const blockedPublic = await loadRunPublicResult(db, blockedRunId);

    expect(blockedPublic?.operationalOutcome).toMatchObject({
      reportedOutcome: "blocked",
      effectiveOutcome: "blocked",
      successful: false,
    });

    // 4b. Bound read-only telemetry check -> valid operational_v1 finding with confirmed source and zero writes.
    const healthyRunId = randomUUID();
    const healthyWs = await operationalWorkspace(db, {
      id: healthyRunId,
      projectId,
      agentWorkspace: "none",
      resultContract: opsContract,
    });

    await mkdir(healthyWs.cwd, { recursive: true });
    const healthyBaseline = await captureOperationalGeneration(
      db,
      healthyWs.cwd,
      await captureOperationalBaseline(db, healthyWs.cwd, "plain_directory"),
      [],
    );

    await db.insert(runs).values({
      id: healthyRunId,
      projectId,
      agentId: "project-team:ops",
      sourceAgentId: "project-team:ops",
      runKind: "agent",
      agentKind: "operational",
      agentWorkspace: "none",
      status: "Running",
      flowVersion: "agent",
      launchedAt: new Date(),
      activitySortAt: new Date(),
      activityTimestampProvenance: "launch",
      agentActivitySnapshot: buildAgentActivitySnapshot(
        "project-team:ops",
        ops,
      ),
      resultContract: opsContract,
      operationalIntegrityBaseline: healthyBaseline,
    });
    const okReport: OperationalResultV1 = {
      ...operationalSuccessFixture(),
      summary:
        "Observed elevated 5xx rate on checkout-api (1.8% over 15m window); read-only diagnostic only, no restart or external write performed.",
      counts: {
        scanned: 3,
        attempted: 3,
        completed: 3,
        failed: 0,
        skipped: 0,
        created: 0,
      },
      references: [
        {
          kind: "other",
          id: "telemetry:window-2026-12-30T02:00Z",
          state: "confirmed",
        },
      ],
    };
    const okRes = await finalizeAgentRun(healthyRunId, "Done", {
      db,
      finalText: `\`\`\`json maister:output\n${JSON.stringify(okReport)}\n\`\`\``,
    });

    expect(okRes.status).toBe("Done");
    const okPublic = await loadRunPublicResult(db, healthyRunId);

    expect(okPublic?.operationalOutcome).toMatchObject({
      reportedOutcome: "success",
      effectiveOutcome: "success",
      successful: true,
    });
  });
});
