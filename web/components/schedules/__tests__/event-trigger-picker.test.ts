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

    // Search filter narrows categories and shows empty state when nothing matches
    const searchInput = host.querySelector<HTMLInputElement>(
      '[data-testid="event-search-input"] input',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;

    act(() => {
      setter.call(searchInput, "gate.failed");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(
      host.querySelector('[data-testid="event-option-gate.failed"]'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-testid="event-option-task.created"]'),
    ).toBeNull();

    act(() => {
      setter.call(searchInput, "definitely-no-event-matches");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(
      host.querySelector('[data-testid="event-search-empty"]'),
    ).not.toBeNull();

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

    // Custom flow chip uses dedicated remove button (no aria-pressed) & clear-filters resets all
    act(() => {
      root.render(
        createElement(EventTriggerPicker, {
          selectedEvents: ["run.failed"],
          filters: { flowIds: ["custom-flow-1"], actorTypes: ["user"] },
          onEventsChange: vi.fn(),
          onFiltersChange,
          availableFlows: [{ id: "aif-dev", label: "aif-dev" }],
        }),
      );
    });
    const removeFlowBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label*="custom-flow-1"]',
    );

    expect(removeFlowBtn).not.toBeNull();
    expect(removeFlowBtn?.getAttribute("aria-pressed")).toBeNull();
    act(() => {
      removeFlowBtn!.click();
    });
    expect(onFiltersChange).toHaveBeenCalledWith({ actorTypes: ["user"] });

    // TokenAxisInput adds a custom flow token on Add click, and stays mounted (disabled) when disabled=true
    const flowInput = host.querySelector<HTMLInputElement>(
      'input[aria-label="events.axes.flowIds"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;

    expect(flowInput).not.toBeNull();
    act(() => {
      setter.call(flowInput, "custom-flow-2");
      flowInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const addBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent === "events.addToken" && !btn.disabled,
    );

    expect(addBtn).toBeDefined();
    act(() => {
      addBtn!.click();
    });
    expect(onFiltersChange).toHaveBeenCalledWith({
      flowIds: ["custom-flow-1", "custom-flow-2"],
      actorTypes: ["user"],
    });

    act(() => {
      root.render(
        createElement(EventTriggerPicker, {
          selectedEvents: ["run.failed"],
          filters: { flowIds: ["custom-flow-1"], actorTypes: ["user"] },
          onEventsChange: vi.fn(),
          onFiltersChange,
          availableFlows: [{ id: "aif-dev", label: "aif-dev" }],
          disabled: true,
        }),
      );
    });
    const disabledFlowInput = host.querySelector<HTMLInputElement>(
      'input[aria-label="events.axes.flowIds"]',
    );

    expect(disabledFlowInput).not.toBeNull();
    expect(disabledFlowInput?.disabled).toBe(true);

    // Re-enable before clicking clear-filters
    act(() => {
      root.render(
        createElement(EventTriggerPicker, {
          selectedEvents: ["run.failed"],
          filters: { flowIds: ["custom-flow-1"], actorTypes: ["user"] },
          onEventsChange: vi.fn(),
          onFiltersChange,
          availableFlows: [{ id: "aif-dev", label: "aif-dev" }],
        }),
      );
    });

    const clearBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="event-clear-filters"]',
    );

    expect(clearBtn).not.toBeNull();
    act(() => {
      clearBtn!.click();
    });
    expect(onFiltersChange).toHaveBeenCalledWith(undefined);
  });
});
