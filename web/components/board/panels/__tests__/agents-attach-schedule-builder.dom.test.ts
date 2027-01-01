// @vitest-environment jsdom

import type { AttachedAgentRow } from "@/components/board/panels/agents-attach-panel";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations:
    (ns?: string) => (key: string, values?: Record<string, unknown>) => {
      const prefix = ns ? `${ns}.` : "";

      if (!values) return `${prefix}${key}`;

      return `${prefix}${key}:${JSON.stringify(values)}`;
    },
}));

import { AttachEditModal } from "@/components/board/panels/agents-attach-edit-modal";
import { AGENT_TRIGGER_EVENT_KINDS } from "@/lib/domain-events/taxonomy";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function render(
  element: React.ReactElement,
  fetchImpl: typeof fetch = async () => Response.json({ ok: true }),
): void {
  const host = document.createElement("div");

  vi.stubGlobal("fetch", fetchImpl);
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

function baseRow(over: Partial<AttachedAgentRow> = {}): AttachedAgentRow {
  return {
    linkId: "link-1",
    enabled: true,
    runnerOverrideId: null,
    branchBase: null,
    executionPolicyOverride: null,
    config: null,
    canReadBrain: false,
    canWriteBrain: false,
    memoryEnabled: false,
    crossProjectReach: false,
    schedulesRevision: 7,
    schedules: [
      {
        id: "sched-cron-1",
        triggerType: "cron",
        cronExpr: "0 2,14 * * 1-5",
        timezone: "Europe/Berlin",
        enabled: true,
        requestAtLaunch: "Check backlog",
      },
      {
        id: "sched-event-1",
        triggerType: "event",
        eventKinds: ["run.failed"],
        eventFilters: { causes: ["budget_breach"] },
        enabled: true,
      },
      {
        id: "sched-mention-1",
        triggerType: "mention",
        enabled: true,
      },
    ],
    agent: {
      id: "pkg:watcher",
      name: "Watcher",
      packageName: "pkg",
      workspace: "none",
      mode: "session",
      triggers: ["cron", "domain_event", "mention"],
      riskTier: "read_only",
      enabled: true,
      quarantinedAt: null,
      flowRef: null,
      recommended: {
        cron: { expr: "0 2,14 * * 1-5", timezone: "Europe/Berlin" },
        events: ["run.failed", "gate.failed"],
        eventFilters: { actorTypes: ["agent"], causes: ["budget_breach"] },
        mention: true,
      },
      configSchema: null,
      effectiveMcps: [],
    },
    ...over,
  };
}

describe("AttachEditModal schedule & event builders (RSF-12, RSF-16, RSF-17)", () => {
  it("renders compact CronScheduleBuilder with package-recommended badge, restore, and blocks Save on invalid cron", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true }),
    );

    render(
      createElement(AttachEditModal, {
        slug: "demo",
        row: baseRow(),
        runners: [],
        eventKinds: [...AGENT_TRIGGER_EVENT_KINDS],
        availableFlows: [{ id: "flow-ci", label: "CI Flow" }],
        onClose: () => {},
        onSaved: () => {},
      }),
      fetchMock,
    );

    expect(
      document.querySelector('[data-testid="cron-builder-compact"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="cron-recommended-badge"]'),
    ).not.toBeNull();

    // Complex cron `0 2,14 * * 1-5` opens verbatim in raw cron input
    const rawInput = getInput("cron-raw-input");

    expect(rawInput.value).toBe("0 2,14 * * 1-5");

    // Mutate to invalid cron -> Save button must be disabled
    fillInput(rawInput, "99 * * * *");
    const saveBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "agentsAttach.save",
    )!;

    expect(saveBtn.disabled).toBe(true);

    // Restore recommended resets cleanly and re-enables Save
    const restoreBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="cron-restore-recommended"]',
    )!;

    expect(restoreBtn).not.toBeNull();
    await act(async () => restoreBtn.click());

    expect(getInput("cron-raw-input").value).toBe("0 2,14 * * 1-5");
    expect(saveBtn.disabled).toBe(false);
  });

  it("renders EventTriggerPicker with filters and submits exact eventKinds + eventFilters while preserving mention, requestAtLaunch, and schedulesRevision", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true }),
    );
    const onSaved = vi.fn();

    render(
      createElement(AttachEditModal, {
        slug: "demo",
        row: baseRow(),
        runners: [],
        eventKinds: [...AGENT_TRIGGER_EVENT_KINDS],
        availableFlows: [{ id: "flow-ci", label: "CI Flow" }],
        onClose: () => {},
        onSaved,
      }),
      fetchMock,
    );

    expect(
      document.querySelector('[data-testid="event-trigger-picker"]'),
    ).not.toBeNull();

    // Click "Use package recommended" on EventTriggerPicker to restore recommended events + filters
    const restoreEventsBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="event-restore-recommended"]',
    )!;

    expect(restoreEventsBtn).not.toBeNull();
    await act(async () => restoreEventsBtn.click());

    // Filters panel is auto-expanded because eventFilters is non-empty; toggle flow-ci
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="event-filter-flow-flow-ci"]',
        )!
        .click(),
    );

    const saveBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "agentsAttach.save",
    )!;

    await act(async () => saveBtn.click());

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;

    expect(url).toBe("/api/projects/demo/agents/pkg%3Awatcher");
    const payload = JSON.parse(String(init?.body)) as {
      schedulesRevision: number;
      schedules: Array<Record<string, unknown>>;
    };

    expect(payload.schedulesRevision).toBe(7);
    expect(payload.schedules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "sched-cron-1",
          triggerType: "cron",
          cronExpr: "0 2,14 * * 1-5",
          timezone: "Europe/Berlin",
          requestAtLaunch: "Check backlog",
        }),
        expect.objectContaining({
          id: "sched-event-1",
          triggerType: "event",
          eventKinds: ["run.failed", "gate.failed"],
          eventFilters: {
            actorTypes: ["agent"],
            causes: ["budget_breach"],
            flowIds: ["flow-ci"],
          },
        }),
        expect.objectContaining({
          id: "sched-mention-1",
          triggerType: "mention",
          enabled: true,
        }),
      ]),
    );
    expect(onSaved).toHaveBeenCalledOnce();
  });
});
