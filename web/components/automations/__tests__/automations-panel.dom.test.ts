// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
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
  AutomationsPanel,
  type AutomationPanelRow,
} from "@/components/automations/automations-panel";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const fetchMock = vi.fn<typeof fetch>();
const refreshMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: refreshMock }),
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
});

const labels = {
  all: "All",
  agent: "Agent bindings",
  attention: "Needs attention",
  cancel: "Cancel",
  cancelConfirm: "Cancel this scheduled run?",
  disambiguation: "DST choice",
  edit: "Edit",
  earlier: "Earlier offset",
  empty: "No automations",
  error: "Could not update",
  errorLabels: { PRECONDITION: "Needs attention" },
  lateByOne: "Late by __MINUTES__ min",
  lateByOther: "Late by __MINUTES__ min",
  loadMore: "Load more",
  loadingMore: "Loading",
  manageAgent: "Manage agent automation",
  later: "Later offset",
  oneTime: "One-time launches",
  outcomeLabels: { created: "Created", launched: "Launched" },
  recurring: "Recurring schedules",
  runNow: "Run now",
  save: "Save",
  saving: "Saving",
  scheduledLocalTime: "Local date and time",
  stateLabels: {
    Scheduled: "Scheduled",
    Enabled: "Enabled",
    Disabled: "Disabled",
  },
  timezone: "IANA timezone",
  title: "Automations",
  viewRun: "View Run",
};

const firstRow: AutomationPanelRow = {
  id: "intent-1",
  type: "one_time_task_launch",
  name: "Schedule APP-1",
  target: "Patch dependency",
  trigger: "2026-12-01T10:00",
  timezone: "UTC",
  nextActionAt: "2026-12-01T10:00:00.000Z",
  state: "Scheduled",
  latestOutcome: "created",
  errorCode: null,
  errorMessage: null,
  lateByMs: null,
  resultingRun: null,
  detailHref: "/api/projects/demo/automations/one_time_task_launch/intent-1",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const recurringRow: AutomationPanelRow = {
  id: "sched-1",
  type: "recurring_task_schedule",
  name: "Nightly bugfix sweep",
  target: "Fix flaky tests",
  trigger: "0 9 * * 1-5",
  timezone: "Europe/Berlin",
  overlapPolicy: "queue_one",
  queueOnePending: true,
  queuedFireAt: "2026-06-10T08:00:00.000Z",
  nextActionAt: "2026-06-11T07:00:00.000Z",
  state: "Enabled",
  latestOutcome: "launched",
  errorCode: "PRECONDITION",
  errorMessage: "CONFIG: legacy steps[] flow",
  lateByMs: null,
  resultingRun: { id: "run-9", status: "Running" },
  detailHref: "/api/projects/demo/automations/recurring_task_schedule/sched-1",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const agentCronRow: AutomationPanelRow = {
  id: "agent-cron-1",
  type: "agent_cron",
  name: "Triage Specialist",
  target: "Triage Specialist",
  trigger: "0 3 * * *",
  timezone: "UTC",
  nextActionAt: "2026-06-11T03:00:00.000Z",
  state: "Enabled",
  latestOutcome: null,
  errorCode: null,
  errorMessage: null,
  lateByMs: null,
  resultingRun: null,
  detailHref: "/api/projects/demo/automations/agent_cron/agent-cron-1",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const agentEventRow: AutomationPanelRow = {
  id: "agent-event-1",
  type: "agent_event",
  name: "Incident Watcher",
  target: "Incident Watcher",
  trigger: "run.failed, gate.failed",
  eventFilters: { actorTypes: ["agent"], causes: ["budget_breach"] },
  timezone: null,
  nextActionAt: null,
  state: "Enabled",
  latestOutcome: null,
  errorCode: null,
  errorMessage: null,
  lateByMs: null,
  resultingRun: null,
  detailHref: "/api/projects/demo/automations/agent_event/agent-event-1",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

type PanelInput = {
  canManage?: boolean;
  canLaunchRun?: boolean;
  kind?: "one_time_task_launch" | "recurring_task_schedule" | "agent";
  initialPage?: {
    nextCursor: string | null;
    rows: AutomationPanelRow[];
  } | null;
  initialNextCursor?: string | null;
  rows?: AutomationPanelRow[];
};

function mount(input: PanelInput = {}): {
  host: HTMLElement;
  rerender: (next: PanelInput) => void;
} {
  const host = document.createElement("div");

  document.body.appendChild(host);
  const root = createRoot(host);

  roots.push(root);
  function rerender(next: PanelInput): void {
    const resolvedPage =
      "initialPage" in next
        ? next.initialPage!
        : {
            nextCursor: next.initialNextCursor ?? null,
            rows: next.rows ?? [firstRow],
          };

    act(() => {
      root.render(
        createElement(AutomationsPanel, {
          canManage: next.canManage ?? true,
          canLaunchRun: next.canLaunchRun ?? true,
          initialPage: resolvedPage,
          kind: next.kind,
          labels,
          slug: "demo",
          tasks: [
            { id: "task-1", title: "Fix flaky tests", status: "Backlog" },
          ],
          unavailable: createElement(
            "div",
            { "data-testid": "automations-unavailable" },
            "Source unavailable",
          ),
        }),
      );
    });
  }
  rerender(input);

  return { host, rerender };
}

async function click(element: Element): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function buttonByText(root: ParentNode, text: string): HTMLButtonElement {
  const button = [...root.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === text,
  );

  if (!button) throw new Error(`button not found: ${text}`);

  return button;
}

afterEach(() => {
  for (const root of roots) act(() => root.unmount());
  roots.length = 0;
  document.body.innerHTML = "";
  fetchMock.mockReset();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("AutomationsPanel interactions", () => {
  it("sends no cancellation request until the portaled confirmation is accepted", async () => {
    vi.stubGlobal("fetch", fetchMock);
    const { host } = mount();

    await click(buttonByText(host, "Cancel"));

    expect(
      document.body.querySelector('[data-testid="automation-cancel-confirm"]'),
    ).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    await click(
      buttonByText(
        document.body.querySelector(
          '[data-testid="automation-cancel-confirm"]',
        )!,
        "scheduleBuilder.panel.keepScheduled",
      ),
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cancels after confirmation and refreshes the first automation page", async () => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock
      .mockResolvedValueOnce(
        new Response(null, { headers: { ETag: '"3"' }, status: 200 }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const { host } = mount();

    await click(buttonByText(host, "Cancel"));
    await click(
      document.body.querySelector(
        '[data-testid="automation-cancel-confirm-submit"]',
      )!,
    );

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/projects/demo/scheduled-launches/intent-1",
      "/api/projects/demo/scheduled-launches/intent-1/cancel",
    ]);
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(
      document.body.querySelector('[data-testid="automation-cancel-confirm"]'),
    ).toBeNull();
  });

  it("appends the next cursor page and removes the control at the end", async () => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          nextCursor: null,
          rows: [{ ...firstRow, id: "intent-2", name: "Schedule APP-2" }],
        }),
        { status: 200 },
      ),
    );
    const { host } = mount({ initialNextCursor: "next-a" });

    await click(buttonByText(host, "Load more"));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/demo/automations?limit=50&cursor=next-a",
      { signal: expect.any(AbortSignal) },
    );
    expect(host.textContent).toContain("Schedule APP-1");
    expect(host.textContent).toContain("Schedule APP-2");
    expect(host.textContent).not.toContain("Load more");
  });

  it("C12 replaces the current kind snapshot and discards its pending continuation", async () => {
    const continuation = Promise.withResolvers<Response>();

    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReturnValueOnce(continuation.promise);
    const { host, rerender } = mount({ initialNextCursor: "previous-cursor" });

    await click(buttonByText(host, "Load more"));
    const [, request] = fetchMock.mock.calls[0]!;

    rerender({ rows: [{ ...firstRow, state: "Launched" }] });
    await act(async () => {
      continuation.resolve(
        Response.json({
          rows: [{ ...firstRow, id: "intent-2", name: "Stale continuation" }],
          nextCursor: "obsolete-cursor",
        }),
      );
    });

    expect(request?.signal?.aborted).toBe(true);
    expect(host.textContent).toContain("Launched");
    expect(host.textContent).not.toContain("Stale continuation");
    expect(host.textContent).not.toContain("Load more");
  });

  it("shows primary create CTA when canManage=true (hidden when false) and respects tab initialMode", async () => {
    vi.stubGlobal("fetch", fetchMock);
    const { host, rerender } = mount({
      canManage: false,
      kind: "one_time_task_launch",
    });

    expect(
      host.querySelector('[data-testid="automations-create-cta"]'),
    ).toBeNull();

    rerender({ canManage: true, kind: "one_time_task_launch" });
    const cta = host.querySelector<HTMLButtonElement>(
      '[data-testid="automations-create-cta"]',
    )!;

    expect(cta).not.toBeNull();
    await click(cta);

    expect(
      document.body
        .querySelector('[data-testid="automation-mode-one-time"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("renders recurring telemetry and executes inline Pause, Trigger now (status banner), and Edit hydration", async () => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock
      // Pause PATCH
      .mockResolvedValueOnce(Response.json({ schedule: {} }))
      // Trigger now POST
      .mockResolvedValueOnce(Response.json({ outcome: "skipped_task_busy" }))
      // Edit GET hydration
      .mockResolvedValueOnce(
        Response.json({
          schedule: {
            id: "sched-1",
            name: "Nightly bugfix sweep",
            taskId: "task-1",
            taskTitle: "Fix flaky tests",
            cronExpr: "0 9 * * 1-5",
            timezone: "Europe/Berlin",
            overlapPolicy: "queue_one",
            runnerId: null,
            enabled: true,
            nextFireAt: "2026-06-11T07:00:00.000Z",
            queueOnePending: true,
            queuedFireAt: "2026-06-10T08:00:00.000Z",
            lastFiredAt: null,
            lastFireOutcome: "launched",
            lastFireError: null,
            lastRunId: "run-9",
            lastRunStatus: "Running",
            createdAt: "2026-06-01T00:00:00.000Z",
            updatedAt: "2026-06-01T00:00:00.000Z",
          },
        }),
      )
      // launch-options fetch inside modal
      .mockResolvedValueOnce(Response.json({ runners: [] }));

    const { host } = mount({ rows: [recurringRow] });

    expect(host.textContent).toContain(
      "scheduleBuilder.cron.summary.weekdaysAt",
    );
    expect(host.textContent).toContain("0 9 * * 1-5");
    expect(host.textContent).toContain("Europe/Berlin");
    expect(host.textContent).toContain("scheduleBuilder.panel.overlapQueueOne");
    expect(host.textContent).toContain("scheduleBuilder.panel.queuedCatchUp");
    // RecurringAutomationRow maps errorCode to safe localized label without leaking raw errorMessage
    expect(host.textContent).toContain("Needs attention");
    expect(host.textContent).not.toContain("CONFIG: legacy steps[] flow");

    await click(buttonByText(host, "scheduleBuilder.panel.pause"));
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/projects/demo/schedules/sched-1",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ enabled: false }),
      }),
    );

    await click(buttonByText(host, "scheduleBuilder.panel.triggerNow"));
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/projects/demo/schedules/sched-1/trigger",
      { method: "POST" },
    );
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      "projectSchedules.triggerOutcome.skipped_task_busy",
    );

    await click(buttonByText(host, "Edit"));
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      "/api/projects/demo/schedules/sched-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(
      document.body.querySelector('[data-testid="cron-builder-full"]'),
    ).not.toBeNull();
  });

  it("opens AutomationScheduleModal (zero inline amber form) when editing a one-time row", async () => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValueOnce(
      Response.json(
        {
          intent: {
            id: "intent-1",
            revision: 5,
            scheduledLocalTime: "2026-12-01T10:00",
            timezone: "UTC",
            disambiguation: null,
            launchRequest: {},
          },
        },
        { headers: { ETag: '"5"' } },
      ),
    );

    const { host } = mount({ rows: [firstRow] });

    await click(buttonByText(host, "Edit"));

    expect(host.querySelector("form")).toBeNull();
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(
      document.body.querySelector('[data-testid="one-time-schedule-fields"]'),
    ).not.toBeNull();
  });

  it("renders readable agent cron summaries, localized event titles with filter count badge, and no Run now", () => {
    const { host } = mount({ rows: [agentCronRow, agentEventRow] });

    expect(host.textContent).toContain("scheduleBuilder.cron.summary.dailyAt");
    expect(host.textContent).toContain("0 3 * * *");
    expect(host.textContent).toContain(
      "scheduleBuilder.events.catalog.run_failed.title",
    );
    expect(host.textContent).toContain(
      "scheduleBuilder.events.catalog.gate_failed.title",
    );
    expect(host.textContent).toContain("scheduleBuilder.panel.filtersBadge");
    expect(host.textContent).toContain("Manage agent automation");
    expect(host.textContent).not.toContain("Run now");
  });

  it("renders unavailable fallback cleanly when initialPage is null (C12)", () => {
    const { host } = mount({ initialPage: null });

    expect(
      host.querySelector('[data-testid="automations-unavailable"]'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-testid="automations-create-cta"]'),
    ).toBeNull();
  });

  it("aborts in-flight Edit hydration when New schedule CTA is clicked (no dual modal overlap)", async () => {
    vi.stubGlobal("fetch", fetchMock);
    let resolveEdit!: (res: Response) => void;

    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveEdit = resolve;
        }),
    );

    const { host } = mount({ rows: [recurringRow] });

    act(() => {
      buttonByText(host, "Edit").click();
    });
    // Click New schedule before Edit GET resolves
    await click(
      host.querySelector<HTMLButtonElement>(
        '[data-testid="automations-create-cta"]',
      )!,
    );
    await act(async () => {
      resolveEdit(
        Response.json({
          schedule: {
            id: "sched-1",
            projectId: "proj-1",
            taskId: "task-1",
            taskTitle: "Nightly check",
            name: "Nightly check",
            cronExpr: "0 9 * * 1-5",
            timezone: "UTC",
            overlapPolicy: "skip",
            runnerId: null,
            enabled: true,
            nextFireAt: "2027-06-11T07:00:00.000Z",
            lastFiredAt: null,
            lastFireOutcome: null,
            lastFireRunId: null,
            lastFireError: null,
            queueOnePending: false,
            queuedFireAt: null,
            createdAt: "2026-06-01T00:00:00.000Z",
            updatedAt: "2026-06-01T00:00:00.000Z",
          },
        }),
      );
      await Promise.resolve();
    });

    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(document.body.textContent).toContain(
      "scheduleBuilder.modal.createTitle",
    );
  });

  it("hides one-time actions when canManage=true & canLaunchRun=false and localizes trigger errorCode", async () => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValueOnce(
      Response.json({ outcome: "refused", errorCode: "PRECONDITION" }),
    );

    const { host } = mount({
      rows: [firstRow, recurringRow],
      canManage: true,
      canLaunchRun: false,
    });

    // Create CTA still visible, recurring View run has row-specific aria-label, one-time buttons hidden
    expect(
      host.querySelector('[data-testid="automations-create-cta"]'),
    ).not.toBeNull();
    expect(host.textContent).not.toContain("Run now");
    expect(
      host
        .querySelector('a[href="/runs/run-9"]')
        ?.getAttribute("aria-label"),
    ).toBe("View Run · Nightly bugfix sweep");

    await click(buttonByText(host, "scheduleBuilder.panel.triggerNow"));
    const banner = host.querySelector('[role="status"]');

    expect(banner?.textContent).toContain("apiErrors.PRECONDITION");
    expect(banner?.textContent).not.toContain(" · PRECONDITION");
  });

  it("localizes skipped_unconfigured, skipped_clarification_pending, EXECUTOR_UNAVAILABLE, recurring error fallback, and hides row actions when canManage=false", async () => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock
      .mockResolvedValueOnce(
        Response.json({ outcome: "skipped_unconfigured" }),
      )
      .mockResolvedValueOnce(
        Response.json({
          outcome: "skipped_clarification_pending",
          errorCode: "EXECUTOR_UNAVAILABLE",
        }),
      );

    const erroredRecurring: AutomationPanelRow = {
      ...recurringRow,
      errorCode: null,
      errorMessage: "CONFIG: flow invalid",
    };

    const { host } = mount({
      rows: [erroredRecurring],
      canManage: true,
    });

    // Recurring row displays safe attention label (never raw errorMessage) when errorCode is null
    expect(host.textContent).toContain("Needs attention");
    expect(host.textContent).not.toContain("CONFIG: flow invalid");

    await click(buttonByText(host, "scheduleBuilder.panel.triggerNow"));
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      "projectSchedules.triggerOutcome.skipped_unconfigured",
    );

    await click(buttonByText(host, "scheduleBuilder.panel.triggerNow"));
    const statusText = host.querySelector('[role="status"]')?.textContent ?? "";

    expect(statusText).toContain(
      "projectSchedules.triggerOutcome.skipped_clarification_pending",
    );
    expect(statusText).toContain("apiErrors.EXECUTOR_UNAVAILABLE");

    // canManage=false hides recurring Pause/Trigger/Edit actions as well as create CTA
    const readOnly = mount({
      rows: [firstRow, recurringRow],
      canManage: false,
      canLaunchRun: false,
    });

    expect(
      readOnly.host.querySelector('[data-testid="automations-create-cta"]'),
    ).toBeNull();
    expect(readOnly.host.textContent).not.toContain(
      "scheduleBuilder.panel.pause",
    );
    expect(readOnly.host.textContent).not.toContain(
      "scheduleBuilder.panel.triggerNow",
    );
    expect(readOnly.host.textContent).not.toContain("Edit");
  });

  it("does not abort in-flight Edit hydration when initialPage refreshes", async () => {
    vi.stubGlobal("fetch", fetchMock);
    let resolveEdit!: (res: Response) => void;

    fetchMock
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveEdit = resolve;
          }),
      )
      .mockResolvedValueOnce(Response.json({ runners: [] }));

    const { host, rerender } = mount({ rows: [recurringRow] });

    act(() => {
      buttonByText(host, "Edit").click();
    });

    // Simulate router.refresh() delivering a fresh initialPage reference
    rerender({ rows: [{ ...recurringRow }] });

    await act(async () => {
      resolveEdit(
        Response.json({
          schedule: {
            id: "sched-1",
            projectId: "proj-1",
            taskId: "task-1",
            taskTitle: "Nightly check",
            name: "Nightly check",
            cronExpr: "0 9 * * 1-5",
            timezone: "UTC",
            overlapPolicy: "skip",
            runnerId: null,
            enabled: true,
            nextFireAt: "2027-06-11T07:00:00.000Z",
            lastFiredAt: null,
            lastFireOutcome: null,
            lastFireRunId: null,
            lastFireError: null,
            queueOnePending: false,
            queuedFireAt: null,
            createdAt: "2026-06-01T00:00:00.000Z",
            updatedAt: "2026-06-01T00:00:00.000Z",
          },
        }),
      );
      await Promise.resolve();
    });

    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.textContent).toContain(
      "scheduleBuilder.modal.editRecurringTitle",
    );
  });
});
