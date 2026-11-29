// @vitest-environment jsdom

import type { SchedulerJobRow } from "@/components/admin/scheduler-jobs-table";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

import {
  buildUpdateSchedulerJobMutationBody,
  SchedulerJobEditModal,
} from "@/components/admin/scheduler-job-edit-modal";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;

afterEach(() => {
  if (root) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function render(element: React.ReactElement): void {
  const host = document.createElement("div");

  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(element));
}

async function openOptions(label: string): Promise<void> {
  const trigger = [
    ...document.querySelectorAll<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    ),
  ].find(
    (node) =>
      node.getAttribute("aria-label") === label ||
      node
        .getAttribute("aria-labelledby")
        ?.split(" ")
        .some((id) => document.getElementById(id)?.textContent === label),
  );

  expect(trigger, `Expected "${label}" select trigger`).toBeDefined();
  await act(async () => trigger!.click());
}

function job(over: Partial<SchedulerJobRow> = {}): SchedulerJobRow {
  return {
    id: "system_sweep.default",
    projectId: null,
    jobKind: "system_sweep",
    target: {},
    cadenceIntervalSeconds: 60,
    nextRunAt: "2026-06-05T10:00:00.000Z",
    lastFiredAt: null,
    disabledAt: null,
    consecutiveFailures: 0,
    maxFailures: 3,
    lastStatus: null,
    lastFinishedAt: null,
    lastErrorCode: null,
    ...over,
  };
}

describe("SchedulerJobEditModal", () => {
  it("offers only admin-creatable job kinds in the create kind select", async () => {
    render(
      createElement(SchedulerJobEditModal, {
        job: null,
        onClose: () => {},
        onSaved: () => {},
      }),
    );

    await openOptions("kindLabel");
    const markup = document.body.innerHTML;

    expect(markup).toContain("kind.system_sweep");
    expect(markup).toContain("kind.command");
    expect(markup).toContain("kind.flow_run");
    expect(markup).toContain("kind.webhook_delivery");
    expect(markup).not.toContain("kind.agent_tick");
    expect(markup).not.toContain("kind.run_schedule");
    expect(markup).not.toContain("kind.domain_event_dispatch");
  });

  it("does not render a raw target JSON textarea", () => {
    render(
      createElement(SchedulerJobEditModal, {
        job: null,
        onClose: () => {},
        onSaved: () => {},
      }),
    );

    const markup = document.body.innerHTML;

    expect(markup).not.toContain("<textarea");
    expect(markup).not.toContain("targetHint.system_sweep");
  });

  it("renders typed command target fields", () => {
    render(
      createElement(SchedulerJobEditModal, {
        job: job({
          id: "ping-1",
          jobKind: "command",
          target: {
            commandKind: "http_ping",
            timeoutMs: 5000,
            url: "https://example.com/healthz",
          },
        }),
        onClose: () => {},
        onSaved: () => {},
      }),
    );

    const markup = document.body.innerHTML;

    expect(markup).toContain("target.commandKindLabel");
    expect(markup).toContain("target.urlLabel");
    expect(markup).toContain("target.timeoutMsLabel");
    expect(markup).not.toContain("<textarea");
  });

  it("renders typed flow-run target fields", () => {
    render(
      createElement(SchedulerJobEditModal, {
        job: job({
          id: "flow-run-1",
          jobKind: "flow_run",
          target: {
            baseBranch: "main",
            runnerId: "codex-default",
            targetBranch: "feature/scheduler",
            taskId: "task-1",
          },
        }),
        onClose: () => {},
        onSaved: () => {},
      }),
    );

    const markup = document.body.innerHTML;

    expect(markup).toContain("target.taskIdLabel");
    expect(markup).toContain("target.runnerIdLabel");
    expect(markup).toContain("target.baseBranchLabel");
    expect(markup).toContain("target.targetBranchLabel");
    expect(markup).not.toContain("<textarea");
  });

  it("omits target from no-target job updates", () => {
    expect(
      buildUpdateSchedulerJobMutationBody({
        cadenceIntervalSeconds: 60,
        enabled: true,
        maxFailures: 3,
      }),
    ).toEqual({
      cadenceIntervalSeconds: 60,
      enabled: true,
      maxFailures: 3,
    });
  });
});
