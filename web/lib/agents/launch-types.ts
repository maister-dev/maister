import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { RunnerResolution } from "@/lib/acp-runners/resolve";
import type { EffectiveAgentDefinition } from "@/lib/agents/effective";
import type { WebhookIssuer } from "@/lib/agents/event-claims";
import type { AgentRetryClaim } from "@/lib/agents/retry-types";
import type { ScheduledAgentRequestSnapshot } from "@/lib/agents/scheduled-request";
import type { AgentTriggerReservation } from "@/lib/agents/scheduled-request-store";
import type { AgentTriggerSource } from "./trigger-source";
import type {
  agentProjectLinks,
  agents,
  AgentTurn,
  projects,
  Run,
} from "@/lib/db/schema";
import type {
  BoundClient,
  ExecutionHosts,
  HostAdminClient,
} from "@/lib/execution-host";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { NativeDelegationInput } from "@/lib/orchestrator/native-input-types";
import type { RunResultContract } from "@/lib/run-results/types";
import type { PoolCapFence } from "@/lib/scheduler";
import type { DelegatedWorkRequest } from "@/lib/specialist-assignments/delegated-intake";
import type { ProjectAssignmentAdmission } from "@/lib/specialist-assignments/project-admission";
import type { TaskLaunchAuditContext } from "@/lib/tasks/launch-intent";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";
import type { TaskLaunchReceipt } from "@/lib/tasks/launch-types";

import { MaisterError, type MaisterErrorCode } from "@/lib/errors";

export type { AgentTriggerSource } from "./trigger-source";

export type ConsensusDraftPayload = {
  kind: "consensus_draft";
  nodeId: string;
  nodeAttemptId: string;
  round: number;
  participantId: string;
  participantKind: "agent" | "runner";
  prompt: string;
  workspaceMode: "repo_read";
};

export type LaunchAgentRunInput = {
  agentId: string;
  nativeInput?: NativeDelegationInput;
  delegatedWork?: DelegatedWorkRequest;
  specialistAssignment?: ProjectAssignmentAdmission;
  projectId: string;
  taskId?: string | null;
  launchOverrideRunnerId?: string | null;
  trigger: {
    source: AgentTriggerSource;
    eventId?: number | null;
    issuer?: WebhookIssuer;
    payload?: Record<string, unknown> | null;
  };
  // The durable agent binding that owns this cron/event fire. Manual and
  // delegated launches leave it null.
  agentScheduleId?: string | null;
  agentTriggerReservation?: AgentTriggerReservation;
  scheduledRequestSnapshot?: ScheduledAgentRequestSnapshot | null;
  // M37 (ADR-098): orchestrator run-tree linkage. Set when this run is a
  // delegated child — parentRunId is the delegator, rootRunId the tree root,
  // launchMode distinguishes auto-DAG launches from manual delegations.
  parentRunId?: string | null;
  rootRunId?: string | null;
  launchMode?: "auto" | "manual";
  // M37 Phase 8 (ADR-099): a persistent child parks between turns and is
  // re-addressable by `addressableKey` within its orchestrator tree (unique on
  // (root_run_id, addressable_key) among persistent rows). `addressableKey` is
  // REQUIRED when `persistent` is set.
  persistent?: boolean;
  addressableKey?: string | null;
  // M37 Phase 10 (ADR-099): worktree allocation mode for a delegated child.
  // `own` (default/null) = a per-run worktree; `shared` = all children of one
  // rootRunId point at a single pre-allocated tree (serialized writers via the
  // scheduler promote-time guard). A `shared` request with no rootRunId is
  // refused (CONFIG) — a top-level run has no tree to share.
  workspaceMode?: "own" | "shared" | null;
  // M37 (ADR-100): an explicit per-child workspace axis OVERRIDE. When set by a
  // delegation (run_delegate / run_plan), it wins over the agent definition's
  // declared `workspace` — so a coordinator can request a `none`/`repo_read`
  // child (exits Done, no Review round-trip) or a `worktree` child (produces a
  // diff to promote/rework). Absent/null ⇒ the agent-def default (unchanged).
  workspace?: "none" | "repo_read" | "worktree" | null;
  // ADR-122 (T5.3): the launch-time "include ambient Project Brain context"
  // decision persisted to runs.brain_context. null/absent = inherit. A standalone
  // agent run recalls via the explicit MCP tools (gated by can_read_brain), so
  // this is recorded for parity — the value only drives ambient inject on flow
  // runs (writeRunContext is flow-only).
  brainContext?: boolean | null;
  // Caller-supplied run id for crash-safe launch intents (evaluation judge
  // attempts record the id BEFORE spawning, then adopt-or-respawn on recovery).
  // The caller owns uniqueness; a reused id fails the run insert.
  runId?: string | null;
  // ADR-165: the child's PUBLIC result contract, already resolved by the caller
  // through `resolveResultProfile` against the PARENT's pinned revision. It is
  // server-internal — never a wire field — and lands on `runs.result_contract`
  // in the run-insert transaction (W8).
  resultContract?: RunResultContract | null;
  retryClaim?: AgentRetryClaim;
  taskLaunchAudit?: TaskLaunchAuditContext;
  externalAdmission?: Readonly<{
    dispatchDb: ExecutionDb;
    configuration: Record<string, unknown>;
    bind: (
      tx: ExecutionDb,
      runId: string,
      context: LoadedAgentContext,
      runner: RunnerResolution,
    ) => Promise<void>;
  }>;
  placement?: TaskLaunchPlacementPolicy | null;
  userId?: string | null;
  db?: ExecutionDb | NodePgDatabase;
};

export type AllocatedAgentRunResult =
  | {
      runId: string;
      status: "Running" | "Pending";
      queuePosition?: number;
      queueReason?: PoolCapFence;
    }
  | { deduped: true; triggerEventId: number; runId: string }
  | { deduped: true; triggerEventId: number };

export type LaunchAgentRunResult =
  | AllocatedAgentRunResult
  | Readonly<{ queued: true; receipt: TaskLaunchReceipt }>;

export type AgentLaunchErrorKind =
  | "not_registered"
  | "not_attached"
  | "disabled"
  | "quarantined"
  | "destructive"
  | "subagent"
  | "trigger_missing"
  | "project_missing"
  | "task_mismatch"
  // M39 (ADR-106): the agent declares a flow_ref but the same-package flow is
  // not configured/enabled in the project.
  | "flow_unconfigured";

export class AgentLaunchError extends MaisterError {
  readonly kind: AgentLaunchErrorKind;

  constructor(
    kind: AgentLaunchErrorKind,
    code: MaisterErrorCode,
    message: string,
  ) {
    super(code, message);
    this.name = "AgentLaunchError";
    this.kind = kind;
    Object.setPrototypeOf(this, AgentLaunchError.prototype);
  }
}

export function isAgentLaunchError(err: unknown): err is AgentLaunchError {
  return err instanceof AgentLaunchError;
}

export function hidesAgentExistenceForLaunch(err: unknown): boolean {
  return (
    isAgentLaunchError(err) &&
    (err.kind === "not_registered" || err.kind === "not_attached")
  );
}

export function publicAgentLaunchMessage(err: AgentLaunchError): string {
  if (err.kind === "quarantined") {
    return "agent is quarantined; admin review required";
  }

  return err.message;
}

export type LoadedAgentContext = {
  agent: typeof agents.$inferSelect;
  // ADR-089 rework (RD4): the definition the launch actually runs — resolved
  // through THIS project's pinned package revision, behind enablement+trust.
  effective: EffectiveAgentDefinition;
  link: typeof agentProjectLinks.$inferSelect;
  project: Omit<typeof projects.$inferSelect, "branchPrefix"> & {
    branchPrefix: string | null;
  };
};

export type AgentLaunchRuntime = LoadedAgentContext & {
  resolution: RunnerResolution;
};

// ADR-166: the agent driver's execution seam — a client BOUND to the run's
// active assignment (spawn/prompt/input/checkpoint carry its epoch, so a
// superseded driver is fenced by the host, never silently re-bound) plus the
// host's admin surface (the session event stream).
export type AgentExecution = { client: BoundClient; admin: HostAdminClient };

export type SendAgentMessageResult = {
  childRunId: string;
  messageId: string;
  status: Run["status"];
  messageState: AgentTurn["state"];
  // ADR-182: `steered` — sent into the running turn; `queued` — it waits for
  // the next turn. The caller never learns the adapter.
  delivery: "steered" | "queued";
};

export type ReworkChildRunResult = {
  childRunId: string;
  status: Run["status"];
};

// The consumer's per-session state. It outlives ONE stream: a retry is a
// RECONNECT, not a restart — it resumes after the last handled event so no
// side effect (a permission HITL row, an input delivery) is replayed, and it
// carries the turn text forward.
export type AgentSessionConsumerState = {
  // The run sequence of the last event this consumer finished handling.
  lastEventId?: number;
  sawPermissionRequest: boolean;
  // ADR-165 (T5.3): the agent's own text, accumulated per PROMPT TURN. It is
  // reset when a new turn begins (a resume after a permission answer) so a
  // sentinel block from an EARLIER turn can never be read as this turn's final
  // answer — the contract is "the block that ends the completing turn".
  finalText: string;
};

// M37 Phase 8 (ADR-099): overridePrompt re-messages a parked persistent
// child with a fresh turn instead of rebuilding the definition prompt. The
// session resumes via run.acpSessionId and re-parks on the next end_turn.
export type AgentSessionStartOptions = {
  db?: ExecutionDb | NodePgDatabase;
  executionHosts?: ExecutionHosts;
  overridePrompt?: string;
  agentTurnId?: string;
  signal?: AbortSignal;
  yieldOnPendingIntegrity?: boolean;
  // ADR-166: the generation the caller's claim minted. Absent (the launch
  // dispatch, a scheduler promotion), the run's active pointer is bound.
  assignmentId?: string | null;
};

export type AgentSessionObservation = {
  db: ExecutionDb | NodePgDatabase;
  execution: AgentExecution;
  runId: string;
  sessionId: string;
  signal?: AbortSignal;
  turnId?: string;
  sleep?: (ms: number) => Promise<void>;
  specialistPlacementId?: string;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
