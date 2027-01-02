// Pure, client-safe and Drizzle-CLI-safe types for direct task assignment
// targets, participation levels, and immutable primary execution witnesses
// (ADR-255). Intentionally omits "server-only" so `lib/db/schema/*.ts` and
// UI components can import these types directly without cycles.

export const TASK_TARGET_SOURCES = ["legacy", "explicit", "triage"] as const;
export type TaskTargetSource = (typeof TASK_TARGET_SOURCES)[number];

export const AGENT_TASK_PARTICIPATION_VALUES = [
  "off",
  "manual",
  "automatic",
] as const;
export type AgentTaskParticipation =
  (typeof AGENT_TASK_PARTICIPATION_VALUES)[number];

export const EXECUTION_ROLES = ["primary", "auxiliary"] as const;
export type ExecutionRole = (typeof EXECUTION_ROLES)[number];

export type ExecutionTarget =
  | Readonly<{ kind: "unassigned" }>
  | Readonly<{ kind: "flow"; flowId: string }>
  | Readonly<{ kind: "agent"; attachmentId: string }>;

export type AgentTargetIdentity = Readonly<{ agentId: string; linkId: string }>;

export type AgentTargetWitness = Readonly<{
  version: 1;
  previous: AgentTargetIdentity | null;
  next: AgentTargetIdentity | null;
  previousTargetRevision: number;
  nextTargetRevision: number;
}>;

export type PredecessorHandoffKind =
  | "question_new_attempt"
  | "return_for_corrections";

export type PredecessorHandoffWitness = Readonly<{
  version: 1;
  kind: PredecessorHandoffKind;
  predecessorRunId: string;
  hitlRequestId: string | null;
  acceptedAnswerId: string | null;
  verifiedSeedSha: string | null;
  preservedSnapshotRef: string | null;
  feedbackIds?: readonly string[];
  reopenedCompletedTask?: boolean;
}>;

/**
 * Immutable server-derived execution witness frozen across
 * `task_launch_requests` → `task_launch_intents` → `runs` (ADR-255 / ADR-256).
 */
export type TaskLaunchExecutionWitness = Readonly<{
  version: 1;
  role: ExecutionRole;
  targetKind: "flow" | "agent";
  flowId: string | null;
  attachmentId: string | null;
  targetRevision: number;
  inputRevision: number;
  attachmentDigest: string | null;
  resultContractSha256: string | null;
  predecessorRunId: string | null;
  predecessorHandoff?: PredecessorHandoffWitness | null;
}>;
