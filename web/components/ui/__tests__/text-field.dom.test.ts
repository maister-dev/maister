// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SearchField,
  TextareaField,
  TextField,
} from "@/components/ui/text-field";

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

function setInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;

  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("UIA-06 web/components/ui/text-field.tsx", () => {
  it("supports TextField controlled & uncontrolled modes, datalist forwarding, and invalid FieldError", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onChange = vi.fn();

    const host = mount(
      createElement(
        "div",
        null,
        createElement(TextField, {
          "aria-label": "Env key",
          list: "env-suggestions",
          value: "NODE_ENV",
          onChange,
        }),
        createElement(TextField, {
          defaultValue: "initial",
          errorMessage: "Must be valid",
          invalid: true,
          label: "Alias",
          name: "alias",
          size: "sm",
        }),
      ),
    );

    const keyInput = host.querySelector<HTMLInputElement>(
      'input[aria-label="Env key"]',
    )!;

    expect(keyInput).not.toBeNull();
    expect(keyInput.value).toBe("NODE_ENV");
    expect(keyInput.getAttribute("list")).toBe("env-suggestions");
    expect(keyInput.className).toContain("h-9");
    expect(keyInput.className).toContain("rounded-lg");

    setInputValue(keyInput, "API_KEY");
    expect(onChange).toHaveBeenCalledWith("API_KEY");

    const aliasInput = host.querySelector<HTMLInputElement>(
      'input[name="alias"]',
    )!;

    expect(aliasInput.value).toBe("initial");
    expect(aliasInput.getAttribute("aria-invalid")).toBe("true");
    expect(aliasInput.className).toContain("h-8");
    expect(aliasInput.className).toContain("border-danger");
    expect(host.textContent).toContain("Must be valid");
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("supports SearchField typing and ClearButton invoking onChange('') and onClear", () => {
    const onClear = vi.fn();
    const seen: string[] = [];

    function Harness() {
      const [query, setQuery] = useState("hello");

      return createElement(SearchField, {
        "aria-label": "Search records",
        clearLabel: "Clear search",
        placeholder: "Search…",
        value: query,
        onChange: (next) => {
          seen.push(next);
          setQuery(next);
        },
        onClear,
      });
    }

    const host = mount(createElement(Harness));
    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;

    expect(input).not.toBeNull();
    expect(input.value).toBe("hello");

    setInputValue(input, "world");
    expect(input.value).toBe("world");
    expect(seen.at(-1)).toBe("world");

    const clearBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear search"]',
    );

    expect(clearBtn).not.toBeNull();
    act(() => {
      clearBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(input.value).toBe("");
    expect(seen.at(-1)).toBe("");
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("supports TextareaField multiline styling, controlled change, and invalid state", () => {
    const onChange = vi.fn();
    const host = mount(
      createElement(TextareaField, {
        errorMessage: "Required notes",
        invalid: true,
        label: "Notes",
        rows: 4,
        value: "draft",
        onChange,
      }),
    );

    const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;

    expect(textarea).not.toBeNull();
    expect(textarea.value).toBe("draft");
    expect(textarea.rows).toBe(4);
    expect(textarea.className).toContain("h-auto");
    expect(textarea.className).toContain("min-h-[72px]");
    expect(textarea.className).toContain("border-danger");
    expect(textarea.getAttribute("aria-invalid")).toBe("true");
    expect(host.textContent).toContain("Required notes");

    setInputValue(textarea, "updated");
    expect(onChange).toHaveBeenCalledWith("updated");
  });
});
