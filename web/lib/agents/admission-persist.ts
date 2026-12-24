import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { SQL } from "drizzle-orm";
import type { RunnerResolution } from "@/lib/acp-runners/resolve";
import type { ExecutionHost } from "@/lib/db/schema";
import type {
  Db as ExecutionDb,
  ExecutionDbTransaction,
} from "@/lib/execution-host/db";
import type { ExecutionHostTransport } from "@/lib/execution-host";
import type { executionDataPlaneModeForHost } from "@/lib/execution-host/data-plane-capabilities";
import type { prepareInteractiveProjectPlacement } from "@/lib/execution-host/project-placement";
import type { readAddressedSharedRoot } from "@/lib/execution-host/workspace-preparation";
import type { compileOperationalPlacementDemand } from "@/lib/agents/operational-remote-launch";
import type { ConsensusDraftAdmission } from "@/lib/flows/graph/consensus/admission";
import type { NativeDelegationInput } from "@/lib/orchestrator/native-input-types";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";
import type { AcceptedTaskAgentLaunchExecution } from "@/lib/tasks/launch-agent-execution";
import type { TaskQualificationLaunchSnapshot } from "@/lib/tasks/qualification-types";
import type { AgentEventClaim } from "./event-claims";
import type { LaunchAgentRunInput, LoadedAgentContext } from "./launch-types";
import type { ScheduledAgentRequestSnapshot } from "./scheduled-request";

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";

import { resolveAgentContextExecutionPolicy } from "./launch-runtime";
import { linkInitialEventRun, lockAgentEventClaim } from "./event-claims";
import { packageSkillMaterializationRoots } from "./profile-mcp";
import { captureProjectAgentProfile } from "./project-instance-profile";
import { consensusDraftPayload } from "./prompt-builder";
import {
  agentWorkdirPath,
  agentWorktreeBranchName,
  sharedAgentWorktreeBranchName,
  sharedAgentWorktreePath,
} from "./workspace-paths";
import { resolveWorkspaceRefCommittish as resolveWorkspaceRefCommittishBase } from "./workspace-ref";

import { defaultRunSessionValues } from "@/lib/acp-runners/resolve";
import {
  buildAgentActivitySnapshot,
  withAgentComparisonScopes,
} from "@/lib/agents/activity-snapshot";
import { resolveAgentConfig } from "@/lib/agents/config";
import { buildOperationalContract } from "@/lib/agents/launch-contract";
import {
  assertAddressedPackageSkillsSupported,
  operationalLaunchLog,
  operationalResourceKindForWorkspace,
  resolveHostStoreIdInTx,
} from "@/lib/agents/operational-remote-launch";
import {
  concurrentQualificationReason,
  retryRefusal,
} from "@/lib/agents/retry-guards";
import {
  assertAgentRetryClaim,
  recordAgentRetrySuccessor,
} from "@/lib/agents/retry-ownership";
import { allocateAgentRetryWorktree } from "@/lib/agents/retry-allocation";
import { retryRecipeStrategy } from "@/lib/agents/retry-types";
import {
  liveAgentScheduleId,
  loadCronLaunchEvidence,
} from "@/lib/agents/scheduled-request-store";
import { resolveLaunchBrainContext } from "@/lib/brain/ambient-config";
import { assertNativeRunKnowledgeInputsInTransaction } from "@/lib/brain/knowledge-execution-access";
import { nativeKnowledgeCaptureAtLaunch } from "@/lib/brain/knowledge-launch-capture";
import { parseWorkspaceContextInputFiles } from "@/lib/context-mounts/addressed-capture";
import { captureAddressedAgentContexts } from "@/lib/context-mounts/addressed-capture";
import {
  nodeAttempts,
  operationalWorkspaceResources,
  runs,
  runSessions,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { queryErrorDiagnostics, redactQueryError } from "@/lib/db/pg-error";
import {
  lockProjectAutomationSource,
  scratchAutomationTriggerRunId,
} from "@/lib/domain-events/project-automation";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { mintPlacement } from "@/lib/execution-host";
import { draftRoundIdentity } from "@/lib/execution-host/consensus-command-admission";
import {
  lockDraftSource,
  type DraftSource,
} from "@/lib/execution-host/consensus-draft-workspace";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import {
  assertChildPlacement,
  assertInteractiveProjectPlacement,
} from "@/lib/execution-host/project-placement";
import { captureAddressedAgentPackages } from "@/lib/execution-host/workspace-input-capture";
import {
  observeSelectedWorkspaceRevision,
  reserveHostWorkspace,
} from "@/lib/execution-host/workspace-preparation";
import { assertConsensusDraftAdmission } from "@/lib/flows/graph/consensus/admission";
import {
  admitDelegatedChild,
  lockDelegationParent,
} from "@/lib/orchestrator/admission";
import { assertNativeAgentInputBinding } from "@/lib/orchestrator/native-input";
import { requireLocalProjectPath } from "@/lib/project-source";
import { assertRunKindInvariant } from "@/lib/runs/run-kind-invariants";
import { findSharedTreeWorkspace } from "@/lib/runs/shared-tree";
import { takeSchedulerLock } from "@/lib/scheduler";
import {
  listVisibleProjectBranches,
  resolveVisibleProjectBase,
} from "@/lib/scratch-runs/project-git-visibility";
import { cancelOpenAgentQuestionsForTaskInTransaction } from "@/lib/services/agent-question";
import {
  bindDelegatedWorkRunInTransaction,
  retainDelegatedWorkInTransaction,
} from "@/lib/specialist-assignments/delegated-intake";
import { prepareProjectAssignmentAdmission } from "@/lib/specialist-assignments/project-admission";
import {
  activateInitialSpecialistAssignmentRunInTransaction,
  linkSpecialistAssignmentRunInTransaction,
} from "@/lib/specialist-assignments/store";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { captureTaskAgentDefinition } from "@/lib/tasks/launch-agent-definition";
import { taskAgentPackageContentDigest } from "@/lib/tasks/launch-agent-resolution";
import { loadTaskQualificationInput } from "@/lib/tasks/qualification";
import { prepareTaskDeliveryAdmission } from "@/lib/tasks/qualification-admission";
import { addWorktree, listWorktrees, removeWorktree } from "@/lib/worktree";
import {
  ensureWorktreeProvenance,
  readWorktreeProvenanceMetadata,
} from "@/lib/worktree-provenance";

const log = pino({
  name: "agents-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

export type AdmissionLaunchInput = LaunchAgentRunInput &
  Readonly<{
    acceptedExecution?: AcceptedTaskAgentLaunchExecution;
    consensusAdmission?: ConsensusDraftAdmission;
    consensusDispatchDb?: ExecutionDb | NodePgDatabase;
  }>;

export type AdmissionTaskAdmission = Readonly<{
  snapshot: unknown;
  apply: (tx: ExecutionDb) => Promise<unknown>;
}>;

export type AdmissionSpecialistAssignment = NonNullable<
  LaunchAgentRunInput["specialistAssignment"]
>;

export type AgentRetryIntent = Awaited<
  ReturnType<typeof assertAgentRetryClaim>
>;

export type AdmissionReplacement = Extract<
  AgentRetryIntent["recipe"],
  { version: 2 }
>["replacement"];

export type AdmissionReplacementEvent =
  | NonNullable<AdmissionReplacement>["event"]
  | NonNullable<AdmissionReplacement>["comment"];

export type AdmissionPreflightContext = Readonly<{
  input: AdmissionLaunchInput;
  launchInput: AdmissionLaunchInput;
  acceptedExecution?: AcceptedTaskAgentLaunchExecution;
  ctx: LoadedAgentContext;
  nativeInput: NativeDelegationInput | null;
  retryIntent: AgentRetryIntent | null;
  replacement: AdmissionReplacement | undefined;
  replacementEvent: AdmissionReplacementEvent | undefined;
  specialistAssignment: AdmissionSpecialistAssignment | undefined;
  eventClaim: AgentEventClaim | null;
  scheduledRequestSnapshot: ScheduledAgentRequestSnapshot | null;
  cronEvidence: Awaited<ReturnType<typeof loadCronLaunchEvidence>> | null;
  participant: ReturnType<typeof consensusDraftPayload> | null;
  draftIdentity: {
    projectId: string;
    parentRunId: string;
    rootRunId: string;
    taskId: string | null;
    nodeId: string;
    participantId: string;
    nodeAttemptId: string;
  } | null;
  draftSource: DraftSource | null;
  isShared: boolean;
  sharedRoot: Awaited<ReturnType<typeof readAddressedSharedRoot>> | null;
  placementPolicy: TaskLaunchPlacementPolicy | null;
  resolution: RunnerResolution;
  taskAdmission: AdmissionTaskAdmission | null;
  runId: string;
  workspace: "none" | "repo_read" | "worktree";
  runnerIds: string[];
  previewConfig: Record<string, unknown>;
  workspaceDemand:
    | ReturnType<typeof compileOperationalPlacementDemand>
    | { agentId: string; readOnlyCheckout: boolean };
  inheritedPlacement: boolean;
  interactivePlacement: Awaited<
    ReturnType<typeof prepareInteractiveProjectPlacement>
  > | null;
  hostPreparesWorkspace: boolean;
  chainDepth: number;
  placementHost: ExecutionHost;
  executionDataPlaneMode: ReturnType<typeof executionDataPlaneModeForHost>;
  placementTransport: ExecutionHostTransport;
  taskQualificationSnapshot: TaskQualificationLaunchSnapshot | null;
  verifyQualificationSourceInTx?: (tx: ExecutionDb) => Promise<void>;
}>;

type WorkspaceInputFiles = Awaited<
  ReturnType<typeof captureAddressedAgentPackages>
>["files"];
type AddressedSkills = Awaited<
  ReturnType<typeof captureAddressedAgentPackages>
>["skills"];

export type WorktreeAllocationResult = Readonly<{
  worktreePath: string | null;
  branch: string | null;
  baseCommit: string | null;
  resolvedBranchBase: string | null;
  reuseSharedTree: boolean;
  allocatedWorktree: boolean;
  workspaceInputs: WorkspaceInputFiles;
  addressedInputs?: {
    files: WorkspaceInputFiles;
    skills: AddressedSkills;
  };
}>;

export type BuiltAdmittedRun = Readonly<{
  executionPolicy: ExecutionPolicy;
  agentConfig: Record<string, unknown> | null;
  runRow: Omit<
    typeof runs.$inferInsert,
    | "projectAgentProfile"
    | "agentScheduleId"
    | "knowledgeAccess"
    | "launchedAt"
    | "activitySortAt"
    | "agentActivitySnapshot"
    | "flowRevision"
  > & {
    launchedAt: SQL;
    activitySortAt: SQL;
    agentActivitySnapshot: NonNullable<
      (typeof runs.$inferInsert)["agentActivitySnapshot"]
    >;
    flowRevision: string;
  };
}>;

type AdmissionLocksResult =
  | Readonly<{ abort: true }>
  | Readonly<{
      abort: false;
      work:
        | Awaited<ReturnType<typeof retainDelegatedWorkInTransaction>>["work"]
        | null;
      assignmentCapture: Awaited<
        ReturnType<typeof prepareProjectAssignmentAdmission>
      > | null;
    }>;

export async function resolveWorkspaceRefCommittish(
  db: Parameters<typeof resolveWorkspaceRefCommittishBase>[0],
  args: Parameters<typeof resolveWorkspaceRefCommittishBase>[1],
): Promise<string> {
  return resolveWorkspaceRefCommittishBase(db, {
    ...args,
    ...(!args.observeRevision && !args.resolveLocalBase
      ? {
          resolveLocalBase: (ref: string) =>
            resolveVisibleProjectBase(
              {
                db: db as ExecutionDb,
                projectId: args.projectId,
                repoPath: requireLocalProjectPath(
                  args.repoPath,
                  "agents/resolve-workspace-ref",
                ),
                viewerUserId: null,
              },
              ref,
            ),
        }
      : {}),
  });
}

export function eventWinner(claim: AgentEventClaim): {
  deduped: true;
  triggerEventId: number;
  runId: string;
} {
  if (!claim.runId)
    throw new MaisterError("CONFLICT", "Event allocation has no receipt");

  return {
    deduped: true,
    triggerEventId: claim.externalEventId,
    runId: claim.runId,
  };
}

/**
 * The provenance owner of a shared tree THIS launch did not allocate.
 *
 * `ensureWorktreeProvenance` verifies the tree against an EXPECTED runId, so a
 * non-allocator must expect the owner's id, not its own. Both non-allocating
 * shared-tree paths — the orphan claim and the TOCTOU catch — used to keep
 * their own `runId` and were refused PRECONDITION "managed worktree provenance
 * conflicts with the delivery owner": a benign concurrent allocation reported
 * as an ownership violation. (The `treeRow` reuse branch is NOT routed here on
 * purpose — it has a better expectation, the allocator's row, and keeping it
 * preserves a real mismatch check.)
 *
 * Shared launches hold the worktree allocation mutex while adopting an
 * orphan. Missing provenance can therefore be installed for `fallbackRunId`
 * without racing another live shared allocator's installation.
 */
async function adoptExistingTreeOwner(
  worktreePath: string,
  fallbackRunId: string,
): Promise<string> {
  const existing = await readWorktreeProvenanceMetadata(worktreePath).catch(
    () => null,
  );

  return existing?.runId ?? fallbackRunId;
}

/** Validate retained private intent before accepting a new task launch decision. */
export async function nativeAgentLaunchInput(
  db: ExecutionDb,
  input: LaunchAgentRunInput,
): Promise<NativeDelegationInput | null> {
  const [task] = input.taskId
    ? await db
        .select({ delegationSpec: tasks.delegationSpec })
        .from(tasks)
        .where(
          and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
        )
    : [];

  return assertNativeAgentInputBinding({
    taskId: input.taskId ?? null,
    taskInput: task?.delegationSpec?.nativeInput,
    launchInput: input.nativeInput,
    parentRunId: input.parentRunId ?? null,
    agentId: input.agentId,
  });
}

export function buildConsensusTaskAdmission(
  consensusAdmission: ConsensusDraftAdmission,
  input: AdmissionLaunchInput,
): AdmissionTaskAdmission {
  return {
    snapshot: consensusAdmission.snapshot,
    apply: async (tx: ExecutionDb) => {
      await tx
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.id, consensusAdmission.snapshot.parent.parentRunId))
        .for("update");
      await tx
        .select({ id: nodeAttempts.id })
        .from(nodeAttempts)
        .where(
          eq(nodeAttempts.id, consensusAdmission.snapshot.parent.nodeAttemptId),
        )
        .for("update");
      await assertConsensusDraftAdmission(tx, consensusAdmission.snapshot, {
        projectId: input.projectId,
        taskId: input.taskId ?? null,
        parentRunId: input.parentRunId ?? null,
        rootRunId: input.rootRunId ?? null,
        agentId: input.agentId,
        triggerPayload: input.trigger.payload ?? null,
      });

      return consensusAdmission.snapshot;
    },
  };
}

export async function loadDefaultTaskAdmission(
  db: ExecutionDb,
  input: AdmissionLaunchInput,
  ctx: LoadedAgentContext,
): Promise<AdmissionTaskAdmission | null> {
  if (!input.taskId || ctx.effective.parsed.kind === "operational") return null;

  return prepareTaskDeliveryAdmission(db, {
    projectId: input.projectId,
    taskId: input.taskId,
  });
}

async function captureAddressedInputs(
  db: ExecutionDb,
  preflight: AdmissionPreflightContext,
): Promise<
  { files: WorkspaceInputFiles; skills: AddressedSkills } | undefined
> {
  const {
    input,
    acceptedExecution,
    ctx,
    resolution,
    placementTransport,
    runId,
  } = preflight;

  if (!preflight.hostPreparesWorkspace) return undefined;

  const definition = ctx.effective;
  const snapshot = acceptedExecution?.settings.agentSnapshot;
  const capture = definition.manifest?.spec?.capabilities?.length
    ? await captureTaskAgentDefinition({
        runId,
        agentId: input.agentId,
        definition,
        definitionSha256:
          snapshot?.definitionSha256 ??
          buildAgentActivitySnapshot(input.agentId, definition)
            .definitionSha256,
        packageContentDigest:
          snapshot?.packageContentDigest ??
          (await taskAgentPackageContentDigest(definition.installedPath)),
      })
    : null;

  let captured: { files: WorkspaceInputFiles; skills: AddressedSkills };

  try {
    const packageInputs = await captureAddressedAgentPackages(
      capture
        ? await packageSkillMaterializationRoots(
            capture.definition,
            db,
            input.projectId,
          )
        : [],
      definition.parsed.capabilityProfile?.skills,
    );

    captured = {
      files: [
        ...(await captureAddressedAgentContexts(
          db,
          input.projectId,
          input.agentId,
          placementTransport,
        )),
        ...packageInputs.files,
      ],
      skills: packageInputs.skills,
    };
  } finally {
    await capture?.release();
  }

  assertAddressedPackageSkillsSupported(
    resolution.runnerSnapshot.adapter,
    Boolean(captured.skills.length),
  );
  if (
    ctx.effective.parsed.taskQualification?.role === "qualifier" &&
    !captured.skills.some((s) => s.slug === "task-qualification")
  ) {
    operationalLaunchLog.warn(
      {
        runId,
        agentId: input.agentId,
        projectId: input.projectId,
        reason: "package_skill_view_integrity",
      },
      "remote qualifier launch refused: required task-qualification skill missing",
    );
    throw new MaisterError(
      "PRECONDITION",
      "Remote task qualification requires the packaged task-qualification skill",
      { details: { reason: "package_skill_view_integrity" } },
    );
  }

  return captured;
}

async function allocateSharedLocalWorktree(
  db: ExecutionDb,
  preflight: AdmissionPreflightContext,
  repoPath: string,
  gitSource: () => {
    db: ExecutionDb;
    projectId: string;
    repoPath: string;
    viewerUserId: null;
  },
  initialBranchBase: string,
): Promise<{
  worktreePath: string;
  branch: string;
  baseCommit: string | null;
  resolvedBranchBase: string | null;
  reuseSharedTree: boolean;
  allocatedWorktree: boolean;
}> {
  const { input, acceptedExecution, ctx, runId } = preflight;
  const rootRunId = input.rootRunId as string;
  let provenanceRunId: string = runId;
  let branch = sharedAgentWorktreeBranchName({
    prefix: ctx.project.branchPrefix,
    rootRunId,
  });
  const worktreePath = sharedAgentWorktreePath(ctx.project.slug, rootRunId);
  let baseCommit: string | null = null;
  let resolvedBranchBase: string | null = initialBranchBase;
  let reuseSharedTree = false;
  let allocatedWorktree = false;

  // F3 (ADR-102): the allocator-vs-reuser decision is DB-truth, NOT a bare
  // filesystem observation. A crash between addWorktree (git, outside the tx)
  // and the workspaces insert leaves an ORPHAN path on disk with no row;
  // trusting listWorktrees there made every later sibling "reuse" the path and
  // skip the insert, so the tree NEVER got a row (unresolvable for promote/diff/
  // GC). The `workspaces` row is the source of truth.
  const treeRow = await findSharedTreeWorkspace(db, rootRunId);

  if (treeRow) {
    // A row exists ⇒ a sibling genuinely allocated the tree. Reuse the dir,
    // own no row.
    reuseSharedTree = true;
    provenanceRunId = treeRow.runId;
    if (acceptedExecution) {
      const [sharedWorkspace] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, treeRow.id));

      if (
        !sharedWorkspace ||
        sharedWorkspace.baseCommit !==
          acceptedExecution.settings.agentSnapshot?.sharedRoot?.baseCommit
      )
        throw new MaisterError(
          "PRECONDITION",
          "Shared agent checkout seed differs from its accepted root",
          { details: { reason: "launch_workspace_changed" } },
        );
      baseCommit = sharedWorkspace.baseCommit;
      branch = sharedWorkspace.branch ?? branch;
      resolvedBranchBase = sharedWorkspace.targetBranch ?? resolvedBranchBase;
    }
  } else {
    // No row ⇒ THIS child owns the tree's row. Branch on whether the dir is
    // already present.
    const existing = await listWorktrees(repoPath);

    if (existing.some((w) => w.path === worktreePath)) {
      // ORPHAN-CLAIM: the path exists from a crashed prior allocation with no
      // surviving row. Reuse the dir (do NOT addWorktree — it would fail on the
      // existing path/branch) and claim the row below. The true base is lost;
      // promote/diff tolerate base_commit=null.
      baseCommit = null;
      provenanceRunId = await adoptExistingTreeOwner(
        worktreePath,
        provenanceRunId,
      );
      log.warn(
        { rootRunId, worktreePath },
        "shared tree orphan path claimed — no prior workspaces row",
      );
    } else {
      // ALLOCATOR: create the worktree.
      baseCommit =
        acceptedExecution?.settings.agentSnapshot?.sharedRoot?.baseCommit ??
        (await resolveVisibleProjectBase(gitSource(), resolvedBranchBase));

      try {
        await addWorktree({
          projectRepoPath: repoPath,
          worktreePath,
          branch,
          startPoint: baseCommit,
          provenance: {
            version: 2,
            runId,
            parentRepoPath: repoPath,
            projectId: ctx.project.id,
            branch,
            workspaceKind: "agent",
            createdAt: new Date().toISOString(),
          },
        });
        allocatedWorktree = true;
      } catch (err) {
        // M37 (ADR-100): a concurrent shared-mode sibling can allocate the tree
        // between the listWorktrees check and this add (TOCTOU). Re-check the
        // registry: if the path now exists, the sibling won the race — reuse the
        // dir and claim-as-orphan (base lost), letting the insert's
        // onConflictDoNothing arbitrate the single row. Otherwise it is a genuine
        // git failure → surface as a typed CONFLICT, never a raw 500.
        const after = await listWorktrees(repoPath);

        if (after.some((w) => w.path === worktreePath)) {
          baseCommit = null;
          provenanceRunId = await adoptExistingTreeOwner(
            worktreePath,
            provenanceRunId,
          );
        } else {
          throw new MaisterError(
            "CONFLICT",
            `shared worktree allocation failed for tree ${rootRunId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }
  }

  // Same leak class as the chain-depth gate above, and the ONE step here
  // that cannot be hoisted before the allocation — it verifies provenance ON
  // the created tree. Its PRECONDITION/CONFLICT throws sit before the
  // insert's compensating cleanup, so an allocator that fails here would
  // strand a tree with no `runs`/`workspaces` row. The `allocatedWorktree`
  // guard keeps F3 intact: a reused (sibling-owned) or orphan-claimed dir is
  // never removed.
  try {
    await ensureWorktreeProvenance({
      worktreePath,
      metadata: { runId: provenanceRunId },
    });
  } catch (err) {
    if (allocatedWorktree) {
      await removeWorktree({
        projectRepoPath: repoPath,
        worktreePath,
      }).catch(() => undefined);
    }
    throw err;
  }

  // M37 (ADR-102): record the allocator-vs-reuser decision for the shared
  // tree. The allocator/claimer owns the single `workspaces` row (UNIQUE
  // worktree_path, inserted with onConflictDoNothing); a reuser child gets none
  // and the tree is resolved by root_run_id at promote.
  log.info(
    {
      rootRunId: input.rootRunId,
      worktreePath,
      branch,
      decision: reuseSharedTree ? "reuse" : "allocate",
    },
    reuseSharedTree
      ? "shared worktree tree reused by sibling (no workspaces row of its own)"
      : "shared worktree tree allocated (this child owns the workspaces row)",
  );

  return {
    worktreePath,
    branch,
    baseCommit,
    resolvedBranchBase,
    reuseSharedTree,
    allocatedWorktree,
  };
}

/**
 * Stage (c): capture addressed host inputs or allocate local worktree checkout
 * (ONLY local `!hostPreparesWorkspace` worktree allocation & provenance check runs before tx).
 */
export async function allocateLocalWorktreeIfNeeded(
  db: ExecutionDb,
  preflight: AdmissionPreflightContext,
): Promise<WorktreeAllocationResult> {
  const {
    input,
    acceptedExecution,
    ctx,
    replacement,
    draftSource,
    isShared,
    runId,
    workspace,
    hostPreparesWorkspace,
    placementTransport,
    taskQualificationSnapshot,
  } = preflight;
  const addressedInputs = await captureAddressedInputs(db, preflight);
  const workspaceInputs = addressedInputs?.files ?? [];
  let worktreePath: string | null = null;
  let branch: string | null = null;
  let baseCommit: string | null = null;
  // ADR-106: the resolved worktree base (instance → recommended → project main);
  // forks the worktree and is the promote target on the workspaces row. Stays
  // project main for non-worktree modes (unused there).
  let resolvedBranchBase: string | null = ctx.project.mainBranch;
  // M37 Phase 10 (ADR-099): a shared-mode child whose tree a sibling already
  // allocated reuses that tree — it gets NO workspaces row of its own (the
  // worktree_path column is UNIQUE; the allocating sibling owns the record).
  // startAgentSession recomputes the shared cwd from workspace_mode + rootRunId.
  let reuseSharedTree = false;
  // F3 (ADR-102): true ONLY when THIS launch actually ran addWorktree (an
  // allocator). The teardown on a deduped/failed insert must remove only a dir we
  // created — never a reused tree (sibling-owned) NOR an orphan dir we merely
  // claimed (a crashed prior launch's work).
  let allocatedWorktree = false;

  if (hostPreparesWorkspace) {
    resolvedBranchBase =
      draftSource?.branch ??
      acceptedExecution?.settings.baseBranch ??
      replacement?.worktree?.baseBranch ??
      (taskQualificationSnapshot?.role === "qualifier"
        ? taskQualificationSnapshot.target
        : null) ??
      ctx.link.branchBase ??
      ctx.effective.parsed.recommended?.branch_base ??
      ctx.project.mainBranch;
    if (workspace !== "none" && !isShared) {
      const observeRevision = (ref: string) =>
        observeSelectedWorkspaceRevision(
          input.projectId,
          ref,
          placementTransport,
        );

      baseCommit =
        draftSource?.commit ??
        acceptedExecution?.settings.baseCommit ??
        replacement?.worktree?.baseCommit ??
        replacement?.readOnly?.commit ??
        (ctx.effective.parsed.workspaceRef
          ? await resolveWorkspaceRefCommittish(db, {
              agentId: input.agentId,
              projectId: input.projectId,
              workspaceRef: ctx.effective.parsed.workspaceRef,
              taskQualificationSnapshot,
              repoPath: ctx.project.repoPath,
              observeRevision,
              trigger: input.trigger,
            })
          : await observeRevision(
              resolvedBranchBase ?? ctx.project.mainBranch,
            ));
    }
    branch =
      workspace === "worktree"
        ? ctx.effective.parsed.kind === "operational"
          ? `maister-op/${runId}`
          : (acceptedExecution?.claim.identity.branch ??
            agentWorktreeBranchName({
              prefix: ctx.project.branchPrefix ?? "maister/",
              agentId: input.agentId,
              runId,
            }))
        : resolvedBranchBase;
  } else if (workspace === "worktree") {
    const repoPath = requireLocalProjectPath(
      ctx.project.repoPath,
      "agents/launch",
    );
    const gitSource = () => ({
      db,
      projectId: input.projectId,
      repoPath,
      viewerUserId: null,
    });
    // ADR-106: resolve the worktree base — instance link override → agent
    // recommended → project main — and validate a DECLARED (non-fallback) base
    // against the project's branches BEFORE any git side-effect, so an unknown
    // ref is a clean PRECONDITION rather than a raw git failure.
    const declaredBranchBase =
      ctx.link.branchBase ??
      ctx.effective.parsed.recommended?.branch_base ??
      null;

    resolvedBranchBase = declaredBranchBase ?? ctx.project.mainBranch;
    if (replacement?.worktree)
      resolvedBranchBase = replacement.worktree.baseBranch;

    if (declaredBranchBase && !acceptedExecution && !replacement?.worktree) {
      const knownBranches = new Set(
        await listVisibleProjectBranches(gitSource()),
      );

      if (!knownBranches.has(declaredBranchBase)) {
        throw new MaisterError(
          "PRECONDITION",
          `branch base "${declaredBranchBase}" does not exist in ${ctx.project.slug}`,
        );
      }
    }

    if (acceptedExecution && !isShared) {
      const identity = acceptedExecution.claim.identity;

      if (!identity.branch || !acceptedExecution.settings.baseCommit)
        throw new MaisterError(
          "PRECONDITION",
          "Accepted agent checkout identity is incomplete",
          { details: { reason: "launch_agent_snapshot_incomplete" } },
        );
      branch = identity.branch;
      worktreePath = identity.worktreePath;
      baseCommit = acceptedExecution.settings.baseCommit;
      resolvedBranchBase = acceptedExecution.settings.baseBranch;
    } else if (isShared) {
      const shared = await allocateSharedLocalWorktree(
        db,
        preflight,
        repoPath,
        gitSource,
        resolvedBranchBase,
      );

      worktreePath = shared.worktreePath;
      branch = shared.branch;
      baseCommit = shared.baseCommit;
      resolvedBranchBase = shared.resolvedBranchBase;
      reuseSharedTree = shared.reuseSharedTree;
      allocatedWorktree = shared.allocatedWorktree;
    } else {
      branch = agentWorktreeBranchName({
        prefix: ctx.project.branchPrefix ?? "maister/",
        agentId: input.agentId,
        runId,
      });
      worktreePath = agentWorkdirPath(ctx.project.slug, runId);
      const pinnedBaseCommit: string =
        replacement?.worktree?.baseCommit ??
        (await resolveVisibleProjectBase(
          gitSource(),
          resolvedBranchBase ?? ctx.project.mainBranch,
        ));

      baseCommit = pinnedBaseCommit;
      if (input.retryClaim) {
        await allocateAgentRetryWorktree(db, input.retryClaim, {
          runId,
          projectId: input.projectId,
          repositoryPath: repoPath,
          path: worktreePath,
          branch,
          baseCommit: pinnedBaseCommit,
        });
      } else {
        await addWorktree({
          projectRepoPath: repoPath,
          worktreePath,
          branch,
          startPoint: pinnedBaseCommit,
          provenance: {
            version: 2,
            runId,
            parentRepoPath: repoPath,
            projectId: ctx.project.id,
            branch,
            workspaceKind: "agent",
            createdAt: new Date().toISOString(),
          },
        });
      }
      allocatedWorktree = true;
    }
  }

  return {
    worktreePath,
    branch,
    baseCommit,
    resolvedBranchBase,
    reuseSharedTree,
    allocatedWorktree,
    workspaceInputs,
    addressedInputs,
  };
}

export async function buildAdmittedRunRow(
  db: ExecutionDb,
  preflight: AdmissionPreflightContext,
): Promise<BuiltAdmittedRun> {
  const {
    input,
    acceptedExecution,
    ctx,
    nativeInput,
    retryIntent,
    specialistAssignment,
    eventClaim,
    scheduledRequestSnapshot,
    draftSource,
    resolution,
    taskAdmission,
    runId,
    workspace,
    chainDepth,
    placementHost,
    executionDataPlaneMode,
    taskQualificationSnapshot,
  } = preflight;

  // M39 Phase 5 (ADR-106): resolve the effective runner policy (autoApply →
  // B1/B2 axes, onBudgetBreach → the budget-terminal axis) in the Q3 order
  // instance-override → agent recommended → project execution-policy default
  // (then the supervised floor), and snapshot it onto the run so the budget
  // watchdog + HITL boundary read the snapshot (never a post-launch projection).
  // The project base is load-bearing: it carries the budget axis the agent
  // recommendation never declares, so a project token ceiling actually binds an
  // agent run.
  const executionPolicy =
    acceptedExecution?.settings.executionPolicy ??
    retryIntent?.recipe.policy ??
    resolveAgentContextExecutionPolicy(ctx);

  // ADR-111 (D5): resolve the effective agent config ONCE here and snapshot it
  // onto the run row. buildAgentPrompt reads THIS snapshot at spawn — never
  // re-resolving from the (mutable) definition/link. null when the agent
  // declares no config (the column stays null).
  const resolvedConfig =
    acceptedExecution?.configuration ??
    retryIntent?.recipe.configuration ??
    resolveAgentConfig(
      ctx.effective.parsed.config,
      input.externalAdmission
        ? { ...ctx.link.config, ...input.externalAdmission.configuration }
        : ((ctx.link.config as Record<string, unknown> | null) ?? null),
    );
  const agentConfig =
    Object.keys(resolvedConfig).length > 0 ? resolvedConfig : null;

  log.debug(
    {
      runId,
      agentId: input.agentId,
      configKeys: agentConfig ? Object.keys(agentConfig) : [],
    },
    "[ADR-111] resolved agent config snapshot",
  );

  const resolvedBrainContext = await resolveLaunchBrainContext(db, {
    projectId: input.projectId,
    flowOrAgentDefault: ctx.effective.parsed.ambientMemoryEnabled,
    runOverride: input.brainContext ?? null,
  });
  const runRow: BuiltAdmittedRun["runRow"] = {
    id: runId,
    runKind: "agent" as const,
    agentKind: ctx.effective.parsed.kind,
    sourceAgentId: input.agentId,
    launchedAt: sql`CURRENT_TIMESTAMP`,
    activitySortAt: sql`CURRENT_TIMESTAMP`,
    activityTimestampProvenance: "launch" as const,
    agentActivitySnapshot: withAgentComparisonScopes(
      {
        ...buildAgentActivitySnapshot(input.agentId, ctx.effective),
        ...(retryIntent
          ? {
              retryOrigin: {
                sourceRunId: retryIntent.sourceRunId,
                intentId: retryIntent.id,
                originalEventId: retryIntent.recipe.trigger.eventId,
                strategy: retryRecipeStrategy(retryIntent.recipe),
              },
            }
          : {}),
      },
      {
        configuration: agentConfig,
        operationalContract: ctx.effective.parsed.completion?.contract,
        trigger: input.trigger,
        taskId: input.taskId ?? null,
        runner: resolution.runnerSnapshot,
        workspace,
        hostId: placementHost.id,
      },
    ),
    executionDataPlaneMode,
    agentChainDepth: chainDepth,
    agentId: input.agentId,
    retryOfRunId: retryIntent?.sourceRunId ?? null,
    executionPolicy,
    agentConfig,
    triggerSource: input.trigger.source,
    triggerEventId: input.trigger.eventId ?? null,
    agentEventClaimId: eventClaim?.id ?? null,
    triggerPayload: input.trigger.payload ?? null,
    scheduledRequestSnapshot,
    agentWorkspace: workspace,
    taskId: input.taskId ?? null,
    taskAdmissionSnapshot:
      (taskAdmission?.snapshot as (typeof runs.$inferInsert)["taskAdmissionSnapshot"]) ??
      null,
    taskLaunchIntentId: acceptedExecution?.intent.id ?? null,
    ...(acceptedExecution
      ? {
          deliveryPolicySnapshot: acceptedExecution.settings
            .deliveryPolicy as (typeof runs.$inferInsert)["deliveryPolicySnapshot"],
        }
      : {}),
    ...(acceptedExecution
      ? {
          promotionHold: acceptedExecution.settings.autoPromote
            ? null
            : {
                source: "launch" as const,
                reason:
                  "Automatic promotion was disabled for this accepted launch",
                createdAt: new Date().toISOString(),
              },
        }
      : {}),
    taskQualificationSnapshot,
    projectId: input.projectId,
    ...(draftSource ? { createdByUserId: draftSource.createdByUserId } : {}),
    ...(specialistAssignment
      ? { createdByUserId: specialistAssignment.userId }
      : input.userId
        ? { createdByUserId: input.userId }
        : {}),
    flowId: null,
    // M42 (ADR-114): runner identity lives on `run_sessions` (inserted below).
    status: "Pending" as const,
    currentStepId: "agent",
    flowVersion: "agent",
    flowRevision: "manual",
    // M37 (ADR-098): run-tree linkage. delegation_snapshot records the CHILD's
    // launch-time effective agent-def (skill-context rule 207 — id + pinned
    // revision only; the resolved runner stays in runner_snapshot above). Set
    // only for a delegated child (parentRunId present).
    parentRunId: input.parentRunId ?? null,
    rootRunId: input.rootRunId ?? null,
    launchMode: input.launchMode ?? null,
    delegationSnapshot: input.parentRunId
      ? {
          agentDefinitionId: input.agentId,
          revisionId: ctx.effective.packageInstallId,
          ...(nativeInput ? { nativeInput } : {}),
        }
      : null,
    // ADR-165: the launch-time public-result contract, written in the SAME
    // insert as the run it binds. NULL when the delegation named no profile.
    resultContract:
      ctx.effective.parsed.kind === "operational"
        ? buildOperationalContract(ctx.effective)
        : (input.resultContract ?? null),
    // M37 Phase 8 (ADR-099): persistent swarm-member flags.
    persistent: input.persistent ?? false,
    addressableKey: input.addressableKey ?? null,
    // M37 Phase 10 (ADR-099): worktree allocation mode — read by the scheduler
    // serialization guard and by startAgentSession's shared-cwd resolution.
    workspaceMode: input.workspaceMode ?? null,
    // ADR-234: resolve & snapshot launch-time ambient-brain decision.
    brainContext: resolvedBrainContext,
  };

  assertRunKindInvariant({
    id: runId,
    runKind: "agent",
    taskId: runRow.taskId ?? null,
    flowId: null,
    flowRevisionId: null,
    flowVersion: runRow.flowVersion,
    flowRevision: runRow.flowRevision,
    agentId: input.agentId,
  });

  return { executionPolicy, agentConfig, runRow };
}

async function acquireAdmissionLocksAndChecksTx(
  tx: ExecutionDbTransaction,
  preflight: AdmissionPreflightContext,
  built: BuiltAdmittedRun,
): Promise<AdmissionLocksResult> {
  const {
    input,
    acceptedExecution,
    ctx,
    nativeInput,
    retryIntent,
    replacement,
    replacementEvent,
    specialistAssignment,
    eventClaim,
    participant,
    draftIdentity,
    draftSource,
    resolution,
    taskAdmission,
    runId,
    runnerIds,
    workspaceDemand,
    inheritedPlacement,
    interactivePlacement,
    placementPolicy,
    hostPreparesWorkspace,
    chainDepth,
    placementHost,
    taskQualificationSnapshot,
    verifyQualificationSourceInTx,
  } = preflight;
  const { executionPolicy, agentConfig, runRow } = built;

  // Step 1: lockAgentEventClaim
  if (eventClaim || input.trigger.issuer) {
    const current = await lockAgentEventClaim(tx, input);

    if (current?.id !== eventClaim?.id)
      throw new MaisterError("CONFLICT", "Event identity changed");
    if (current?.runId && !replacementEvent) return { abort: true };
  }
  // Step 2: acceptedExecution.beginBinding
  if (acceptedExecution) await acceptedExecution.beginBinding(tx);
  // Step 3: takeSchedulerLock + placement / externalAdmission
  if (inheritedPlacement) {
    await takeSchedulerLock(tx);
    await assertChildPlacement(tx, placementHost, {
      ...workspaceDemand,
      projectId: input.projectId,
      policyKind: "pinned",
      runnerIds,
      runnerConfigs: {
        [resolution.runnerId]: workspaceEvidenceDigest(
          resolution.runnerSnapshot,
        ),
      },
    });
  }
  if (input.externalAdmission)
    await input.externalAdmission.bind(tx, runId, ctx, resolution);
  if (interactivePlacement && placementPolicy) {
    await takeSchedulerLock(tx);
    await assertInteractiveProjectPlacement(
      tx,
      ctx.project,
      runnerIds,
      interactivePlacement,
      placementPolicy,
      workspaceDemand,
    );
  } else if (
    hostPreparesWorkspace &&
    ctx.effective.parsed.kind === "operational" &&
    !inheritedPlacement
  ) {
    await takeSchedulerLock(tx);
  }
  // Step 4: assertTaskLaunchUserAuthority
  if (input.userId && !specialistAssignment && !acceptedExecution) {
    await assertTaskLaunchUserAuthority(tx, input.projectId, input.userId, [
      "launchRun",
    ]);
  }
  // Step 5: retainDelegatedWorkInTransaction
  const work = input.delegatedWork
    ? (await retainDelegatedWorkInTransaction(tx, input.delegatedWork)).work
    : null;

  if (work) {
    const target = work.definition.target;
    const expected = work.definition.objectiveInput.expectedResult;
    const contract = runRow.resultContract;
    const pinned = runRow.agentActivitySnapshot;

    if (
      work.reservedRunId !== runId ||
      work.definition.parent.runId !== input.parentRunId ||
      work.definition.parent.rootRunId !== input.rootRunId ||
      target.kind !== "project_agent" ||
      target.projectId !== input.projectId ||
      target.attachmentId !== ctx.link.id ||
      target.role.agentId !== input.agentId ||
      target.role.packageInstallId !== pinned.packageInstallId ||
      target.role.packageRevision !== pinned.packageRevision ||
      target.role.definitionSha256 !== pinned.definitionSha256 ||
      target.configurationSha256 !== contentDigest(agentConfig) ||
      nativeInput?.prompt !== work.definition.objectiveInput.input ||
      contract?.schemaRef !== expected.schemaRef ||
      contract?.schemaVersion !== expected.schemaVersion ||
      contract?.sha256 !== expected.sha256 ||
      contract?.required !== true
    )
      throw new MaisterError(
        "CONFLICT",
        "Child launch does not match the retained delegated work",
        {
          details: { reason: "delegated_work_binding_changed" },
        },
      );
    if (work.childRunId !== null) return { abort: true };
  }
  // Step 6: assertAgentRetryClaim
  if (input.retryClaim) await assertAgentRetryClaim(tx, input.retryClaim);
  // Step 7: prepareProjectAssignmentAdmission
  const assignmentCapture = specialistAssignment
    ? await prepareProjectAssignmentAdmission(
        tx,
        specialistAssignment,
        {
          projectId: input.projectId,
          runId,
          triggerSource: input.trigger.source,
          triggerEventId: input.trigger.eventId ?? null,
          agentScheduleId: input.agentScheduleId ?? null,
          bindingId: ctx.link.id,
          effective: ctx.effective,
          configuration: agentConfig,
          executionPolicy,
          resultContract: runRow.resultContract ?? null,
          scheduledRequestSnapshot: runRow.scheduledRequestSnapshot ?? null,
          agentChainDepth: chainDepth,
        },
        replacement,
      )
    : null;

  // Step 8: tasks FOR UPDATE + qualification
  if (taskQualificationSnapshot?.role === "qualifier" && input.taskId) {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
      )
      .for("update");
    await verifyQualificationSourceInTx?.(tx);
    const currentQualInput = await loadTaskQualificationInput(
      tx,
      input.projectId,
      input.taskId,
    );

    if (
      currentQualInput.inputRevision !==
        taskQualificationSnapshot.inputRevision ||
      currentQualInput.inputDigest !== taskQualificationSnapshot.inputDigest ||
      currentQualInput.target !== taskQualificationSnapshot.target
    ) {
      throw retryIntent
        ? retryRefusal("retry_context_changed")
        : new MaisterError(
            "CONFLICT",
            "Task qualification input changed before launch",
            { details: { reason: "qualification_stale" } },
          );
    }
    const qualificationReason = await concurrentQualificationReason(tx, {
      projectId: input.projectId,
      taskId: input.taskId,
      excludeIntentId: retryIntent?.id,
    });

    if (qualificationReason) throw retryRefusal(qualificationReason);
  }
  // Step 9: taskAdmission.apply
  if (taskAdmission) await taskAdmission.apply(tx);
  // Step 10: lockDelegationParent + admitDelegatedChild
  if (input.parentRunId) {
    if (participant) {
      await lockDelegationParent(tx, input.parentRunId);
      const [existing] = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(
          draftRoundIdentity(
            input.parentRunId,
            participant.nodeAttemptId,
            participant.round,
            participant.participantId,
          ),
        );

      if (existing) return { abort: true };
    }
    await admitDelegatedChild(tx, {
      parentRunId: input.parentRunId,
      expectedRootRunId: input.rootRunId ?? undefined,
      ...(work && {
        assignmentBounds: work.bounds,
        reservedRunId: work.reservedRunId,
      }),
      ...(acceptedExecution
        ? { launchIntentId: acceptedExecution.intent.id }
        : {}),
    });
  }
  // Step 11: lockDraftSource
  if (draftSource && draftIdentity)
    await lockDraftSource(
      tx,
      draftIdentity,
      draftSource,
      resolution.runnerSnapshot,
      input.agentId,
    );

  return { abort: false, work, assignmentCapture };
}

async function insertAdmittedRunAndPlacementTx(
  tx: ExecutionDbTransaction,
  preflight: AdmissionPreflightContext,
  alloc: WorktreeAllocationResult,
  built: BuiltAdmittedRun,
  locks: Extract<AdmissionLocksResult, { abort: false }>,
): Promise<
  | Readonly<{ inserted: false }>
  | Readonly<{
      inserted: true;
      placement: Awaited<ReturnType<typeof mintPlacement>>;
    }>
> {
  const {
    input,
    acceptedExecution,
    ctx,
    retryIntent,
    eventClaim,
    cronEvidence,
    resolution,
    runId,
    inheritedPlacement,
    interactivePlacement,
    hostPreparesWorkspace,
    placementHost,
  } = preflight;
  const { addressedInputs } = alloc;
  const { runRow } = built;
  const { work, assignmentCapture } = locks;

  // Step 12: liveAgentScheduleId / loadCronLaunchEvidence / captureProjectAgentProfile / lockProjectAutomationSource
  const agentScheduleId = await liveAgentScheduleId(tx, {
    scheduleId: cronEvidence?.scheduleId ?? input.agentScheduleId ?? null,
    agentId: input.agentId,
    projectId: input.projectId,
  });

  if (input.agentTriggerReservation)
    await loadCronLaunchEvidence(tx, {
      agentId: input.agentId,
      projectId: input.projectId,
      reservation: input.agentTriggerReservation,
    });
  const projectAgentProfile = retryIntent
    ? retryIntent.recipe.version === 2
      ? (retryIntent.recipe.projectAgentProfile ?? null)
      : null
    : await captureProjectAgentProfile(tx, {
        projectId: input.projectId,
        agentId: input.agentId,
        packageName: ctx.effective.packageName,
        packageInstallId: ctx.effective.packageInstallId,
        definition: ctx.effective.parsed,
      });

  if (
    projectAgentProfile?.addressedPackageSkills &&
    addressedInputs &&
    !isDeepStrictEqual(
      projectAgentProfile.addressedPackageSkills,
      addressedInputs.skills,
    )
  )
    throw new MaisterError(
      "PRECONDITION",
      "Addressed package skill selection changed since the admitted Run",
      { details: { reason: "package_skill_view_integrity", runId } },
    );
  if (input.trigger.source === "domain_event" && input.trigger.eventId != null)
    await lockProjectAutomationSource(
      tx,
      input.projectId,
      input.trigger.eventId,
      scratchAutomationTriggerRunId(input.trigger.payload),
    );

  // Step 13: tx.insert(runs) / linkInitialEventRun / bindDelegatedWorkRunInTransaction / tx.insert(runSessions) / mintPlacement / reserveRunHostCapacity
  const rows = await tx
    .insert(runs)
    .values({
      ...runRow,
      projectAgentProfile:
        projectAgentProfile && addressedInputs
          ? {
              ...projectAgentProfile,
              addressedPackageSkills: [...addressedInputs.skills],
            }
          : projectAgentProfile,
      agentScheduleId,
      knowledgeAccess:
        assignmentCapture ??
        (await nativeKnowledgeCaptureAtLaunch(
          tx,
          runRow.resultContract ?? null,
          {
            parentRunId: input.parentRunId ?? null,
            sourceRestrictions: [
              { kind: "project_context", projectId: input.projectId },
            ],
          },
        )),
    })
    .onConflictDoNothing()
    .returning({ id: runs.id });

  if (rows.length === 0) return { inserted: false };
  if (eventClaim && !retryIntent)
    await linkInitialEventRun(tx, eventClaim.id, runId);
  if (work) await bindDelegatedWorkRunInTransaction(tx, work);

  // M42 (ADR-114): a standalone agent run is a single-`default`-session run.
  await tx.insert(runSessions).values({
    id: randomUUID(),
    ...defaultRunSessionValues(runId, resolution),
    capabilityAgent:
      resolution.capabilityAgent as (typeof runSessions.$inferInsert)["capabilityAgent"],
  });
  // ADR-166 D3: every new run is placed on the local host at launch (epoch
  // 1, `launch`); the driver binds to this assignment when it spawns.
  const placement = await mintPlacement(tx, {
    runId,
    reason: "launch",
    host: placementHost,
  });

  if (
    interactivePlacement ||
    (hostPreparesWorkspace &&
      ctx.effective.parsed.kind === "operational" &&
      !inheritedPlacement &&
      !acceptedExecution)
  ) {
    const reason = await reserveRunHostCapacity(tx, runId);

    if (reason)
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "A supervisor slot is unavailable for this Agent Run",
        {
          details: { reason },
        },
      );
  }

  return { inserted: true, placement };
}

async function reserveAdmittedWorkspaceTx(
  tx: ExecutionDbTransaction,
  preflight: AdmissionPreflightContext,
  alloc: WorktreeAllocationResult,
  built: BuiltAdmittedRun,
  placement: Awaited<ReturnType<typeof mintPlacement>>,
): Promise<void> {
  const {
    input,
    acceptedExecution,
    ctx,
    sharedRoot,
    isShared,
    resolution,
    runId,
    workspace,
    hostPreparesWorkspace,
    placementHost,
  } = preflight;
  const {
    worktreePath,
    branch,
    baseCommit,
    resolvedBranchBase,
    reuseSharedTree,
    workspaceInputs,
  } = alloc;
  const { agentConfig } = built;

  // Step 14: reserveHostWorkspace strictly inside tx + operationalWorkspaceResources OR local workspaces insert
  if (hostPreparesWorkspace && branch) {
    const inputDigest =
      acceptedExecution?.intent.inputDigest ??
      contentDigest({
        runId,
        workspace,
        agentConfig,
        baseCommit,
        runnerId: resolution.runnerId,
      });
    const metadata = {
      projectId: input.projectId,
      branch,
      baseBranch: resolvedBranchBase,
      baseCommit,
      targetBranch:
        acceptedExecution?.settings.targetBranch ?? resolvedBranchBase,
      promotionMode: acceptedExecution?.settings.promotionMode,
    };
    const owner = { host: placementHost, assignment: placement };
    const ownedBranchRef =
      ctx.effective.parsed.kind === "operational" && workspace === "worktree"
        ? `refs/heads/maister-op/${runId}`
        : null;

    let reservedWorkspaceId: string;

    if (isShared) {
      const [root] = await tx
        .select()
        .from(workspaces)
        .where(
          and(
            eq(workspaces.runId, input.rootRunId!),
            eq(workspaces.projectId, input.projectId),
            eq(workspaces.executionHostId, placementHost.id),
            eq(workspaces.ownershipKind, "host_owned"),
            isNull(workspaces.removedAt),
          ),
        )
        .for("share");

      if (
        !root?.executionWorkspaceId ||
        !root.workspaceGeneration ||
        !sharedRoot ||
        root.id !== sharedRoot.id ||
        root.executionWorkspaceId !== sharedRoot.executionWorkspaceId ||
        root.workspaceGeneration !== sharedRoot.workspaceGeneration ||
        !root.workspaceMaterializationGeneration ||
        root.workspaceMaterializationGeneration !==
          sharedRoot.workspaceMaterializationGeneration ||
        root.gitRecoveryClaim
      )
        throw new MaisterError(
          "PRECONDITION",
          "Shared work requires a ready workspace on its original supervisor",
          { details: { reason: "shared_root_host_unavailable" } },
        );
      reservedWorkspaceId = await reserveHostWorkspace(
        tx,
        owner,
        {
          ...metadata,
          branch: root.branch,
          baseCommit: root.baseCommit,
          rootWorkspaceId: root.id,
        },
        {
          mode: "sharedWorktree",
          parentHandle: root.executionWorkspaceId,
          parentGeneration: root.workspaceGeneration,
          inputDigest,
        },
        workspaceInputs,
      );
    } else if (workspace === "none") {
      reservedWorkspaceId = await reserveHostWorkspace(
        tx,
        owner,
        metadata,
        {
          mode: "emptyDirectory",
          inputDigest,
        },
        workspaceInputs,
      );
    } else {
      if (!baseCommit)
        throw new MaisterError(
          "PRECONDITION",
          "Selected supervisor preparation requires a frozen source revision",
          { details: { reason: "source_revision_required" } },
        );
      reservedWorkspaceId = await reserveHostWorkspace(
        tx,
        owner,
        metadata,
        workspace === "repo_read"
          ? {
              mode: "readOnlyCheckout",
              repositoryId: input.projectId,
              commit: baseCommit,
              inputDigest,
            }
          : {
              mode: "ownWorktree",
              repositoryId: input.projectId,
              commit: baseCommit,
              inputDigest,
              ...(ownedBranchRef
                ? {
                    branch: {
                      ref: ownedBranchRef,
                      exclusive: true as const,
                    },
                  }
                : {}),
            },
        workspaceInputs,
      );
    }
    if (ctx.effective.parsed.kind === "operational") {
      const hostStoreId = await resolveHostStoreIdInTx(tx, placementHost);

      await tx.insert(operationalWorkspaceResources).values({
        id: randomUUID(),
        runId,
        ownerKind: "project",
        projectId: input.projectId,
        companyId: null,
        role: "primary",
        ordinal: 0,
        workspaceId: reservedWorkspaceId,
        executionHostId: placementHost.id,
        hostStoreId,
        executionWorkspaceId: null,
        workspaceGeneration: 1,
        resourceKind: operationalResourceKindForWorkspace(workspace),
        contextProjectId: null,
        contextSlug: null,
        ownedBranchRef,
        pinnedCommit: baseCommit,
        contextVectorDigest: null,
      });
      const capturedContexts = parseWorkspaceContextInputFiles(workspaceInputs);

      for (const [ordinal, ctxMount] of capturedContexts.entries()) {
        await tx.insert(operationalWorkspaceResources).values({
          id: randomUUID(),
          runId,
          ownerKind: "project",
          projectId: input.projectId,
          companyId: null,
          role: "context",
          ordinal,
          workspaceId: reservedWorkspaceId,
          executionHostId: placementHost.id,
          hostStoreId,
          executionWorkspaceId: null,
          workspaceGeneration: 1,
          resourceKind: "ephemeral_checkout",
          contextProjectId: ctxMount.repositoryId,
          contextSlug: ctxMount.slug,
          ownedBranchRef: null,
          pinnedCommit: ctxMount.commit,
          contextVectorDigest: null,
        });
      }
      operationalLaunchLog.info(
        {
          runId,
          workspaceId: reservedWorkspaceId,
          hostId: placementHost.id,
          mode:
            workspace === "none"
              ? "emptyDirectory"
              : workspace === "repo_read"
                ? "readOnlyCheckout"
                : "ownWorktree",
          ownedBranchRef,
          contextCount: capturedContexts.length,
        },
        "reserved pending host-owned operational workspace",
      );
    }
  } else if (
    workspace === "worktree" &&
    worktreePath &&
    branch &&
    !reuseSharedTree
  ) {
    await tx
      .insert(workspaces)
      .values({
        id: randomUUID(),
        runId,
        projectId: input.projectId,
        branch,
        worktreePath,
        parentRepoPath: requireLocalProjectPath(
          ctx.project.repoPath,
          "agents/launch",
        ),
        baseBranch: resolvedBranchBase,
        baseCommit,
        targetBranch:
          acceptedExecution?.settings.targetBranch ?? resolvedBranchBase,
        ...(acceptedExecution
          ? { promotionMode: acceptedExecution.settings.promotionMode }
          : {}),
      })
      .onConflictDoNothing({ target: workspaces.worktreePath });
  }
}

async function finalizeAdmissionPostWritesTx(
  tx: ExecutionDbTransaction,
  preflight: AdmissionPreflightContext,
): Promise<void> {
  const { input, acceptedExecution, replacement, specialistAssignment, runId } =
    preflight;

  // Step 15: specialist assignment + native knowledge + retry successor + cancel questions + acceptedExecution.bindRun
  if (specialistAssignment) {
    const appointment = {
      runId,
      inputRevision: specialistAssignment.inputRevision,
      expectedRevision: specialistAssignment.expectedRevision,
    };

    if (replacement)
      await linkSpecialistAssignmentRunInTransaction(
        tx,
        specialistAssignment.userId,
        specialistAssignment.assignmentId,
        { ...appointment, role: "continuation", work: null },
      );
    else
      await activateInitialSpecialistAssignmentRunInTransaction(
        tx,
        specialistAssignment.userId,
        specialistAssignment.assignmentId,
        { ...appointment, role: "specialist" },
      );
    await assertNativeRunKnowledgeInputsInTransaction(tx, runId);
  }
  if (input.retryClaim)
    await recordAgentRetrySuccessor(tx, input.retryClaim, runId);
  if (input.taskId) {
    await cancelOpenAgentQuestionsForTaskInTransaction(tx, {
      taskId: input.taskId,
      supersedingRunId: runId,
    });
  }
  if (acceptedExecution) await acceptedExecution.bindRun(tx);
}

/**
 * Stage (d): single atomic DB transaction preserving the exact 15-step lock & write order
 * plus compensating local worktree cleanup on dedup or failure.
 */
export async function persistAdmittedAgentRunTx(
  connection: ExecutionDb,
  preflight: AdmissionPreflightContext,
  alloc: WorktreeAllocationResult,
  built: BuiltAdmittedRun,
): Promise<{ inserted: boolean; initialAssignmentId: string | null }> {
  const { input, acceptedExecution, ctx, runId } = preflight;
  const { worktreePath, allocatedWorktree } = alloc;
  let initialAssignmentId: string | null = null;
  const cleanupLocalWorktreeOnFailure = async () => {
    if (
      worktreePath &&
      allocatedWorktree &&
      !input.retryClaim &&
      !acceptedExecution
    ) {
      await removeWorktree({
        projectRepoPath: requireLocalProjectPath(
          ctx.project.repoPath,
          "agents/launch",
        ),
        worktreePath,
      }).catch(() => undefined);
    }
  };

  try {
    const inserted = await connection.transaction(async (tx) => {
      const locks = await acquireAdmissionLocksAndChecksTx(
        tx,
        preflight,
        built,
      );

      if (locks.abort) return false;
      const runInsert = await insertAdmittedRunAndPlacementTx(
        tx,
        preflight,
        alloc,
        built,
        locks,
      );

      if (!runInsert.inserted) return false;
      initialAssignmentId = runInsert.placement.id;
      await reserveAdmittedWorkspaceTx(
        tx,
        preflight,
        alloc,
        built,
        runInsert.placement,
      );
      await finalizeAdmissionPostWritesTx(tx, preflight);

      return true;
    });

    if (!inserted) {
      // Only tear down a worktree THIS launch created — never a shared tree a
      // sibling owns, nor an orphan dir we merely claimed (F3).
      await cleanupLocalWorktreeOnFailure();

      return { inserted: false, initialAssignmentId };
    }
  } catch (err) {
    if (acceptedExecution)
      log.error(
        {
          runId,
          intentId: acceptedExecution.intent.id,
          stage: "agent_run_binding",
          ...queryErrorDiagnostics(err),
        },
        "accepted agent run binding failed",
      );
    await cleanupLocalWorktreeOnFailure();
    throw redactQueryError(err);
  }

  return { inserted: true, initialAssignmentId };
}
