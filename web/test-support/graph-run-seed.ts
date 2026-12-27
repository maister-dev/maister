import type { FlowRevisionExecTrust } from "@/lib/db/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";

import { seedProjectRow } from "./execution-host-seed";
import { fakeExecutionHosts } from "./fake-execution-host";
import { invocationFromEnvironment, registerRoot } from "./process-invocation";
import { vitestGraphRoot } from "./worktree-test-root";

import * as fullSchema from "@/lib/db/schema";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
  type TestRunnerAgent,
} from "@/lib/__tests__/runner-fixtures";

export const schema = fullSchema;

type GraphTask = typeof schema.tasks.$inferInsert;
type GraphRun = typeof schema.runs.$inferInsert;
type GraphIdentity = Readonly<{
  taskId: string;
  runId: string;
  projectId: string;
  flowId: string;
}>;

function graphTask(
  { taskId, projectId, flowId }: GraphIdentity,
  overrides: SeedGraphRunOptions["task"],
): GraphTask {
  return {
    number: 1,
    title: "t",
    prompt: "p",
    ...overrides,
    id: taskId,
    projectId,
    flowId,
  };
}

function graphRun(
  { runId, taskId, projectId, flowId }: GraphIdentity,
  overrides: SeedGraphRunOptions["run"],
): GraphRun {
  return {
    flowVersion: "v1.0.0",
    status: "Running",
    ...overrides,
    id: runId,
    taskId,
    projectId,
    flowId,
  };
}

export type SeedFlowRevisionOptions = {
  execTrust?: FlowRevisionExecTrust;
  resolvedRevision?: string;
  /** Also point flows.enabled_revision_id at the seeded revision. */
  enabledOnFlow?: boolean;
};

export type SeedWorkspaceOptions = {
  branch?: string;
  worktreePath?: string;
  parentRepoPath?: string;
  baseBranch?: string;
};

export type SeedGraphRunOptions = {
  flowRefId?: string;
  installedPath?: string;
  agent?: TestRunnerAgent;
  executorId?: string;
  /** projects.repo_path; also the default workspaces.parent_repo_path. */
  repoPath?: string;
  /** Seed a flow_revisions row and set runs.flow_revision_id to it. */
  flowRevision?: boolean | SeedFlowRevisionOptions;
  /** Extra/override columns for the tasks row. */
  task?: Readonly<Partial<Omit<GraphTask, "id" | "projectId" | "flowId">>>;
  /** Extra/override columns for the runs row. */
  run?: Readonly<
    Partial<Omit<GraphRun, "id" | "taskId" | "projectId" | "flowId">>
  >;
  /** Supply the historical INSERT when the runner schema predates the current writer. */
  insertRunner?: (
    runner: ReturnType<typeof testPlatformRunnerRow>,
  ) => Promise<void>;
  /** Supply the historical INSERT for task schemas predating the current writer. */
  insertTask?: (task: typeof schema.tasks.$inferInsert) => Promise<void>;
  /** Supply the historical INSERT when seeding a Run before current schema migrations. */
  insertRun?: (run: typeof schema.runs.$inferInsert) => Promise<void>;
  /** Session-less fixtures must install their own launch placement when needed. */
  session?: "default" | "absent";
  /** false skips the workspaces row. */
  workspace?: false | SeedWorkspaceOptions;
};

export type SeededGraphRun = {
  projectId: string;
  slug: string;
  executorId: string;
  flowId: string;
  flowRevisionId: string | undefined;
  taskId: string;
  runId: string;
  worktreePath: string;
  runtimeRoot: string;
  repoPath: string;
};

type GraphRows = Omit<SeededGraphRun, "worktreePath" | "runtimeRoot">;

async function insertGraphRows(
  db: NodePgDatabase,
  manifest: unknown,
  options: Omit<SeedGraphRunOptions, "workspace" | "session">,
  projectName: string,
): Promise<GraphRows> {
  const projectId = randomUUID();
  const slug = `proj-${projectId.slice(0, 8)}`;
  const executorId = options.executorId ?? randomUUID();
  const flowId = randomUUID();
  const taskId = randomUUID();
  const runId = randomUUID();
  const agent = options.agent ?? "claude";
  const flowRefId = options.flowRefId ?? "g";
  const installedPath = options.installedPath ?? `/tmp/flows/${flowRefId}`;
  const repoPath = options.repoPath ?? `/tmp/${slug}`;
  const flowRevision =
    options.flowRevision === true ? {} : options.flowRevision || undefined;
  const flowRevisionId = flowRevision === undefined ? undefined : randomUUID();

  const identity = { taskId, runId, projectId, flowId };
  const task = graphTask(identity, options.task);

  await seedProjectRow(db, {
    nextTaskNumber: task.number + 1,
    taskKey: `T${randomUUID().slice(0, 8)}`.toUpperCase(),
    id: projectId,
    slug,
    name: projectName,
    repoPath,
  });
  const runner = testPlatformRunnerRow(executorId, agent);

  if (options.insertRunner) await options.insertRunner(runner);
  else await db.insert(schema.platformAcpRunners).values(runner);

  // flows.enabled_revision_id references flow_revisions, so the revision row
  // goes first whenever it is seeded.
  if (flowRevision !== undefined && flowRevisionId !== undefined) {
    await db.insert(schema.flowRevisions).values({
      id: flowRevisionId,
      flowRefId,
      source: "github.com/x/y",
      versionLabel: "v1.0.0",
      resolvedRevision:
        flowRevision.resolvedRevision ?? randomUUID().replace(/-/g, ""),
      manifestDigest: "test-digest",
      manifest,
      schemaVersion: 1,
      installedPath,
      setupStatus: "not_required",
      packageStatus: "Installed",
      execTrust: flowRevision.execTrust ?? "trusted",
    });
  }
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId,
    source: "github.com/x/y",
    version: "v1.0.0",
    installedPath,
    manifest,
    schemaVersion: 1,
    ...(flowRevision?.enabledOnFlow
      ? { enabledRevisionId: flowRevisionId }
      : {}),
  });
  if (options.insertTask) await options.insertTask(task);
  else await db.insert(schema.tasks).values(task);
  const run = graphRun(identity, {
    ...(flowRevisionId === undefined ? {} : { flowRevisionId }),
    ...options.run,
  });

  if (options.insertRun) await options.insertRun(run);
  else await db.insert(schema.runs).values(run);

  return { ...identity, slug, executorId, flowRevisionId, repoPath };
}

/** Query projections consume committed rows without a live session or workspace. */
export function seedQueryGraph(
  db: NodePgDatabase,
  scenario: Readonly<{
    projectName: string;
    title: string;
    prompt: string;
    status: "Running" | "Review";
    currentStepId: string | null;
  }>,
): Promise<GraphIdentity> {
  const { title, prompt, status, currentStepId, projectName } = scenario;

  return db.transaction(async (tx) => {
    const { projectId, flowId, taskId, runId } = await insertGraphRows(
      tx,
      { schemaVersion: 1, name: "aif", nodes: [] },
      {
        flowRefId: "aif",
        task: { title, prompt },
        run: { status, currentStepId },
      },
      projectName,
    );

    return { projectId, flowId, taskId, runId };
  });
}

/**
 * Seeds the relational spine the graph-runner integration suites need before
 * calling runFlow: project → platform runner → [flow revision] → flow → task
 * → run → [run_session] → [workspace]. Defaults mirror the historical
 * per-file seed blocks; options carry the per-test deltas.
 */
export async function seedGraphRun(
  db: NodePgDatabase,
  manifest: unknown,
  options: SeedGraphRunOptions = {},
): Promise<SeededGraphRun> {
  const agent = options.agent ?? "claude";
  const workspace = options.workspace ?? {};

  const root = vitestGraphRoot();
  const created = await mkdir(root, { recursive: true, mode: 0o700 });
  const invocation = invocationFromEnvironment();

  if (created && invocation) await registerRoot(invocation, root, "worktrees");

  const worktreePath =
    (workspace === false ? undefined : workspace.worktreePath) ??
    (await mkdtemp(join(root, "wt-")));
  const runtimeRoot = await mkdtemp(join(root, "rt-"));
  const rows = await insertGraphRows(db, manifest, options, "Test");
  const { runId, projectId, executorId, repoPath } = rows;

  if (options.session !== "absent") {
    await db.insert(schema.runSessions).values({
      id: randomUUID(),
      runId,
      sessionName: "default",
      runnerId: executorId,
      capabilityAgent: agent,
      runnerSnapshot: testRunnerSnapshot(executorId, agent),
    });
  }
  if (workspace !== false) {
    await db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId,
      projectId,
      branch: "feature/test",
      worktreePath,
      parentRepoPath: repoPath,
      ...workspace,
    });
  }

  return { ...rows, worktreePath, runtimeRoot };
}

/** Seed the launch placement for a session-less graph fixture. The caller uses
 * no ACP transport; traversal still requires the same assignment as production.
 */
export async function seedPlacedGraphRun(
  db: NodePgDatabase,
  manifest: unknown,
  options: SeedGraphRunOptions = {},
): Promise<SeededGraphRun> {
  const seeded = await seedGraphRun(db, manifest, options);

  await fakeExecutionHosts(db, { runId: seeded.runId });

  return seeded;
}
