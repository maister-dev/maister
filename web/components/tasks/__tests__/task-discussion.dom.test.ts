// @vitest-environment jsdom

import type { Root } from "react-dom/client";
import type { TaskRunRow } from "@/lib/queries/task-detail";

import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";

import { RunHeader } from "@/components/runs/run-header";
import { RunInspector } from "@/components/runs/run-inspector";
import {
  TaskDiscussionChoices,
  TaskActionDisclosure,
} from "../task-discussion-choices";
import { TaskNonCodeReportReviewCard } from "../task-result-card";
import { TaskRunsHistorySection } from "../task-runs-history-section";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
}));
vi.mock("@/components/agents/conversation-composer", () => ({
  ConversationComposer: ({ onSent }: { onSent: (id: string) => void }) =>
    createElement(
      "button",
      { id: "send", onClick: () => onSent("private") },
      "Send",
    ),
}));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState({ routerKey: "keep" }, "");
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  push.mockClear();
});

function row(id: string, overrides: Partial<TaskRunRow> = {}): TaskRunRow {
  return {
    id,
    status: "Done",
    runKind: "agent",
    executionRole: "primary",
    sourceAgentId: "executor",
    agentName: "Recorded",
    primaryAttemptNumber: 3,
    delivery: { strategy: "ai_rebase_merge", artifact: { kind: "none" } },
    resolving: false,
    flowRef: null,
    flowVersion: null,
    runnerModel: null,
    timing: null,
    tokenTotal: null,
    startedAt: null,
    endedAt: null,
    ...overrides,
  };
}

function historyView() {
  return createElement(TaskRunsHistorySection, {
    slug: "acme",
    taskNumber: 1,
    discussionTaskId: "task",
    discussableAgentIds: ["executor"],
    runs: [
      row("completed", { completedTask: true }),
      row("other"),
      row("forbidden", { sourceAgentId: "other" }),
      row("active", { status: "Running" }),
    ],
    runCount: 4,
    locale: "en",
    statusLabelFor: (status) => status,
    labels: {
      title: "History",
      countBadge: "4",
      tokensLine: "",
      empty: "Empty",
      attempt: "Attempt",
      legacyAttempt: "Legacy",
      agent: "Agent",
      flow: "Flow",
      agentTarget: "Agent",
      runnerModel: "Model",
      status: "State",
      delivery: "Delivery",
      duration: "Duration",
      execution: "Execution",
      tokenTotal: "Tokens",
      started: "Started",
      ended: "Ended",
      links: "Links",
      open: "Open",
      resolvingBadge: "Closed",
      returnedFrom: "Returned",
      strategies: {
        merge: "Merge",
        rebase_merge: "Rebase",
        ai_rebase_merge: "AI rebase",
        publish_branch: "Branch",
        pull_request: "PR",
      },
      durationUnits: { h: "h", min: "m", s: "s" },
      artifactLabels: {
        report: { report: "Report", review: "Review", accepted: "Accepted" },
        notDelivered: "None",
        merged: "Merged",
        pr: {
          open: "Open",
          merged: "Merged",
          closed: "Closed",
          conflicts: "Conflict",
          reopen: "Reopen",
        },
      },
    },
  });
}

async function leave() {
  const button = container.querySelector<HTMLButtonElement>(
    '[data-testid="conversation-entry-completed_attempt"]',
  );
  expect(button).toBeTruthy();
  await act(async () => button!.click());
  await act(async () => document.getElementById("send")!.click());
  expect(push).toHaveBeenCalledWith(
    "/projects/acme/agents/executor/conversations/private",
  );
  expect(window.history.state.routerKey).toBe("keep");
  act(() => root.render(null));
}

it("discusses the recorded task closer after reopening, guards other Runs and restores focus to its row", async () => {
  act(() => root.render(historyView()));
  const rows = container.querySelectorAll("tbody tr");
  expect(rows[0].textContent).toContain("AI rebase");
  expect(
    rows[1].querySelector('[data-testid="conversation-entry-settled_run"]'),
  ).toBeTruthy();
  expect(rows[2].querySelector("button")).toBeNull();
  expect(rows[3].querySelector("button")).toBeNull();
  await leave();
  act(() => root.render(historyView()));
  expect(document.activeElement).toBe(
    container.querySelector("tbody tr button"),
  );
});

function runView(runId: string) {
  return createElement(
    Fragment,
    null,
    createElement(RunHeader, {
      title: "Attempt",
      status: "Done",
      runId,
      inspectorOpen: true,
      labels: {
        runStatus: "Run",
        branch: "Branch",
        changes: "Changes",
        changesUnavailable: "Unavailable",
        changedFiles: "files",
        openInspector: "Open",
        closeInspector: "Close",
        task: "Task",
      },
      agentHistory: {
        href: "/history",
        label: "Work",
        discussion: {
          slug: "acme",
          agentId: "executor",
          taskId: "task",
          kind: "completed_attempt",
        },
      },
    }),
    createElement(RunInspector, {
      runId,
      facts: [],
      changeSummary: null,
      actions: [],
      labels: {
        overview: "Overview",
        changes: "Changes",
        flow: "Flow",
        actions: "Actions",
        noChanges: "No changes",
        unavailable: "Unavailable",
        viewDiff: "Diff",
        viewSource: "Source",
        binary: "Binary",
        disabled: "Disabled",
        stale: "Stale",
      },
    }),
  );
}

it("preserves inspector selection on return to the same Run only, focusing the discussion opener", async () => {
  act(() => root.render(runView("completed")));
  const selected = () =>
    container.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
  act(() =>
    container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1].click(),
  );
  expect(selected()).toBe("Changes");
  await leave();
  act(() => root.render(runView("completed")));
  expect(selected()).toBe("Changes");
  expect(document.activeElement).toBe(
    container.querySelector(
      '[data-testid="conversation-entry-completed_attempt"]',
    ),
  );
  act(() => root.render(runView("another")));
  expect(selected()).toBe("Overview");
});

it("identifies an unstarted assignment and requires a deliberate choice among authorized participants", async () => {
  const task = {
    slug: "acme",
    taskId: "task",
    assignedAgent: { agentId: "owner", name: "Owner", linkId: "link" },
    discussableAgentIds: ["owner", "executor", "helper"],
    participants: [],
    runs: [],
  };
  act(() => root.render(createElement(TaskDiscussionChoices, task)));
  expect(container.textContent).toContain("unstarted");
  act(() =>
    root.render(
      createElement(TaskDiscussionChoices, {
        ...task,
        runs: [
          row("older"),
          row("second"),
          row("denied", { sourceAgentId: "hidden", agentName: "Hidden" }),
        ],
        participants: ["helper", "hidden"],
      }),
    ),
  );
  expect(container.textContent).not.toContain("unstarted");
  expect(container.textContent).not.toContain("Hidden");
  const details = container.querySelector("details")!;
  const opener = details.querySelector("summary")!;
  expect(details.open).toBe(false);
  act(() => opener.click());
  const choices = details.querySelectorAll<HTMLButtonElement>("button");
  expect(choices.length).toBe(3);
  const helper = Array.from(choices).find((button) =>
    button.textContent?.includes("helper"),
  )!;
  await act(async () => helper.click());
  await act(async () => document.getElementById("send")!.click());
  expect(push).toHaveBeenCalledWith(
    "/projects/acme/agents/helper/conversations/private",
  );
});

it("closes the task actions on Escape and returns focus to the summary", () => {
  act(() =>
    root.render(
      createElement(
        TaskActionDisclosure,
        {
          label: "More",
          testId: "task-more-actions",
        },
        createElement("button", null, "Edit"),
      ),
    ),
  );
  const details = container.querySelector("details")!;
  const summary = details.querySelector("summary")!;
  act(() => summary.click());
  const button = details.querySelector("button")!;
  button.focus();
  act(() => {
    button.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  expect(details.open).toBe(false);
  expect(document.activeElement).toBe(summary);
});

it("anchors a retained report to its executor and never substitutes a new owner or unrelated attempt", async () => {
  const reportView = (id: string) =>
    createElement(TaskNonCodeReportReviewCard, {
      slug: "acme",
      taskId: "task",
      taskNumber: 42,
      canAct: true,
      expectedRevision: 3,
      assignedAgent: {
        agentId: "new-owner",
        name: "New owner",
        linkId: "current",
      },
      discussableAgentIds: ["executor", "new-owner"],
      reportRun: row(id),
      report: {
        runId: "source",
        obligation: "non_code_report",
        outcome: "partial",
        summary: "Retained",
        workSummary: null,
        limitations: [],
        revision: 1,
        validity: "valid",
        resultSha256: "a".repeat(64),
        targetRevision: 2,
        artifactVersion: null,
        canAcceptNonCode: false,
        evidenceAuthorized: true,
      },
      labels: {
        title: "Result",
        resolvingRun: "Resolver",
        resolvingUnknown: "Unknown",
        openChanges: "Changes",
        openRun: "Open",
        reportTitle: "Report",
        reportAcceptedBadge: "Accepted",
        reportPendingAcceptance: "Pending",
        reportEvidenceRestricted: "Restricted",
        reportOutcomeIncomplete: "Incomplete",
        reportRevision: "Revision",
        evidenceArtifactsLabel: "Artifacts",
        verificationChecksLabel: "Checks",
        verificationStatus: {
          passed: "Passed",
          failed: "Failed",
          skipped: "Skipped",
          not_run: "Not run",
        },
        verificationSources: { observed: "Observed", reported: "Reported" },
        acceptResult: "Accept",
        acceptingResult: "Accepting",
        acceptFailed: "Failed",
        recordedExecutor: "Executor",
        currentAssignee: "Current",
      },
    });
  act(() => root.render(reportView("other")));
  expect(container.querySelector("button")).toBeNull();
  act(() => root.render(reportView("source")));
  expect(container.textContent).toContain("Executor · Recorded");
  expect(container.textContent).toContain("Current · New owner");
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>(
        '[data-testid="conversation-entry-settled_run"]',
      )!
      .click(),
  );
  await act(async () => document.getElementById("send")!.click());
  expect(push).toHaveBeenCalledWith(
    "/projects/acme/agents/executor/conversations/private",
  );
});
