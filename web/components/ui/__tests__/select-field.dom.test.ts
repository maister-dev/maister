// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SelectField } from "@/components/ui/select-field";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function mount(element: React.ReactElement): {
  host: HTMLElement;
  rerender: (next: React.ReactElement) => void;
} {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  act(() => root.render(element));

  return {
    host,
    rerender: (next) => act(() => root.render(next)),
  };
}

function openAndPick(host: HTMLElement, optionLabel: string): void {
  const trigger = host.querySelector<HTMLButtonElement>("button");

  expect(trigger).not.toBeNull();
  act(() => {
    trigger!.focus();
    trigger!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

  const options = [
    ...document.querySelectorAll<HTMLElement>('[role="option"]'),
  ];
  const target = options.find((opt) => opt.textContent?.trim() === optionLabel);

  expect(target).toBeDefined();
  act(() => {
    target!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

const OPTIONS = [
  { value: "", label: "All projects" },
  { value: "alpha", label: "Alpha" },
  { value: "beta", label: "Beta" },
] as const;

describe("UIA-05 web/components/ui/select-field.tsx", () => {
  it("supports controlled selection and round-trips empty-string All option without warnings", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const onChange = vi.fn();

    const { host, rerender } = mount(
      createElement(SelectField, {
        label: "Project",
        options: OPTIONS,
        value: "",
        onChange,
      }),
    );

    const trigger = host.querySelector<HTMLButtonElement>("button");

    expect(trigger).not.toBeNull();
    expect(trigger!.className).toContain("h-9");
    expect(trigger!.className).toContain("rounded-lg");
    expect(trigger!.textContent).toContain("All projects");

    openAndPick(host, "Alpha");
    expect(onChange).toHaveBeenLastCalledWith("alpha");

    rerender(
      createElement(SelectField, {
        label: "Project",
        options: OPTIONS,
        value: "alpha",
        onChange,
      }),
    );
    expect(trigger!.textContent).toContain("Alpha");

    openAndPick(host, "All projects");
    expect(onChange).toHaveBeenLastCalledWith("");

    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("supports uncontrolled GET-form mode with hidden input and reconciles defaultValue round-trips (alpha -> '' -> alpha)", () => {
    const { host, rerender } = mount(
      createElement(
        "form",
        null,
        createElement(SelectField, {
          defaultValue: "alpha",
          label: "Project",
          name: "project",
          options: OPTIONS,
        }),
      ),
    );

    const hidden = (): HTMLInputElement =>
      host.querySelector<HTMLInputElement>(
        'input[type="hidden"][name="project"]',
      )!;
    const trigger = (): HTMLButtonElement =>
      host.querySelector<HTMLButtonElement>("button")!;

    expect(hidden().value).toBe("alpha");
    expect(trigger().textContent).toContain("Alpha");

    openAndPick(host, "Beta");
    expect(hidden().value).toBe("beta");
    expect(trigger().textContent).toContain("Beta");

    // External URL/SavedView reset back to "" (All)
    rerender(
      createElement(
        "form",
        null,
        createElement(SelectField, {
          defaultValue: "",
          label: "Project",
          name: "project",
          options: OPTIONS,
        }),
      ),
    );
    expect(hidden().value).toBe("");
    expect(trigger().textContent).toContain("All projects");

    // External navigation back to "alpha"
    rerender(
      createElement(
        "form",
        null,
        createElement(SelectField, {
          defaultValue: "alpha",
          label: "Project",
          name: "project",
          options: OPTIONS,
        }),
      ),
    );
    expect(hidden().value).toBe("alpha");
    expect(trigger().textContent).toContain("Alpha");

    // Verify no duplicate form field with internal sentinel value
    const namedFields = host.querySelectorAll('[name="project"]');

    expect(namedFields).toHaveLength(1);
  });

  it("supports disabled state and aria-label without visible label", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { host } = mount(
      createElement(SelectField, {
        "aria-label": "Stage filter",
        defaultValue: "alpha",
        isDisabled: true,
        options: OPTIONS,
        size: "sm",
      }),
    );

    const trigger = host.querySelector<HTMLButtonElement>("button")!;

    expect(trigger.disabled).toBe(true);
    expect(trigger.className).toContain("h-8");
    expect(trigger.className).toContain("min-h-0");
    expect(trigger.className).toContain("rounded-md");
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("eliminates local FilterSelect duplicates from work-table.tsx and activity-feed.tsx", async () => {
    const webRoot = process.cwd();
    const [workSrc, activitySrc] = await Promise.all([
      readFile(join(webRoot, "components/work/work-table.tsx"), "utf8"),
      readFile(join(webRoot, "components/activity/activity-feed.tsx"), "utf8"),
    ]);

    expect(workSrc).not.toContain("function FilterSelect");
    expect(activitySrc).not.toContain("function FilterSelect");
  });

  it("a disabled select is excluded from form submission", () => {
    const { host } = mount(
      createElement(
        "form",
        null,
        createElement(SelectField, {
          defaultValue: "alpha",
          disabled: true,
          label: "Project",
          name: "project",
          options: OPTIONS,
        }),
      ),
    );

    expect(new FormData(host.querySelector("form")!).has("project")).toBe(
      false,
    );
  });

  it("a stale defaultValue (deleted project slug) falls back to the All option", () => {
    const { host } = mount(
      createElement(
        "form",
        null,
        createElement(SelectField, {
          defaultValue: "deleted-project",
          label: "Project",
          name: "project",
          options: OPTIONS,
        }),
      ),
    );

    expect(new FormData(host.querySelector("form")!).get("project")).toBe("");
    expect(host.querySelector("button")!.textContent).toContain("All projects");
  });

  it("option values that look like internal keys round-trip verbatim", () => {
    const onChange = vi.fn();
    const { host } = mount(
      createElement(SelectField, {
        label: "Key",
        options: [
          { value: "", label: "None" },
          { value: "__maister_select_empty__", label: "Literal sentinel" },
          { value: "v:prefixed", label: "Prefixed" },
        ],
        value: "",
        onChange,
      }),
    );

    openAndPick(host, "Literal sentinel");
    expect(onChange).toHaveBeenLastCalledWith("__maister_select_empty__");
    openAndPick(host, "Prefixed");
    expect(onChange).toHaveBeenLastCalledWith("v:prefixed");
  });

  it("errorMessage alone renders the error with the invalid tone", () => {
    const { host } = mount(
      createElement(SelectField, {
        errorMessage: "Pick a runner",
        label: "Runner",
        options: OPTIONS,
      }),
    );

    expect(host.textContent).toContain("Pick a runner");
    expect(host.querySelector("button")!.className).toContain("border-danger");
  });

  it("a disabled option cannot be chosen", () => {
    const onChange = vi.fn();
    const { host } = mount(
      createElement(SelectField, {
        label: "Project",
        options: [
          ...OPTIONS,
          { value: "gamma", label: "Gamma", disabled: true },
        ],
        value: "",
        onChange,
      }),
    );
    const trigger = host.querySelector<HTMLButtonElement>("button")!;

    act(() => {
      trigger.focus();
      trigger.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const gamma = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((option) => option.textContent?.trim() === "Gamma")!;

    expect(gamma.getAttribute("aria-disabled")).toBe("true");
    act(() => {
      gamma.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onChange).not.toHaveBeenCalled();
  });
});
