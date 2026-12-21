import "server-only";

import type {
  Flow as FlowRow,
  FlowRevisionExecTrust,
  PlatformAcpRunner,
  Run as RunRow,
  RunSession,
  RunnerSnapshot,
  Task as TaskRow,
  Workspace as WorkspaceRow,
} from "@/lib/db/schema";
import type { CapabilityAgent, FlowYamlV1 } from "@/lib/config.schema";
import type { AgentExecution } from "../runner-agent";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { CompanyFlowSessionContext } from "@/lib/agents/company-flow-session-context";
import type { NodeRestartCheckpoint } from "@/lib/runs/node-restart-types";

import { and, eq, isNull } from "drizzle-orm";

import { taskLaunchFlowAssetsPathForRun } from "@/lib/tasks/launch-flow-assets";
import { taskLaunchInputForRun } from "@/lib/tasks/launch-execution-input";
import {
  requireLegacyWorkspacePaths,
  type LegacyWorkspacePaths,
} from "@/lib/execution-host/legacy-workspace";
import { MaisterError, isMaisterError } from "@/lib/errors";
import {
  loadProjectAssignmentExecutionInput,
  projectAssignmentInputPrompt,
} from "@/lib/specialist-assignments/project-admission";
import { nativeDelegationExecutionInput } from "@/lib/orchestrator/native-input";
import { assertNativeWorkspaceMode } from "@/lib/brain/knowledge-workspace-policy";
import { isNativeFindingsContract } from "@/lib/run-results/contract";
import { runtimeRoot as configuredRuntimeRoot } from "@/lib/runtime-root";
import { requireRunProjectId } from "@/lib/runs/run-kind-invariants";
import * as schemaModule from "@/lib/db/schema";
import { COMPANY_RUNTIME_NAMESPACE, systemCachePath } from "@/lib/flow-paths";
import { parseExecutableStoredFlowManifest } from "@/lib/flows/manifest-parser";
import { loadCompanyFlowSessionContext } from "@/lib/agents/company-flow-session-context";

// FIXME(any): dual drizzle-orm peer-dep variants.
const {
  flowRevisions,
  flows,
  platformAcpRunners,
  projects,
  runs,
  runSessions,
  tasks,
  workspaces,
} = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
export type Db = any;

export type RunFlowOptions = {
  db?: Db;
  signal?: AbortSignal;
  runtimeRoot?: string;
  // ADR-166: the execution-host seam. `executionHosts` is what the graph
  // binds its driver generation on (defaults to a local-direct instance over
  // `db`); a prebound `execution` wins when a caller already holds one.
  executionHosts?: ExecutionHosts;
  execution?: AgentExecution;
  // A detached ACP resume driver already completed this node's action. Claim
  // the NeedsInput run and execute its normal finish pipeline without
  // re-dispatching the action.
  completedResume?: { targetStepId: string };
  // M19 crash-recover (ADR-034): set by driveResume when re-dispatching a
  // crashed `retry_safe` session-less node. The runner resumes FROM
  // `targetStepId` (re-runs that node once) under a single-winner claim that
  // CAS-clears `resume_started_at`, instead of no-op'ing.
  crashResume?: {
    targetStepId: string;
    freshSession?: true;
    checkpoint?: NodeRestartCheckpoint;
  };
  // M37 (ADR-098) T5.2: set by the orchestrator-resume domain-event consumer
  // after it wins the WaitingOnChildren → Running CAS (markResumedFromWait —
  // that IS the single-winner claim). The runner re-enters the parked
  // orchestrator node, reusing its NeedsInput ledger attempt and restoring the
  // coordinator's context via session/resume on the retained acp_session_id.
  orchestratorResume?: { targetStepId: string };
  // M41 (ADR-109): same WaitingOnChildren CAS/re-entry pattern for consensus.
  // Unlike orchestrator, consensus has no coordinator ACP session to resume; the
  // node re-enters to recollect settled drafts and continue verify/tally.
  consensusResume?: { targetStepId: string };
};

// M42 (ADR-114): a run's logical session — its concrete host runner snapshot and
// the resume handle (`acp_session_id`) for the ACP process serving it. Sourced
// from `run_sessions` (the sole source of truth); a legacy run with no rows maps
// the implicit `default` session onto the run-level runner snapshot.
export type LoadedRunSession = {
  sessionName: string;
  runner: RunnerSnapshot;
  acpSessionId: string | null;
  // ADR-166: the supervisor's session id written by the create ack — the key
  // for every host-bound session command (checkpoint on park, interrupts).
  hostSessionId: string | null;
  capabilityAgent: string | null;
  runnerResolutionTier: string | null;
};

export type LoadedProjectRun = {
  // Repository execution retains its admitted Task, project Flow and workspace.
  run: RunRow & { projectId: string };
  task: TaskRow;
  flow: FlowRow | null;
  executor: RunnerExecutor;
  manifest: FlowYamlV1;
  runner: RunnerSnapshot;
  // M42 (ADR-114): the run's session set keyed by session name; the per-node
  // dispatch resolves the node's session runner + resume handle from here.
  sessions: Map<string, LoadedRunSession>;
  workspace: WorkspaceRow & LegacyWorkspacePaths & {
    projectId: string;
    branch: string;
  };
  projectSlug: string;
  flowInstallPath: string;
  // M27/T-C8b: exec-trust of the pinned flow revision; gates stdio-MCP spawn.
  execTrust: FlowRevisionExecTrust;
  companyContext?: undefined;
};

export type LoadedAddressedProjectRun = Omit<LoadedProjectRun, "workspace"> & {
  workspace: WorkspaceRow & {
    ownershipKind: "host_owned";
    worktreePath: null;
    parentRepoPath: null;
    projectId: string;
    branch: string;
  };
};

export type LoadedRepositoryRun = LoadedProjectRun | LoadedAddressedProjectRun;

export type HostOwnedCompanyWorkspace = WorkspaceRow & {
  ownershipKind: "host_owned";
  worktreePath: null;
  parentRepoPath: null;
  projectId: null;
  companyId: string;
  branch: null;
};

export type LoadedCompanyRun = Omit<
  LoadedProjectRun,
  "run" | "task" | "flow" | "workspace" | "companyContext"
> & {
  run: CompanyFlowSessionContext["run"];
  task: null;
  flow: null;
  workspace: HostOwnedCompanyWorkspace | null;
  companyContext: CompanyFlowSessionContext;
};

export type LoadedAddressedCompanyRun = Omit<LoadedCompanyRun, "workspace"> & {
  workspace: HostOwnedCompanyWorkspace;
};

export type LoadedRun = LoadedRepositoryRun | LoadedCompanyRun;

/** The owner was read from the Run, but current company execution admission refused. */
export class CompanyFlowLoadFailure extends MaisterError {
  readonly runId: string;

  constructor(runId: string, cause: MaisterError) {
    super(cause.code, cause.message, { cause, details: cause.details });
    this.runId = runId;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isCompanyFlowRun(
  loaded: LoadedRun,
): loaded is LoadedCompanyRun {
  return loaded.companyContext !== undefined;
}

export function isAddressedCompanyFlow(
  loaded: LoadedRun,
): loaded is LoadedAddressedCompanyRun {
  return (
    isCompanyFlowRun(loaded) &&
    loaded.workspace !== null &&
    loaded.workspace.ownershipKind === "host_owned"
  );
}

export function requireRepositoryFlowRun(
  loaded: LoadedRun,
): LoadedRepositoryRun {
  if (isCompanyFlowRun(loaded))
    throw new MaisterError(
      "PRECONDITION",
      "Company result-only execution cannot use repository lifecycle operations",
    );

  return loaded;
}

/** A path-taking repository operation needs a legacy local checkout. */
export function requireProjectFlowRun(loaded: LoadedRun): LoadedProjectRun {
  const project = requireRepositoryFlowRun(loaded);

  return { ...project, workspace: requireLegacyWorkspacePaths(project.workspace) };
}

export async function loadProjectRun(
  db: Db,
  runId: string,
): Promise<LoadedProjectRun> {
  return requireProjectFlowRun(await loadRun(db, runId));
}

export async function loadRepositoryRun(db: Db, runId: string): Promise<LoadedRepositoryRun> {
  return requireRepositoryFlowRun(await loadRun(db, runId));
}

export function resolveFlowRuntimeRoot(override?: string): string {
  return override ?? configuredRuntimeRoot();
}

export function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export type RunnerExecutor = {
  id: string;
  executorRefId: string;
  agent: CapabilityAgent;
  model: string;
  env: Record<string, string> | null;
};

function runnerSnapshotFromRunner(row: PlatformAcpRunner): RunnerSnapshot {
  return {
    id: row.id,
    adapter: row.adapter,
    capabilityAgent: row.capabilityAgent,
    model: row.model,
    env: row.env,
    provider: row.provider,
    providerKind: row.provider.kind,
    permissionPolicy: row.permissionPolicy,
  };
}

export function executorFromRunnerSnapshot(
  snapshot: RunnerSnapshot,
): RunnerExecutor {
  return {
    id: snapshot.id,
    executorRefId: snapshot.id,
    agent: snapshot.capabilityAgent as RunnerExecutor["agent"],
    model: snapshot.model,
    env: null,
  };
}

// M42 (ADR-114): the run-level runner is resolved from the run's DEFAULT logical
// session (run_sessions), not the dropped run-level mirror columns. `source` is
// the default session's `{ runnerSnapshot, runnerId }`.
async function loadRunnerSnapshot(
  db: Db,
  source: { runnerSnapshot: RunnerSnapshot | null; runnerId: string | null },
  runId: string,
): Promise<RunnerSnapshot> {
  if (source.runnerSnapshot) return source.runnerSnapshot;

  if (source.runnerId) {
    const runnerRows: PlatformAcpRunner[] = await db
      .select()
      .from(platformAcpRunners)
      .where(eq(platformAcpRunners.id, source.runnerId));
    const runner = runnerRows[0];

    if (!runner) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        `ACP runner ${source.runnerId} not found for run ${runId}`,
      );
    }

    return runnerSnapshotFromRunner(runner);
  }

  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    `no ACP runner snapshot found for run ${runId}`,
  );
}

// Loads a run plus its task/flow/runner/workspace and resolves the manifest +
// bundle path from the IMMUTABLE pinned revision (M10, ADR-021). Shared by the
// graph runner (runner-graph.ts).
export async function loadRun(db: Db, runId: string): Promise<LoadedRun> {
  const runRows: RunRow[] = await db
    .select()
    .from(runs)
    .where(eq(runs.id, runId));
  const run = runRows[0];

  if (!run) {
    throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
  }
  if (run.companyId != null) {
    let context: CompanyFlowSessionContext;

    try {
      context = await db.transaction(
        (tx: Parameters<typeof loadCompanyFlowSessionContext>[0]) =>
          loadCompanyFlowSessionContext(tx, runId),
      );
    } catch (error) {
      if (run.runKind === "flow" && isMaisterError(error))
        throw new CompanyFlowLoadFailure(runId, error);
      throw error;
    }
    const primary = context.sessions.find(
      (session) => session.sessionName === context.primarySessionName,
    );

    if (!primary)
      throw new MaisterError(
        "CONFIG",
        "The company graph has no declared primary session",
      );
    const runner = primary.runnerSnapshot;
    const companyWorkspaceRows: WorkspaceRow[] = await db
      .select()
      .from(workspaces)
      .where(
        and(
          eq(workspaces.runId, runId),
          eq(workspaces.ownershipKind, "host_owned"),
          eq(workspaces.companyId, context.run.companyId),
          isNull(workspaces.removedAt),
        ),
      )
      .limit(1);
    const hostWorkspaceRow = companyWorkspaceRows[0];
    const companyWorkspace: HostOwnedCompanyWorkspace | null =
      hostWorkspaceRow &&
      hostWorkspaceRow.ownershipKind === "host_owned" &&
      hostWorkspaceRow.projectId === null &&
      hostWorkspaceRow.companyId === context.run.companyId &&
      hostWorkspaceRow.branch === null &&
      hostWorkspaceRow.worktreePath === null &&
      hostWorkspaceRow.parentRepoPath === null
        ? (hostWorkspaceRow as HostOwnedCompanyWorkspace)
        : null;

    return {
      run: context.run,
      task: null,
      flow: null,
      workspace: companyWorkspace,
      companyContext: context,
      manifest: context.manifest,
      executor: executorFromRunnerSnapshot(runner),
      runner,
      sessions: new Map(
        context.sessions.map((session) => [
          session.sessionName,
          {
            sessionName: session.sessionName,
            runner: session.runnerSnapshot,
            acpSessionId: session.acpSessionId,
            hostSessionId: session.hostSessionId,
            capabilityAgent: session.capabilityAgent,
            runnerResolutionTier: session.runnerResolutionTier,
          },
        ]),
      ),
      projectSlug: COMPANY_RUNTIME_NAMESPACE,
      flowInstallPath: context.flowInstallPath,
      execTrust: "trusted",
    };
  }
  if (
    run.knowledgeAccess != null ||
    isNativeFindingsContract(run.resultContract)
  )
    assertNativeWorkspaceMode(run.workspaceMode);

  const taskRows: TaskRow[] = await db
    .select()
    .from(tasks)
    .where(eq(tasks.id, run.taskId));
  const currentTask = taskRows[0];

  if (!currentTask) {
    throw new MaisterError("PRECONDITION", `task not found for run ${runId}`);
  }

  const frozenInput = await taskLaunchInputForRun(db, run);
  const task = frozenInput
    ? {
        ...currentTask,
        number: frozenInput.number,
        title: frozenInput.title,
        prompt: frozenInput.prompt,
        statementRevision: frozenInput.statementRevision,
        qualificationSourceVersion: frozenInput.sourceVersion,
      }
    : currentTask;

  const flowRows: FlowRow[] = await db
    .select()
    .from(flows)
    .where(eq(flows.id, run.flowId));
  const flow = flowRows[0] ?? null;

  // M42 (ADR-114): the run's logical sessions are the SOLE source of runner
  // truth. The run-level `runner`/`executor` (used by default-session nodes and
  // capability materialization) is the DEFAULT session's runner.
  const runSessionRows: RunSession[] = await db
    .select()
    .from(runSessions)
    .where(eq(runSessions.runId, runId));
  // Lifecycle evidence can retain a binding-only row. Its handles cannot
  // participate in dispatch because they have no runner provenance.
  const configuredRows = runSessionRows.filter(
    (row) => row.runnerSnapshot != null || row.runnerId != null,
  );
  const defaultRow =
    configuredRows.find((row) => row.sessionName === "default") ??
    configuredRows[0];
  const runner = await loadRunnerSnapshot(
    db,
    {
      runnerSnapshot: defaultRow?.runnerSnapshot ?? null,
      runnerId: defaultRow?.runnerId ?? null,
    },
    runId,
  );
  const executor = executorFromRunnerSnapshot(runner);

  const sessions = new Map<string, LoadedRunSession>(
    await Promise.all(
      configuredRows.map(async (row): Promise<[string, LoadedRunSession]> => [
        row.sessionName,
        {
          sessionName: row.sessionName,
          runner:
            row === defaultRow
              ? runner
              : await loadRunnerSnapshot(db, row, runId),
          acpSessionId: row.acpSessionId ?? null,
          hostSessionId: row.hostSessionId ?? null,
          capabilityAgent: row.capabilityAgent ?? null,
          runnerResolutionTier: row.runnerResolutionTier ?? null,
        },
      ]),
    ),
  );

  // An all-named Flow still needs a default runner context for non-ACP nodes.
  if (!sessions.has("default")) {
    sessions.set("default", {
      sessionName: "default",
      runner,
      acpSessionId: null,
      hostSessionId: null,
      capabilityAgent: null,
      runnerResolutionTier: null,
    });
  }

  const projectRows: Array<{ slug: string }> = await db
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, run.projectId));
  const projectSlug = projectRows[0]?.slug;

  if (!projectSlug) {
    throw new MaisterError(
      "PRECONDITION",
      `project not found for run ${runId}`,
    );
  }

  const workspaceRows: WorkspaceRow[] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.runId, runId));
  const workspaceRow = workspaceRows[0];

  if (!workspaceRow) {
    throw new MaisterError(
      "PRECONDITION",
      `workspace not found for run ${runId}`,
    );
  }
  if (workspaceRow.removedAt) {
    throw new MaisterError(
      "PRECONDITION",
      `workspace already removed for run ${runId}`,
    );
  }

  let manifest: FlowYamlV1;
  let flowInstallPath: string;
  // M27/T-C8b: a run with no pinned revision (legacy / pre-bridge) is treated as
  // exec-trusted (no stdio-MCP gate); a pinned revision carries its own axis.
  let execTrust: FlowRevisionExecTrust = "trusted";

  if (run.flowRevisionId) {
    const revisionRows: Array<{
      flowRefId: string;
      manifest: unknown;
      installedPath: string;
      execTrust: FlowRevisionExecTrust;
    }> = await db
      .select({
        flowRefId: flowRevisions.flowRefId,
        manifest: flowRevisions.manifest,
        installedPath: flowRevisions.installedPath,
        execTrust: flowRevisions.execTrust,
      })
      .from(flowRevisions)
      .where(eq(flowRevisions.id, run.flowRevisionId));
    const revision = revisionRows[0];

    if (!revision) {
      throw new MaisterError(
        "PRECONDITION",
        `pinned flow revision ${run.flowRevisionId} not found for run ${runId}`,
      );
    }

    manifest = parseExecutableStoredFlowManifest(revision.manifest, {
      code: "CONFIG",
      surface: "graph-runner-revision",
      manifestLabel: `flow revision ${run.flowRevisionId}`,
      flowRefId: revision.flowRefId,
      revision: run.flowRevision,
    });
    flowInstallPath =
      (await taskLaunchFlowAssetsPathForRun(db, run)) ?? revision.installedPath;
    execTrust = revision.execTrust;
  } else {
    if (!flow) {
      throw new MaisterError("PRECONDITION", `flow not found for run ${runId}`);
    }

    manifest = parseExecutableStoredFlowManifest(flow.manifest, {
      code: "CONFIG",
      surface: "graph-runner-flow",
      manifestLabel: `flow ${flow.flowRefId}`,
      flowRefId: flow.flowRefId,
      revision: run.flowRevision,
    });
    flowInstallPath = systemCachePath(flow.flowRefId, run.flowRevision);
  }

  const assignmentInput = await loadProjectAssignmentExecutionInput(db, run);
  const privateTask = assignmentInput
    ? {
        ...task,
        title: assignmentInput.snapshot.objectiveInput.objective,
        prompt: projectAssignmentInputPrompt(assignmentInput),
      }
    : executionTaskInput(run, task);

  const common = {
    // project_id is guaranteed (a flow run always has a project; ADR-097).
    run: { ...run, projectId: requireRunProjectId(run.projectId, runId) },
    task: privateTask,
    flow,
    manifest,
    executor,
    runner,
    sessions,
    projectSlug,
    flowInstallPath,
    execTrust,
  };

  if (
    workspaceRow.ownershipKind === "host_owned" &&
    workspaceRow.worktreePath === null &&
    workspaceRow.parentRepoPath === null
  ) {
    if (!workspaceRow.projectId || !workspaceRow.branch) {
      throw new MaisterError(
        "PRECONDITION",
        `project flow workspace ${workspaceRow.id} is missing projectId or branch`,
      );
    }
    return {
      ...common,
      workspace: {
        ...workspaceRow,
        ownershipKind: "host_owned",
        worktreePath: null,
        parentRepoPath: null,
        projectId: workspaceRow.projectId,
        branch: workspaceRow.branch,
      },
    };
  }

  return { ...common, workspace: requireLegacyWorkspacePaths(workspaceRow) };
}

/** The private witnessed request is execution input; the shared carrier remains safe metadata. */
function executionTaskInput(run: RunRow, task: TaskRow): TaskRow {
  const snapshot = run.delegationSnapshot;

  if (snapshot?.kind !== "flow" || snapshot.nativeInput === undefined)
    return task;
  const input = nativeDelegationExecutionInput(snapshot.nativeInput, {
    parentRunId: run.parentRunId,
    target: run.sourceAgentId
      ? { kind: "agent", id: run.sourceAgentId }
      : { kind: "flow", id: run.flowId! },
    knowledgeAccess: run.knowledgeAccess,
  });

  if (snapshot.carrierTaskId !== task.id)
    throw new MaisterError(
      "PRECONDITION",
      "The native Flow input does not match its frozen source and carrier binding",
    );

  return { ...task, title: input.title, prompt: input.prompt };
}

// Minimal authorization lookup for read paths that must not parse a stored
// manifest before project RBAC. Full `loadRun` remains the authoritative
// execution loader after this gate.
export async function loadRunProjectId(
  db: Db,
  runId: string,
): Promise<string | null> {
  const rows: Array<{ projectId: string | null }> = await db
    .select({ projectId: runs.projectId })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);

  return rows[0]?.projectId ?? null;
}
