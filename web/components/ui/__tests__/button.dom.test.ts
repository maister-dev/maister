// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Button } from "@/components/ui/button";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function mount(element: React.ReactElement): HTMLElement {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  act(() => root.render(element));

  return host;
}

describe("UIA-04 web/components/ui/button.tsx", () => {
  it("defaults to type='button' and emits canonical heights/radii without rounded-3xl or console errors", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const host = mount(
      createElement(
        "div",
        null,
        createElement(Button, { size: "sm", variant: "secondary" }, "Small"),
        createElement(Button, { size: "md", variant: "primary" }, "Medium"),
        createElement(Button, { size: "lg", variant: "danger" }, "Large"),
        createElement(
          Button,
          {
            "aria-label": "Remove row",
            isIconOnly: true,
            size: "md",
            variant: "ghost",
          },
          "×",
        ),
      ),
    );

    const buttons = [...host.querySelectorAll("button")];

    expect(buttons).toHaveLength(4);

    for (const btn of buttons) {
      expect(btn.getAttribute("type")).toBe("button");
      expect(btn.className).not.toContain("rounded-3xl");
    }

    expect(buttons[0]!.className).toContain("h-8");
    expect(buttons[0]!.className).toContain("rounded-md");
    expect(buttons[1]!.className).toContain("h-9");
    expect(buttons[1]!.className).toContain("rounded-lg");
    expect(buttons[2]!.className).toContain("h-10");
    expect(buttons[2]!.className).toContain("rounded-lg");
    expect(buttons[3]!.className).toContain("w-9");
    expect(buttons[3]!.className).toContain("px-0");
    expect(buttons[3]!.getAttribute("aria-label")).toBe("Remove row");
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("invokes onClick and onPress when enabled, and blocks callbacks when disabled or pending", () => {
    const onClick = vi.fn();
    const onPress = vi.fn();
    const onDisabled = vi.fn();
    const onPending = vi.fn();

    const host = mount(
      createElement(
        "div",
        null,
        createElement(Button, { onClick, onPress }, "Active"),
        createElement(
          Button,
          { disabled: true, onClick: onDisabled, onPress: onDisabled },
          "Disabled",
        ),
        createElement(
          Button,
          { isPending: true, onClick: onPending, onPress: onPending },
          "Pending",
        ),
      ),
    );

    const [activeBtn, disabledBtn, pendingBtn] = [
      ...host.querySelectorAll("button"),
    ];

    act(() => {
      activeBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onPress).toHaveBeenCalledTimes(1);

    act(() => {
      disabledBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      pendingBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(disabledBtn!.disabled).toBe(true);
    expect(pendingBtn!.getAttribute("data-pending")).toBe("true");
    expect(onDisabled).not.toHaveBeenCalled();
    expect(onPending).not.toHaveBeenCalled();
  });

  it("replaces raw <button> tags in add-button.tsx and key-value-rows.tsx", async () => {
    const webRoot = process.cwd();
    const [addButtonSrc, kvSrc] = await Promise.all([
      readFile(join(webRoot, "components/settings/add-button.tsx"), "utf8"),
      readFile(join(webRoot, "components/settings/key-value-rows.tsx"), "utf8"),
    ]);

    expect(addButtonSrc).not.toMatch(/<button\b/u);
    expect(kvSrc).not.toMatch(/<button\b/u);
  });

  it("type='submit' submits its enclosing form", () => {
    const onSubmit = vi.fn((event: Event) => event.preventDefault());
    const host = mount(
      createElement(
        "form",
        { onSubmit },
        createElement(Button, { type: "submit" }, "Save"),
      ),
    );

    act(() => host.querySelector("button")!.click());
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("title is applied with the default render and composed into a custom render", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const host = mount(
      createElement(
        "div",
        null,
        createElement(Button, { title: "Plain tooltip" }, "Plain"),
        createElement(
          Button,
          {
            render: (props) =>
              createElement("button", { ...props, "data-custom": "yes" }),
            title: "Custom tooltip",
          },
          "Custom",
        ),
      ),
    );
    const [plain, custom] = [...host.querySelectorAll("button")];

    expect(plain!.getAttribute("title")).toBe("Plain tooltip");
    expect(custom!.getAttribute("data-custom")).toBe("yes");
    expect(custom!.getAttribute("title")).toBe("Custom tooltip");
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("isDisabled blocks onClick like disabled", () => {
    const onClick = vi.fn();
    const host = mount(
      createElement(Button, { isDisabled: true, onClick }, "No"),
    );
    const button = host.querySelector("button")!;

    act(() => button.click());
    expect(button.disabled).toBe(true);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("pairs filled primary and danger backgrounds with their contrasting text tokens", () => {
    const host = mount(
      createElement(
        "div",
        null,
        createElement(Button, { variant: "primary" }, "Go"),
        createElement(Button, { variant: "danger" }, "Delete"),
      ),
    );
    const [primary, danger] = [...host.querySelectorAll("button")].map((b) =>
      b.className.split(" "),
    );

    expect(primary).toEqual(
      expect.arrayContaining(["bg-primary-bg", "text-on-primary"]),
    );
    expect(danger).toEqual(
      expect.arrayContaining(["bg-danger", "text-on-danger"]),
    );
    expect([...primary!, ...danger!]).not.toContain("text-white");
  });
});
