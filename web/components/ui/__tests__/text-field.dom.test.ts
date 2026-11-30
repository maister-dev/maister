// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement, createRef, useState } from "react";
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

  it("preserves native date, time and number inputs and number constraints", () => {
    const host = mount(
      createElement(
        "form",
        null,
        createElement(TextField, {
          defaultValue: "2026-12-01",
          label: "Date",
          name: "date",
          type: "date",
        }),
        createElement(TextField, {
          defaultValue: "2026-12-01T09:30",
          label: "Starts at",
          name: "starts",
          type: "datetime-local",
        }),
        createElement(TextField, {
          defaultValue: "9",
          label: "Limit",
          max: 8,
          min: 2,
          name: "limit",
          step: 2,
          type: "number",
        }),
      ),
    );

    expect(host.querySelector<HTMLInputElement>('[name="date"]')?.type).toBe(
      "date",
    );
    expect(host.querySelector<HTMLInputElement>('[name="starts"]')?.type).toBe(
      "datetime-local",
    );

    const limit = host.querySelector<HTMLInputElement>('[name="limit"]')!;

    expect(limit.min).toBe("2");
    expect(limit.max).toBe("8");
    expect(limit.step).toBe("2");
    expect(limit.validity.rangeOverflow).toBe(true);
    expect(limit.validity.stepMismatch).toBe(true);
    expect(new FormData(host.querySelector("form")!).get("starts")).toBe(
      "2026-12-01T09:30",
    );
  });

  it("UT-UIB-02 links an adorned input to its label and error and forwards focus", () => {
    const inputRef = createRef<HTMLInputElement>();

    function Password() {
      const [visible, setVisible] = useState(false);

      return createElement(TextField, {
        autoFocus: true,
        endContent: createElement(
          "button",
          { type: "button", onClick: () => setVisible(!visible) },
          "Show password",
        ),
        errorMessage: "Too short",
        inputRef,
        label: "Password",
        startContent: createElement("span", { "aria-hidden": true }, "•"),
        type: visible ? "text" : "password",
      });
    }

    const host = mount(createElement(Password));
    const input = host.querySelector<HTMLInputElement>("input")!;

    expect(inputRef.current).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.labels?.[0].textContent).toBe("Password");
    expect(input.getAttribute("aria-invalid")).toBe("true");

    const error = host.querySelector('[role="alert"]');

    expect(error?.textContent).toBe("Too short");
    expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(
      error?.closest("[id]")?.id,
    );
    expect(input.parentElement?.className).toContain(
      "focus-within:border-danger",
    );
    expect(input.classList.contains("data-[invalid=true]:outline-none")).toBe(
      true,
    );
    expect(input.classList.contains("data-[invalid=true]:ring-offset-0")).toBe(
      true,
    );

    const toggle = host.querySelector("button")!;

    toggle.focus();
    expect(document.activeElement).toBe(toggle);
    act(() => toggle.click());
    expect(input.type).toBe("text");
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
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Required notes",
    );

    setInputValue(textarea, "updated");
    expect(onChange).toHaveBeenCalledWith("updated");
  });

  it("errorMessage alone marks the field invalid and renders the error", () => {
    // React Aria's FieldError renders nothing unless the field is invalid.
    const host = mount(
      createElement(TextField, {
        errorMessage: "Slug already taken",
        label: "Slug",
        name: "slug",
      }),
    );
    const input = host.querySelector<HTMLInputElement>('input[name="slug"]')!;

    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.className).toContain("border-danger");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Slug already taken",
    );
  });

  it("uncontrolled typing submits the typed value", () => {
    const host = mount(
      createElement(
        "form",
        null,
        createElement(TextField, { label: "Name", name: "name" }),
      ),
    );
    const input = host.querySelector<HTMLInputElement>('input[name="name"]')!;

    setInputValue(input, "Ada");
    expect(new FormData(host.querySelector("form")!).get("name")).toBe("Ada");
  });

  it("disabled and readOnly reach the native input", () => {
    const host = mount(
      createElement(
        "div",
        null,
        createElement(TextField, { "aria-label": "Locked", disabled: true }),
        createElement(TextField, { "aria-label": "Shown", readOnly: true }),
      ),
    );

    expect(
      host.querySelector<HTMLInputElement>('input[aria-label="Locked"]')!
        .disabled,
    ).toBe(true);
    expect(
      host.querySelector<HTMLInputElement>('input[aria-label="Shown"]')!
        .readOnly,
    ).toBe(true);
  });

  it("SearchField: invalid swaps the amber focus ring for danger; Enter submits; Escape clears", () => {
    const onSubmit = vi.fn();
    const onClear = vi.fn();
    const host = mount(
      createElement(SearchField, {
        "aria-label": "Search",
        defaultValue: "flows",
        errorMessage: "Too short",
        onClear,
        onSubmit,
      }),
    );
    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    const group = input.parentElement!;

    expect(group.className).toContain("focus-within:border-danger");
    expect(group.className).not.toContain("focus-within:border-amber");

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }),
      );
    });
    expect(onSubmit).toHaveBeenCalledWith("flows");

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
      );
    });
    expect(input.value).toBe("");
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});
