// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

import {
  CloneErrorBlock,
  NewProjectForm,
} from "@/components/projects/new-project-form";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.replaceChildren();
});

describe("CloneErrorBlock focus contract", () => {
  it("moves focus to the typed alert when an error appears", async () => {
    const container = document.createElement("div");

    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(CloneErrorBlock, {
          cloneDetail: undefined,
          cloneReason: undefined,
          errorCode: "CONFIG",
          repoUrl: "",
        }),
      );
    });

    const alert = container.querySelector('[role="alert"]');

    expect(alert).not.toBeNull();
    expect(alert?.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(alert);

    await act(async () => root.unmount());
  });
});

it("announces embedded credentials without echoing them and links invalid task key feedback", async () => {
  const container = document.createElement("div");

  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => root.render(createElement(NewProjectForm)));
    const url = container.querySelector<HTMLInputElement>(
      'input[name="repoUrl"]',
    )!;
    const key = container.querySelector<HTMLInputElement>(
      'input[name="taskKey"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;

    await act(async () => {
      setter.call(url, "https://user:fixture-secret@example.test/repo.git");
      url.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      setter.call(key, "A");
      key.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "warnUrlCreds",
    );
    expect(container.textContent).not.toContain("fixture-secret");
    expect(url.hasAttribute("aria-invalid")).toBe(false);
    expect(key.getAttribute("aria-invalid")).toBe("true");
    const description = (key.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent);

    expect(description).toContain("taskKeyFormatHint");
  } finally {
    await act(async () => root.unmount());
  }
});
