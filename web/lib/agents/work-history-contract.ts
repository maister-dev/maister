import type { TaskStatus } from "@/lib/db/schema";

export const PROJECT_AGENT_WORK_ROLES = [
  "assigned",
  "previously_assigned",
  "primary",
  "helper",
  "qualifier",
  "flow_initiator",
  "specialist",
  "carrier",
  "node_participant",
] as const;

export const PROJECT_AGENT_WORK_OUTCOMES = [
  "unattempted",
  "active",
  "review",
  "completed",
  "accepted",
  "failed",
  "interrupted",
  "rejected",
  "returned",
  "reopened",
] as const;

export const PROJECT_AGENT_WORK_DELIVERIES = [
  "none",
  "pending",
  "branch",
  "pull_request",
  "merged",
  "report",
  "failed",
  "unknown",
] as const;

export type ProjectAgentWorkRole = (typeof PROJECT_AGENT_WORK_ROLES)[number];
export type ProjectAgentWorkOutcome =
  (typeof PROJECT_AGENT_WORK_OUTCOMES)[number];
export type ProjectAgentWorkDelivery =
  (typeof PROJECT_AGENT_WORK_DELIVERIES)[number];

export type ProjectAgentWorkFilters = {
  query?: string;
  role?: ProjectAgentWorkRole;
  outcome?: ProjectAgentWorkOutcome;
  delivery?: ProjectAgentWorkDelivery;
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string;
};

export type ProjectAgentWorkItem = {
  taskId: string;
  taskNumber: number;
  title: string | null;
  status: TaskStatus;
  roles: ProjectAgentWorkRole[];
  outcomes: ProjectAgentWorkOutcome[];
  deliveries: ProjectAgentWorkDelivery[];
  lastActivityAt: string | null;
  estimated: boolean;
  attribution: "proven" | "partial";
  latestPrimaryRunId: string | null;
  resolvingRunId: string | null;
  canInspect: boolean;
};

export type ProjectAgentWorkPage = {
  items: ProjectAgentWorkItem[];
  nextCursor: string | null;
  limitation: "scan_budget" | null;
};
