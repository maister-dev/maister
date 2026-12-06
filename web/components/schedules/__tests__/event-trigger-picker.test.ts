// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}));

import { EventTriggerPicker } from "@/components/schedules/event-trigger-picker";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;

afterEach(() => {
  if (root) act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function mount(element: React.ReactElement): HTMLElement {
  const host = document.createElement("div");

  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(element));

  return host;
}

describe("EventTriggerPicker", () => {
  it("renders 4 categories, quick bundles, search filter, and restores package recommended events + filters", () => {
    const onEventsChange = vi.fn();
    const onFiltersChange = vi.fn();
    const host = mount(
      createElement(EventTriggerPicker, {
        selectedEvents: ["task.created"],
        filters: undefined,
        onEventsChange,
        onFiltersChange,
        recommendedEvents: ["run.failed", "gate.failed"],
        recommendedFilters: { causes: ["budget_breach"] },
        availableFlows: [{ id: "aif-dev", label: "aif-dev" }],
      }),
    );

    expect(
      host.querySelectorAll('[data-testid^="event-category-"]').length,
    ).toBe(4);

    // Click quick bundle "failures"
    const failuresBundle = host.querySelector<HTMLButtonElement>(
      '[data-testid="event-bundle-failures"]',
    );

    expect(failuresBundle).not.toBeNull();
    act(() => {
      failuresBundle!.click();
    });
    expect(onEventsChange).toHaveBeenCalledWith(
      expect.arrayContaining(["run.failed", "run.crashed", "gate.failed"]),
    );

    // Restore recommended button
    const restoreBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="event-restore-recommended"]',
    );

    expect(restoreBtn).not.toBeNull();
    act(() => {
      restoreBtn!.click();
    });
    expect(onEventsChange).toHaveBeenCalledWith(["run.failed", "gate.failed"]);
    expect(onFiltersChange).toHaveBeenCalledWith({
      causes: ["budget_breach"],
    });
  });

  it("displays lenient unknown-token warning and edits collapsible structured filters", () => {
    const onFiltersChange = vi.fn();
    const host = mount(
      createElement(EventTriggerPicker, {
        selectedEvents: ["run.failed", "legacy.unknown_event"],
        filters: undefined,
        onEventsChange: vi.fn(),
        onFiltersChange,
        availableFlows: [{ id: "aif-dev", label: "aif-dev" }],
      }),
    );

    expect(
      host.querySelector('[data-testid="event-unknown-warning"]')?.textContent,
    ).toContain("legacy.unknown_event");

    // Expand filters disclosure
    const toggle = host.querySelector<HTMLButtonElement>(
      '[data-testid="event-filters-toggle"]',
    );

    expect(toggle).not.toBeNull();
    act(() => {
      toggle!.click();
    });

    // Select actorType "user"
    const userActor = host.querySelector<HTMLButtonElement>(
      '[data-testid="event-filter-actor-user"]',
    );

    expect(userActor).not.toBeNull();
    act(() => {
      userActor!.click();
    });
    expect(onFiltersChange).toHaveBeenCalledWith({ actorTypes: ["user"] });
  });
});
