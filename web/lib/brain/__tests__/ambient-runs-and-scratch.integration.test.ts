import type { SessionUser } from "@/lib/authz";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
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

import {
  fakeEmbeddingClient,
  TEST_EMBEDDING_DIMENSIONS,
  TEST_EMBEDDING_MODEL,
} from "./helpers";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { parseAgentMemoryMutation } from "@/lib/agent-memory-vault/commands";
import { agentMemoryVaultLimits } from "@/lib/agent-memory-vault/limits";
import {
  applyVaultMutation,
  type VaultAccess,
} from "@/lib/agent-memory-vault/store";
import {
  AMBIENT_PROMPT_HEADER,
  resetAmbientFailureCache,
} from "@/lib/brain/ambient-context";
import { ensureEmbeddingIndex } from "@/lib/brain/embedding-index";
import { resetHybridSearchCircuitBreaker } from "@/lib/brain/hybrid-search";
import { authorizeRunMemoryContextAccess, loadRunInjectedMemoryForViewer } from "@/lib/brain/injected-memory-read";
import { readTranscriptPage } from "@/lib/runs/transcript-page";
import { createDirectKnowledgeRecord } from "@/lib/brain/knowledge-direct";
import { writeBrainSnapshot } from "@/lib/brain/recall";
import { retain } from "@/lib/brain/retain";
import { createCompanyGrants } from "@/lib/company/grants";
import * as schema from "@/lib/db/schema";
import { runFlow } from "@/lib/flows/runner";
import { runAgentStep } from "@/lib/flows/runner-agent";
import { acquireLock } from "@/lib/local-packages/lock";
import { buildFlowExportContract } from "@/lib/run-results/contract";
import {
  fakeExecutionHosts,
  fakeGraphHosts,
  type FakeCall,
} from "@/test-support/fake-execution-host";
import { seedActiveUser } from "@/test-support/librarian-seed";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  readyExecutionHostCapabilities,
  readySupervisorHealth,
} from "@/test-support/supervisor-health-fixture";
import { mkdtempReal } from "@/test-support/worktree-test-root";

const execFileAsync = promisify(execFile);

const authState = vi.hoisted(() => ({
  user: null as SessionUser | null,
}));

let database: StartedPostgresTestDb;
let tmpRoot: string;
let savedWorktreesRoot: string | undefined;
let savedRuntimeRoot: string | undefined;

vi.mock("@/lib/db/client", () => ({
  getDb: () => database.db,
  closeDb: async () => {},
}));

vi.mock("@/lib/authz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/authz")>();

  return {
    ...actual,
    requireActiveSession: vi.fn(async () => {
      if (!authState.user) {
        throw new Error("missing active session in test");
      }

      return authState.user;
    }),
    requireProjectAction: vi.fn(async () => undefined),
    requireProjectActionForUser: vi.fn(async () => undefined),
  };
});

vi.mock("@/lib/supervisor-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/supervisor-client")>()),
  checkSupervisorHealth: async () => readySupervisorHealth(),
  getExecutionHostCapabilities: async () => readyExecutionHostCapabilities(),
}));

let launchScratchRun: typeof import("@/lib/scratch-runs/service").launchScratchRun;
let sendScratchUserMessage: typeof import("@/lib/scratch-runs/service").sendScratchUserMessage;
let launchLocalPackageAssistant: typeof import("@/lib/scratch-runs/service").launchLocalPackageAssistant;
let sendLocalPackageAssistantMessage: typeof import("@/lib/scratch-runs/service").sendLocalPackageAssistantMessage;
let launchAgentRun: typeof import("@/lib/agents/launch").launchAgentRun;
let startAgentSession: typeof import("@/lib/agents/launch").startAgentSession;

async function initGitRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await execFileAsync("git", ["init", "-q", "-b", "main", dir]);
  await execFileAsync("git", ["-C", dir, "config", "user.email", "t@t.local"]);
  await execFileAsync("git", ["-C", dir, "config", "user.name", "Test"]);
  await execFileAsync("git", ["-C", dir, "config", "commit.gpgsign", "false"]);
  await writeFile(join(dir, "README.md"), "# test\n", "utf8");
  await execFileAsync("git", ["-C", dir, "add", "-A"]);
  await execFileAsync("git", ["-C", dir, "commit", "-q", "-m", "init"]);
}

async function seedAdminAndMember(): Promise<{
  adminId: string;
  userId: string;
  companyId: string;
}> {
  const adminId = await seedActiveUser(database.db, { role: "admin" });
  const userId = await seedActiveUser(database.db, { role: "member" });
  const companyRes = await database.db.execute(
    sql`SELECT id FROM companies LIMIT 1`,
  );
  const companyId = String(companyRes.rows[0]!.id);

  await createCompanyGrants(database.db, adminId, {
    principalKind: "user",
    principalId: userId,
    actions: ["knowledge:read", "knowledge:propose", "knowledge:review"],
    idempotencyKey: randomUUID(),
  });

  const [userRow] = await database.db
    .select()
    .from(schema.users)
    .where(eq(schema.users.id, userId));

  authState.user = {
    id: userRow!.id,
    email: userRow!.email,
    role: userRow!.role,
    accountStatus: userRow!.accountStatus,
    mustChangePassword: userRow!.mustChangePassword,
  };

  return { adminId, userId, companyId };
}

async function seedRunner(): Promise<string> {
  const runnerId = `r-${randomUUID().slice(0, 8)}`;

  await database.db
    .insert(schema.platformAcpRunners)
    .values(
      testPlatformRunnerRow(
        runnerId,
        "claude",
      ) as typeof schema.platformAcpRunners.$inferInsert,
    );
  await database.db
    .insert(schema.platformRuntimeSettings)
    .values({
      id: "singleton",
      defaultRunnerId: runnerId,
      ambientMemoryEnabled: true,
    })
    .onConflictDoUpdate({
      target: schema.platformRuntimeSettings.id,
      set: { defaultRunnerId: runnerId, ambientMemoryEnabled: true },
    });

  return runnerId;
}

async function seedProjectWithRepo(
  userId: string,
  opts?: { brainEnabled?: boolean },
): Promise<{
  projectId: string;
  slug: string;
  repoPath: string;
}> {
  const projectId = randomUUID();
  const slug = `amb-proj-${projectId.slice(0, 8)}`;
  const repoPath = join(tmpRoot, `repo-${projectId.slice(0, 8)}`);

  await initGitRepo(repoPath);

  await database.db.insert(schema.projects).values({
    id: projectId,
    slug,
    name: `Project ${slug}`,
    taskKey: `P${projectId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    repoPath,
    mainBranch: "main",
    branchPrefix: "maister/",
    maisterYamlPath: join(repoPath, "maister.yaml"),
    brainEnabled: opts?.brainEnabled ?? true,
  });

  await database.db.insert(schema.projectMembers).values({
    id: randomUUID(),
    projectId,
    userId,
    role: "owner",
  });

  return { projectId, slug, repoPath };
}

async function seedPackageAgent(
  projectId: string,
  opts: {
    canReadBrain: boolean;
    memoryEnabled?: boolean;
    stem?: string;
    workspace?: "none" | "repo_read" | "worktree";
  },
): Promise<{
  agentId: string;
  packageInstallId: string;
  packageName: string;
  installedPath: string;
}> {
  const stem = opts.stem ?? "worker";
  const packageName = `pkg-${randomUUID().slice(0, 8)}`;
  const installedPath = join(tmpRoot, packageName);

  await mkdir(join(installedPath, "maister-agents"), { recursive: true });
  await writeFile(
    join(installedPath, "maister-agents", `${stem}.md`),
    `---
name: ${stem}
description: Ambient test agent
workspace: ${opts.workspace ?? "none"}
mode: session
triggers:
  - manual
  - flow
risk_tier: read_only
---
Execute the assigned project work carefully.
`,
    "utf8",
  );

  const packageInstallId = randomUUID();

  await database.db.insert(schema.packageInstalls).values({
    id: packageInstallId,
    sourceUrl: `github.com/acme/${packageName}`,
    name: packageName,
    versionLabel: "v1.0.0",
    resolvedRevision: "a".repeat(40),
    manifest: { schemaVersion: 1, name: packageName },
    manifestDigest: "d".repeat(64),
    installedPath,
    packageStatus: "Installed",
    trustStatus: "trusted",
  });

  await database.db.insert(schema.projectPackageAttachments).values({
    id: randomUUID(),
    projectId,
    packageInstallId,
    packageName,
  });

  const agentId = `${packageName}:${stem}`;

  await database.db.insert(schema.agents).values({
    id: agentId,
    packageName,
    versionLabel: "v1.0.0",
    origin: "git",
    name: stem,
    description: "Ambient test agent",
    workspace: opts.workspace ?? "none",
    mode: "session",
    triggers: ["manual", "flow"],
    riskTier: "read_only",
    sourcePath: join(installedPath, "maister-agents", `${stem}.md`),
    enabled: true,
  });

  await database.db.insert(schema.agentProjectLinks).values({
    id: randomUUID(),
    agentId,
    projectId,
    canReadBrain: opts.canReadBrain,
    canWriteBrain: false,
    memoryEnabled: opts.memoryEnabled ?? false,
    enabled: true,
  });

  return { agentId, packageInstallId, packageName, installedPath };
}

beforeAll(async () => {
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "maister_ambient_runs_scratch",
  });
  await ensureEmbeddingIndex(
    database.db,
    TEST_EMBEDDING_MODEL,
    TEST_EMBEDDING_DIMENSIONS,
  );
  tmpRoot = await mkdtempReal("ambient-runs-scratch-");
  savedWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
  savedRuntimeRoot = process.env.MAISTER_RUNTIME_ROOT;
  process.env.MAISTER_WORKTREES_ROOT = join(tmpRoot, "worktrees");
  process.env.MAISTER_RUNTIME_ROOT = join(tmpRoot, "runtime");

  ({
    launchScratchRun,
    sendScratchUserMessage,
    launchLocalPackageAssistant,
    sendLocalPackageAssistantMessage,
  } = await import("@/lib/scratch-runs/service"));
  ({ launchAgentRun, startAgentSession } = await import("@/lib/agents/launch"));
}, 180_000);

afterAll(async () => {
  if (savedWorktreesRoot === undefined) {
    delete process.env.MAISTER_WORKTREES_ROOT;
  } else {
    process.env.MAISTER_WORKTREES_ROOT = savedWorktreesRoot;
  }
  if (savedRuntimeRoot === undefined) {
    delete process.env.MAISTER_RUNTIME_ROOT;
  } else {
    process.env.MAISTER_RUNTIME_ROOT = savedRuntimeRoot;
  }
  await rm(tmpRoot, { recursive: true, force: true });
  await database?.stop();
});

beforeEach(async () => {
  resetAmbientFailureCache();
  resetHybridSearchCircuitBreaker();
  await seedRunner();
});

afterEach(() => {
  authState.user = null;
});

describe("Task 13: Ambient injection for Flow runs", () => {
  it("injects Project Brain into initial Flow node prompt, syncs run.json, writes brain_snapshots bound to (run_id, node_attempt_id), keeps legacy knowledge_access null, and skips opt-out", async () => {
    const { userId } = await seedAdminAndMember();
    const { projectId, slug, repoPath } = await seedProjectWithRepo(userId);
    const runnerId = await seedRunner();

    await retain(
      projectId,
      {
        kind: "lesson",
        title: "Atomic Run Context Rule",
        content: "Always use atomicWriteJson when writing run.json artifacts.",
      },
      {},
      { db: database.db, client: fakeEmbeddingClient() },
    );

    const manifest = {
      schemaVersion: 1,
      name: "ambient-flow",
      nodes: [
        {
          id: "implement",
          type: "ai_coding",
          action: { prompt: "Fix {{ task.prompt }}" },
          transitions: { success: "done" },
        },
      ],
    };

    const flowId = randomUUID();
    const flowRevisionId = randomUUID();
    const taskId = randomUUID();
    const runId = randomUUID();
    const worktreePath = join(tmpRoot, `wt-${runId.slice(0, 8)}`);
    const runtimeRoot = join(tmpRoot, `rt-${runId.slice(0, 8)}`);

    await mkdir(worktreePath, { recursive: true });
    await mkdir(runtimeRoot, { recursive: true });

    await database.db.insert(schema.flowRevisions).values({
      id: flowRevisionId,
      flowRefId: "ambient-flow",
      source: "github.com/x/y",
      versionLabel: "v1.0.0",
      resolvedRevision: "b".repeat(40),
      manifestDigest: "c".repeat(64),
      manifest: manifest as Record<string, unknown>,
      schemaVersion: 1,
      installedPath: join(tmpRoot, "flow-pkg"),
      setupStatus: "not_required",
      packageStatus: "Installed",
      execTrust: "trusted",
    });

    await database.db.insert(schema.flows).values({
      id: flowId,
      projectId,
      flowRefId: "ambient-flow",
      source: "github.com/x/y",
      version: "v1.0.0",
      installedPath: join(tmpRoot, "flow-pkg"),
      manifest: manifest as Record<string, unknown>,
      schemaVersion: 1,
      enabledRevisionId: flowRevisionId,
    });

    await database.db.insert(schema.tasks).values({
      id: taskId,
      projectId,
      number: 1,
      title: "Fix atomicWriteJson bug",
      prompt: "Ensure atomicWriteJson is used for run.json.",
      flowId,
    });

    await database.db.insert(schema.runs).values({
      id: runId,
      taskId,
      projectId,
      flowId,
      flowRevisionId,
      flowVersion: "v1.0.0",
      status: "Running",
      brainContext: null,
    });

    await database.db.insert(schema.runSessions).values({
      id: randomUUID(),
      runId,
      sessionName: "default",
      runnerId,
      capabilityAgent: "claude",
      runnerSnapshot: {
        id: runnerId,
        adapter: "claude",
        capabilityAgent: "claude",
        model: "test-model",
        providerKind: "anthropic",
        provider: { kind: "anthropic" },
        permissionPolicy: "default",
      },
    });

    await database.db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId,
      projectId,
      branch: "maister/ambient-test",
      worktreePath,
      parentRepoPath: repoPath,
    });

    const sentPrompts: string[] = [];
    const { hosts, fake } = await fakeGraphHosts(database.db, runId, {
      text: "done",
    });

    fake.onCall("sendPrompt", (call: FakeCall) => {
      const payload = call.envelope?.payload as { prompt?: string } | undefined;

      if (payload?.prompt) sentPrompts.push(payload.prompt);
    });

    await runFlow(runId, {
      db: database.db,
      runtimeRoot,
      executionHosts: hosts,
    });

    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]).toContain(AMBIENT_PROMPT_HEADER);
    expect(sentPrompts[0]).toContain("Atomic Run Context Rule");

    const runJson = JSON.parse(
      await readFile(join(worktreePath, ".maister", "run.json"), "utf8"),
    ) as { brain?: Array<{ title: string }> };

    expect(
      runJson.brain?.some((b) => b.title === "Atomic Run Context Rule"),
    ).toBe(true);

    const [attempt] = await database.db
      .select()
      .from(schema.nodeAttempts)
      .where(eq(schema.nodeAttempts.runId, runId));

    expect(attempt?.resolvedPrompt).toContain(AMBIENT_PROMPT_HEADER);

    const snaps = await database.db.execute(sql`
      SELECT surface, node_attempt_id, retrieval_mode
      FROM brain_snapshots
      WHERE run_id = ${runId} AND node_attempt_id = ${attempt!.id}
    `);

    expect(snaps.rows).toHaveLength(1);
    expect(snaps.rows[0]?.surface).toBe("flow");

    const [runAfter] = await database.db
      .select({ knowledgeAccess: schema.runs.knowledgeAccess })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));

    expect(runAfter?.knowledgeAccess).toBeNull();

    // Explicit opt-out (`brainContext: false`) suppresses injection & snapshots
    const optOutRunId = randomUUID();
    const optOutWt = join(tmpRoot, `wt-${optOutRunId.slice(0, 8)}`);

    await mkdir(optOutWt, { recursive: true });
    await database.db.insert(schema.runs).values({
      id: optOutRunId,
      taskId,
      projectId,
      flowId,
      flowRevisionId,
      flowVersion: "v1.0.0",
      status: "Running",
      brainContext: false,
    });
    await database.db.insert(schema.runSessions).values({
      id: randomUUID(),
      runId: optOutRunId,
      sessionName: "default",
      runnerId,
      capabilityAgent: "claude",
      runnerSnapshot: {
        id: runnerId,
        adapter: "claude",
        capabilityAgent: "claude",
        model: "test-model",
        providerKind: "anthropic",
        provider: { kind: "anthropic" },
        permissionPolicy: "default",
      },
    });
    await database.db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId: optOutRunId,
      projectId,
      branch: "maister/ambient-optout",
      worktreePath: optOutWt,
      parentRepoPath: repoPath,
    });

    const optOutPrompts: string[] = [];
    const { hosts: optOutHosts, fake: optOutFake } = await fakeGraphHosts(
      database.db,
      optOutRunId,
      { text: "done" },
    );

    optOutFake.onCall("sendPrompt", (call: FakeCall) => {
      const payload = call.envelope?.payload as { prompt?: string } | undefined;

      if (payload?.prompt) optOutPrompts.push(payload.prompt);
    });

    await runFlow(optOutRunId, {
      db: database.db,
      runtimeRoot,
      executionHosts: optOutHosts,
    });

    expect(optOutPrompts[0]).not.toContain(AMBIENT_PROMPT_HEADER);
    const optOutSnaps = await database.db.execute(
      sql`SELECT count(*)::int AS n FROM brain_snapshots WHERE run_id = ${optOutRunId}`,
    );

    expect(Number(optOutSnaps.rows[0]?.n)).toBe(0);
    expect(slug).toBeTruthy();
  });

  it("commits runs.knowledge_access (schemaVersion=2 with vault refs) + brain_snapshots on native Flow step, and never duplicates on permission_resume or resumeSessionId", async () => {
    const { userId } = await seedAdminAndMember();
    const { projectId, slug, repoPath } = await seedProjectWithRepo(userId);
    const runnerId = await seedRunner();
    const agent = await seedPackageAgent(projectId, {
      canReadBrain: true,
      memoryEnabled: true,
      stem: "native-flow-agent",
    });

    const record = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId },
      {
        owner: { kind: "project", projectId },
        kind: "decision",
        title: "Native Flow Knowledge Rule",
        content:
          "Native Flow nodes enforce disclosure check into knowledge_access.",
        tags: ["native"],
        idempotencyKey: randomUUID(),
      },
    );

    await database.db.execute(sql`INSERT INTO agent_memory_cutover(generation) VALUES (1) ON CONFLICT DO NOTHING`);
    // Seed an Agent Memory Vault note for this agent
    const vaultInsert = await database.db.execute(sql`
      INSERT INTO agent_memory_vaults (project_id, agent_id)
      VALUES (${projectId}, ${agent.agentId})
      RETURNING id
    `);
    const vaultId = String(vaultInsert.rows[0]!.id);
    const vaultAccess: VaultAccess = {
      vaultId,
      principalKey: `user:${userId}`,
      actor: { kind: "human", userId },
      sourceProjectIds: [projectId],
      sourceRestrictions: [],
      writeAdmission: "apply",
      canRead: async () => true,
      capture: async () => {},
    };

    await applyVaultMutation(
      database.db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/notes/native-rule.md",
        file_text: "Native Flow Knowledge Rule disclosure check vault note.\n",
        requestKey: "native-vault-01",
        ifRevisionId: null,
        ifHash: null,
      }),
      async () => vaultAccess,
      agentMemoryVaultLimits({}),
    );

    const runId = randomUUID();
    const flowId = randomUUID();
    const taskId = randomUUID();
    const attemptId = randomUUID();
    const worktreePath = join(tmpRoot, `wt-native-${runId.slice(0, 8)}`);
    const runtimeRoot = join(tmpRoot, `rt-native-${runId.slice(0, 8)}`);

    await mkdir(worktreePath, { recursive: true });
    await mkdir(runtimeRoot, { recursive: true });

    const contract = buildFlowExportContract({
      flowRefId: "native-ambient-flow",
      resolvedRevision: "d".repeat(40),
      flowRevisionId: "rev-native",
      schemaPath: "./schemas/findings.v1.json",
      nativeContract: "evidence_findings_v1",
      schema: { schemaVersion: 1, fields: [] },
      sha256: "e".repeat(64),
      required: true,
      producerNodeIds: ["analyze"],
    });

    await database.db.insert(schema.flows).values({
      id: flowId,
      projectId,
      flowRefId: "native-ambient-flow",
      source: "github.com/x/y",
      version: "v1.0.0",
      installedPath: agent.installedPath,
      manifest: { schemaVersion: 1, name: "native-ambient-flow" },
      schemaVersion: 1,
    });
    await database.db.insert(schema.tasks).values({
      id: taskId,
      projectId,
      number: 2,
      title: "Native Flow disclosure check",
      prompt: "Apply Native Flow Knowledge Rule.",
      flowId,
    });
    await database.db.insert(schema.runs).values({
      id: runId,
      taskId,
      projectId,
      flowId,
      flowVersion: "v1.0.0",
      status: "Running",
      currentStepId: "analyze",
      resultContract: contract,
      knowledgeAccess: {
        schemaVersion: 1,
        state: "complete",
        generation: 1,
        restrictions: [],
      },
      brainContext: true,
    });
    await database.db.insert(schema.runSessions).values({
      id: randomUUID(),
      runId,
      sessionName: "default",
      runnerId,
      capabilityAgent: "claude",
      runnerSnapshot: {
        id: runnerId,
        adapter: "claude",
        capabilityAgent: "claude",
        model: "test-model",
        providerKind: "anthropic",
        provider: { kind: "anthropic" },
        permissionPolicy: "default",
      },
    });
    await database.db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId,
      projectId,
      branch: "maister/native-flow",
      worktreePath,
      parentRepoPath: repoPath,
    });
    await database.db.insert(schema.nodeAttempts).values({
      id: attemptId,
      runId,
      nodeId: "analyze",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Running",
    });

    const { hosts, fake } = await fakeGraphHosts(database.db, runId, {
      text: "Applied the native vault disclosure rule.\n```json maister:output\n{}\n```",
    });
    const sentPrompts: string[] = [];

    fake.onCall("sendPrompt", (call: FakeCall) => {
      const payload = call.envelope?.payload as { prompt?: string } | undefined;

      if (payload?.prompt) sentPrompts.push(payload.prompt);
    });

    const bound = await hosts.executionFor(runId);

    await bound.client.ensureWorkspace();

    await database.db
      .update(schema.nodeAttempts)
      .set({ executionAssignmentId: bound.client.assignment.id })
      .where(eq(schema.nodeAttempts.id, attemptId));

    const stepResult = await runAgentStep(
      {
        id: "analyze",
        type: "agent",
        mode: "new-session",
        prompt: "Analyze {{ task.prompt }}",
      },
      {
        db: database.db,
        runtimeRoot,
        projectSlug: slug,
        runId,
        stepId: "analyze",
        nodeAttemptId: attemptId,
        worktreePath,
        resultContract: contract,
        agentBinding: { id: agent.agentId },
        sessionName: "default",
        executor: { id: runnerId, agent: "claude", model: "test-model" },
        promptOwner: {
          variant: "node",
          nodeAttemptId: attemptId,
          promptOrdinal: 0,
        },
        context: {
          task: {
            id: taskId,
            title: "Native Flow disclosure check",
            prompt: "Apply Native Flow Knowledge Rule.",
            effectivePrompt: "Apply Native Flow Knowledge Rule.",
            clarifications: [],
            attemptNumber: 1,
          },
          run: { id: runId, attemptNumber: 1, projectSlug: slug },
          executor: { id: runnerId, agent: "claude", model: "test-model" },
          steps: {},
          env: {},
          artifacts: {},
        },
      },
      { client: bound.client, admin: bound.admin },
    );

    expect(stepResult.ok).toBe(true);
    expect(sentPrompts[0]).toContain(AMBIENT_PROMPT_HEADER);
    expect(sentPrompts[0]).toContain("Native Flow Knowledge Rule");
    expect(sentPrompts[0]).toContain("/memories/notes/native-rule.md");

    const [runAfter] = await database.db
      .select({ knowledgeAccess: schema.runs.knowledgeAccess })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));

    expect(runAfter?.knowledgeAccess).toMatchObject({
      schemaVersion: 2,
      state: "complete",
    });
    const restrictions = runAfter?.knowledgeAccess?.restrictions ?? [];

    expect(
      restrictions.some(
        (r) => r.kind === "record" && r.recordId === record.record.id,
      ),
    ).toBe(true);
    expect(restrictions.some((r) => r.kind === "agent_vault_revision_v1")).toBe(
      true,
    );

    const snaps = await database.db.execute(
      sql`SELECT surface, node_attempt_id FROM brain_snapshots WHERE run_id = ${runId} AND node_attempt_id = ${attemptId}`,
    );

    expect(snaps.rows).toHaveLength(1);
    expect(snaps.rows[0]?.surface).toBe("flow");

    // permission_resume must NOT inject ambient context or write brain_snapshots
    const resumeAttemptId = randomUUID();

    await database.db.insert(schema.nodeAttempts).values({
      id: resumeAttemptId,
      runId,
      nodeId: "analyze",
      nodeType: "ai_coding",
      attempt: 2,
      status: "Running",
      executionAssignmentId: bound.client.assignment.id,
    });
    await runAgentStep(
      {
        id: "analyze",
        type: "agent",
        mode: "new-session",
        prompt: "Analyze {{ task.prompt }}",
      },
      {
        db: database.db,
        runtimeRoot,
        projectSlug: slug,
        runId,
        stepId: "analyze",
        nodeAttemptId: resumeAttemptId,
        worktreePath,
        resultContract: contract,
        agentBinding: { id: agent.agentId },
        sessionName: "default",
        executor: { id: runnerId, agent: "claude", model: "test-model" },
        promptOwner: {
          variant: "permission_resume",
          nodeAttemptId: resumeAttemptId,
          promptOrdinal: 1,
          hitlRequestId: randomUUID(),
        },
        context: {
          task: {
            id: taskId,
            title: "Native Flow disclosure check",
            prompt: "Apply Native Flow Knowledge Rule.",
            effectivePrompt: "Apply Native Flow Knowledge Rule.",
            clarifications: [],
            attemptNumber: 1,
          },
          run: { id: runId, attemptNumber: 1, projectSlug: slug },
          executor: { id: runnerId, agent: "claude", model: "test-model" },
          steps: {},
          env: {},
          artifacts: {},
        },
      },
      { client: bound.client, admin: bound.admin },
    ).catch(() => {
      // Unparked synthetic permission_resume stops at admitNodePrompt after recording prompt transcript.
    });

    const [permAttempt] = await database.db
      .select({ resolvedPrompt: schema.nodeAttempts.resolvedPrompt })
      .from(schema.nodeAttempts)
      .where(eq(schema.nodeAttempts.id, resumeAttemptId));

    expect(permAttempt?.resolvedPrompt).toBeTruthy();
    expect(permAttempt?.resolvedPrompt ?? "").not.toContain(
      AMBIENT_PROMPT_HEADER,
    );

    // resumeSessionId must NOT duplicate ambient injection
    const resumedSessionAttemptId = randomUUID();

    await database.db.insert(schema.nodeAttempts).values({
      id: resumedSessionAttemptId,
      runId,
      nodeId: "analyze",
      nodeType: "ai_coding",
      attempt: 3,
      status: "Running",
      executionAssignmentId: bound.client.assignment.id,
    });
    await runAgentStep(
      {
        id: "analyze",
        type: "agent",
        mode: "new-session",
        prompt: "Analyze {{ task.prompt }}",
      },
      {
        db: database.db,
        runtimeRoot,
        projectSlug: slug,
        runId,
        stepId: "analyze",
        nodeAttemptId: resumedSessionAttemptId,
        worktreePath,
        resumeSessionId: "acp-prev-session",
        resultContract: contract,
        agentBinding: { id: agent.agentId },
        sessionName: "default",
        executor: { id: runnerId, agent: "claude", model: "test-model" },
        promptOwner: {
          variant: "node",
          nodeAttemptId: resumedSessionAttemptId,
          promptOrdinal: 0,
        },
        context: {
          task: {
            id: taskId,
            title: "Native Flow disclosure check",
            prompt: "Apply Native Flow Knowledge Rule.",
            effectivePrompt: "Apply Native Flow Knowledge Rule.",
            clarifications: [],
            attemptNumber: 1,
          },
          run: { id: runId, attemptNumber: 1, projectSlug: slug },
          executor: { id: runnerId, agent: "claude", model: "test-model" },
          steps: {},
          env: {},
          artifacts: {},
        },
      },
      { client: bound.client, admin: bound.admin },
    );

    expect(sentPrompts).toHaveLength(2);
    expect(sentPrompts[1]).not.toContain(AMBIENT_PROMPT_HEADER);
    const totalSnaps = await database.db.execute(
      sql`SELECT count(*)::int AS n FROM brain_snapshots WHERE run_id = ${runId}`,
    );

    expect(Number(totalSnaps.rows[0]?.n)).toBe(1);

    await writeBrainSnapshot(database.db, {
      projectId,
      runId,
      nodeAttemptId: attemptId,
      actorType: "agent",
      actorId: agent.agentId,
      trigger: "explicit",
      query: "lookup after the reply",
      rankerVersion: "hybrid-rrf-v2",
      returnedItems: [{ tier: "owned", itemId: record.record.id, score: 1 }],
    });
    const authorizedPage = await readTranscriptPage(userId, runId, {
      scope: "run",
    });
    expect(
      authorizedPage.messages.some(
        (m) =>
          m.role === "assistant" &&
          m.content.includes("Applied the native vault disclosure rule."),
      ),
    ).toBe(true);

    const original = authorizedPage.messages.find(
      (m) => m.content === sentPrompts[0],
    );

    expect(original).toMatchObject({
      role: "user",
      injectedMemory: { evidenceKind: "ambient" },
      additionalInjectedMemory: [{ evidenceKind: "vault_manifest" }],
    });
    expect(
      authorizedPage.messages
        .filter((m) => m.role === "assistant")
        .every((m) => !m.injectedMemory),
    ).toBe(true);
    const paged = await readTranscriptPage(userId, runId, {
      scope: "run",
      anchor: original!.id,
      limit: "1",
    });

    expect(paged.messages[0]).toEqual(original);
    const history = await loadRunInjectedMemoryForViewer(
      database.db,
      userId,
      runId,
    );

    expect(
      history.blocks.find((b) => b.evidenceKind === "explicit_lookup")
        ?.items[0],
    ).toMatchObject({
      masked: false,
      capturedText: false,
      excerpt: "",
      recordRevision: null,
    });

    await database.db.execute(sql`
      UPDATE brain_items SET visibility = 'restricted' WHERE id = ${record.record.id}
    `);
    await authorizeRunMemoryContextAccess(database.db, userId, runId);
    const masked = await loadRunInjectedMemoryForViewer(
      database.db,
      userId,
      runId,
    );
    expect(masked.blocks.flatMap((block) => block.items)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scope: "project", masked: true }),
        expect.objectContaining({ scope: "vault", masked: false }),
      ]),
    );
    expect(JSON.stringify(masked)).not.toContain(record.record.id);
    await expect(
      readTranscriptPage(userId, runId, { scope: "run" }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "knowledge_reference_unavailable" },
    });
  });
});

describe("Task 13: Ambient injection for Scratch runs (project-backed and project-less local-package)", () => {
  it("injects authorized Project + Company facts on initial and follow-up turns for project-backed Scratch runs", async () => {
    const { userId, companyId } = await seedAdminAndMember();
    const { projectId } = await seedProjectWithRepo(userId);

    await retain(
      projectId,
      {
        kind: "lesson",
        title: "Project Scratch Guideline",
        content:
          "Keep scratch branch migrations and deployment checklist reversible.",
      },
      {},
      { db: database.db, client: fakeEmbeddingClient() },
    );
    await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId },
      {
        owner: { kind: "company", companyId },
        kind: "procedure",
        title: "Company Scratch Deployment Checklist",
        content: "Verify stand health probes after reversible migration.",
        tags: ["deploy"],
        idempotencyKey: randomUUID(),
      },
    );

    const { hosts, fake } = await fakeExecutionHosts(database.db);
    const sentPrompts: string[] = [];

    fake.onCall("sendPrompt", (call: FakeCall) => {
      const payload = call.envelope?.payload as { prompt?: string } | undefined;

      if (payload?.prompt) sentPrompts.push(payload.prompt);
    });

    const gen = (
      await import("@/lib/scratch-runs/service")
    ).launchScratchRunStaged(
      {
        body: {
          projectId,
          baseBranch: "main",
          visibility: "project",
          prompt: "Check reversible migration and deployment checklist",
          reasoningEffort: "high",
          attachments: [],
        },
        userId,
      },
      { executionHosts: hosts },
    );
    let step = await gen.next();

    while (!step.done) step = await gen.next();
    const launched = step.value;

    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]).toContain(AMBIENT_PROMPT_HEADER);
    expect(sentPrompts[0]).toContain("Project Scratch Guideline");
    expect(sentPrompts[0]).toContain("Company Scratch Deployment Checklist");

    // Follow-up turn
    await sendScratchUserMessage({
      runId: launched.runId,
      body: {
        content: "Re-check deployment checklist for reversible migration",
        attachments: [],
      },
      executionHosts: hosts,
    });

    expect(sentPrompts).toHaveLength(2);
    expect(sentPrompts[1]).toContain(AMBIENT_PROMPT_HEADER);
    expect(sentPrompts[1]).toContain("Company Scratch Deployment Checklist");

    const snaps = await database.db.execute(sql`
      SELECT surface, project_id, company_id, scratch_message_id, scratch_turn_seq
      FROM brain_snapshots
      WHERE run_id = ${launched.runId}
      ORDER BY scratch_turn_seq ASC
    `);

    expect(snaps.rows).toHaveLength(2);
    expect(snaps.rows[0]).toMatchObject({
      surface: "scratch",
      project_id: projectId,
      company_id: null,
      scratch_turn_seq: 1,
    });
    expect(snaps.rows[0]?.scratch_message_id).toBeTruthy();
    expect(snaps.rows[1]).toMatchObject({
      surface: "scratch",
      project_id: projectId,
      company_id: null,
      scratch_turn_seq: 2,
    });
    const { GET } = await import("@/app/api/scratch-runs/[runId]/route");
    const derivedReply = "Derived reply with company deployment facts";

    await database.db.insert(schema.runMessages).values({
      id: randomUUID(),
      runId: launched.runId,
      sequence: 3,
      role: "assistant",
      content: derivedReply,
    });
    const readDetail = () =>
      GET(new Request(`http://localhost/api/scratch-runs/${launched.runId}`), {
        params: Promise.resolve({ runId: launched.runId }),
      });
    const authorResponse = await readDetail();

    expect(authorResponse.status).toBe(200);
    expect(await authorResponse.text()).toContain(derivedReply);

    const otherMember = await seedActiveUser(database.db, { role: "member" });
    await database.db.insert(schema.projectMembers).values({
      id: randomUUID(),
      projectId,
      userId: otherMember,
      role: "member",
    });
    const [other] = await database.db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, otherMember));

    authState.user = other!;
    const teammateResponse = await readDetail();

    expect(teammateResponse.status).toBe(404);
    expect(await teammateResponse.text()).not.toContain(derivedReply);

    const { GET: readMemoryContext } = await import(
      "@/app/api/runs/[runId]/memory-context/route"
    );
    const readMemory = () =>
      readMemoryContext(
        new NextRequest(
          `http://localhost/api/runs/${launched.runId}/memory-context`,
        ),
        { params: Promise.resolve({ runId: launched.runId }) },
      );

    expect((await readMemory()).status).toBe(200);
    await database.db
      .update(schema.scratchRuns)
      .set({ visibility: "private" })
      .where(eq(schema.scratchRuns.runId, launched.runId));
    expect((await readMemory()).status).toBe(404);
  });

  it("injects authorized Company facts on initial and follow-up turns for project-less local-package Scratch runs", async () => {
    const { userId, companyId } = await seedAdminAndMember();

    await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId },
      {
        owner: { kind: "company", companyId },
        kind: "procedure",
        title: "Local Package Authoring Standard",
        content: "Include compat.engine_min in every authored flow.yaml.",
        tags: ["authoring"],
        idempotencyKey: randomUUID(),
      },
    );

    const workingDir = join(tmpRoot, `lp-${randomUUID().slice(0, 8)}`);

    await initGitRepo(workingDir);
    const localPackageId = randomUUID();
    const sessionId = `sess-${randomUUID().slice(0, 8)}`;

    await database.db.insert(schema.localPackages).values({
      id: localPackageId,
      name: "Studio Flow Pkg",
      slug: `lp-${localPackageId.slice(0, 8)}`,
      workingDir,
      status: "active",
      branchName: "main",
      createdBy: userId,
    });
    await acquireLock(localPackageId, userId, sessionId, database.db);

    const { hosts, fake } = await fakeExecutionHosts(database.db);
    const sentPrompts: string[] = [];

    fake.onCall("sendPrompt", (call: FakeCall) => {
      const payload = call.envelope?.payload as { prompt?: string } | undefined;

      if (payload?.prompt) sentPrompts.push(payload.prompt);
    });

    const gen = (
      await import("@/lib/scratch-runs/service")
    ).launchLocalPackageAssistantStaged(
      {
        body: {
          localPackageId,
          sessionId,
          prompt: "Check flow.yaml authoring standard",
        },
        userId,
      },
      { executionHosts: hosts },
    );
    let step = await gen.next();

    while (!step.done) step = await gen.next();
    const launched = step.value;

    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]).toContain(AMBIENT_PROMPT_HEADER);
    expect(sentPrompts[0]).toContain("Local Package Authoring Standard");

    await sendLocalPackageAssistantMessage({
      runId: launched.runId,
      body: {
        localPackageId,
        sessionId,
        content: "Verify compat.engine_min in flow.yaml",
      },
      executionHosts: hosts,
    });

    expect(sentPrompts).toHaveLength(2);
    expect(sentPrompts[1]).toContain(AMBIENT_PROMPT_HEADER);
    expect(sentPrompts[1]).toContain("Local Package Authoring Standard");

    const snaps = await database.db.execute(sql`
      SELECT surface, project_id, company_id, scratch_message_id, scratch_turn_seq
      FROM brain_snapshots
      WHERE run_id = ${launched.runId}
      ORDER BY scratch_turn_seq ASC
    `);

    expect(snaps.rows).toHaveLength(2);
    expect(snaps.rows[0]).toMatchObject({
      surface: "scratch",
      project_id: null,
      company_id: null,
      scratch_turn_seq: 1,
    });
    expect(snaps.rows[1]).toMatchObject({
      surface: "scratch",
      project_id: null,
      company_id: null,
      scratch_turn_seq: 2,
    });
    expect(typeof launchLocalPackageAssistant).toBe("function");
    expect(typeof launchScratchRun).toBe("function");
  });
});

describe("Task 13: Ambient injection for Project standalone agents", () => {
  it("honors can_read_brain and runs.brain_context, injects alongside vaultBlock, records surface='agent' snapshots, and skips when can_read_brain=false", async () => {
    const { userId } = await seedAdminAndMember();
    const { projectId } = await seedProjectWithRepo(userId);

    await retain(
      projectId,
      {
        kind: "lesson",
        title: "Standalone Agent Rule",
        content: "Standalone agents check queue leases before releasing.",
      },
      {},
      { db: database.db, client: fakeEmbeddingClient() },
    );

    const allowedAgent = await seedPackageAgent(projectId, {
      canReadBrain: true,
      memoryEnabled: true,
      stem: "allowed-standalone",
      workspace: "none",
    });
    const blockedAgent = await seedPackageAgent(projectId, {
      canReadBrain: false,
      memoryEnabled: false,
      stem: "blocked-standalone",
      workspace: "none",
    });

    await database.db.execute(sql`
      INSERT INTO agent_memory_cutover (singleton, generation)
      VALUES (true, 1)
      ON CONFLICT DO NOTHING
    `);

    // Seed vault note for allowedAgent
    const vaultInsert = await database.db.execute(sql`
      INSERT INTO agent_memory_vaults (project_id, agent_id)
      VALUES (${projectId}, ${allowedAgent.agentId})
      RETURNING id
    `);
    const vaultId = String(vaultInsert.rows[0]!.id);

    await applyVaultMutation(
      database.db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/notes/agent-vault.md",
        file_text: "Vault private note for standalone agent.\n",
        requestKey: "standalone-vault-01",
        ifRevisionId: null,
        ifHash: null,
      }),
      async () => ({
        vaultId,
        principalKey: `user:${userId}`,
        actor: { kind: "human", userId },
        sourceProjectIds: [projectId],
        sourceRestrictions: [],
        writeAdmission: "apply",
        canRead: async () => true,
        capture: async () => {},
      }),
      agentMemoryVaultLimits({}),
    );

    const { hosts, fake } = await fakeExecutionHosts(database.db);
    const sentPrompts: string[] = [];

    fake.onCall("sendPrompt", (call: FakeCall) => {
      const payload = call.envelope?.payload as { prompt?: string } | undefined;

      if (payload?.prompt) sentPrompts.push(payload.prompt);
    });

    const startMod = await import("@/lib/scheduler/start-allocated-run");
    const tryStartSpy = vi
      .spyOn(startMod, "startAllocatedRun")
      .mockResolvedValue({ started: false, queuePosition: 0 });

    try {
      const allowedLaunch = await launchAgentRun({
        agentId: allowedAgent.agentId,
        projectId,
        trigger: {
          source: "manual",
          payload: { prompt: "Check queue leases before releasing" },
        },
        db: database.db,
      });

      if ("deduped" in allowedLaunch || "queued" in allowedLaunch) {
        throw new Error("expected allocated standalone launch");
      }

      await database.db
        .update(schema.runs)
        .set({ status: "Running" })
        .where(eq(schema.runs.id, allowedLaunch.runId));

      await startAgentSession(allowedLaunch.runId, {
        db: database.db,
        executionHosts: hosts,
      });

      expect(sentPrompts).toHaveLength(1);
      expect(sentPrompts[0]).toContain("/memories/notes/agent-vault.md");
      expect(sentPrompts[0]).toContain(AMBIENT_PROMPT_HEADER);
      expect(sentPrompts[0]).toContain("Standalone Agent Rule");

      const allowedSnaps = await database.db.execute(sql`
        SELECT surface, project_id, company_id
        FROM brain_snapshots
        WHERE run_id = ${allowedLaunch.runId}
      `);

      expect(allowedSnaps.rows).toHaveLength(1);
      expect(allowedSnaps.rows[0]).toMatchObject({
        surface: "agent",
        project_id: projectId,
        company_id: null,
      });

      const agentPage = await readTranscriptPage(userId, allowedLaunch.runId, {
        limit: "20",
      });

      expect(
        agentPage.messages.find(
          (m) =>
            m.role === "user" && m.content.includes("Standalone Agent Rule"),
        ),
      ).toMatchObject({
        injectedMemory: { evidenceKind: "ambient" },
      });
      // Legacy standalone run keeps knowledge_access NULL
      const [allowedRun] = await database.db
        .select({ knowledgeAccess: schema.runs.knowledgeAccess })
        .from(schema.runs)
        .where(eq(schema.runs.id, allowedLaunch.runId));

      expect(allowedRun?.knowledgeAccess).toBeNull();

      // can_read_brain = false skips Project Brain injection cleanly
      const blockedLaunch = await launchAgentRun({
        agentId: blockedAgent.agentId,
        projectId,
        trigger: {
          source: "manual",
          payload: { prompt: "Check queue leases before releasing" },
        },
        db: database.db,
      });

      if ("deduped" in blockedLaunch || "queued" in blockedLaunch) {
        throw new Error("expected allocated standalone launch");
      }

      await database.db
        .update(schema.runs)
        .set({ status: "Running" })
        .where(eq(schema.runs.id, blockedLaunch.runId));

      await startAgentSession(blockedLaunch.runId, {
        db: database.db,
        executionHosts: hosts,
      });

      expect(sentPrompts).toHaveLength(2);
      expect(sentPrompts[1]).not.toContain(AMBIENT_PROMPT_HEADER);
      expect(sentPrompts[1]).not.toContain("Standalone Agent Rule");

      const blockedSnaps = await database.db.execute(sql`
        SELECT count(*)::int AS n FROM brain_snapshots WHERE run_id = ${blockedLaunch.runId}
      `);

      expect(Number(blockedSnaps.rows[0]?.n)).toBe(0);

      // Native standalone project agent records agent_vault_revision_v1 in runs.knowledge_access
      // even for vault notes omitted from stageProjectAgentMemory's bounded tree.
      const savedVaultMaxChars = process.env.MAISTER_AGENT_MEMORY_MAX_CHARS;
      const savedVaultIndexMaxChars =
        process.env.MAISTER_AGENT_MEMORY_INDEX_MAX_CHARS;

      process.env.MAISTER_AGENT_MEMORY_MAX_CHARS = "2048";
      process.env.MAISTER_AGENT_MEMORY_INDEX_MAX_CHARS = "512";
      try {
        for (let i = 0; i < 45; i += 1) {
          const pad = String(i).padStart(2, "0");

          await applyVaultMutation(
            database.db,
            parseAgentMemoryMutation({
              command: "create",
              path: `/memories/notes/a-${pad}-overflow-padding-entry-for-budget-cap.md`,
              file_text: `Padding note ${pad}.\n`,
              requestKey: `standalone-pad-${pad}`,
              ifRevisionId: null,
              ifHash: null,
            }),
            async () => ({
              vaultId,
              principalKey: `user:${userId}`,
              actor: { kind: "human", userId },
              sourceProjectIds: [projectId],
              sourceRestrictions: [],
              writeAdmission: "apply",
              canRead: async () => true,
              capture: async () => {},
            }),
            agentMemoryVaultLimits({}),
          );
        }

        const unstagedTarget = await applyVaultMutation(
          database.db,
          parseAgentMemoryMutation({
            command: "create",
            path: "/memories/notes/z-unstaged-ambient-vault-target.md",
            file_text:
              "Queue lease fencing requires checking epoch monotonic token before release.\n",
            requestKey: "standalone-unstaged-target",
            ifRevisionId: null,
            ifHash: null,
          }),
          async () => ({
            vaultId,
            principalKey: `user:${userId}`,
            actor: { kind: "human", userId },
            sourceProjectIds: [projectId],
            sourceRestrictions: [],
            writeAdmission: "apply",
            canRead: async () => true,
            capture: async () => {},
          }),
          agentMemoryVaultLimits({}),
        );

        if (unstagedTarget.status !== "applied") {
          throw new Error("Expected unstaged vault note to apply");
        }
        const unstagedRevId = unstagedTarget.affected[0]!.revisionId;
        const unstagedNoteId = unstagedTarget.affected[0]!.noteId;

        const nativeLaunch = await launchAgentRun({
          agentId: allowedAgent.agentId,
          projectId,
          trigger: {
            source: "manual",
            payload: {
              prompt:
                "Verify queue lease fencing epoch monotonic token handling",
            },
          },
          db: database.db,
        });

        if ("deduped" in nativeLaunch || "queued" in nativeLaunch) {
          throw new Error("expected allocated native standalone launch");
        }

        await database.db
          .update(schema.runs)
          .set({
            status: "Running",
            knowledgeAccess: {
              schemaVersion: 1,
              state: "complete",
              generation: 1,
              restrictions: [],
            },
          })
          .where(eq(schema.runs.id, nativeLaunch.runId));

        await startAgentSession(nativeLaunch.runId, {
          db: database.db,
          executionHosts: hosts,
        });

        expect(sentPrompts.at(-1)).toContain(
          "/memories/notes/z-unstaged-ambient-vault-target.md",
        );

        const [nativeRun] = await database.db
          .select({ knowledgeAccess: schema.runs.knowledgeAccess })
          .from(schema.runs)
          .where(eq(schema.runs.id, nativeLaunch.runId));

        expect(nativeRun?.knowledgeAccess?.restrictions).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "agent_vault_revision_v1",
              vaultId,
              noteId: unstagedNoteId,
              revisionId: unstagedRevId,
            }),
          ]),
        );
      } finally {
        if (savedVaultMaxChars === undefined) {
          delete process.env.MAISTER_AGENT_MEMORY_MAX_CHARS;
        } else {
          process.env.MAISTER_AGENT_MEMORY_MAX_CHARS = savedVaultMaxChars;
        }
        if (savedVaultIndexMaxChars === undefined) {
          delete process.env.MAISTER_AGENT_MEMORY_INDEX_MAX_CHARS;
        } else {
          process.env.MAISTER_AGENT_MEMORY_INDEX_MAX_CHARS =
            savedVaultIndexMaxChars;
        }
      }
    } finally {
      tryStartSpy.mockRestore();
    }
  });
});
