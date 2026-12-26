// @vitest-environment jsdom

import type { ScheduleDTO } from "@/lib/run-schedules/queries";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations:
    (ns?: string) => (key: string, values?: Record<string, unknown>) => {
      const prefix = ns ? `${ns}.` : "";

      if (!values) return `${prefix}${key}`;

      return `${prefix}${key}:${JSON.stringify(values)}`;
    },
}));

import {
  AutomationScheduleModal,
  buildSchedulePatch,
  evaluateOneTimeLaunchOptions,
  type OneTimeLaunchEditSeed,
  type ScheduleDraft,
} from "@/components/schedules/automation-schedule-modal";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function render(
  element: React.ReactElement,
  request: typeof fetch = async () => Response.json({ runners: [] }),
): void {
  const host = document.createElement("div");

  vi.stubGlobal("fetch", request);
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(element));
}

function getInput(testId: string): HTMLInputElement {
  const el = document.querySelector<HTMLInputElement>(
    `[data-testid="${testId}"] input, input[data-testid="${testId}"]`,
  );

  expect(el, `Expected input for data-testid="${testId}"`).not.toBeNull();

  return el!;
}

function fillInput(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;

  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function openSelectByLabel(label: string): Promise<void> {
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

  expect(trigger, `Expected select trigger "${label}"`).toBeDefined();
  await act(async () => trigger!.click());
}

async function chooseOption(text: string): Promise<void> {
  const option = [
    ...document.querySelectorAll<HTMLElement>('[role="option"]'),
  ].find((el) => el.textContent?.includes(text));

  expect(option, `Expected option "${text}"`).toBeDefined();
  await act(async () => option!.click());
}

function makeSchedule(over: Partial<ScheduleDTO> = {}): ScheduleDTO {
  return {
    id: "sched-1",
    name: "Nightly bugfix sweep",
    taskId: "task-1",
    taskTitle: "Fix flaky tests",
    cronExpr: "0 3 * * *",
    timezone: "Europe/Berlin",
    overlapPolicy: "skip",
    runnerId: null,
    enabled: true,
    nextFireAt: "2026-06-11T01:00:00.000Z",
    queueOnePending: false,
    queuedFireAt: null,
    lastFiredAt: null,
    lastFireOutcome: null,
    lastFireError: null,
    lastRunId: null,
    lastRunStatus: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...over,
  };
}

function makeOneTimeSeed(
  over: Partial<OneTimeLaunchEditSeed> = {},
): OneTimeLaunchEditSeed {
  return {
    id: "launch-1",
    revision: 3,
    etag: '"3"',
    taskId: "task-1",
    taskLabel: "Fix flaky tests",
    scheduledLocalTime: "2027-07-15T10:30",
    timezone: "Europe/Berlin",
    disambiguation: null,
    launchRequest: { flowId: "flow-1" },
    ...over,
  };
}

function readyLaunchOptions(over: Record<string, unknown> = {}) {
  return {
    launchability: { launchable: true, reason: "ok", blockers: [] },
    flowPublicationRequired: false,
    selectedFlowId: "flow-1",
    selectedRunnerId: "runner-default",
    flows: [
      {
        id: "flow-1",
        refId: "default",
        name: "Default Flow",
        version: "1.0.0",
        enabled: true,
        isTaskDefault: true,
      },
    ],
    runners: [
      { id: "runner-default", model: "claude-sonnet", enabled: true },
      { id: "runner-fast", model: "gemini-flash", enabled: true },
    ],
    ...over,
  };
}

describe("buildSchedulePatch", () => {
  it("emits name: null when a custom name is cleared to blank", () => {
    const base = makeSchedule();
    const draft: ScheduleDraft = {
      name: "   ",
      cronExpr: base.cronExpr,
      timezone: base.timezone,
      overlapPolicy: base.overlapPolicy,
      runnerId: base.runnerId,
      enabled: base.enabled,
    };

    expect(buildSchedulePatch(base, draft)).toEqual({ name: null });
  });

  it("includes only changed fields and omits unchanged name", () => {
    const base = makeSchedule();
    const draft: ScheduleDraft = {
      name: base.name,
      cronExpr: "0 9 * * 1-5",
      timezone: base.timezone,
      overlapPolicy: "queue_one",
      runnerId: base.runnerId,
      enabled: base.enabled,
    };

    expect(buildSchedulePatch(base, draft)).toEqual({
      cronExpr: "0 9 * * 1-5",
      overlapPolicy: "queue_one",
    });
  });
});

describe("AutomationScheduleModal", () => {
  it("supports One-time | Recurring mode switch and disables One-time when canLaunchRun=false", async () => {
    render(
      createElement(AutomationScheduleModal, {
        slug: "proj",
        tasks: [{ id: "task-1", title: "Fix flaky tests", status: "Backlog" }],
        initialMode: "one_time",
        canLaunchRun: false,
        onClose: () => {},
        onSaved: () => {},
      }),
    );

    const oneTimeBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="automation-mode-one-time"]',
    )!;
    const recurringBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="automation-mode-recurring"]',
    )!;

    expect(oneTimeBtn.disabled).toBe(true);
    expect(recurringBtn.getAttribute("aria-checked")).toBe("true");
    expect(
      document.querySelector('[data-testid="one-time-disabled-reason"]')
        ?.textContent,
    ).toContain("scheduleBuilder.modal.oneTimeDisabledReason");
    expect(
      document.querySelector('[data-testid="cron-builder-full"]'),
    ).not.toBeNull();
  });

  it("creates a recurring schedule with blank optional Name and Advanced collapsed by default", async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    const request = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).includes("/api/runs/launch-options")) {
        return Response.json(readyLaunchOptions());
      }

      return Response.json(
        { schedule: makeSchedule() },
        { status: init?.method === "POST" ? 201 : 200 },
      );
    });

    await act(async () =>
      render(
        createElement(AutomationScheduleModal, {
          slug: "proj",
          tasks: [
            { id: "task-1", title: "Fix flaky tests", status: "Backlog" },
            { id: "task-2", title: "Done task", status: "Done" },
          ],
          initialMode: "recurring",
          canLaunchRun: true,
          onClose,
          onSaved,
        }),
        request,
      ),
    );

    const advToggle = document.querySelector<HTMLButtonElement>(
      '[data-testid="automation-advanced-toggle"]',
    )!;

    expect(advToggle.getAttribute("aria-expanded")).toBe("false");

    await openSelectByLabel("scheduleBuilder.modal.taskLabel");
    expect(document.body.textContent).not.toContain("Done task");
    await chooseOption("Fix flaky tests");

    const submitBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="automation-submit"]',
    )!;

    await act(async () => submitBtn.click());

    const postCall = request.mock.calls.find(
      ([url, init]) =>
        String(url) === "/api/projects/proj/schedules" &&
        init?.method === "POST",
    );

    expect(postCall).toBeDefined();
    const body = JSON.parse(String(postCall![1]?.body)) as Record<
      string,
      unknown
    >;

    expect(body.taskId).toBe("task-1");
    expect(body.cronExpr).toBe("0 9 * * 1-5");
    expect("name" in body).toBe(false);
    expect(onSaved).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("locks mode on recurring edit, auto-expands Advanced for non-defaults, clears name as null, and deletes via ConfirmDeleteDialog", async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    const request = vi.fn<typeof fetch>(async (url, _init) => {
      if (String(url).includes("/api/runs/launch-options")) {
        return Response.json(readyLaunchOptions());
      }

      return Response.json({ ok: true });
    });

    await act(async () =>
      render(
        createElement(AutomationScheduleModal, {
          slug: "proj",
          tasks: [],
          editingRecurring: makeSchedule({
            overlapPolicy: "queue_one",
            runnerId: "runner-fast",
          }),
          onClose,
          onSaved,
        }),
        request,
      ),
    );

    // Mode switch is hidden in edit mode
    expect(
      document.querySelector('[data-testid="automation-mode-one-time"]'),
    ).toBeNull();
    // Advanced is auto-expanded because overlapPolicy !== "skip" / runnerId !== null
    expect(
      document
        .querySelector('[data-testid="automation-advanced-toggle"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");

    // Clear name -> should send { name: null }
    fillInput(getInput("automation-name-input"), "");

    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-testid="automation-submit"]')!
        .click(),
    );

    const patchCall = request.mock.calls.find(
      ([, init]) => init?.method === "PATCH",
    );

    expect(patchCall).toBeDefined();
    expect(patchCall![0]).toBe("/api/projects/proj/schedules/sched-1");
    expect(JSON.parse(String(patchCall![1]?.body))).toEqual({ name: null });
    expect(onSaved).toHaveBeenCalledOnce();

    // Open Delete confirmation dialog and confirm DELETE
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="automation-delete-trigger"]',
        )!
        .click(),
    );
    const deleteDialog = document.querySelector<HTMLElement>(
      '[data-testid="run-schedule-delete-confirm"]',
    );

    expect(deleteDialog).not.toBeNull();
    const deleteConfirmBtn = Array.from(
      deleteDialog!.querySelectorAll<HTMLButtonElement>("button"),
    ).find((b) => b.textContent?.includes("modal.deleteConfirmYes"));

    expect(deleteConfirmBtn).toBeDefined();
    await act(async () => deleteConfirmBtn!.click());

    const deleteCall = request.mock.calls.find(
      ([, init]) => init?.method === "DELETE",
    );

    expect(deleteCall).toBeDefined();
    expect(deleteCall![0]).toBe("/api/projects/proj/schedules/sched-1");
  });

  it("does not leak a runnerId chosen in Recurring mode when switching to One-time mode", async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const request = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).includes("/api/runs/launch-options")) {
        return Response.json(readyLaunchOptions());
      }
      if (init?.method === "POST") {
        postedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);

        return Response.json({ intent: { id: "launch-clean" } }, { status: 201 });
      }

      return Response.json({});
    });

    await act(async () =>
      render(
        createElement(AutomationScheduleModal, {
          slug: "proj",
          tasks: [
            { id: "task-1", title: "Fix flaky tests", status: "Backlog" },
          ],
          initialMode: "recurring",
          canLaunchRun: true,
          onClose: () => {},
          onSaved: () => {},
        }),
        request,
      ),
    );

    await openSelectByLabel("scheduleBuilder.modal.taskLabel");
    await chooseOption("Fix flaky tests");
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="automation-advanced-toggle"]',
        )!
        .click(),
    );
    await openSelectByLabel("scheduleBuilder.modal.runnerLabel");
    await chooseOption("runner-fast");

    // Switch to One-time mode and submit
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="automation-mode-one-time"]',
        )!
        .click(),
    );
    fillInput(getInput("one-time-date-input"), "2027-07-15");
    fillInput(getInput("one-time-time-input"), "14:00");
    await vi.waitFor(() => {
      expect(
        document.querySelector<HTMLButtonElement>(
          '[data-testid="automation-submit"]',
        )!.disabled,
      ).toBe(false);
    });
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-testid="automation-submit"]')!
        .click(),
    );

    expect(postedBodies).toHaveLength(1);
    const launchReq = (postedBodies[0]!.launchRequest ?? {}) as Record<
      string,
      unknown
    >;

    expect(launchReq.runnerId).toBeUndefined();
  });

  it("blocks one-time create when task launch options report flowPublicationRequired or unconfigured", async () => {
    const request = vi.fn<typeof fetch>(async () =>
      Response.json(
        readyLaunchOptions({
          flowPublicationRequired: true,
        }),
      ),
    );

    await act(async () =>
      render(
        createElement(AutomationScheduleModal, {
          slug: "proj",
          tasks: [
            { id: "task-1", title: "Fix flaky tests", status: "Backlog" },
          ],
          initialMode: "one_time",
          canLaunchRun: true,
          onClose: () => {},
          onSaved: () => {},
        }),
        request,
      ),
    );

    await openSelectByLabel("scheduleBuilder.modal.taskLabel");
    await chooseOption("Fix flaky tests");
    await act(async () => {});

    expect(
      document.querySelector('[data-testid="one-time-launch-blocked"]')
        ?.textContent,
    ).toContain("scheduleBuilder.modal.flowPublicationRequired");
    expect(
      document.querySelector<HTMLButtonElement>(
        '[data-testid="automation-submit"]',
      )!.disabled,
    ).toBe(true);
  });

  it("creates one-time launch with stable Idempotency-Key across retries and rotates on edit, omitting disambiguation when unambiguous", async () => {
    let postCount = 0;
    const seenKeys: string[] = [];
    const seenBodies: Array<Record<string, unknown>> = [];
    const onSaved = vi.fn();
    const request = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).includes("/api/runs/launch-options")) {
        return Response.json(readyLaunchOptions());
      }
      if (init?.method === "POST") {
        postCount += 1;
        const headers = init.headers as Record<string, string>;

        seenKeys.push(headers["Idempotency-Key"] ?? "");
        seenBodies.push(
          JSON.parse(String(init.body)) as Record<string, unknown>,
        );
        if (postCount === 2) throw new TypeError("response lost");
        if (postCount <= 3) {
          return Response.json(
            { error: { code: "INTERNAL", message: "transient" } },
            { status: 500 },
          );
        }

        return Response.json({ intent: { id: "launch-new" } }, { status: 201 });
      }

      return Response.json({});
    });

    await act(async () =>
      render(
        createElement(AutomationScheduleModal, {
          slug: "proj",
          tasks: [
            { id: "task-1", title: "Fix flaky tests", status: "Backlog" },
          ],
          initialMode: "one_time",
          canLaunchRun: true,
          onClose: () => {},
          onSaved,
        }),
        request,
      ),
    );

    await openSelectByLabel("scheduleBuilder.modal.taskLabel");
    await chooseOption("Fix flaky tests");
    await vi.waitFor(() => {
      expect(
        document.querySelector<HTMLButtonElement>(
          '[data-testid="automation-submit"]',
        )!.disabled,
      ).toBe(false);
    });

    // Set an unambiguous date/time
    fillInput(getInput("one-time-date-input"), "2027-07-15");
    fillInput(getInput("one-time-time-input"), "14:00");

    const submitBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="automation-submit"]',
    )!;

    // The first failure (500) allows a retry with the same draft.
    await act(async () => submitBtn.click());
    expect(postCount).toBe(1);
    expect("disambiguation" in seenBodies[0]!).toBe(false);

    // The retry's response is lost, so its outcome remains unknown.
    await act(async () => submitBtn.click());
    expect(postCount).toBe(2);
    expect(seenKeys[1]).toBe(seenKeys[0]);
    expect(seenKeys[0]!.length).toBeGreaterThan(3);

    // A different scheduled time is a distinct request.
    fillInput(getInput("one-time-time-input"), "15:30");
    await act(async () => submitBtn.click());
    expect(postCount).toBe(3);
    expect(seenBodies[2]!.scheduledLocalTime).not.toBe(
      seenBodies[0]!.scheduledLocalTime,
    );
    expect(seenKeys[2]).not.toBe(seenKeys[0]);
    expect(onSaved).not.toHaveBeenCalled();

    // Returning to the original request must replay its key, even after an edit.
    fillInput(getInput("one-time-time-input"), "14:00");
    await act(async () => submitBtn.click());
    expect(seenBodies[3]).toEqual(seenBodies[0]);
    expect(seenKeys[3]).toBe(seenKeys[0]);
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("edits one-time launch with quoted If-Match and refreshes state on 409 CONFLICT", async () => {
    const onSaved = vi.fn();
    const request = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === "PATCH") {
        return Response.json(
          { error: { code: "CONFLICT", message: "stale revision" } },
          { status: 409 },
        );
      }
      if (String(url).includes("/scheduled-launches/launch-1")) {
        return Response.json(
          {
            intent: {
              id: "launch-1",
              revision: 4,
              scheduledLocalTime: "2027-07-16T11:00",
              timezone: "Europe/Berlin",
              disambiguation: null,
              launchRequest: { flowId: "flow-1" },
            },
          },
          { headers: { ETag: '"4"' } },
        );
      }

      return Response.json({});
    });

    await act(async () =>
      render(
        createElement(AutomationScheduleModal, {
          slug: "proj",
          tasks: [],
          editingOneTime: makeOneTimeSeed(),
          onClose: () => {},
          onSaved,
        }),
        request,
      ),
    );

    fillInput(getInput("one-time-time-input"), "12:15");
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-testid="automation-submit"]')!
        .click(),
    );

    const patchCall = request.mock.calls.find(
      ([, init]) => init?.method === "PATCH",
    );

    expect(patchCall).toBeDefined();
    expect(patchCall![0]).toBe(
      "/api/projects/proj/scheduled-launches/launch-1",
    );
    expect((patchCall![1]?.headers as Record<string, string>)["If-Match"]).toBe(
      '"3"',
    );

    // Stale conflict surfaced and refreshed to latest server time (11:00)
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "scheduleBuilder.modal.staleConflict",
    );
    expect(getInput("one-time-time-input").value).toBe("11:00");
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("surfaces real launchability reasons & retryable launch-options fetch failure", async () => {
    // 1. Fetch failure shows dedicated retryable alert instead of false 'unconfigured'
    let attempts = 0;
    const request = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("/api/runs/launch-options")) {
        attempts += 1;
        if (attempts === 1) {
          return new Response("upstream error", { status: 500 });
        }

        return Response.json({
          selectedFlowId: "flow-1",
          flows: [{ id: "flow-1", name: "Dev" }],
          runners: [{ id: "r1", model: "claude", enabled: true }],
          launchability: { launchable: false, reason: "busy" },
        });
      }

      return Response.json({});
    });

    await act(async () =>
      render(
        createElement(AutomationScheduleModal, {
          slug: "proj",
          initialMode: "one_time",
          tasks: [{ id: "task-1", title: "Task 1", status: "Backlog" }],
          onClose: () => {},
          onSaved: () => {},
        }),
        request,
      ),
    );

    await openSelectByLabel("scheduleBuilder.modal.taskLabel");
    await chooseOption("Task 1");

    // Attempt 1 failed (500) -> shows fetchFailed + Retry button
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-testid="one-time-launch-blocked"]')
          ?.textContent,
      ).toContain("scheduleBuilder.modal.launchOptionsFetchFailed");
    });
    const retryBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="one-time-launch-retry"]',
    );

    expect(retryBtn).not.toBeNull();

    // Attempt 2 returns server launchability reason "busy" -> localized busy reason
    await act(async () => retryBtn!.click());
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-testid="one-time-launch-blocked"]')
          ?.textContent,
      ).toContain("scheduleBuilder.modal.launchReasons.busy");
    });

    expect(
      evaluateOneTimeLaunchOptions(null, { fetchFailed: true }),
    ).toEqual({ ready: false, kind: "fetchFailed" });
  });

  it("shows DST selector and submits disambiguation: 'later' for ambiguous fall-back times", async () => {
    const postBodies: Record<string, unknown>[] = [];
    const request = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).includes("/api/runs/launch-options")) {
        return Response.json({
          selectedFlowId: "flow-1",
          flows: [{ id: "flow-1", name: "Dev" }],
          runners: [{ id: "r1", model: "claude", enabled: true }],
          launchability: { launchable: true, reason: null },
        });
      }
      if (init?.method === "POST") {
        postBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);

        return Response.json({ intent: { id: "new-dst" } }, { status: 201 });
      }

      return Response.json({});
    });

    await act(async () =>
      render(
        createElement(AutomationScheduleModal, {
          slug: "proj",
          initialMode: "one_time",
          tasks: [{ id: "task-1", title: "Task 1", status: "Backlog" }],
          onClose: () => {},
          onSaved: () => {},
        }),
        request,
      ),
    );
    await openSelectByLabel("scheduleBuilder.modal.taskLabel");
    await chooseOption("Task 1");
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-testid="one-time-launch-blocked"]'),
      ).toBeNull();
    });

    // Select Europe/Berlin and ambiguous fall-back time 2027-10-31T02:30
    const tzInput = document.querySelector<HTMLInputElement>(
      '[data-testid="timezone-combobox"] input[role="combobox"]',
    )!;

    act(() => {
      tzInput.focus();
      fillInput(tzInput, "Europe/Berlin");
    });
    const berlinOpt = [...document.querySelectorAll('[role="option"]')].find(
      (el) => el.textContent?.includes("Europe/Berlin"),
    ) as HTMLElement;

    act(() => berlinOpt.click());

    fillInput(getInput("one-time-date-input"), "2027-10-31");
    fillInput(getInput("one-time-time-input"), "02:30");

    expect(
      document.querySelector('[data-testid="one-time-dst-selector"]'),
    ).not.toBeNull();
    const laterRadio = document.querySelector<HTMLInputElement>(
      'input[type="radio"][value="later"]',
    )!;

    act(() => laterRadio.click());

    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-testid="automation-submit"]')!
        .click(),
    );

    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]!.scheduledLocalTime).toBe("2027-10-31T02:30");
    expect(postBodies[0]!.timezone).toBe("Europe/Berlin");
    expect(postBodies[0]!.disambiguation).toBe("later");
  });

  it("localizes terminal state, disables submit, and calls onSaved on close after 409 CONFLICT refresh", async () => {
    const onSaved = vi.fn();
    const onClose = vi.fn();
    const terminalRequest = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === "PATCH") {
        return Response.json({ error: { code: "CONFLICT" } }, { status: 409 });
      }
      if (String(url).includes("/scheduled-launches/launch-1")) {
        return Response.json({
          intent: {
            id: "launch-1",
            state: "Cancelled",
            revision: 4,
            scheduledLocalTime: "2027-07-16T11:00",
            timezone: "Europe/Berlin",
            disambiguation: null,
            launchRequest: { flowId: "flow-1" },
          },
        });
      }

      return Response.json({});
    });

    await act(async () =>
      render(
        createElement(AutomationScheduleModal, {
          slug: "proj",
          tasks: [],
          editingOneTime: makeOneTimeSeed(),
          onClose,
          onSaved,
        }),
        terminalRequest,
      ),
    );
    fillInput(getInput("one-time-time-input"), "12:15");
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-testid="automation-submit"]')!
        .click(),
    );
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "scheduleBuilder.modal.staleConflictTerminal",
    );
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "scheduleBuilder.modal.oneTimeStates.Cancelled",
    );
    expect(
      document.querySelector<HTMLButtonElement>(
        '[data-testid="automation-submit"]',
      )?.disabled,
    ).toBe(true);

    // Closing modal after terminal refresh notifies parent to refresh stale row
    const cancelBtn = [
      ...document.querySelectorAll<HTMLButtonElement>("button"),
    ].find((b) => b.textContent?.includes("projectSchedules.modal.cancel"));

    await act(async () => cancelBtn?.click());
    expect(onSaved).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("treats Dispatching on 409 as in-flight (not terminal), blocks past times, and succeeds on 200 PATCH", async () => {
    const onSaved = vi.fn();
    const onClose = vi.fn();
    let patchCount = 0;
    const request = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === "PATCH") {
        patchCount += 1;
        if (patchCount === 1) {
          return Response.json({ error: { code: "CONFLICT" } }, { status: 409 });
        }

        return Response.json({ intent: { id: "launch-1", revision: 5 } });
      }
      if (String(url).includes("/scheduled-launches/launch-1")) {
        return Response.json(
          {
            intent: {
              id: "launch-1",
              state: "Dispatching",
              revision: 4,
              scheduledLocalTime: "2027-07-16T11:00",
              timezone: "Europe/Berlin",
              disambiguation: null,
              launchRequest: { flowId: "flow-1" },
            },
          },
          { headers: { ETag: '"4"' } },
        );
      }

      return Response.json({});
    });

    await act(async () =>
      render(
        createElement(AutomationScheduleModal, {
          slug: "proj",
          tasks: [],
          editingOneTime: makeOneTimeSeed(),
          onClose,
          onSaved,
        }),
        request,
      ),
    );

    // Past date disables submit immediately
    fillInput(getInput("one-time-date-input"), "2020-01-01");
    expect(
      document.querySelector<HTMLButtonElement>(
        '[data-testid="automation-submit"]',
      )?.disabled,
    ).toBe(true);

    // Restore future date and submit -> 409 Dispatching shows staleConflictInFlight without locking permanently
    fillInput(getInput("one-time-date-input"), "2027-07-16");
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-testid="automation-submit"]')!
        .click(),
    );
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "scheduleBuilder.modal.staleConflictInFlight",
    );
    expect(
      document.querySelector<HTMLButtonElement>(
        '[data-testid="automation-submit"]',
      )?.disabled,
    ).toBe(false);

    // Second submit succeeds (200) with refreshed If-Match '"4"' -> calls onSaved and onClose
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-testid="automation-submit"]')!
        .click(),
    );
    const patchCalls = request.mock.calls.filter(
      ([, init]) => init?.method === "PATCH",
    );

    expect(patchCalls).toHaveLength(2);
    expect(
      (patchCalls[1]?.[1]?.headers as Record<string, string>)["If-Match"],
    ).toBe('"4"');
    expect(onSaved).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("blocks recurring submit while a NumericDraftField is out of range and closes no-op recurring edit without PATCH", async () => {
    const onSaved = vi.fn();
    const onClose = vi.fn();
    const request = vi.fn<typeof fetch>(async () =>
      Response.json({ runners: [] }),
    );

    await act(async () =>
      render(
        createElement(AutomationScheduleModal, {
          slug: "proj",
          tasks: [],
          editingRecurring: makeSchedule({ cronExpr: "*/15 * * * *" }),
          onClose,
          onSaved,
        }),
        request,
      ),
    );

    const submitBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="automation-submit"]',
    )!;

    expect(submitBtn.disabled).toBe(false);

    // Enter invalid interval (99 > 59) -> submit becomes disabled while rangeError is visible
    const everyInput = getInput("cron-interval-every");

    fillInput(everyInput, "99");
    expect(submitBtn.disabled).toBe(true);

    // Restore original value (15) -> submit enabled; saving unchanged draft closes cleanly without PATCH
    fillInput(everyInput, "15");
    expect(submitBtn.disabled).toBe(false);

    await act(async () => submitBtn.click());
    expect(
      request.mock.calls.some(([, init]) => init?.method === "PATCH"),
    ).toBe(false);
    expect(onClose).toHaveBeenCalledOnce();
    expect(onSaved).not.toHaveBeenCalled();
  });
});
