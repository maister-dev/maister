// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

import {
  IsolationPolicyField,
  parseIsolationPolicyDraft,
} from "@/components/settings/isolation-policy-field";

let root: Root | undefined;
let host: HTMLDivElement | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
});

function findModeSelect(): HTMLSelectElement {
  const select = Array.from(host?.querySelectorAll("select") ?? []).find(
    (el) => Array.from(el.options).some((opt) => opt.value === "v:explicit"),
  );

  if (!select) throw new Error("Mode selector is missing");

  return select;
}

function selectMode(mode: "inherit" | "explicit"): void {
  const select = findModeSelect();
  const valueSetter = Object.getOwnPropertyDescriptor(
    HTMLSelectElement.prototype,
    "value",
  )?.set;

  act(() => {
    valueSetter?.call(select, `v:${mode}`);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("IsolationPolicyField", () => {
  it("initializes a valid non-empty restriction when switching to explicit mode", async () => {
    const changes: string[] = [];

    function Harness() {
      const [value, setValue] = useState("null");

      return createElement(IsolationPolicyField, {
        isPlatformRoot: true,
        value,
        onChange: (next) => {
          changes.push(next);
          setValue(next);
        },
      });
    }

    await act(async () => root?.render(createElement(Harness)));

    expect(host?.textContent).toContain("isolationNoRestriction");
    expect(host?.textContent).not.toContain("isolationInherit");

    selectMode("explicit");

    expect(changes).toHaveLength(1);
    const parsed = parseIsolationPolicyDraft(changes[0]!);

    expect(parsed).toEqual({ workspace: "worktree" });
    expect(host?.querySelector("textarea")).not.toBeNull();
  });

  it("keeps JSON parse errors visible, auto-opens details, and leaves mode selector enabled", async () => {
    function Harness({ initialValue }: { initialValue: string }) {
      const [value, setValue] = useState(initialValue);

      return createElement(IsolationPolicyField, {
        inheritedHint: "isolationRunnerCeilingHint",
        value,
        onChange: setValue,
      });
    }

    await act(async () =>
      root?.render(createElement(Harness, { initialValue: "{invalid" })),
    );

    expect(host?.textContent).toContain("isolationInherit");
    expect(host?.textContent).toContain("isolationRunnerCeilingHint");
    expect(host?.querySelector('[role="alert"]')?.textContent).toBe(
      "isolationInvalidJson",
    );
    expect(host?.querySelector("details")?.hasAttribute("open")).toBe(true);

    const modeSelect = findModeSelect();

    expect(modeSelect.disabled).toBe(false);

    selectMode("inherit");

    expect(host?.querySelector('[role="alert"]')).toBeNull();
    expect(host?.querySelector("textarea")).toBeNull();
  });

  it("rejects empty object {} drafts as invalid JSON policy", async () => {
    expect(() => parseIsolationPolicyDraft("{}")).toThrow();

    await act(async () =>
      root?.render(
        createElement(IsolationPolicyField, {
          value: "{}",
          onChange: () => {},
        }),
      ),
    );

    expect(host?.querySelector('[role="alert"]')?.textContent).toBe(
      "isolationInvalidJson",
    );
    expect(host?.querySelector("details")?.hasAttribute("open")).toBe(true);
  });
});
