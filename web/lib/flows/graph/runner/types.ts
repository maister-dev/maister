import "server-only";

import type { ClaudeNativePermissions } from "../../../../../runtime/claude-native-permissions";
import type {
  AddressedPackageSkill,
  PackageSkillView,
} from "../../../../../runtime/package-skill-tree";
import type { CapabilityCatalogRecord } from "@/lib/capabilities/types";
import type { AgentMcpServer } from "@/lib/capabilities/agent-map";
import type {
  PlanReviewSettings,
  SessionPolicy,
  WorkspacePolicy,
} from "@/lib/config.schema";
import type {
  MaterializationPlan,
  NodeAttempt,
  RunnerSnapshot,
  ScratchAdapterLaunch,
} from "@/lib/db/schema";
import type { RunDomainEventScope } from "@/lib/domain-events/outbox";
import type { MaisterError, MaisterErrorCode } from "@/lib/errors";
import type { CapabilityBundleContent } from "@/lib/execution-host/capability-profile";
import type { SessionEnforcementProfile } from "@/lib/flows/enforcement-profile";
import type { EmitWebhookEventInput } from "@/lib/webhooks/outbox";
import type { WorkspaceIntegrityLimit } from "@/lib/agents/operational-diagnostics";
import type { taskLaunchClarificationsForRun } from "@/lib/tasks/launch-execution-input";
import type { admittedConditionWait } from "@/lib/waits/lifecycle";
import type { PlanReviewV1 } from "../../plan-review-contract";
import type { AgentExecution, KeptAgentSession } from "../../runner-agent";
import type { StepResult } from "../../types";
import type { FlowOutputRepairResume } from "../action-resume";
import type { CompiledNode, FlowGraph } from "../compile";
import type { FlowDriverClaim } from "../driver-claim";
import type { loadGatePermissionContinuation } from "../gate-permission-resume";
import type { RestrictionPathSet } from "../mutation-check";
import type { StructuredOutputOutcome } from "../node-output";
import type {
  NodeAttemptOutputRepair,
  NodeAttemptOutputRepairSnapshot,
  OutputRepairVerifiedArtifact,
} from "../output-repair";
import type { PlanReviewOutputBindings } from "../plan-review-artifact";
import type { PlanReviewCarriedAnswer } from "../plan-review-decisions";
import type { BrainAmbientEntry } from "../run-context";
import type { TerminalFailureReason } from "../transition-target";

import pino from "pino";

import {
  isCompanyFlowRun,
  type Db,
  type LoadedRun,
  type LoadedRunSession,
  type RunFlowOptions,
  type RunnerExecutor,
} from "../runner-core";

import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { causeReason } from "@/lib/domain-events/taxonomy";
import { appendManagerRunStreamEvent } from "@/lib/runs/run-stream-event";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

export const graphLog = pino({
  name: "flow-runner-graph",
  level: process.env.LOG_LEVEL ?? "info",
});

// Hard backstop on total node executions per run — a defense beyond per-node
// rework.maxLoops so a misdeclared graph can never spin forever.
export const HARD_NODE_EXECUTION_CEILING = 500;

// T4: the form_schema doc version this runner collects against.
export const FORM_SCHEMA_VERSION = 1;

export type TransactionalDb = Db & {
  transaction: <T>(fn: (tx: Db) => Promise<T>) => Promise<T>;
};

export type NodeResult = StepResult & {
  needsInput?: boolean;
  waitsForChildren?: boolean;
  acpSessionId?: string;
  decision?: string;
  workspacePolicy?: string;
  // ADR-252: optional per-rework session policy submitted by the operator.
  sessionPolicy?: SessionPolicy;
  // M30 (ADR-081): the dispatch requested a resume but fell back to a fresh
  // session (gone/unresumable prior session).
  sessionFallback?: boolean;
  /** ADR-252 (T13): applied prompt commandId and optional kept live ACP session. */
  appliedCommandId?: string | null;
  keptSession?: KeptAgentSession;
};

export type RunGraphOptions = RunFlowOptions & {
  driver?: { rootDb: Db; claim: FlowDriverClaim; signal: AbortSignal };
};

export type AutoRetryDecision = "retry" | "escalate" | "fail";

export type PlanReviewCaptureTarget = {
  reviewNode: CompiledNode;
  settings: PlanReviewSettings;
};

export type PlanReviewParentSchema = {
  schemaVersion: 1;
  sourceArtifactId: string;
  sourceArtifactHash: string;
  documentArtifactId: string;
  assumptions: PlanReviewV1["assumptions"];
  decisions: PlanReviewV1["decisions"];
  answersVar: string;
  maxDecisionReworks: number;
  decisionReworkCount: number;
  /** Present when a rework re-emitted already answered decisions. */
  carriedAnswers?: PlanReviewCarriedAnswer[];
};

export type PlanReviewParentHistory = {
  id?: string;
  stepId: string;
  schema: unknown;
  response: unknown;
  createdAt?: Date | string | null;
};

export type PlanReviewAnsweredRound = {
  hitlRequestId: string;
  sourceArtifactId: string;
  answers: Map<string, string>;
};

export type RespondedHitl = {
  id: string;
  schema: unknown;
  sessionPolicy: SessionPolicy | null;
};

export type MaterializedNodeCapabilities = {
  packageSkillView?: PackageSkillView;
  addressedPackageSkills?: readonly AddressedPackageSkill[];
  capabilityProfilePath?: string;
  capabilityInstructionsPath?: string;
  capabilityContent?: CapabilityBundleContent;
  claudePermissions?: ClaudeNativePermissions;
  adapterLaunch: ScratchAdapterLaunch;
  mcpServers: AgentMcpServer[];
  plan: MaterializationPlan;
  // The node's resolved restriction path sets feed must_not_touch gates.
  restrictionPaths: RestrictionPathSet[];
  enforcementProfile?: SessionEnforcementProfile;
};

export type ClarificationContext = Awaited<
  ReturnType<typeof taskLaunchClarificationsForRun>
>;

export type AdmittedWait = Awaited<ReturnType<typeof admittedConditionWait>>;

export type GatePermissionContinuation = Awaited<
  ReturnType<typeof loadGatePermissionContinuation>
>;

export type GraphRunEnv = {
  loaded: LoadedRun;
  db: Db;
  rootDb: Db;
  runtimeRoot: string;
  runId: string;
  log: typeof graphLog;
  graph: FlowGraph;
  artifactEnforcementActive: boolean;
  addressedCompany: boolean;
  addressedProject: boolean;
  worktreePath: string | undefined;
  catalog: CapabilityCatalogRecord[];
  declaredCommentsVars: Record<string, string>;
  runContextWriteSafe: boolean;
  clarificationContext: ClarificationContext | null;
  driver: RunGraphOptions["driver"];
  executionHosts: RunGraphOptions["executionHosts"];
  execution: AgentExecution | null;
  signal: AbortSignal | undefined;
  isInFlightPermissionContinuation: boolean;
  isInFlightNodePermissionContinuation: boolean;
  waitAssignmentId: string | null;
  checkpointTargets: ReadonlySet<string>;
};

export type GraphTraversalState = {
  currentNodeId: string | null;
  currentAttemptId: string | null;
  needsInput: boolean;
  checkpointed: boolean;
  failed: boolean;
  classifiedFailure: {
    nodeAttemptId: string;
    reason: TerminalFailureReason;
  } | null;
  runErrorCode: MaisterErrorCode | null;
  runErrorReason: string | undefined;
  requiresSynthesisRecovery: boolean;
  integrityLimit: WorkspaceIntegrityLimit | undefined;
  nativeTokenFamilyNeedsCleanup: boolean;
  pendingInjectedVars: Record<string, unknown> | undefined;
  pendingCompletedResumeNodeId: string | null;
  pendingDurableResumeNodeId: string | null;
  pendingAutoRetryNodeId: string | null;
  pendingFreshAttemptExcludeNodeId: string | null;
  pendingSessionPolicy: { nodeId: string; policy: SessionPolicy } | null;
  claimedTakeoverAttemptId: string | null;
  recoveredConflict: AdmittedWait | null;
  waitContinuation: AdmittedWait | null;
  lastBrain: BrainAmbientEntry[] | undefined;
};

export type NodeAttemptContext = {
  node: CompiledNode;
  attempts: NodeAttempt[];
  lastForNode: NodeAttempt | undefined;
  nodeAttemptId: string;
  nodeAttemptNumber: number;
  nodeReworkBaseline: number;
  reusesCurrentAttempt: boolean;
  reusesCompletedAttempt: boolean;
  resumingThisNode: boolean;
  completedAction: NodeAttempt["actionCompletion"];
  attemptCheckpointRef: string | null;
  attemptResumeSessionId: string | undefined;
  startsFresh: boolean;
  nodeSessionName: string;
  nodeSession: LoadedRunSession | undefined;
  nodeRunnerSnapshot: RunnerSnapshot;
  nodeExecutor: RunnerExecutor;
  isHumanReworkGatesResume: boolean;
  gateParentAttempt: NodeAttempt | undefined;
  gatePermissionContinuation: GatePermissionContinuation;
};

export type OutputRepairLoopState = {
  repairPendingResume: FlowOutputRepairResume | null;
  currentOutputRepair: NodeAttemptOutputRepair | null;
  currentOutputRepairSnapshot: NodeAttemptOutputRepairSnapshot | null;
  activePromptOrdinal: number;
  repairDispatchedOnce: boolean;
  keptSession: KeptAgentSession | null;
  stagedVerifiedArtifacts: OutputRepairVerifiedArtifact[];
  aiFilesPromoted: boolean;
  resolvedPlanReviewObjectIds: { planDocument?: string; planReview?: string };
  planReviewBindings: PlanReviewOutputBindings | undefined;
};

export type OutputRepairLoopOutcome =
  | {
      kind: "proceed";
      result: NodeResult;
      structuredOutput: StructuredOutputOutcome;
      aiFilesPromoted: boolean;
    }
  | {
      kind: "proceed_raw";
      result: NodeResult;
      structuredOutput: StructuredOutputOutcome;
      aiFilesPromoted: boolean;
    }
  | {
      kind: "proceed_validated";
      result: NodeResult;
      structuredOutput: StructuredOutputOutcome;
      aiFilesPromoted: boolean;
    }
  | {
      kind: "on_mismatch";
      result: NodeResult;
      structuredOutput: StructuredOutputOutcome;
      aiFilesPromoted: boolean;
    }
  | {
      kind: "fail_terminal";
      result: NodeResult;
      failureSite: string;
      errorCode: MaisterErrorCode;
      message: string;
      aiFilesPromoted: boolean;
    }
  | {
      kind: "break";
      needsInput: boolean;
      failed: boolean;
      errorCode?: MaisterErrorCode | null;
      errorReason?: string;
    }
  | { kind: "continue" }
  | { kind: "return" };

export function assertNever(value: never, message = "Unexpected value"): never {
  throw new Error(`${message}: ${JSON.stringify(value)}`);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// B6: a refusal's own reason token, for the terminal event's cause.
export function refusalReason(err: MaisterError): string | undefined {
  const reason = err.details?.reason;

  return typeof reason === "string" ? causeReason(reason) : undefined;
}

/** ADR-252 (T06): persist the actually applied policy when a legacy worktree degrades to keep. */
export function appliedWorkspacePolicy(
  requested: WorkspacePolicy,
  degradedToKeep: boolean,
): WorkspacePolicy {
  return degradedToKeep ? "keep" : requested;
}

// A non-agent gate (human / form / review / infra_recovery) parks the run at
// NeedsInput with no live supervisor session, so no host event is emitted and
// open run-detail tabs need a manager-owned SSE tick to surface the
// freshly-rendered review panel. Append one durable transition event so the SSE
// tail fires after the commit. Best-effort: a failed append never blocks the
// run (the next user reload still renders the gate from the DB).
export async function emitNeedsInputStreamEvent(
  db: Db,
  runtimeRoot: string,
  projectSlug: string,
  runId: string,
  nodeId: string,
  reason: string,
): Promise<void> {
  try {
    await appendManagerRunStreamEvent(db, {
      runId,
      sourceKey: `run-needs-input:${nodeId}:${reason}`,
      event: { type: "run.needs_input", data: { nodeId, reason } },
    });
  } catch (err) {
    graphLog.warn(
      { runId, nodeId, err: (err as Error).message },
      "run.needs_input stream-event append failed",
    );
  }
}

export function graphDomainEventScope(loaded: LoadedRun): RunDomainEventScope {
  return isCompanyFlowRun(loaded)
    ? { companyId: loaded.run.companyId }
    : { projectId: loaded.run.projectId };
}

/** Project subscriptions cannot receive company-owned work; assignment delivery owns that separate destination. */
export async function emitProjectFlowWebhook(
  input: Omit<
    Extract<EmitWebhookEventInput, { projectId: string }>,
    "projectId"
  > & { projectId: string | null },
): Promise<string | null> {
  if (input.projectId === null) return null;

  return emitWebhookEvent({ ...input, projectId: input.projectId });
}

export async function emitRunEscalated(args: {
  db: Db;
  scope: RunDomainEventScope;
  runId: string;
  taskId: string | null;
  nodeId: string;
  onStuck: "escalate" | "ship_with_warning" | "notify_only";
}): Promise<void> {
  await emitDomainEvent({
    db: args.db,
    kind: "run.escalated",
    ...args.scope,
    runId: args.runId,
    taskId: args.taskId,
    actor: { type: "system", id: null },
    payload: { runId: args.runId, nodeId: args.nodeId, onStuck: args.onStuck },
  });
  await emitProjectFlowWebhook({
    db: args.db,
    type: "run.escalated",
    projectId: args.scope.projectId ?? null,
    runId: args.runId,
    data: { nodeId: args.nodeId, onStuck: args.onStuck },
  });
}
