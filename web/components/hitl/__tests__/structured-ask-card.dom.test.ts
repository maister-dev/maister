// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { structuredAskSchema } from "@/lib/structured-ask";

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("R1-11 keeps intentional edits across mounts, fills untouched recommendations, and freezes a token answer", async () => {
  const { StructuredAskCard } = await import("../structured-ask-card");
  const schema = structuredAskSchema.parse({
    kind: "structured_ask",
    version: 1,
    sections: [
      {
        title: "Rollout",
        questions: [
          {
            id: "notify",
            type: "boolean",
            label: "Notify?",
            required: true,
            recommended: true,
          },
          {
            id: "capacity",
            type: "number",
            label: "Capacity",
            required: true,
            defaultValue: 0,
          },
        ],
      },
    ],
  });
  const submit = vi.fn(async () => undefined);
  const props = {
    schema,
    title: "Release decision",
    requestKey: "fixture",
    userId: "owner",
    submit,
  };
  const host = document.createElement("div");

  document.body.append(host);
  let root = createRoot(host);
  const toggle = (value: string) => {
    const button = host.querySelector<HTMLElement>(
      '[data-testid="structured-ask-' + value + '"]',
    );

    if (!button) throw new Error("Missing control " + value);
    button.click();
  };

  try {
    await act(async () => root.render(createElement(StructuredAskCard, props)));
    await act(async () => toggle("notify-no"));
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(createElement(StructuredAskCard, props)));
    expect(
      host
        .querySelector('[data-testid="structured-ask-notify-no"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
    await act(async () => toggle("recommendations"));
    await act(async () =>
      host
        .querySelector("form")
        ?.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        ),
    );
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      answers: { notify: false, capacity: 0 },
    });

    await act(async () =>
      root.render(
        createElement(StructuredAskCard, {
          ...props,
          answer: {
            response: { answers: { notify: false, capacity: 0 } },
            note: "A real note",
            attribution: {
              version: 1,
              answeredVia: "personal_token",
              ownerUserId: "owner",
              tokenId: "token",
              tokenLabel: "Terminal",
            },
          },
        }),
      ),
    );
    expect(host.querySelector("form")).toBeNull();
    expect(host.querySelector("details[open]")).toBeNull();
    expect(host.textContent).toContain("viaToken");
    expect(host.textContent).toContain("A real note");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
  }
});
