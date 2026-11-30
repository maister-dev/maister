// @vitest-environment jsdom

import type { ScheduleDTO } from "@/lib/run-schedules/queries";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

import {
  buildSchedulePatch,
  ScheduleEditModal,
  type ScheduleDraft,
} from "@/components/schedules/schedule-edit-modal";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;

afterEach(() => {
  if (root) act(() => root.unmount());
  document.body.replaceChildren();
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
  act(() => root.render(element));
}

function action(scope: ParentNode, label: string): HTMLButtonElement {
  const button = [...scope.querySelectorAll("button")].find(
    (element) => element.textContent === label,
  );

  expect(button).toBeDefined();

  return button!;
}

function fill(input: HTMLInputElement, value: string): void {
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;

  act(() => {
    setValue.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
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

function schedule(over: Partial<ScheduleDTO> = {}): ScheduleDTO {
  return {
    id: "sched-1",
    name: "Nightly bugfix sweep",
    taskId: "task-1",
    taskTitle: "Fix flaky tests",
    cronExpr: "0 3 * * *",
    timezone: "Europe/Berlin",
    overlapPolicy: "skip",
    runnerId: "runner-a",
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

function draft(over: Partial<ScheduleDraft> = {}): ScheduleDraft {
  return {
    name: "Nightly bugfix sweep",
    cronExpr: "0 3 * * *",
    timezone: "Europe/Berlin",
    overlapPolicy: "skip",
    runnerId: "runner-a",
    enabled: true,
    ...over,
  };
}

describe("ScheduleEditModal", () => {
  it("renders create mode with task options and field labels", async () => {
    render(
      createElement(ScheduleEditModal, {
        schedule: null,
        slug: "proj",
        tasks: [
          { id: "task-1", title: "Fix flaky tests", status: "Backlog" },
          { id: "task-2", title: "Bump deps", status: "InFlight" },
        ],
        onClose: () => {},
        onSaved: () => {},
      }),
    );

    await openOptions("modal.taskLabel");
    const markup = document.body.innerHTML;

    expect(markup).toContain("modal.createTitle");
    expect(markup).toContain("modal.nameLabel");
    expect(markup).toContain("modal.cronLabel");
    expect(markup).toContain("modal.timezoneLabel");
    expect(markup).toContain("modal.overlapLabel");
    expect(markup).toContain("modal.runnerLabel");
    expect(markup).toContain("modal.enabledLabel");
    expect(markup).toContain("Fix flaky tests (Backlog)");
    expect(markup).toContain("Bump deps (InFlight)");
    expect(markup).toContain("modal.overlapHint.skip");
    expect(markup).not.toContain("modal.delete");
  });

  it("renders schedule cadence presets around the cron expression", async () => {
    render(
      createElement(ScheduleEditModal, {
        schedule: null,
        slug: "proj",
        tasks: [{ id: "task-1", title: "Fix flaky tests", status: "Backlog" }],
        onClose: () => {},
        onSaved: () => {},
      }),
    );

    await openOptions("modal.presetLabel");
    const markup = document.body.innerHTML;

    expect(markup).toContain("modal.presetLabel");
    expect(markup).toContain("modal.presets.weekdayMorning");
    expect(markup).toContain("modal.presets.dailyMorning");
    expect(markup).toContain("modal.presets.hourly");
    expect(markup).toContain("modal.presets.custom");
    expect(markup).toContain("modal.cronPreview");
  });

  it("hides terminal (Done/Abandoned) tasks from the create picker", async () => {
    render(
      createElement(ScheduleEditModal, {
        schedule: null,
        slug: "proj",
        tasks: [
          { id: "task-1", title: "Fix flaky tests", status: "Backlog" },
          { id: "task-2", title: "Shipped feature", status: "Done" },
          { id: "task-3", title: "Dropped idea", status: "Abandoned" },
        ],
        onClose: () => {},
        onSaved: () => {},
      }),
    );

    await openOptions("modal.taskLabel");
    const markup = document.body.innerHTML;

    expect(markup).toContain("Fix flaky tests (Backlog)");
    expect(markup).not.toContain("Shipped feature");
    expect(markup).not.toContain("Dropped idea");
  });

  it("renders edit mode with the fixed task and delete affordance", async () => {
    render(
      createElement(ScheduleEditModal, {
        schedule: schedule(),
        slug: "proj",
        tasks: [],
        onClose: () => {},
        onSaved: () => {},
      }),
    );

    await act(async () => {});
    const markup = document.body.innerHTML;

    expect(markup).toContain("modal.editTitle");
    expect(markup).toContain("Fix flaky tests");
    expect(markup).toContain("modal.delete");
  });
});

describe("buildSchedulePatch", () => {
  it("includes only dirty fields", () => {
    const patch = buildSchedulePatch(
      schedule(),
      draft({ cronExpr: "*/30 * * * *", enabled: false }),
    );

    expect(patch).toEqual({ cronExpr: "*/30 * * * *", enabled: false });
  });

  it("includes an explicit runnerId null when cleared", () => {
    const patch = buildSchedulePatch(schedule(), draft({ runnerId: null }));

    expect(patch).toEqual({ runnerId: null });
    expect("runnerId" in patch).toBe(true);
  });

  it("returns an empty patch when nothing changed", () => {
    expect(buildSchedulePatch(schedule(), draft())).toEqual({});
  });
});

it("blocks invalid saves and submits the edited form values", async () => {
  const onClose = vi.fn();
  const onSaved = vi.fn();
  const request = vi.fn<typeof fetch>(async (_url, init) =>
    Response.json(init?.method === "PATCH" ? { ok: true } : { runners: [] }),
  );

  await act(async () =>
    render(
      createElement(ScheduleEditModal, {
        schedule: schedule(),
        slug: "proj",
        tasks: [],
        onClose,
        onSaved,
      }),
      request,
    ),
  );
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const save = action(dialog, "modal.save");
  const input = document.querySelector<HTMLInputElement>(
    'input[value="Nightly bugfix sweep"]',
  )!;

  fill(input, "");

  await act(async () => save.click());
  expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
    "modal.nameRequired",
  );
  expect(
    request.mock.calls.filter(([, init]) => init?.method === "PATCH"),
  ).toHaveLength(0);

  fill(input, "Nightly bugfix sweep");
  await openOptions("modal.presetLabel");
  const hourly = [
    ...document.querySelectorAll<HTMLElement>('[role="option"]'),
  ].find((element) => element.textContent === "modal.presets.hourly");

  expect(hourly).toBeDefined();
  await act(async () => hourly!.click());
  await act(async () => save.click());
  expect(request).toHaveBeenLastCalledWith(
    "/api/projects/proj/schedules/sched-1",
    {
      body: JSON.stringify({ cronExpr: "0 * * * *" }),
      headers: { "content-type": "application/json" },
      method: "PATCH",
    },
  );
  expect(onSaved).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledOnce();
});

it("UT-UIB-05 keeps the Delete trigger mounted, restores focus on cancel and confirms the mutation", async () => {
  const onClose = vi.fn();
  const onSaved = vi.fn();
  const request = vi.fn<typeof fetch>(async (_url, init) =>
    Response.json(init?.method === "DELETE" ? { ok: true } : { runners: [] }),
  );

  await act(async () =>
    render(
      createElement(ScheduleEditModal, {
        schedule: schedule(),
        slug: "proj",
        tasks: [],
        onClose,
        onSaved,
      }),
      request,
    ),
  );
  const opener = action(document, "modal.delete");

  act(() => opener.focus());
  await act(async () => opener.click());
  const confirm = document.querySelector<HTMLElement>(
    '[data-testid="run-schedule-delete-confirm"]',
  )!;

  expect(confirm).not.toBeNull();
  expect(opener.isConnected).toBe(true);
  expect(request.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(
    false,
  );

  await act(async () => action(confirm, "modal.deleteConfirmNo").click());
  expect(confirm.isConnected).toBe(false);
  await act(async () =>
    vi.waitFor(() => expect(document.activeElement).toBe(opener)),
  );
  await act(async () => opener.click());
  await act(async () =>
    action(
      document.querySelector('[data-testid="run-schedule-delete-confirm"]')!,
      "modal.deleteConfirmYes",
    ).click(),
  );
  expect(request).toHaveBeenLastCalledWith(
    "/api/projects/proj/schedules/sched-1",
    { method: "DELETE" },
  );
  expect(onSaved).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledOnce();
});
