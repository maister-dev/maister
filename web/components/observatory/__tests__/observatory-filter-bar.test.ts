// @vitest-environment jsdom

import type { ComponentProps } from "react";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const { replace } = vi.hoisted(() => ({ replace: vi.fn() }));

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  usePathname: () => "/observatory",
  useSearchParams: () => new URLSearchParams(),
}));

import { ObservatoryFilterBar } from "@/components/observatory/observatory-filter-bar";
import { ObservatoryFilterState } from "@/components/observatory/observatory-filter-state";
import { ObservatoryViews } from "@/components/observatory/observatory-views";
import { labelsForTest } from "@/components/observatory/__tests__/labels.fixture";
import { selectOptionKey } from "@/components/ui/select-field-key";
import { parseObservatorySearchParams } from "@/lib/observatory/filters";

const NOW = new Date("2026-06-05T12:00:00.000Z");
const labels = labelsForTest();

let container: HTMLDivElement;
let root: Root;

function render(params: Record<string, string> = {}, projects = true): void {
  const { current } = parseObservatorySearchParams(params, NOW);

  act(() => {
    // The pending-patch owner sits above the bar on both routes; composing
    // edits is its job, so the bar cannot be exercised without it.
    const props: ComponentProps<typeof ObservatoryFilterState> = {
      current,
      pathname: "/observatory",
      children: createElement(ObservatoryFilterBar, {
        current,
        labels,
        pathname: "/observatory",
        projectOptions: projects
          ? [{ slug: "maister", name: "MAIster" }]
          : undefined,
      }),
    };

    root.render(createElement(ObservatoryFilterState, props));
  });
}

function byName<T extends HTMLElement>(name: string): T {
  const element = container.querySelector<T>(`[name="${name}"]`);

  if (!element) throw new Error(`no control named ${name}`);

  return element;
}

function setValue(
  element: HTMLInputElement | HTMLSelectElement,
  value: string,
) {
  const prototype =
    element instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;

  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(
    element,
    value,
  );
}

function change(element: HTMLInputElement | HTMLSelectElement, value: string) {
  act(() => {
    setValue(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function select(
  name: "runKind" | "project",
  value: string,
): Promise<void> {
  const label = name === "runKind" ? labels.runKind : labels.overview.project;
  const trigger = [
    ...container.querySelectorAll<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    ),
  ].find((button) =>
    button
      .getAttribute("aria-labelledby")
      ?.split(" ")
      .some((id) => document.getElementById(id)?.textContent === label),
  );

  expect(trigger).toBeDefined();
  await act(async () => trigger?.click());
  const option = [
    ...document.querySelectorAll<HTMLElement>('[role="option"]'),
  ].find((element) => element.dataset.key === selectOptionKey(value));

  expect(option).toBeDefined();
  await act(async () => option?.click());
}

beforeEach(() => {
  replace.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  act(() => {
    root = createRoot(container);
  });
});

afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  container.remove();
});

describe("ObservatoryFilterBar", () => {
  it("has no Apply button and no form submit", () => {
    render();

    expect(container.querySelector("form")).toBeNull();
    expect(
      container.querySelector('button[type="submit"], input[type="submit"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain("Apply");
  });

  it("commits a preset click and drops any custom range", () => {
    render({ from: "2026-05-01", to: "2026-05-31" });

    const preset = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === labels.period.preset7,
    );

    expect(preset).toBeDefined();
    act(() => preset?.click());

    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith(
      "/observatory?view=overview&windowDays=7",
      { scroll: false },
    );
  });

  it("marks the active preset with aria-pressed", () => {
    render({ windowDays: "90" });

    const pressed = [...container.querySelectorAll("button")]
      .filter((button) => button.getAttribute("aria-pressed") === "true")
      .map((button) => button.textContent);

    expect(pressed).toEqual([labels.period.preset90]);
  });

  it("keeps the preset for a half-entered range and commits the pair once complete", () => {
    render();

    // D1 drops a half range, so the first pick cannot change the window yet —
    // but the typed value must survive for the second pick to complete it.
    change(byName<HTMLInputElement>("from"), "2026-05-01");
    expect(replace).not.toHaveBeenCalled();

    change(byName<HTMLInputElement>("to"), "2026-05-31");
    expect(replace).toHaveBeenLastCalledWith(
      "/observatory?view=overview&from=2026-05-01&to=2026-05-31",
      { scroll: false },
    );
  });

  it("clearing a date removes its param", () => {
    render({ from: "2026-05-01", to: "2026-05-31" });

    change(byName<HTMLInputElement>("from"), "");

    expect(replace).toHaveBeenCalledWith(
      "/observatory?view=overview&windowDays=30",
      { scroll: false },
    );
  });

  it("commits a run-kind change and clears back to all", async () => {
    render();
    await select("runKind", "scratch");

    expect(replace).toHaveBeenCalledWith(
      "/observatory?view=overview&windowDays=30&runKind=scratch",
      { scroll: false },
    );

    render({ runKind: "scratch" });
    await select("runKind", "all");

    expect(replace).toHaveBeenLastCalledWith(
      "/observatory?view=overview&windowDays=30",
      { scroll: false },
    );
  });

  it("commits a project change on the portfolio and omits the select elsewhere", async () => {
    render();
    await select("project", "maister");

    expect(replace).toHaveBeenCalledWith(
      "/observatory?view=overview&windowDays=30&project=maister",
      { scroll: false },
    );

    render({}, false);
    expect(container.querySelector('[name="project"]')).toBeNull();
  });

  it("debounces text and announces the draft until its navigation lands", async () => {
    vi.useFakeTimers();
    render({ view: "quality" });
    const node = byName<HTMLInputElement>("nodeId");
    const hint = () =>
      container.querySelector(
        '[data-testid="observatory-filter-nodeId-uncommitted"]',
      );

    change(node, "first");
    await act(() => vi.advanceTimersByTimeAsync(200));
    change(node, "checks");
    await act(() => vi.advanceTimersByTimeAsync(299));

    expect(replace).not.toHaveBeenCalled();
    expect(hint()?.textContent).toBe(labels.uncommitted);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(replace).toHaveBeenCalledExactlyOnceWith(
      "/observatory?view=quality&windowDays=30&nodeId=checks",
      { scroll: false },
    );
    render({ view: "quality", nodeId: "checks" });
    expect(hint()).toBeNull();
  });

  it("clears pending text and every effective filter in one navigation", async () => {
    vi.useFakeTimers();
    render({
      view: "quality",
      from: "2026-05-01",
      to: "2026-05-31",
      runKind: "agent",
      project: "maister",
      flowId: "flow",
    });
    change(byName<HTMLInputElement>("nodeId"), "discarded");
    const clear = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "clearFilters",
    );

    expect(clear).toBeDefined();
    act(() => clear?.click());
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(replace).toHaveBeenCalledExactlyOnceWith(
      "/observatory?view=quality&windowDays=30",
      { scroll: false },
    );
  });

  it("drops a draft and its timer on Back or Forward", async () => {
    vi.useFakeTimers();
    render({ view: "quality" });
    change(byName<HTMLInputElement>("nodeId"), "abandoned");
    act(() => window.dispatchEvent(new PopStateEvent("popstate")));
    render({ view: "quality", nodeId: "from-history" });
    await act(() => vi.advanceTimersByTimeAsync(500));

    expect(byName<HTMLInputElement>("nodeId").value).toBe("from-history");
    expect(replace).not.toHaveBeenCalled();
  });

  it("shows the drill-down fields only on the views that own them", () => {
    render({ view: "overview" });
    expect(container.querySelector('[name="flowId"]')).toBeNull();
    expect(container.querySelector('[name="artifactKind"]')).toBeNull();

    render({ view: "harness" });
    expect(container.querySelector('[name="flowId"]')).not.toBeNull();
    expect(container.querySelector('[name="artifactKind"]')).toBeNull();

    render({ view: "quality" });
    expect(container.querySelector('[name="flowId"]')).not.toBeNull();
    expect(container.querySelector('[name="artifactKind"]')).not.toBeNull();
  });

  // Two controls touched before the first round-trip lands. Every commit used
  // to be built from the SERVER `current`, so the second one overwrote the
  // first — and the first control, uncontrolled and re-keyed on a value that
  // never changed, went on displaying the choice the page had just discarded.
  it("composes a second change onto one still in flight", async () => {
    render();

    // No re-render between these two: the server has not answered yet.
    await select("runKind", "scratch");
    expect(replace).toHaveBeenLastCalledWith(
      "/observatory?view=overview&windowDays=30&runKind=scratch",
      { scroll: false },
    );

    const preset = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === labels.period.preset7,
    );

    act(() => preset?.click());

    expect(replace).toHaveBeenLastCalledWith(
      "/observatory?view=overview&windowDays=7&runKind=scratch",
      { scroll: false },
    );
    // The control still shows what the reader picked, and now the URL agrees.
    expect(byName<HTMLSelectElement>("runKind").value).toBe("scratch");
  });

  it("composes a third change onto two still in flight", async () => {
    render();

    await select("runKind", "agent");
    await select("project", "maister");
    change(byName<HTMLInputElement>("from"), "2026-05-01");
    change(byName<HTMLInputElement>("to"), "2026-05-31");

    expect(replace).toHaveBeenLastCalledWith(
      "/observatory?view=overview&from=2026-05-01&to=2026-05-31&runKind=agent&project=maister",
      { scroll: false },
    );
  });

  // Once the page the patch asked for has arrived, the patch is spent.
  it("stops replaying a patch the URL already carries", async () => {
    render();
    await select("runKind", "scratch");

    // The round-trip lands...
    render({ runKind: "scratch" });
    // ...and the reader clears the kind again.
    await select("runKind", "all");

    expect(replace).toHaveBeenLastCalledWith(
      "/observatory?view=overview&windowDays=30",
      { scroll: false },
    );
  });

  // A drill-down link or Back replaces the state wholesale. Re-imposing the
  // filter the reader set a moment earlier would undo the link they clicked.
  it("drops the accumulated patch when the reader navigates elsewhere", async () => {
    render();
    await select("runKind", "scratch");

    // A heatmap drill-down lands: a different view, no runKind.
    render({ view: "quality", nodeId: "checks" });
    change(byName<HTMLInputElement>("from"), "2026-05-01");
    change(byName<HTMLInputElement>("to"), "2026-05-31");

    expect(replace).toHaveBeenLastCalledWith(
      "/observatory?view=quality&from=2026-05-01&to=2026-05-31&nodeId=checks",
      { scroll: false },
    );
  });

  it("preserves the current view in every commit", async () => {
    render({ view: "cost" });
    await select("runKind", "agent");

    expect(replace).toHaveBeenCalledWith(
      "/observatory?view=cost&windowDays=30&runKind=agent",
      { scroll: false },
    );
  });

  it("starts not busy and exposes an aria-live pending slot", () => {
    render();

    const bar = container.querySelector(
      '[data-testid="observatory-filter-bar"]',
    );

    expect(bar?.getAttribute("aria-busy")).toBe("false");
    expect(
      container
        .querySelector('[role="status"][aria-live="polite"]')
        ?.getAttribute("aria-live"),
    ).toBe("polite");
  });

  it("renders the clamped notice only for a clamped period", () => {
    render();
    expect(container.textContent).not.toContain(labels.period.clamped);

    render({ from: "2024-01-01", to: "2026-06-04" });
    expect(container.textContent).toContain(labels.period.clamped);
  });

  it("gives every control a label", () => {
    render({ view: "quality" });

    for (const name of [
      "from",
      "to",
      "flowId",
      "nodeId",
      "artifactKind",
      "artifactDefId",
    ]) {
      const control = byName<HTMLInputElement>(name);

      expect(
        control.labels?.length || control.getAttribute("aria-labelledby"),
        name,
      ).toBeTruthy();
    }
    // The preset group is a fieldset with its own legend.
    expect(container.querySelector("fieldset > legend")?.textContent).toBe(
      labels.period.label,
    );
  });
});

// ADR-178 D7/D6. A view tab is a `<Link>`, and its href used to be built by the
// SERVER from a `current` that predates anything the reader just committed. Two
// clicks in one gesture — a period preset, then a tab — therefore lost the
// period, because the tab's href was written before the preset existed. The bar
// and the tabs now read one pending patch, so the href composes it.
describe("view tabs and the bar share the pending patch", () => {
  function renderNav(params: Record<string, string> = {}): void {
    const { current } = parseObservatorySearchParams(params, NOW);

    act(() => {
      const props: ComponentProps<typeof ObservatoryFilterState> = {
        current,
        pathname: "/observatory",
        children: [
          createElement(ObservatoryFilterBar, {
            key: "bar",
            current,
            labels,
            pathname: "/observatory",
            projectOptions: [{ slug: "maister", name: "MAIster" }],
          }),
          createElement(ObservatoryViews, {
            key: "views",
            current,
            labels,
            pathname: "/observatory",
          }),
        ],
      };

      root.render(createElement(ObservatoryFilterState, props));
    });
  }

  function tabHref(view: string): string {
    return (
      container
        .querySelector(`[data-testid="observatory-view-${view}"]`)
        ?.getAttribute("href") ?? "<<no tab>>"
    );
  }

  it("starts with tab hrefs that mirror the URL", () => {
    renderNav();

    expect(tabHref("harness")).toBe("/observatory?view=harness&windowDays=30");
  });

  it("carries a preset committed a moment earlier into every tab href", () => {
    renderNav();

    const preset = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === labels.period.preset7,
    );

    // No re-render after this: the server has not answered yet, which is
    // exactly when a tab click used to discard the preset.
    act(() => preset?.click());

    expect(tabHref("harness")).toBe("/observatory?view=harness&windowDays=7");
    expect(tabHref("cost")).toBe("/observatory?view=cost&windowDays=7");
  });

  it("carries a run kind and a project committed before the click", async () => {
    renderNav();

    await select("runKind", "scratch");
    await select("project", "maister");

    expect(tabHref("cost")).toBe(
      "/observatory?view=cost&windowDays=30&runKind=scratch&project=maister",
    );
  });

  it("carries the current text draft in the tab href", () => {
    renderNav({ view: "quality" });

    const node = byName<HTMLInputElement>("nodeId");

    change(node, "checks");
    expect(replace).not.toHaveBeenCalled();

    expect(tabHref("harness")).toBe(
      "/observatory?view=harness&windowDays=30&nodeId=checks",
    );
  });

  // Harness does not own the artifact pair (D7), so a pending artifact filter
  // must NOT ride along — the drop wins over the pending patch.
  it("still drops a pending filter the target view does not own", () => {
    renderNav({ view: "quality" });

    const artifact = byName<HTMLInputElement>("artifactKind");

    change(artifact, "log");

    expect(tabHref("quality")).toContain("artifactKind=log");
    expect(tabHref("harness")).toBe("/observatory?view=harness&windowDays=30");
  });

  it("stops carrying the patch once the round-trip lands", () => {
    renderNav();

    const preset = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === labels.period.preset7,
    );

    act(() => preset?.click());
    expect(tabHref("harness")).toBe("/observatory?view=harness&windowDays=7");

    // The server answers; the patch is spent, and the reader goes elsewhere.
    renderNav({ windowDays: "7" });
    renderNav({ view: "quality", nodeId: "from-a-drilldown" });

    expect(tabHref("harness")).toBe(
      "/observatory?view=harness&windowDays=30&nodeId=from-a-drilldown",
    );
  });
});
