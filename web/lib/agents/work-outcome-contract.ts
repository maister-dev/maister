import type {
  ProjectAgentWorkDelivery,
  ProjectAgentWorkItem,
  ProjectAgentWorkOutcome,
  ProjectAgentWorkPage,
  ProjectAgentWorkRole,
} from "./work-history-contract";
import type { RunStatus } from "@/lib/db/schema";
import type { SpecialistRunRole } from "@/lib/specialist-assignments/types";

export type ProjectAgentWorkActor = {
  type: "user" | "system" | "agent" | "unknown";
  id: string | null;
};

export type ProjectAgentWorkAssignment = {
  activityId: string;
  at: string;
  actor: ProjectAgentWorkActor;
  previousAgentId: string | null;
  nextAgentId: string | null;
  previousTargetRevision: number | null;
  nextTargetRevision: number | null;
};

export type ProjectAgentWorkEvidence = {
  kind:
    | "result"
    | "review"
    | "check"
    | "artifact"
    | "branch"
    | "commit"
    | "delivery"
    | "feedback"
    | "decision";
  id: string;
  revision: string | null;
  label: string;
};

export type ProjectAgentWorkCorrection = {
  intentId: string;
  successorRunId: string | null;
  reopenedCompletedTask: boolean;
};

export type ProjectAgentSamePullRequest = {
  predecessorRunId: string;
  predecessorAttemptNumber: number;
  predecessorGeneration: number | null;
  prNumber: number;
  priorHead: string;
  head: string;
};

export type ProjectAgentWorkAttempt = {
  runId: string;
  role: ProjectAgentWorkRole;
  samePullRequest?: ProjectAgentSamePullRequest;
  specialist?: {
    assignmentId: string;
    inputRevision: number;
    role: SpecialistRunRole;
    sourceTaskId: string | null;
    carrierTaskId: string | null;
    sourceTaskNumber: number | null;
    carrierTaskNumber: number | null;
  } | null;
  status: RunStatus;
  primaryAttemptNumber: number | null;
  launchedAt: string | null;
  estimated: boolean;
  endedAt: string | null;
  outcomes: ProjectAgentWorkOutcome[];
  delivery: ProjectAgentWorkDelivery;
  branch: string | null;
  resultRevision: number | null;
  resultValidity: "valid" | "invalid" | "missing" | "unknown";
  evidence: ProjectAgentWorkEvidence[];
  corrections: ProjectAgentWorkCorrection[];
  canDiscuss: boolean;
};

export type ProjectAgentWorkClosure = {
  activityId: string;
  at: string;
  runId: string;
  actor: ProjectAgentWorkActor;
  cause: "completion" | "pr_merged" | "non_code_acceptance";
  current: boolean;
  acceptance: {
    actorUserId: string;
    acceptedAt: string;
    targetRevision: number;
    resultRevision: number;
    resultSha256: string;
    artifactVersion: string | null;
  } | null;
};

export type ProjectAgentWorkSection<T> = Omit<ProjectAgentWorkPage, "items"> & {
  items: T[];
};

export type ProjectAgentWorkDetail = {
  task: ProjectAgentWorkItem;
  currentAgentId: string | null;
  humanAssigneeId: string | null;
  assignments: ProjectAgentWorkSection<ProjectAgentWorkAssignment>;
  attempts: ProjectAgentWorkSection<ProjectAgentWorkAttempt>;
  closures: ProjectAgentWorkSection<ProjectAgentWorkClosure>;
};
