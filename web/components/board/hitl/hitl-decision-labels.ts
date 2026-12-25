import type { PlanReviewPanelLabels } from "@/components/board/plan-review-panels";
import type { NodeInterruptControlsProps } from "@/components/runs/node-interrupt-controls";
import type {
  ConsensusEscalationReason,
  ConsensusPartialCause,
} from "@/lib/flows/consensus-resolution";
import type { HitlOption } from "@/lib/queries/hitl";
import type {
  BudgetBreachAvailableOption,
  BudgetBreachClaimStage,
  BudgetBreachParkMode,
  BudgetBreachProgressDto,
} from "@/lib/runs/budget-breach-fork";
import type { ReactNode } from "react";

// Structural mirror of the server's NodeInterruptOptionMatrix. Declared from
// the widget's own prop types rather than imported from the server-only
// `lib/runs/node-interrupt`, so this module keeps no server dependency;
// the shapes are reconciled by typecheck where the DTO is passed in.
export type NodeInterruptOptionMatrixView = Pick<
  NodeInterruptControlsProps,
  | "interruptedNodeId"
  | "defaultOptionId"
  | "options"
  | "restartTargets"
  | "cause"
>;

// Closed EN/RU maps for the consensus card: a missing key is a compile error in
// the fallback maps below, and an unknown server value falls back to `other`.
export const CONSENSUS_TECHNICAL_CODES = [
  "invalid_json",
  "invalid_schema",
  "missing_axes",
  "unknown_axes",
  "empty_disagreement",
  "output_cap_exceeded",
  "target_missing",
  "EXECUTOR_UNAVAILABLE",
  "ACP_PROTOCOL",
  "CRASH",
  "other",
] as const;
export type ConsensusTechnicalCode = (typeof CONSENSUS_TECHNICAL_CODES)[number];

type ConsensusCardMappedLabels = Partial<
  Record<
    | `consensusPartialCause.${ConsensusPartialCause}`
    | `consensusTechnicalCode.${ConsensusTechnicalCode}`
    | `consensusEscalation.${ConsensusEscalationReason}`,
    string
  >
>;

export interface HitlDecisionControlsLabels
  extends ConsensusCardMappedLabels, PlanReviewPanelLabels {
  criticalityLabel: string;
  "criticality.low": string;
  "criticality.medium": string;
  "criticality.high": string;
  "criticality.critical": string;
  reviewComments: string;
  decisionApprove: string;
  decisionRework: string;
  permissionAllowOnce?: string;
  permissionAllowWithUpdates?: string;
  permissionAllowAlways?: string;
  permissionReject?: string;
  sendBackWithComments: string;
  responseLabel: string;
  responseHint: string;
  schemaLabel: string;
  submit: string;
  reviewCommentsPlaceholder: string;
  formInstructions: string;
  formCustomPlaceholder: string;
  // ADR-071 gate-panel additions — `$count`/`$n`/`$m` templates (house
  // pattern, see flow-graph-view formatCount). Optional so pre-ADR-071
  // consumers keep compiling without them.
  reviewOpenCount?: string;
  reviewOutdatedCount?: string;
  reviewLoopChip?: string;
  reviewApproveOpenWarn?: string;
  reviewReworkExhausted?: string;
  // ADR-162 `json` field live-validity hint. Optional so pre-feature consumers
  // keep compiling; both render sites carry an English `??` fallback.
  jsonFieldParsed?: string;
  jsonFieldPlainText?: string;
  // A2 infra_recovery (auto_retry exhaustion) — retry/abandon button labels.
  infraRecoveryRetry?: string;
  infraRecoveryAbandon?: string;
  // Cost-budget governance budget_breach card (ESCALATE rung). Optional so
  // pre-feature consumers keep compiling without them.
  budgetBreachTitle?: string;
  budgetNewCeiling?: string;
  budgetRaiseResume?: string;
  budgetRestart?: string;
  budgetPark?: string;
  budgetAbandon?: string;
  budgetDropWorkspace?: string;
  budgetParkModeSnapshot?: string;
  budgetParkModeExport?: string;
  budgetParkBranchName?: string;
  budgetParkBranchPlaceholder?: string;
  budgetProgressLabel?: string;
  budgetProgressBudget?: string;
  budgetProgressNodes?: string;
  budgetProgressDiff?: string;
  budgetProgressGates?: string;
  budgetProgressWallclock?: string;
  budgetProgressResumes?: string;
  budgetProgressNoData?: string;
  budgetClaimStage?: string;
  "budgetClaimStage.claimed"?: string;
  "budgetClaimStage.preserving"?: string;
  "budgetClaimStage.terminalized"?: string;
  "budgetClaimStage.failed"?: string;
  "budgetClaimStage.relaunch_failed"?: string;
  // `$scope`/`$meter`/`$current`/`$limit` template (house `$`-token pattern).
  budgetBreachSummary?: string;
  "budgetScope.run"?: string;
  "budgetScope.task"?: string;
  "budgetScope.tree"?: string;
  "budgetMeter.tokens"?: string;
  "budgetMeter.failures"?: string;
  "budgetMeter.wallclock"?: string;
  // Guardrail-hook trip card (ADR-108 / M40) — resume/abort + the tripped rule
  // and the offending tool call. Optional so pre-feature consumers keep
  // compiling without them. `$rule`/`$title` `$`-token templates.
  hookTripTitle?: string;
  hookTripSummary?: string;
  hookTripDiagnostics?: string;
  hookTripDiagnosticDetails?: string;
  "hookTripRule.repetition"?: string;
  "hookTripRule.no_progress"?: string;
  // ADR-130: the capability_guard breaker (Nth consecutive out-of-profile deny).
  "hookTripRule.capability_guard"?: string;
  hookTripToolCall?: string;
  hookTripResume?: string;
  hookTripAbort?: string;
  // Consensus resolution card (M41): bounded draft/disagreement context plus
  // purpose-built decisions. Optional to keep older callers source-compatible.
  consensusTitle?: string;
  consensusRound?: string;
  consensusDrafts?: string;
  consensusDisagreements?: string;
  consensusNoDisagreements?: string;
  consensusDebateLog?: string;
  consensusDraftFallback?: string;
  consensusPickDraft?: string;
  consensusResolutionLabel?: string;
  consensusResolutionPlaceholder?: string;
  consensusProvideResolution?: string;
  consensusRerunRound?: string;
  consensusAbort?: string;
  consensusPartial?: string;
  consensusTechnicalFailures?: string;
  consensusDownloadDraft?: string;
  consensusDownloadDraftAria?: string;
  consensusDownloadDebate?: string;
  consensusUnavailable?: string;
  consensusUnavailableReason?: string;
  consensusExcerptOmitted?: string;
  consensusDraftExcerptAria?: string;
  consensusDebateExcerptAria?: string;
  consensusTechnicalFailureRow?: string;
  consensusTechnicalFailureTarget?: string;
  consensusTechnicalDiagnostic?: string;
  planReviewApprovalBlocked?: string;
}

export interface ReviewSchema {
  allowedDecisions?: string[];
  transitions?: Record<string, string>;
  reworkTargets?: string[];
  workspacePolicies?: string[];
  // ADR-071: server-stamped at gate creation (runner-graph). maxLoops = the
  // node's rework bound (null when no rework declared); gateAttempt = the
  // 1-based visit number of this gate. Absent on pre-ADR-071 rows.
  maxLoops?: number | null;
  gateAttempt?: number;
  planReview?: unknown;
}

export interface ReviewThreadCountsView {
  openCount: number;
  outdatedCount: number;
}

export interface HitlDecisionControlsProps {
  kind:
    | "permission"
    | "form"
    | "human"
    | "agent_question"
    | "infra_recovery"
    | "budget_breach"
    | "hook_trip"
    // ADR-161: the operator node interrupt.
    | "node_interrupt"
    | "decision_request";
  reviewSchema: ReviewSchema | null;
  options: HitlOption[];
  schema: unknown;
  criticality?: "low" | "medium" | "high" | "critical" | null;
  // ADR-071: server-computed open/outdated thread counts for the gate panel
  // (run-detail layout only — board/inbox consumers omit it).
  reviewCounts?: ReviewThreadCountsView | null;
  reworkControls?: ReactNode;
  comments: string;
  jsonValue: string;
  formValues: Record<string, string>;
  // budget_breach: controlled "new ceiling" value (raw text — positive-int
  // enforced at submit, mirrors the server's fail-closed raise validation).
  budgetCeiling?: string;
  budgetProgress?: BudgetBreachProgressDto | null;
  availableOptions?: BudgetBreachAvailableOption[];
  // ADR-161: the server-owned interrupt matrix. Absent on every other kind.
  nodeInterrupt?: NodeInterruptOptionMatrixView | null;
  claimStage?: BudgetBreachClaimStage | null;
  budgetParkMode?: BudgetBreachParkMode;
  budgetBranchName?: string;
  budgetDropWorkspace?: boolean;
  disabled: boolean;
  compact?: boolean;
  // Server-derived `readRepoFiles` on the run's project. Consensus draft text
  // is agent output that can quote repository files; its download link is shown
  // only to readers the payload route will serve. Defaults to hidden.
  canReadRepoFiles?: boolean;
  // The run that owns the HITL row; locates the Plan-review document snapshot.
  runId?: string;
  // Run-detail only: the Plan-review children still open on this page, and a
  // child's place in its parent's decision order. Other surfaces omit both.
  pendingPlanDecisionIds?: readonly string[] | null;
  planDecisionPosition?: { index: number; total: number } | null;
  error: string | null;
  labels: HitlDecisionControlsLabels;
  onCommentsChange: (v: string) => void;
  onJsonChange: (v: string) => void;
  onFormFieldChange: (name: string, value: string) => void;
  onBudgetCeilingChange?: (v: string) => void;
  onBudgetRaise?: () => void;
  onBudgetRestart?: () => void;
  onNodeInterrupt?: (payload: Record<string, unknown>) => void;
  onBudgetParkModeChange?: (v: BudgetBreachParkMode) => void;
  onBudgetBranchNameChange?: (v: string) => void;
  onBudgetPark?: () => void;
  onBudgetDropWorkspaceChange?: (v: boolean) => void;
  onBudgetAbandon?: () => void;
  onDecision: (decision: string) => void;
  onSendBack: () => void;
  onOption: (optionId: string) => void;
  onSubmitJson: () => void;
  onSubmitForm: () => void;
}
