import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { HitlRequest, Run } from "@/lib/db/schema";
import type {
  BoundClient,
  ExecutionHosts,
  PreparedInput,
} from "@/lib/execution-host";
import type { Db } from "@/lib/execution-host/db";
import type { ResolvedReviewDecision } from "@/lib/flows/hitl-validate";
import type { HitlClosedReason } from "@/lib/hitl-closed-answer";
import type {
  BudgetBreachDecision,
  BudgetBreachDecisionId,
} from "@/lib/runs/budget-breach-fork";
import type { PublicCredential } from "@/lib/tokens/verify";
import type { RecoveryIdentity } from "../hitl-delivery-recovery";

export type HitlBoundaryDb = {
  select: (...args: never[]) => unknown;
  insert: (...args: never[]) => unknown;
  update: (...args: never[]) => unknown;
  transaction: <T>(fn: (tx: unknown) => Promise<T>) => Promise<T>;
};

export type HitlDb =
  Db | NodePgDatabase<Record<string, never>> | HitlBoundaryDb;

export const TERMINAL_RUN_STATUS = new Set([
  "Failed",
  "Crashed",
  "Done",
  "Abandoned",
  "Review",
]);

export const AGENT_QUESTION_SOURCE_STATUSES: Array<
  "Running" | "Failed" | "Crashed" | "Abandoned" | "Review"
> = ["Running", "Failed", "Crashed", "Abandoned", "Review"];

export const AGENT_QUESTION_SOURCE_STATUS_SET = new Set<string>([
  "Done",
  ...AGENT_QUESTION_SOURCE_STATUSES,
]);

// A form/human/permission HITL is genuinely pending ONLY while the run awaits
// the response — NeedsInput or its idle checkpoint NeedsInputIdle. Any other
// status (notably HumanWorking, where a manual takeover is active) means the
// original HITL is no longer the live question: accepting it would store a
// pre-takeover decision whose step-keyed input-<stepId>.json artifact the
// post-return rerun could replay over the human's edits (form/human), or
// deliver a stale permission against a superseded session (permission),
// bypassing fresh review. The runner still owns NeedsInput → Running (M11b
// contract) — this guard never flips status. Used as the FRESH-write allow-list
// on every kind so a future non-terminal status can never slip a `!terminal`
// deny-list.
export const PENDING_HITL_RUN_STATUSES = [
  "NeedsInput",
  "NeedsInputIdle",
] as const;

export const PENDING_HITL_RUN_STATUS = new Set<string>(
  PENDING_HITL_RUN_STATUSES,
);

export type BudgetBreachAction = BudgetBreachDecisionId;
export type BudgetBreachResponse = BudgetBreachDecision;
export type ReviewDecisionPayload = ResolvedReviewDecision;

export type ReviewPreviewFingerprints = {
  reviewSourceFingerprint: string;
  reviewFeedbackFingerprint: string;
};

export type HitlActor =
  | {
      kind: "user";
      userId: string;
      label: string;
      preauthorizedProjectId?: string | null;
      personalTokenId?: string;
    }
  | {
      kind: "api_token";
      publicCredential?: PublicCredential;
      tokenId: string;
      projectId: string;
      label: string;
      ownerUserId?: string | null;
    };

export type RespondInput = {
  runId: string;
  hitlRequestId: string;
  // The route preserves raw top-level keys because Zod's default object parser
  // strips unknown fields before the kind-specific decision contract can reject
  // them. Direct service callers omit it and use the typed body keys instead.
  bodyKeys?: readonly string[];
  body: {
    optionId?: string;
    response?: unknown;
    // M17 ADR-054: responder self-reported confidence in [0,1].
    confidence?: unknown;
    // Cost-budget governance: the raised token ceiling for a budget_breach
    // raise (validated fail-closed at the sink). May also ride `response`.
    raiseTo?: unknown;
    // ADR-125: tolerant top-level alias for response.dropWorkspace on abandon.
    dropWorkspace?: unknown;
    // ADR-138: opaque, preview-issued values required only for a fresh Flow
    // review rework. They are transport-only and are never stored in the
    // canonical HITL response or input artifact.
    reviewSourceFingerprint?: unknown;
    reviewFeedbackFingerprint?: unknown;
    [key: string]: unknown;
  };
};

export type HandlerArgs = {
  db: Db;
  hitlRow: HitlRequest;
  runRow: Run;
  bodyKeys: readonly string[];
  body: RespondInput["body"];
  runId: string;
  hitlRequestId: string;
  startedAt: number;
  actor: HitlActor;
  recordSuccessAudit?: (db: Db, statusCode: number) => Promise<void>;
  onAcceptanceAuditCommitted?: () => void;
  retryStoredStructuredAnswer?: true;
  recovery?: RecoveryIdentity;
  // ADR-166: every host-bound command of the run goes through a client bound
  // to its execution assignment.
  executionHosts: ExecutionHosts;
};

export type ResponseAssignmentClaim = {
  assignmentId: string;
  actorId: string;
} | null;

// ADR-121 (INV-1): cap-safe agent idle-resume claim, shared by the hook_trip
// (claimAndResumeAgentRun) and budget-raise (scheduleBudgetBreachResume) wakes.
export type AgentResumeClaim =
  | {
      outcome: "claimed";
      // ADR-166: the generation startAgentSession binds to — freshly minted by
      // an idle wake, or the still-active one a NeedsInput run kept.
      assignmentId: string | null;
    }
  | { outcome: "queued" }
  | { outcome: "noop" };

/** How an answered interrupt's resume was claimed. `deferred`: the flow pool
 * is full or the host is pressured — the answer is recorded and the sweep
 * re-drives the claim (W4). An interrupt resume is never queued as
 * `resume_requested_at`: the C3 promotion re-enters through crash recovery,
 * which would abandon the parked attempt. */
export type NodeInterruptResumeClaim = "ready" | "deferred" | "noop";

export type HostPausedInterruptSummary = {
  resumed: number;
  redriven: number;
  resumeFailures: string[];
};

export type PermissionClaim =
  | {
      kind: "claimed";
      runStatus: string;
      prepared: PreparedInput | null;
      client: BoundClient | null;
    }
  | { kind: "already-delivered"; runStatus: string }
  | { kind: "closed-undelivered"; reason: HitlClosedReason }
  | {
      kind: "noop-idempotent";
      runStatus: string;
      prepared: PreparedInput | null;
      client: BoundClient | null;
    };

export type FormClaim =
  | {
      kind: "claimed";
      storedResponse: unknown;
      runStatus: string;
      auditedAtAcceptance?: boolean;
      assignmentClaim: ResponseAssignmentClaim;
    }
  | {
      kind: "already-delivered";
      storedResponse: unknown;
      runStatus: string;
      assignmentClaim: ResponseAssignmentClaim;
    };

export type PlanReviewParentState = {
  sourceArtifactId: string;
  answersVar: string;
  decisions: Array<{ id: string }>;
  assumptions: Array<{
    id: string;
    defaultDecision: { id: string; label: string };
  }>;
};

export type PlanReviewHandoff =
  | { kind: "not-ready" }
  | {
      kind: "already-delivered";
      runId: string;
    }
  | {
      kind: "pending-delivery";
      childHitlRequestIds: string[];
      parentDecision: "approve" | "rework";
      parentHitlRequestId: string;
      parentResponse: unknown;
      parentStepId: string;
      projectId: string;
      runId: string;
    };

export type AgentQuestionResponseOutcome = (
  | { kind: "replayed"; reTriggerMode: "agent" | "triage" }
  | {
      kind: "answered";
      reTriggerMode: "agent" | "triage";
      supersededCount: number;
    }
) & { continuesSourceRun?: boolean; sourceRunStatus?: string };
