import type { TaskLaunchFlowAssetsSnapshot } from "./launch-flow-assets";
import type { TaskAgentLaunchSnapshot } from "./launch-agent-resolution";
import type { TaskLaunchServerSourceSnapshot } from "./launch-server-source";
import type { TaskLaunchRelaunchSource } from "./launch-continuation";
import type { ResolvedCapabilitySet } from "@/lib/db/schema";
import type { JsonValue } from "@/lib/hitl-response-contract";
import type {
  RunnerResolutionTier,
  RunnerSnapshot,
} from "@/lib/acp-runners/resolve";
import type {
  LegacyPromotionMode,
  StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { FlowPublicationGrant } from "@/lib/workbench-git/flow-publication-grant";
import type { BranchContinuationWitnessV1 } from "@/lib/workbench-git/branch-continuation";
import type { CompletionGrant } from "@/lib/auto-promotion/completion-policy";
import type { StoredIsolationDecision } from "@/lib/db/isolation-storage-types";

export {
  TASK_LAUNCH_STATES,
  type TaskLaunchBasis,
  type TaskLaunchReceipt,
  type TaskLaunchState,
  type TaskLaunchTokenOrigin,
} from "./launch-receipt-types";

export type TaskLaunchCancellationReceipt = Readonly<{
  version: 1;
  principalKind: "session_user" | "project_token" | "agent" | "system";
  principalId: string;
  actorUserId: string | null;
  requestKey: string;
  payloadDigest: string;
  expectedStateVersion: number;
  cancelledAt: string;
}>;

export type TaskLaunchInputV1Snapshot = Readonly<{
  version: 1;
  projectId: string;
  taskId: string;
  number: number;
  title: string;
  prompt: string;
  statementRevision: number | null;
  sourceVersion: string | null;
  repositoryRevision?: string;
  target: string;
  deliveryTarget: string;
  clarifications: ReadonlyArray<
    Readonly<{
      id: string;
      question: string;
      status: string;
      answer: JsonValue;
      answeredAt: string | null;
      supersededAt: string | null;
    }>
  >;
}>;

export type TaskLaunchInputV2Snapshot = Omit<
  TaskLaunchInputV1Snapshot,
  "version" | "clarifications"
> &
  Readonly<{
    version: 2;
    clarifications: ReadonlyArray<
      TaskLaunchInputV1Snapshot["clarifications"][number] &
        Readonly<{ seq: number; additionalNote?: string }>
    >;
  }>;
export type TaskLaunchInputSnapshot =
  TaskLaunchInputV1Snapshot | TaskLaunchInputV2Snapshot;

/** Allocated before Git; the same accepted request always recovers this identity. */
export type TaskLaunchFlowPreparationIdentity = Readonly<{
  version: 1;
  runId: string;
  taskAttemptNumber: number;
  branch: string;
  parentRepoPath: string;
  worktreePath: string;
  resourceId: string;
  incarnationId: string;
  baseCommit: string;
  inputDigest: string;
  settingsDigest: string;
}>;

export type TaskLaunchAgentPreparationIdentity = Readonly<{
  version: 2;
  kind: "agent";
  workspace: "none" | "repo_read" | "worktree";
  runId: string;
  taskAttemptNumber: number;
  parentRepoPath: string | null;
  worktreePath: string;
  runtimePath: string;
  branch: string | null;
  baseCommit: string | null;
  resourceId: string;
  incarnationId: string;
  inputDigest: string;
  settingsDigest: string;
}>;
export type TaskLaunchAddressedFlowPreparationIdentity = Omit<
  TaskLaunchFlowPreparationIdentity,
  "version" | "parentRepoPath" | "worktreePath"
> &
  Readonly<{
    version: 3;
    executionHostId: string;
    parentRepoPath: null;
    worktreePath: null;
  }>;
export type TaskLaunchPreparationIdentity =
  | TaskLaunchFlowPreparationIdentity
  | TaskLaunchAgentPreparationIdentity
  | TaskLaunchAddressedFlowPreparationIdentity
  | TaskLaunchAddressedAgentPreparationIdentity;

export type TaskLaunchAddressedAgentPreparationIdentity = Omit<
  TaskLaunchAgentPreparationIdentity,
  "version" | "parentRepoPath" | "worktreePath" | "runtimePath"
> &
  Readonly<{
    version: 4;
    executionHostId: string;
    parentRepoPath: null;
    worktreePath: null;
    runtimePath: null;
  }>;

export type TaskLaunchDispatchReceipt = Readonly<{
  version: 1;
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
  inputDigest: string;
  settingsDigest: string;
  committedAt: string;
  addressedPreparation?: Readonly<{
    workspaceId: string;
    handle: string;
    generation: number;
    materializationGeneration: number;
  }>;
  preparation?: Readonly<{
    id: string;
    resourceId: string;
    incarnation: string;
    generation: number;
    baselineDigest: string;
    materializationDigest: string;
  }>;
}>;

export const TASK_LAUNCH_PREPARATION_PHASES = [
  "reserved",
  "checkout_ready",
  "materializing",
  "materialized",
  "run_bound",
] as const;
export type TaskLaunchPreparationPhase =
  (typeof TASK_LAUNCH_PREPARATION_PHASES)[number];

type TaskLaunchSettingsBase = Readonly<{
  version: 1;
  packageInstallId: string | null;
  sessions: ReadonlyArray<
    Readonly<{
      sessionName: string;
      runnerId: string;
      runnerSnapshot: Omit<RunnerSnapshot, "env" | "provider">;
      runnerConfigDigest: string;
      runnerResolutionTier?: RunnerResolutionTier;
      isolationDecision?: StoredIsolationDecision;
    }>
  >;
  baseBranch: string;
  baseCommit: string | null;
  targetBranch: string;
  promotionMode: LegacyPromotionMode;
  autoPromote: boolean;
  deliveryPolicy: StoredDeliveryPolicy;
  executionPolicy: ExecutionPolicy;
  taskSettingsDigest: string;
  resolutionToken: string;
}>;

type TaskLaunchTargetSettings =
  | Readonly<{
      kind: "flow";
      workspace: "worktree";
      baseCommit: string;
      flowId: string;
      flowRefId: string;
      flowRevisionId: string;
      agentId: null;
      definitionSha256: null;
    }>
  | Readonly<{
      kind: "agent";
      workspace: "none" | "repo_read" | "worktree";
      flowId: null;
      flowRefId: null;
      flowRevisionId: null;
      agentId: string;
      definitionSha256: string;
    }>;

export type TaskLaunchReturnContext = Readonly<{
  version: 1;
  predecessorRunId: string;
  seedKind:
    | "retained_result"
    | "delivered_base"
    | "verified_head"
    | "preserved_snapshot";
  verifiedSeedSha: string | null;
  preservedSnapshotRef: string | null;
  priorResultRevision: number | null;
  priorResultSha256: string | null;
  feedbackReferences: ReadonlyArray<
    Readonly<{
      id: string;
      kind: "review_comment" | "task_comment";
      updatedAt: string;
      contentSha256: string;
    }>
  >;
  formattedFeedback: string;
  instructions: string;
  previewDigest: string;
  /** Present for decisions accepting replay only against the full submitted body. */
  submissionDigest?: string;
  reopenedCompletedTask: boolean;
  branchContinuation?: BranchContinuationWitnessV1 | null;
}>;

export type TaskLaunchSettingsV1Snapshot = TaskLaunchSettingsBase &
  TaskLaunchTargetSettings;
export type TaskLaunchSettingsV2Snapshot = Omit<
  TaskLaunchSettingsBase,
  "version"
> &
  TaskLaunchTargetSettings &
  Readonly<{
    version: 2;
    isolationWorkspaceDecision?: StoredIsolationDecision | null;
    acceptedTaskStatus?: "Backlog" | "InFlight" | "Done" | "Abandoned";
    relaunchSource?: TaskLaunchRelaunchSource | null;
    returnContext?: TaskLaunchReturnContext | null;
    serverExecution?: TaskLaunchServerSourceSnapshot;
    agentSnapshot?: TaskAgentLaunchSnapshot;
    flowAssets?: TaskLaunchFlowAssetsSnapshot;
    flowPublicationRequired?: true;
    flowPublicationGrant?: FlowPublicationGrant;
    autonomousCompletionGrant?: CompletionGrant;
    resolvedCapabilitySet: ResolvedCapabilitySet | null;
    capabilityResolutionDigest: string;
    boundCapabilityAuthorityDigest?: string;
    brainContext?: boolean | null;
    packageVersions?: Readonly<Record<string, "keep" | "try_once">>;
    capabilityBundles?: ReadonlyArray<
      Readonly<{
        id: string;
        revision: string;
        manifestDigest: string;
        contentDigest: string;
      }>
    >;
  }>;
export type TaskLaunchSettingsSnapshot =
  TaskLaunchSettingsV1Snapshot | TaskLaunchSettingsV2Snapshot;
