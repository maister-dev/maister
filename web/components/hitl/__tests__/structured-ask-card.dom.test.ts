// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { structuredAskSchema, versionedStructuredAskPublicationSchema } from "@/lib/structured-ask";

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("R1-10 keeps intentional edits across mounts, fills untouched recommendations, and freezes a token answer", async () => {
  const { StructuredAskCard } = await import("../structured-ask-card");
  const schema = structuredAskSchema.parse({
    kind: "structured_ask",
    version: 1,
    contextRefs: [
      { kind: "hunk", path: "src/deploy.ts", startLine: 4, endLine: 5 },
    ],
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
    runId: "fixture-run",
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
    const diff = host.querySelector<HTMLAnchorElement>("a[href*='context']");

    expect(diff?.pathname).toBe("/work/runs/fixture-run/asks/fixture/context");
    expect(Object.fromEntries(new URL(diff!.href).searchParams)).toEqual({
      path: "src/deploy.ts",
      startLine: "4",
      endLine: "5",
    });
    await act(async () => toggle("notify-no"));
    await act(async () => root.unmount());
    root = createRoot(host);
    const { contextRefs: _stale, ...refreshedSchema } = schema;

    await act(async () =>
      root.render(
        createElement(StructuredAskCard, { ...props, schema: refreshedSchema }),
      ),
    );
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

it("a media declaration retains its answer draft when its projected context changes", async () => {
  const { StructuredAskCard } = await import("../structured-ask-card");
  const render = (withContext: boolean) => versionedStructuredAskPublicationSchema.parse({
    kind: "structured_ask",
    version: 2,
    sections: [{
      title: "Review",
      questions: [{
        id: "approve", label: "Approve?", type: "boolean", required: true,
        ...(withContext ? { contextRefs: [{ kind: "task", key: "SHOP-42" }] } : {}),
      }],
    }],
  });
  const submit = vi.fn(async () => undefined);
  const common = { userId: "owner", requestKey: "r3-draft", declarationFingerprint: "immutable-r3-declaration", submit };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(StructuredAskCard, { ...common, schema: render(true) })));
    expect(host.querySelector('a[href="/work/tasks/by-key/SHOP-42"]')).not.toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="structured-ask-approve-no"]')?.click());
    await act(async () => root.render(createElement(StructuredAskCard, { ...common, schema: render(false) })));
    expect(host.querySelector('a[href="/work/tasks/by-key/SHOP-42"]')).toBeNull();
    await act(async () => host.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(submit).toHaveBeenCalledExactlyOnceWith({ answers: { approve: false } });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
  }
});
