import type { RunStatus, TaskStatus } from "@/lib/db/schema";
import type { TaskQualificationRoutingStatus } from "@/lib/tasks/qualification-queries";

// D10: the task page is organized around one primary next action; everything
// else lives in the "More" menu. Pure — the page renders, it never decides.

export type TaskPrimaryAction =
  | "launch"
  | "blocked"
  | "open_run"
  | "respond"
  | "open_review"
  | "open_pr"
  | "complete"
  | "run_again"
  | "result"
  | "abandoned";

export type TaskSecondaryAction =
  | "queue"
  | "run_agent"
  | "send_to_triage"
  | "complete"
  | "open_pr"
  | "open_run"
  | "run_again"
  | "new_attempt";

export type TaskLaunchStatusCode =
  | "assigned_manual_start"
  | "automatic_queued"
  | "launch_pending"
  | "paused"
  | "stale_qualification"
  | "stale_routing"
  | "capacity_wait"
  | "attachment_capacity_wait";

export type TaskLaunchStatusInput = {
  taskStatus: TaskStatus;
  hasActiveRun: boolean;
  awaitingReportAcceptance?: boolean;
  queuePaused: boolean;
  assignedAgentLinkId: string | null;
  launchMode: "auto" | "manual" | null;
  launchArmedAt?: Date | null;
  automaticArmState?: "stale" | "consumed" | "ready" | null;
  routingStatus?: TaskQualificationRoutingStatus;
  allowAgentAutoLaunch?: boolean;
  linkTaskParticipation?: "off" | "manual" | "automatic" | null;
  qualificationFreshness?: "current" | "stale" | "unassessed" | "none" | null;
  activeIntentReason?: string | null;
  activeIntentState?: "pending_source" | "queued" | "preparing" | "run_bound" | "held" | null;
  activeIntentBasis?: "manual" | "automatic" | "execution_child" | null;
};

const STALE_INTENT_REASONS = new Set([
  "qualification_stale",
  "qualification_evidence_stale",
  "launch_input_changed",
  "launch_settings_changed",
  "assignment_changed",
]);

const CAPACITY_INTENT_REASONS = new Set([
  "launch_capacity_wait",
  "launch_parent_capacity_wait",
  "launch_execution_host_capacity",
]);

/**
 * Pure DAR-09 actionable launch status classifier shared by Board, Work,
 * Task Detail, and Launch Status controls so every surface reports the exact
 * same blocker or manual/automatic state.
 */
export function classifyTaskLaunchStatus(
  input: TaskLaunchStatusInput,
): TaskLaunchStatusCode | null {
  if (input.taskStatus === "Done" || input.taskStatus === "Abandoned") {
    return null;
  }

  if (
    input.activeIntentState === "pending_source" ||
    input.activeIntentState === "queued" ||
    input.activeIntentState === "preparing" ||
    input.activeIntentState === "held" ||
    (input.activeIntentState === "run_bound" && !input.hasActiveRun)
  ) {
    if (input.activeIntentReason === "launch_attachment_capacity_wait") {
      return "attachment_capacity_wait";
    }
    if (
      input.activeIntentReason &&
      CAPACITY_INTENT_REASONS.has(input.activeIntentReason)
    ) {
      return "capacity_wait";
    }
    if (
      input.activeIntentReason &&
      STALE_INTENT_REASONS.has(input.activeIntentReason)
    ) {
      return "stale_qualification";
    }
    if (input.activeIntentReason === "queue_paused" || input.activeIntentState === "held") {
      return "paused";
    }
    // A source request already reserves this task even before an intent
    // (and its manual basis) exists. Never offer a second manual start.
    return input.activeIntentBasis === "automatic" ? "automatic_queued" : "launch_pending";
  }

  if (input.hasActiveRun || input.awaitingReportAcceptance) {
    return null;
  }

  if (input.queuePaused) {
    return "paused";
  }

  if (input.qualificationFreshness === "stale") {
    return "stale_qualification";
  }

  if (input.assignedAgentLinkId !== null) {
    const jointlyAutomatic =
      input.launchMode === "auto" &&
      input.launchArmedAt != null &&
      input.allowAgentAutoLaunch === true &&
      input.linkTaskParticipation === "automatic";

    if (jointlyAutomatic && input.automaticArmState === "stale")
      return "stale_qualification";
    if (jointlyAutomatic && input.automaticArmState === "ready" && input.routingStatus === "stale")
      return "stale_routing";
    return jointlyAutomatic && input.automaticArmState !== "consumed"
      ? "automatic_queued"
      : "assigned_manual_start";
  }

  if (input.launchMode === "auto" && input.automaticArmState !== "consumed") {
    return "automatic_queued";
  }

  return null;
}

export type TaskNextActionInput = {
  taskStatus: TaskStatus;
  launchable: boolean;
  latestRun: {
    status: RunStatus;
    hasPr: boolean;
    resultCompletable?: boolean;
  } | null;
  completionReady: boolean;
  canAct: boolean;
  launchStatusInput?: Omit<
    TaskLaunchStatusInput,
    "taskStatus" | "hasActiveRun"
  >;
};

export type TaskNextAction = {
  primary: TaskPrimaryAction;
  secondary: TaskSecondaryAction[];
  launchStatus?: TaskLaunchStatusCode | null;
};

const BACKLOG_SECONDARY: TaskSecondaryAction[] = [
  "send_to_triage",
  "run_agent",
  "queue",
];

const IN_FLIGHT_BY_RUN_STATUS = {
  Pending: () => ({ primary: "open_run", secondary: ["queue", "run_agent"] }),
  Running: () => ({ primary: "open_run", secondary: ["queue", "run_agent"] }),
  Waiting: () => ({ primary: "open_run", secondary: [] }),
  WaitingOnChildren: () => ({
    primary: "open_run",
    secondary: ["queue", "run_agent"],
  }),
  HumanWorking: () => ({
    primary: "open_run",
    secondary: ["queue", "run_agent"],
  }),
  NeedsInput: () => ({ primary: "respond", secondary: [] }),
  NeedsInputIdle: () => ({ primary: "respond", secondary: [] }),
  Review: (i: TaskNextActionInput) => ({
    primary: "open_review",
    secondary:
      i.completionReady && i.latestRun?.resultCompletable !== false
        ? ["complete"]
        : [],
  }),
  Done: (i: TaskNextActionInput) =>
    i.latestRun?.hasPr
      ? i.completionReady
        ? { primary: "complete", secondary: ["open_pr", "run_again"] }
        : { primary: "open_pr", secondary: ["run_again"] }
      : i.completionReady
        ? { primary: "complete", secondary: ["run_again"] }
        : { primary: "open_run", secondary: ["run_again"] },
  Failed: () => ({
    primary: "run_again",
    secondary: ["open_run", "run_agent", "queue"],
  }),
  Crashed: () => ({
    primary: "run_again",
    secondary: ["open_run", "run_agent", "queue"],
  }),
  Abandoned: () => ({
    primary: "run_again",
    secondary: ["open_run", "run_agent", "queue"],
  }),
} satisfies Record<RunStatus, (input: TaskNextActionInput) => TaskNextAction>;

function decide(input: TaskNextActionInput): TaskNextAction {
  switch (input.taskStatus) {
    case "Done":
      return {
        primary: "result",
        secondary: ["new_attempt"],
      };
    case "Abandoned":
      return { primary: "abandoned", secondary: [] };
    case "InFlight":
      if (input.latestRun) {
        return IN_FLIGHT_BY_RUN_STATUS[input.latestRun.status](input);
      }
      break;
    case "Backlog":
      break;
  }

  return {
    primary: input.launchable ? "launch" : "blocked",
    secondary: BACKLOG_SECONDARY,
  };
}

const TERMINAL_RUN_STATUSES = new Set<RunStatus>([
  "Done",
  "Failed",
  "Abandoned",
  "Crashed",
]);

export function taskNextAction(input: TaskNextActionInput): TaskNextAction {
  const action = decide(input);
  const base: TaskNextAction = input.canAct
    ? action
    : { primary: action.primary, secondary: [] };

  if (input.launchStatusInput === undefined) {
    return base;
  }

  const hasActiveRun =
    input.latestRun !== null &&
    !TERMINAL_RUN_STATUSES.has(input.latestRun.status);

  return {
    ...base,
    launchStatus: classifyTaskLaunchStatus({
      ...input.launchStatusInput,
      taskStatus: input.taskStatus,
      hasActiveRun,
    }),
  };
}
