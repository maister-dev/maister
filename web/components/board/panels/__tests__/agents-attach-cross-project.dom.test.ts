// @vitest-environment jsdom

import type {
  AttachedAgentRow,
  AgentRecommendedView,
} from "@/components/board/panels/agents-attach-panel";

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

// Resolve through the REAL catalog, and throw on a miss: a key that is not in
// `en.json` fails the render, so these cases double as proof that every key
// added for this axis is actually consumed by the component.
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations:
    (namespace: string) =>
    (key: string): string => {
      const catalog = en as unknown as Record<string, unknown>;
      let current: unknown = catalog[namespace];

      for (const part of key.split(".")) {
        if (current && typeof current === "object") {
          current = (current as Record<string, unknown>)[part];
        } else {
          current = undefined;
          break;
        }
      }

      if (typeof current !== "string") {
        throw new Error(`missing en.json key: ${namespace}.${key}`);
      }

      return current;
    },
}));

import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import { AttachEditModal } from "@/components/board/panels/agents-attach-edit-modal";

const copy = en.agentsAttach as unknown as Record<string, string>;

const REACH_KEYS = [
  "crossProjectSection",
  "crossProjectToggle",
  "crossProjectAdmits",
  "crossProjectDenies",
  "crossProjectInert",
  "crossProjectActive",
] as const;

function buildRow(over?: {
  enabled?: boolean;
  crossProjectReach?: boolean;
}): AttachedAgentRow {
  const recommended: AgentRecommendedView | null = null;

  return {
    linkId: "link-1",
    enabled: over?.enabled ?? true,
    runnerOverrideId: null,
    branchBase: null,
    executionPolicyOverride: null,
    config: null,
    canReadBrain: false,
    canWriteBrain: false,
    memoryEnabled: false,
    crossProjectReach: over?.crossProjectReach ?? false,
    schedulesRevision: 1,
    schedules: [],
    agent: {
      id: "core:triager",
      name: "triager",
      packageName: "core",
      workspace: "none",
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      enabled: true,
      quarantinedAt: null,
      flowRef: null,
      recommended,
      configSchema: null,
      effectiveMcps: [],
    },
  };
}

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

function render(row: AttachedAgentRow): HTMLElement {
  const host = document.createElement("div");

  document.body.appendChild(host);
  const mounted = createRoot(host);

  root = mounted;
  act(() =>
    mounted.render(
      createElement(AttachEditModal, {
        slug: "proj",
        row,
        runners: [],
        eventKinds: [],
        onClose() {},
        onSaved() {},
      }),
    ),
  );

  return document.querySelector<HTMLElement>('[role="dialog"]')!;
}

function reachInput(dialog: HTMLElement): HTMLInputElement {
  return dialog.querySelector<HTMLInputElement>(
    '[data-testid="cross-project-reach"] input[type="checkbox"]',
  )!;
}

describe("AttachEditModal cross-project reach (ADR-156)", () => {
  it("exposes a labelled toggle beside the memory axis", () => {
    const html = render(buildRow());

    const section = html.querySelector(
      '[data-testid="cross-project-section"]',
    )!;
    const brain = html.querySelector('[data-testid="brain-section"]')!;
    const input = reachInput(html);
    const associatedLabel = input
      .getAttribute("aria-labelledby")
      ?.split(" ")
      .map((id) => document.getElementById(id)?.textContent)
      .join(" ");

    expect(section.textContent).toContain(copy.crossProjectSection);
    expect(associatedLabel || input.labels?.[0]?.textContent).toContain(
      copy.crossProjectToggle,
    );
    expect(
      brain.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("names BOTH what the grant admits and what it never admits", () => {
    const html = render(buildRow());

    expect(html.textContent).toContain(copy.crossProjectAdmits);
    expect(html.textContent).toContain(copy.crossProjectDenies);
    // The admitted set is read + comment + relate…
    for (const admitted of [
      "read tasks",
      "create tasks",
      "comments",
      "relations",
    ]) {
      expect(copy.crossProjectAdmits).toContain(admitted);
    }
    // …and every deliberate exclusion is named, not implied by omission.
    for (const denied of [
      "runs",
      "triage",
      "editing existing tasks",
      "HITL",
      "catalogs",
      "Brain",
      "memory",
    ]) {
      expect(copy.crossProjectDenies).toContain(denied);
    }
  });

  it("renders INERT with its reason when the attachment is not enabled", () => {
    const html = render(buildRow({ enabled: false, crossProjectReach: true }));
    const input = reachInput(html);

    expect(input.disabled).toBe(true);
    // Disabled WITH the reason, and never the live-grant affirmation.
    expect(html.textContent).toContain(copy.crossProjectInert);
    expect(html.textContent).not.toContain(copy.crossProjectActive);
    // The stored grant is still shown truthfully rather than faked to off.
    expect(input.checked).toBe(true);
  });

  it("stays editable and shows the live-grant check when the attachment is enabled", () => {
    const html = render(buildRow({ enabled: true, crossProjectReach: true }));
    const input = reachInput(html);

    expect(input.disabled).toBe(false);
    expect(html.textContent).toContain(copy.crossProjectActive);
    expect(html.textContent).toContain("✓");
    expect(html.textContent).not.toContain(copy.crossProjectInert);
    // Async/state result is announced, not only coloured.
    expect(html.querySelector('[aria-live="polite"]')?.textContent).toContain(
      copy.crossProjectActive,
    );
  });

  it("carries every reach key in EN and RU with real RU copy", () => {
    const enNs = en.agentsAttach as unknown as Record<string, string>;
    const ruNs = ru.agentsAttach as unknown as Record<string, string>;

    for (const key of REACH_KEYS) {
      expect(enNs[key], `en.agentsAttach.${key}`).toBeTruthy();
      expect(ruNs[key], `ru.agentsAttach.${key}`).toBeTruthy();
      expect(ruNs[key], `ru.agentsAttach.${key} is untranslated`).not.toBe(
        enNs[key],
      );
    }
  });
});
