// @vitest-environment jsdom

import type { WorkTableLabels } from "@/components/work/work-table";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { NextIntlClientProvider } from "next-intl";
import { expect, it, vi } from "vitest";

import { WorkTable } from "@/components/work/work-table";
import { buildWorkRowsLabels } from "@/lib/work/work-row-labels";
import messages from "@/messages/en.json";

vi.mock("next/navigation", () => ({
  usePathname: () => "/work",
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams("project=sample"),
}));

const labels: WorkTableLabels = {
  ...buildWorkRowsLabels(
    (key) => key,
    (key) => key,
  ),
  rowCount: "$count rows",
  filters: {
    project: "Project",
    allProjects: "All projects",
    stage: "Stage",
    allStages: "All stages",
    group: "Group",
  },
  empty: { noProjects: "No projects", noRows: "No rows" },
  savedViews: {
    label: "Saved views",
    save: "Save view",
    namePlaceholder: "View name",
    remove: "Remove view",
    empty: "No saved views",
  },
};

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("UT-UIB-11 saves the current filters and removes the saved link through the accessible controls", async () => {
  const host = document.createElement("div");
  const storageKey = "maister.work.savedViews";

  document.body.append(host);
  localStorage.removeItem(storageKey);
  const root = createRoot(host);

  try {
    const providerProps = {
      children: createElement(WorkTable, {
        groups: [],
        totalRows: 0,
        filters: { projectSlug: "sample", stage: null, groupBy: "none" },
        projectOptions: [{ slug: "sample", name: "Sample" }],
        hasProjects: true,
        labels,
        locale: "en",
        now: new Date(0),
        pagination: {
          currentPage: 1,
          pageCount: 1,
          labels: {
            ariaLabel: "Work",
            next: "Next",
            previous: "Previous",
            page: "Page {page}",
          },
        },
      }),
      locale: "en",
      messages,
      timeZone: "UTC",
    };

    await act(async () =>
      root.render(createElement(NextIntlClientProvider, providerProps)),
    );
    const name = host.querySelector<HTMLInputElement>(
      'input[placeholder="View name"]',
    )!;
    const save = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Save view"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;

    expect(save.disabled).toBe(true);
    act(() => {
      setter.call(name, "My queue");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => save.click());
    expect(
      host.querySelector('a[href="/work?project=sample"]')?.textContent,
    ).toBe("My queue");
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual([
      { label: "My queue", query: "project=sample" },
    ]);
    expect(save.getAttribute("data-slot")).toBe("button");
    const remove = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove view"]',
    )!;

    act(() => remove.click());
    expect(host.querySelector('a[href="/work?project=sample"]')).toBeNull();
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.removeItem(storageKey);
  }
});
