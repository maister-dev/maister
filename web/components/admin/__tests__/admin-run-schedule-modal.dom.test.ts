// @vitest-environment jsdom

import type { SchedulerRunScheduleOverviewViewRow } from "@/types/scheduler";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useLocale: () => "en-US",
  useTranslations: () => (key: string) => key,
}));

import { AdminRunScheduleModal } from "@/components/admin/admin-run-schedule-modal";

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

function flush(): Promise<void> {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

const sampleProjects = [
  { id: "proj-1", slug: "alpha", name: "Alpha" },
  { id: "proj-2", slug: "beta", name: "Beta" },
];

const sampleEditingRow: SchedulerRunScheduleOverviewViewRow = {
  scheduleId: "sched-1",
  scheduleName: "Nightly QA",
  projectId: "proj-1",
  projectSlug: "alpha",
  projectName: "Alpha",
  taskId: "task-1",
  taskNumber: 12,
  taskTitle: "Run smoke suite",
  taskStatus: "Done",
  cronExpr: "0 3 * * *",
  timezone: "UTC",
  overlapPolicy: "skip",
  runnerId: null,
  enabled: true,
  nextFireAt: "2026-12-08T03:00:00.000Z",
  queueOnePending: false,
  queuedFireAt: null,
  lastFiredAt: null,
  lastFireOutcome: null,
  lastFireError: null,
  lastRunId: null,
  lastRunStatus: null,
};

describe("AdminRunScheduleModal (ADR-241)", () => {
  it("suppresses empty-task notice while loading, retries after error, and avoids runner label duplication", async () => {
    let callCount = 0;
    let resolveFirst!: (res: Response) => void;

    const fetchMock = vi.fn<typeof fetch>(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }

      return Promise.resolve(
        Response.json({
          project: { id: "proj-1", slug: "alpha", name: "Alpha" },
          tasks: [
            { id: "task-1", number: 4, title: "Smoke", status: "Backlog" },
          ],
          runners: [
            { id: "codex-default", label: "codex-default (codex · gpt-5)" },
          ],
        }),
      );
    });

    vi.stubGlobal("fetch", fetchMock);

    render(
      createElement(AdminRunScheduleModal, {
        projects: sampleProjects,
        initialProjectId: "proj-1",
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

    // While loading: loading status shown, NOT "noTasksAvailable"
    expect(dialog.querySelector('[role="status"]')?.textContent).toContain(
      "loadingProjectOptions",
    );
    expect(dialog.textContent).not.toContain("modal.noTasksAvailable");

    // Simulate failure -> shows alert + retry button, still no "noTasksAvailable"
    await act(async () => {
      resolveFirst(new Response(null, { status: 500 }));
    });
    await flush();

    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
      "projectOptionsFailed",
    );
    expect(dialog.textContent).not.toContain("modal.noTasksAvailable");

    const retryBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-testid="admin-schedule-options-retry"]',
    )!;

    expect(retryBtn).not.toBeNull();

    // Retry succeeds -> tasks load and runner label is NOT double-prefixed
    await act(async () => retryBtn.click());
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(dialog.querySelector('[role="alert"]')).toBeNull();

    // Expand advanced section and open runner dropdown to verify single label
    const advancedBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-testid="automation-advanced-toggle"]',
    )!;

    await act(async () => advancedBtn.click());

    const runnerTrigger = [
      ...dialog.querySelectorAll<HTMLButtonElement>(
        'button[aria-haspopup="listbox"]',
      ),
    ].find((btn) =>
      btn
        .getAttribute("aria-labelledby")
        ?.split(" ")
        .some(
          (id) =>
            document.getElementById(id)?.textContent === "modal.runnerLabel",
        ),
    )!;

    await act(async () => runnerTrigger.click());

    const runnerOptionsText = document.body.textContent ?? "";

    expect(runnerOptionsText).toContain("codex-default (codex · gpt-5)");
    expect(runnerOptionsText).not.toContain(
      "codex-default · codex-default (codex · gpt-5)",
    );
  });

  it("shows read-only project, terminal-task warning, and submits PATCH/DELETE to /api/admin/run-schedules/{id}", async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).includes("/options")) {
        return Response.json({
          project: { id: "proj-1", slug: "alpha", name: "Alpha" },
          tasks: [],
          runners: [],
        });
      }
      if (init?.method === "PATCH") {
        return Response.json({ schedule: { id: "sched-1" } });
      }

      return Response.json({ ok: true });
    });

    vi.stubGlobal("fetch", fetchMock);

    render(
      createElement(AdminRunScheduleModal, {
        projects: sampleProjects,
        editingSchedule: sampleEditingRow,
        onClose,
        onSaved,
      }),
    );
    await flush();

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

    expect(dialog.textContent).toContain("Alpha");
    expect(dialog.textContent).toContain("#12 Run smoke suite");
    expect(dialog.textContent).toContain("terminalTaskWarning");

    // Rename schedule and submit PATCH
    const nameInput = dialog.querySelector<HTMLInputElement>(
      '[data-testid="automation-name-input"] input',
    )!;
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;

    act(() => {
      setValue.call(nameInput, "Renamed Nightly");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const submit = dialog.querySelector<HTMLButtonElement>(
      '[data-testid="automation-submit"]',
    )!;

    await act(async () => submit.click());
    await flush();

    const patchCall = fetchMock.mock.calls.find(
      ([, init]) => init?.method === "PATCH",
    );

    expect(patchCall?.[0]).toBe("/api/admin/run-schedules/sched-1");
    expect(JSON.parse(String(patchCall?.[1]?.body))).toEqual({
      name: "Renamed Nightly",
    });
    expect(onSaved).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();

    // Verify DELETE confirmation submits DELETE /api/admin/run-schedules/sched-1
    onSaved.mockReset();
    onClose.mockReset();
    act(() => root.unmount());
    document.body.replaceChildren();

    render(
      createElement(AdminRunScheduleModal, {
        projects: sampleProjects,
        editingSchedule: sampleEditingRow,
        onClose,
        onSaved,
      }),
    );
    await flush();

    const deleteTrigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="automation-delete-trigger"]',
    )!;

    expect(deleteTrigger).not.toBeNull();
    await act(async () => deleteTrigger.click());
    await flush();

    const confirmBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>("button"),
    ).find((button) => button.textContent?.includes("modal.deleteConfirmYes"))!;

    expect(confirmBtn).toBeDefined();
    await act(async () => confirmBtn.click());
    await flush();

    const deleteCall = fetchMock.mock.calls.find(
      ([, init]) => init?.method === "DELETE",
    );

    expect(deleteCall?.[0]).toBe("/api/admin/run-schedules/sched-1");
    expect(onSaved).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("shows runnerOptionsFailed copy in Edit mode when /options fails and submits POST in Create mode", async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).includes("/options")) {
        return new Response("boom", { status: 500 });
      }
      if (init?.method === "POST") {
        return Response.json(
          { schedule: { id: "created-1" } },
          { status: 201 },
        );
      }

      return Response.json({ ok: true });
    });

    vi.stubGlobal("fetch", fetchMock);

    render(
      createElement(AdminRunScheduleModal, {
        projects: sampleProjects,
        editingSchedule: sampleEditingRow,
        onClose,
        onSaved,
      }),
    );
    await flush();

    const alert = document.querySelector('[role="alert"]');

    expect(alert?.textContent).toContain("runnerOptionsFailed");
    expect(alert?.textContent).not.toContain("projectOptionsFailed");

    // Now test Create mode POST /api/admin/run-schedules with projectId
    act(() => root.unmount());
    document.body.replaceChildren();

    const createFetch = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).includes("/options")) {
        return Response.json({
          project: { id: "proj-1", slug: "alpha", name: "Alpha" },
          tasks: [
            {
              id: "task-1",
              number: 7,
              title: "Smoke check",
              status: "Backlog",
            },
          ],
          runners: [
            { id: "codex-default", label: "codex-default (codex · gpt-5)" },
          ],
        });
      }
      if (init?.method === "POST") {
        return Response.json(
          { schedule: { id: "created-1" } },
          { status: 201 },
        );
      }

      return Response.json({ ok: true });
    });

    vi.stubGlobal("fetch", createFetch);

    render(
      createElement(AdminRunScheduleModal, {
        projects: sampleProjects,
        onClose,
        onSaved,
      }),
    );
    await flush();

    // Never fetches project-scoped /api/runs/launch-options
    expect(
      createFetch.mock.calls.some(([url]) =>
        String(url).includes("/launch-options"),
      ),
    ).toBe(false);

    // Select the task from the task select and submit
    const taskTrigger = Array.from(
      document.querySelectorAll<HTMLButtonElement>("button"),
    ).find((b) => b.textContent?.includes("modal.taskPlaceholder"))!;

    await act(async () => taskTrigger.click());
    await flush();
    const taskOption = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((opt) => opt.textContent?.includes("#7 Smoke check"))!;

    await act(async () => taskOption.click());
    await flush();

    const submit = document.querySelector<HTMLButtonElement>(
      '[data-testid="automation-submit"]',
    )!;

    await act(async () => submit.click());
    await flush();

    const postCall = createFetch.mock.calls.find(
      ([, init]) => init?.method === "POST",
    );

    expect(postCall?.[0]).toBe("/api/admin/run-schedules");
    expect(JSON.parse(String(postCall?.[1]?.body))).toMatchObject({
      projectId: "proj-1",
      taskId: "task-1",
    });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("aborts in-flight /options on project switch, ignores stale responses, and clears previous project taskId", async () => {
    let resolveProj1!: (res: Response) => void;
    let proj1Signal: AbortSignal | null | undefined;
    let proj1Fetches = 0;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url);

      if (target.includes("projectId=proj-1")) {
        proj1Fetches += 1;
        if (proj1Fetches === 1) {
          return Response.json({
            project: { id: "proj-1", slug: "alpha", name: "Alpha" },
            tasks: [
              {
                id: "task-p1",
                number: 1,
                title: "Alpha task",
                status: "Backlog",
              },
            ],
            runners: [{ id: "codex-default", label: "codex-default" }],
          });
        }

        proj1Signal = init?.signal;

        return new Promise<Response>((resolve) => {
          resolveProj1 = resolve;
        });
      }

      if (target.includes("projectId=proj-2")) {
        return Response.json({
          project: { id: "proj-2", slug: "beta", name: "Beta" },
          tasks: [
            { id: "task-p2", number: 2, title: "Beta task", status: "Backlog" },
          ],
          runners: [{ id: "claude-default", label: "claude-default" }],
        });
      }

      return Response.json({ ok: true });
    });

    vi.stubGlobal("fetch", fetchMock);

    render(
      createElement(AdminRunScheduleModal, {
        projects: sampleProjects,
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );
    await flush();

    // Select proj-1 task first
    const taskTrigger = Array.from(
      document.querySelectorAll<HTMLButtonElement>("button"),
    ).find((b) => b.textContent?.includes("modal.taskPlaceholder"))!;

    await act(async () => taskTrigger.click());
    await flush();
    const p1Option = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((opt) => opt.textContent?.includes("#1 Alpha task"))!;

    await act(async () => p1Option.click());
    await flush();

    const submitBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="automation-submit"]',
    )!;

    expect(submitBtn.hasAttribute("disabled")).toBe(false);

    // Switch project to proj-2 -> previous proj-1 taskId must be cleared (submit disabled again)
    const projectSelect = document.querySelector<HTMLElement>(
      '[data-testid="admin-schedule-project-select"]',
    )!;
    const projectTrigger =
      projectSelect.querySelector<HTMLButtonElement>("button")!;

    await act(async () => projectTrigger.click());
    await flush();
    const betaOption = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((opt) => opt.textContent?.includes("Beta"))!;

    await act(async () => betaOption.click());
    await flush();

    expect(submitBtn.hasAttribute("disabled")).toBe(true);

    // Switch back to proj-1 (slow in-flight fetch) then immediately back to proj-2
    await act(async () => projectTrigger.click());
    await flush();
    const alphaOption = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((opt) => opt.textContent?.includes("Alpha"))!;

    await act(async () => alphaOption.click());
    await flush();
    expect(proj1Signal?.aborted).toBe(false);

    await act(async () => projectTrigger.click());
    await flush();
    const betaOptionAgain = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((opt) => opt.textContent?.includes("Beta"))!;

    await act(async () => betaOptionAgain.click());
    await flush();

    expect(proj1Signal?.aborted).toBe(true);

    // Even if the stale slow proj-1 promise resolves later, Beta's tasks remain active
    await act(async () => {
      resolveProj1(
        Response.json({
          project: { id: "proj-1", slug: "alpha", name: "Alpha" },
          tasks: [
            {
              id: "task-stale",
              number: 99,
              title: "Stale task",
              status: "Backlog",
            },
          ],
          runners: [],
        }),
      );
      await Promise.resolve();
    });
    await flush();

    const taskTriggerAfter = Array.from(
      document.querySelectorAll<HTMLButtonElement>("button"),
    ).find((b) => b.textContent?.includes("modal.taskPlaceholder"))!;

    await act(async () => taskTriggerAfter.click());
    await flush();
    const optionTexts = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).map((opt) => opt.textContent ?? "");

    expect(optionTexts.some((text) => text.includes("#2 Beta task"))).toBe(
      true,
    );
    expect(optionTexts.some((text) => text.includes("Stale task"))).toBe(false);
  });

  it("shows Edit-mode loadingRunners without duplicate role=status, handles projects=[] and network errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(() => new Promise<Response>(() => {})),
    );

    render(
      createElement(AdminRunScheduleModal, {
        projects: sampleProjects,
        editingSchedule: sampleEditingRow,
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );

    const statusEls = Array.from(document.querySelectorAll('[role="status"]'));
    const loadingStatuses = statusEls.filter((el) =>
      el.textContent?.includes("loadingRunners"),
    );

    expect(loadingStatuses).toHaveLength(1);
    expect(document.body.textContent).not.toContain("loadingProjectOptions");

    act(() => root.unmount());
    document.body.replaceChildren();

    render(
      createElement(AdminRunScheduleModal, {
        projects: [],
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );

    expect(document.body.textContent).toContain("noProjectsAvailable");
    expect(
      document
        .querySelector<HTMLButtonElement>('[data-testid="automation-submit"]')
        ?.hasAttribute("disabled"),
    ).toBe(true);

    act(() => root.unmount());
    document.body.replaceChildren();

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(() => Promise.reject(new TypeError("offline"))),
    );

    render(
      createElement(AdminRunScheduleModal, {
        projects: sampleProjects,
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );
    await flush();

    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "projectOptionsFailed",
    );
  });
});
