import { describe, expect, it } from "vitest";

import {
  classifyTaskLaunchStatus,
  taskNextAction,
  type TaskLaunchStatusCode,
  type TaskLaunchStatusInput,
  type TaskNextActionInput,
} from "@/lib/tasks/task-next-action";

function input(over: Partial<TaskNextActionInput> = {}): TaskNextActionInput {
  return {
    taskStatus: "Backlog",
    launchable: true,
    latestRun: null,
    completionReady: false,
    canAct: true,
    ...over,
  };
}

const run = (
  status: NonNullable<TaskNextActionInput["latestRun"]>["status"],
  hasPr = false,
) => ({ status, hasPr });

describe("taskNextAction (D10 state → actions)", () => {
  it.each<
    [string, Partial<TaskNextActionInput>, ReturnType<typeof taskNextAction>]
  >([
    [
      "launchable Backlog",
      {},
      {
        primary: "launch",
        secondary: ["send_to_triage", "run_agent", "queue"],
      },
    ],
    [
      "blocked Backlog",
      { launchable: false },
      {
        primary: "blocked",
        secondary: ["send_to_triage", "run_agent", "queue"],
      },
    ],
    [
      "running attempt",
      { taskStatus: "InFlight", latestRun: run("Running") },
      { primary: "open_run", secondary: ["queue", "run_agent"] },
    ],
    [
      "pending attempt",
      { taskStatus: "InFlight", latestRun: run("Pending") },
      { primary: "open_run", secondary: ["queue", "run_agent"] },
    ],
    [
      "needs input",
      { taskStatus: "InFlight", latestRun: run("NeedsInputIdle") },
      { primary: "respond", secondary: [] },
    ],
    [
      "review, not completable",
      { taskStatus: "InFlight", latestRun: run("Review") },
      { primary: "open_review", secondary: [] },
    ],
    [
      "review, completable",
      {
        taskStatus: "InFlight",
        latestRun: run("Review"),
        completionReady: true,
      },
      { primary: "open_review", secondary: ["complete"] },
    ],
    [
      "PR open",
      { taskStatus: "InFlight", latestRun: run("Done", true) },
      { primary: "open_pr", secondary: ["run_again"] },
    ],
    [
      "PR merged and completable",
      {
        taskStatus: "InFlight",
        latestRun: run("Done", true),
        completionReady: true,
      },
      { primary: "complete", secondary: ["open_pr", "run_again"] },
    ],
    [
      "failed attempt",
      { taskStatus: "InFlight", latestRun: run("Failed") },
      { primary: "run_again", secondary: ["open_run", "run_agent", "queue"] },
    ],
    [
      "Done task",
      { taskStatus: "Done", latestRun: run("Done", true) },
      { primary: "result", secondary: ["new_attempt", "send_to_triage"] },
    ],
    [
      "Abandoned task",
      { taskStatus: "Abandoned" },
      { primary: "abandoned", secondary: [] },
    ],
    [
      "read-only viewer keeps the primary, loses every secondary",
      { canAct: false },
      { primary: "launch", secondary: [] },
    ],
  ])("%s", (_name, over, expected) => {
    expect(taskNextAction(input(over))).toEqual(expected);
  });
});

function statusInput(
  over: Partial<TaskLaunchStatusInput> = {},
): TaskLaunchStatusInput {
  return {
    taskStatus: "Backlog",
    hasActiveRun: false,
    queuePaused: false,
    assignedAgentLinkId: null,
    launchMode: null,
    launchArmedAt: null,
    allowAgentAutoLaunch: false,
    linkTaskParticipation: null,
    qualificationFreshness: "current",
    activeIntentReason: null,
    activeIntentState: null,
    activeIntentBasis: null,
    ...over,
  };
}

describe("classifyTaskLaunchStatus (DAR-09 actionable launch blockers)", () => {
  it.each<[string, Partial<TaskLaunchStatusInput>, TaskLaunchStatusCode | null]>([
    [
      "assigned agent with manual link participation",
      {
        assignedAgentLinkId: "link-1",
        linkTaskParticipation: "manual",
        allowAgentAutoLaunch: true,
      },
      "assigned_manual_start",
    ],
    [
      "assigned agent with automatic link but project allowAgentAutoLaunch=false",
      {
        assignedAgentLinkId: "link-1",
        linkTaskParticipation: "automatic",
        allowAgentAutoLaunch: false,
        launchMode: "auto",
        launchArmedAt: new Date("2026-09-17T12:00:00Z"),
      },
      "assigned_manual_start",
    ],
    [
      "assigned agent with joint automatic authorization and armed launchMode=auto",
      {
        assignedAgentLinkId: "link-1",
        linkTaskParticipation: "automatic",
        allowAgentAutoLaunch: true,
        launchMode: "auto",
        launchArmedAt: new Date("2026-09-17T12:00:00Z"),
      },
      "automatic_queued",
    ],
    [
      "paused task takes precedence over assigned manual or automatic state",
      {
        assignedAgentLinkId: "link-1",
        linkTaskParticipation: "automatic",
        allowAgentAutoLaunch: true,
        launchMode: "auto",
        launchArmedAt: new Date("2026-09-17T12:00:00Z"),
        queuePaused: true,
      },
      "paused",
    ],
    [
      "stale qualification surfaces stale_qualification",
      {
        assignedAgentLinkId: "link-1",
        linkTaskParticipation: "automatic",
        allowAgentAutoLaunch: true,
        qualificationFreshness: "stale",
      },
      "stale_qualification",
    ],
    [
      "an active manual source request supersedes a manual-start assignment",
      {
        assignedAgentLinkId: "link-1",
        activeIntentState: "pending_source",
        activeIntentBasis: "manual",
      },
      "launch_pending",
    ],
    [
      "active queued intent waiting on attachment concurrency surfaces attachment_capacity_wait",
      {
        assignedAgentLinkId: "link-1",
        activeIntentState: "queued",
        activeIntentBasis: "automatic",
        activeIntentReason: "launch_attachment_capacity_wait",
      },
      "attachment_capacity_wait",
    ],
    [
      "active queued intent waiting on pool capacity surfaces capacity_wait",
      {
        assignedAgentLinkId: "link-1",
        activeIntentState: "queued",
        activeIntentBasis: "automatic",
        activeIntentReason: "launch_capacity_wait",
      },
      "capacity_wait",
    ],
    [
      "active held intent with qualification_evidence_stale surfaces stale_qualification",
      {
        assignedAgentLinkId: "link-1",
        activeIntentState: "held",
        activeIntentBasis: "automatic",
        activeIntentReason: "qualification_evidence_stale",
      },
      "stale_qualification",
    ],
    [
      "active running task without pending undispatched intent returns null",
      {
        taskStatus: "InFlight",
        hasActiveRun: true,
        assignedAgentLinkId: "link-1",
        linkTaskParticipation: "manual",
      },
      null,
    ],
    [
      "Done task returns null",
      {
        taskStatus: "Done",
        assignedAgentLinkId: "link-1",
        linkTaskParticipation: "manual",
      },
      null,
    ],
  ])("%s", (_name, over, expected) => {
    expect(classifyTaskLaunchStatus(statusInput(over))).toBe(expected);
  });

  it("threads launchStatus through taskNextAction when launchStatusInput is supplied", () => {
    const result = taskNextAction(
      input({
        launchStatusInput: {
          queuePaused: false,
          assignedAgentLinkId: "link-1",
          launchMode: null,
          linkTaskParticipation: "manual",
          allowAgentAutoLaunch: false,
        },
      }),
    );

    expect(result.launchStatus).toBe("assigned_manual_start");
  });
});
