// @vitest-environment jsdom

import type { Root } from "react-dom/client";
import type {
  AdapterReadinessCause,
  AdapterReadinessSummary,
  RailRunnerDTO,
} from "@/lib/acp-runners/readiness-summary";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  RunnersReadinessRailView,
  type RunnersReadinessLabels,
} from "@/components/chrome/runners-readiness-rail";

const labels: RunnersReadinessLabels = {
  heading: "Runners readiness",
  none: "No adapters available",
  noneConfigured: "No runners configured",
  enabledLabel: "Enabled",
  disabledLabel: "Disabled",
  configureCta: "Configure in Settings",
  readiness: { Ready: "Ready", NotReady: "Not ready", Unknown: "Unknown" },
  steering: "Steering",
  steeringHint: "Adapter advertises steering",
};

const causeLabels: Record<AdapterReadinessCause, string> = {
  ready: "Ready",
  no_runner: "No runner configured",
  all_disabled: "All runners disabled",
  not_ready: "Runner not ready",
  diagnostics_unavailable: "Supervisor diagnostics unavailable",
  binary_unavailable: "Runner not ready",
};

function dto(over: Partial<RailRunnerDTO> = {}): RailRunnerDTO {
  return {
    id: "r1",
    capabilityAgent: "claude",
    model: "claude-sonnet-4-6",
    providerKind: "anthropic",
    enabled: true,
    readinessStatus: "Ready",
    firstReason: null,
    ...over,
  };
}

function summary(
  over: Partial<AdapterReadinessSummary> = {},
): AdapterReadinessSummary {
  return {
    adapter: "claude",
    state: "green",
    cause: "ready",
    detail: null,
    runners: [],
    steering: null,
    ...over,
  };
}

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

function render(props: {
  adapters: AdapterReadinessSummary[];
  isAdmin: boolean;
}): void {
  if (root) act(() => root?.unmount());

  const host = document.createElement("div");

  document.body.replaceChildren(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      createElement(RunnersReadinessRailView, {
        ...props,
        causeLabels,
        labels,
      }),
    ),
  );
}

async function show(adapter: string): Promise<HTMLElement> {
  const trigger = [
    ...document.querySelectorAll<HTMLButtonElement>("button"),
  ].find((node) => node.getAttribute("aria-label")?.startsWith(adapter + ":"));

  expect(trigger, adapter + " readiness trigger").toBeDefined();
  await act(async () => trigger!.click());

  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');

  expect(dialog).not.toBeNull();

  return dialog!;
}

describe("RunnersReadinessRailView", () => {
  it("renders a row per configured runner with aria-labelled enabled + readiness indicators", async () => {
    render({
      isAdmin: false,
      adapters: [
        summary({
          runners: [
            dto({
              id: "a",
              model: "claude-sonnet-4-6",
              providerKind: "anthropic",
            }),
            dto({
              id: "b",
              model: "glm-5.1",
              providerKind: "anthropic_compatible",
            }),
          ],
        }),
      ],
    });

    const html = (await show("claude")).innerHTML;

    expect(html).toContain("claude-sonnet-4-6");
    expect(html).toContain("glm-5.1");
    expect(html).toContain("anthropic_compatible");
    expect(html).toContain('aria-label="Ready"');
    expect(html).toContain('aria-label="Enabled"');
  });

  it("shows the firstReason text for a not-ready runner", async () => {
    render({
      isAdmin: false,
      adapters: [
        summary({
          adapter: "gemini",
          state: "amber",
          cause: "not_ready",
          detail: "needs key",
          runners: [
            dto({
              id: "g",
              capabilityAgent: "gemini",
              model: "gemini-2.0",
              providerKind: "google_gemini",
              readinessStatus: "NotReady",
              firstReason: "GEMINI_API_KEY is missing",
            }),
          ],
        }),
      ],
    });

    const html = (await show("gemini")).innerHTML;

    expect(html).toContain("GEMINI_API_KEY is missing");
    expect(html).toContain('aria-label="Not ready"');
  });

  // ADR-182: an icon + label, shown only for an advertised family.
  it("shows the Steering glyph only when the family advertises steering", async () => {
    render({
      isAdmin: false,
      adapters: [
        summary({ adapter: "claude", steering: true }),
        summary({ adapter: "codex", steering: false }),
        summary({ adapter: "gemini", steering: null }),
      ],
    });

    const html = (await show("claude")).innerHTML;

    expect(html).toContain('data-testid="runner-steering-claude"');
    expect(html).toContain('title="Adapter advertises steering"');
    expect(html).toContain(">Steering<");
    render({
      adapters: [summary({ adapter: "codex", steering: false })],
      isAdmin: false,
    });
    expect((await show("codex")).innerHTML).not.toContain(
      "runner-steering-codex",
    );
    render({
      adapters: [summary({ adapter: "gemini", steering: null })],
      isAdmin: false,
    });
    expect((await show("gemini")).innerHTML).not.toContain(
      "runner-steering-gemini",
    );
  });

  it("renders the empty state for an adapter with no runners", async () => {
    render({
      isAdmin: false,
      adapters: [
        summary({ adapter: "opencode", state: "amber", cause: "no_runner" }),
      ],
    });

    const html = (await show("opencode")).innerHTML;

    expect(html).toContain("No runners configured");
  });

  it("only offers the settings link inside the admin popover", async () => {
    const adapters = [summary({ runners: [dto()] })];

    render({ adapters, isAdmin: true });
    const adminHtml = (await show("claude")).innerHTML;

    render({ adapters, isAdmin: false });
    const memberHtml = (await show("claude")).innerHTML;

    expect(adminHtml).toContain('href="/settings"');
    expect(adminHtml).toContain("Configure in Settings");
    expect(memberHtml).not.toContain('href="/settings"');
    expect(memberHtml).not.toContain("Configure in Settings");
  });

  it("never renders provider secret references", async () => {
    render({
      isAdmin: true,
      adapters: [
        summary({
          adapter: "codex",
          runners: [dto({ providerKind: "openai_compatible" })],
        }),
      ],
    });

    const html = (await show("codex")).innerHTML;

    expect(html).toContain("openai_compatible");
    expect(html).not.toContain("env:");
    expect(html).not.toContain("authToken");
    expect(html).not.toContain("apiKey");
  });

  it("shows disabled runners with the disabled indicator, not the empty state", async () => {
    render({
      isAdmin: false,
      adapters: [
        summary({
          adapter: "gemini",
          state: "amber",
          cause: "all_disabled",
          runners: [dto({ id: "g", enabled: false })],
        }),
      ],
    });

    const html = (await show("gemini")).innerHTML;

    expect(html).toContain('aria-label="Disabled"');
    expect(html).not.toContain("No runners configured");
  });

  it("keeps a deterministic accessible trigger name and associates the opened dialog", async () => {
    render({
      adapters: [
        summary({
          adapter: "gemini",
          state: "amber",
          cause: "not_ready",
          detail: "needs key",
          runners: [dto({ id: "g", capabilityAgent: "gemini" })],
        }),
      ],
      isAdmin: false,
    });

    const trigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label="gemini: Runner not ready: needs key"]',
    );

    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    const dialog = await show("gemini");

    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(trigger?.getAttribute("aria-controls")).toBe(dialog.id);
  });

  it("exposes no closed content and restores focus from the settings link on Escape", async () => {
    render({ adapters: [summary({ runners: [dto()] })], isAdmin: true });

    expect(document.querySelector('[role="dialog"]')).toBeNull();

    const trigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label="claude: Ready"]',
    )!;

    act(() => trigger?.focus());
    const dialog = await show("claude");
    const link = dialog.querySelector<HTMLAnchorElement>(
      'a[href="/settings"]',
    )!;

    act(() => link.focus());
    expect(document.activeElement).toBe(link);
    expect(document.activeElement).not.toBe(trigger);
    await act(async () =>
      link.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
      ),
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => {
      await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    });
  });
});
