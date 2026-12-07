// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations:
    (ns?: string) => (key: string, values?: Record<string, unknown>) => {
      const prefix = ns ? `${ns}.` : "";

      if (!values) return `${prefix}${key}`;

      return `${prefix}${key}:${JSON.stringify(values)}`;
    },
}));

import {
  FrontmatterArtifactEditor,
  type FrontmatterArtifactEditorLabels,
} from "@/components/flows/artifact-editors/frontmatter-artifact-editor";
import { parseAgentDefinition } from "@/lib/agents/definition";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const r of roots.splice(0)) act(() => r.unmount());
  document.body.replaceChildren();
});

const labels: FrontmatterArtifactEditorLabels = {
  frontmatterHeading: "Frontmatter",
  bodyHeading: "Body",
  name: "Name",
  description: "Description",
  agentKind: "Deliverable kind",
  agentCompletion: "Completion contract",
  agentQualification: "Task qualification role",
  agentWorkspace: "Workspace",
  agentWorkspaceRef: "Workspace ref",
  agentMode: "Mode",
  agentTriggers: "Triggers",
  agentRiskTier: "Risk tier",
  agentMemory: "Agent memory",
  agentRunner: "Runner",
  agentRecommendedHeading: "Recommended",
  agentRecommendedRunner: "Recommended runner",
  agentRecommendedCronExpr: "Cron",
  agentRecommendedCronTz: "Timezone",
  agentRecommendedEvents: "Events",
  agentRecommendedMention: "Recommended mention trigger",
  agentCapabilityProfile: "Capability profile",
  agentAllSkills: "Use all package skills",
  agentProfileSkills: "Selected skills",
  agentProfileMcps: "Selected MCPs",
  agentCapabilityProfileInvalid: "Invalid capability profile",
  allowedPaths: "Allowed paths",
  forbiddenPaths: "Forbidden paths",
  allowedCommands: "Allowed commands",
  requireStructuredResponse: "Structured response",
  listHint: "One per line",
  guardrailNotice: "Advisory",
  malformedNotice: "Malformed",
  rawHeading: "Raw",
  agentSchemaWarning: "Agent invalid",
  subagentSchemaWarning: "Subagent invalid",
};

const agentWithSiblings = `---
name: watcher
description: Watches failures
workspace: none
mode: session
triggers: [cron, domain_event]
risk_tier: read_only
recommended:
  runner: claude-sonnet
  branch_base: release/v2
  executionPolicy:
    autoApply: permissions
  cron:
    expr: "0 9 * * 1-5"
    timezone: Europe/Berlin
  events:
    - run.failed
    - knowledge.record_changed
  mention: true
---
Watch failures carefully.
`;

function mountEditor(
  initial: string,
  readOnly = false,
): {
  node: HTMLDivElement;
  read: () => string;
} {
  let latest = initial;
  const node = document.createElement("div");
  const r = createRoot(node);

  roots.push(r);
  document.body.append(node);

  function Host() {
    const [value, setValue] = useState(initial);

    return createElement(FrontmatterArtifactEditor, {
      content: value,
      kind: "agent_definition",
      labels,
      readOnly,
      onChange: (next: string) => {
        latest = next;
        setValue(next);
      },
    });
  }

  act(() => r.render(createElement(Host)));

  return { node, read: () => latest };
}

describe("FrontmatterArtifactEditor schedules & event picker (RSF-18)", () => {
  it("renders CronScheduleBuilder and EventTriggerPicker constrained to AGENT_TRIGGER_EVENT_KINDS with unknown-token warning", () => {
    const { node } = mountEditor(agentWithSiblings);

    expect(
      node.querySelector('[data-testid="cron-builder-compact"]'),
    ).not.toBeNull();
    expect(
      node.querySelector('[data-testid="event-trigger-picker"]'),
    ).not.toBeNull();

    // Internal projection event is NOT offered as a picker option
    expect(
      node.querySelector(
        '[data-testid="event-option-knowledge.record_changed"]',
      ),
    ).toBeNull();
    // Lenient warning badge surfaces the legacy unknown token already in the draft
    expect(
      node.querySelector('[data-testid="event-unknown-warning"]')?.textContent,
    ).toContain("knowledge.record_changed");
  });

  it("edits recommended.cron (preserving spaces while typing & allowClear), events, and eventFilters while preserving sibling keys (branch_base, executionPolicy, runner, mention)", async () => {
    const { node, read } = mountEditor(agentWithSiblings);

    // Toggle raw cron editor and type a space-separated 5-field cron expression
    const toggleRaw = node.querySelector<HTMLButtonElement>(
      '[data-testid="cron-compact-toggle-raw"]',
    )!;

    await act(async () => toggleRaw.click());
    await act(async () =>
      node
        .querySelector<HTMLButtonElement>('[data-testid="cron-mode-cron"]')!
        .click(),
    );
    const rawCronInput = node.querySelector<HTMLInputElement>(
      '[data-testid="cron-raw-input"] input',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;

    // Trailing space must NOT be stripped mid-typing
    await act(async () => {
      setter.call(rawCronInput, "0 ");
      rawCronInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(rawCronInput.value).toBe("0 ");

    await act(async () => {
      setter.call(rawCronInput, "15 8 * * 1-5");
      rawCronInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Remove the invalid legacy token chip so parsed frontmatter validates cleanly
    const removeUnknown = node.querySelector<HTMLButtonElement>(
      '[data-testid="event-remove-chip-knowledge.record_changed"]',
    )!;

    await act(async () => removeUnknown.click());

    // Add gate.failed and toggle actorTypes=agent filter
    const gateBtn = node.querySelector<HTMLButtonElement>(
      '[data-testid="event-option-gate.failed"]',
    )!;

    await act(async () => gateBtn.click());

    await act(async () =>
      node
        .querySelector<HTMLButtonElement>(
          '[data-testid="event-filters-toggle"]',
        )!
        .click(),
    );
    await act(async () =>
      node
        .querySelector<HTMLButtonElement>(
          '[data-testid="event-filter-actor-agent"]',
        )!
        .click(),
    );

    const parsed = parseAgentDefinition("pkg:watcher", read());

    expect(parsed.recommended?.runner).toBe("claude-sonnet");
    expect(parsed.recommended?.branch_base).toBe("release/v2");
    expect(parsed.recommended?.executionPolicy).toEqual({
      autoApply: "permissions",
    });
    expect(parsed.recommended?.mention).toBe(true);
    expect(parsed.recommended?.cron).toEqual({
      expr: "15 8 * * 1-5",
      timezone: "Europe/Berlin",
    });
    expect(parsed.recommended?.events).toEqual(["run.failed", "gate.failed"]);
    expect(parsed.recommended?.eventFilters).toEqual({
      actorTypes: ["agent"],
    });

    // Clear recommended.cron via allowClear button
    await act(async () =>
      node.querySelector<HTMLButtonElement>('[data-testid="cron-clear"]')!.click(),
    );
    const afterClear = parseAgentDefinition("pkg:watcher", read());

    expect(afterClear.recommended?.cron).toBeUndefined();
    expect(afterClear.recommended?.branch_base).toBe("release/v2");

    // Backspacing cron text or picking timezone with empty cron never writes invalid `{ expr: "", timezone }`
    const tzInput = node.querySelector<HTMLInputElement>(
      '[data-testid="timezone-combobox"] input[role="combobox"]',
    )!;

    await act(async () => {
      tzInput.focus();
      setter.call(tzInput, "Europe/Moscow");
      tzInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const moscowOption = [...document.querySelectorAll('[role="option"]')].find(
      (el) => el.textContent?.includes("Europe/Moscow"),
    ) as HTMLElement | undefined;

    expect(moscowOption).toBeDefined();
    await act(async () => moscowOption!.click());

    expect(
      node.querySelector('[data-testid="agent-schema-warning"]'),
    ).toBeNull();
    const afterTzOnly = parseAgentDefinition("pkg:watcher", read());

    expect(afterTzOnly.recommended?.cron).toBeUndefined();

    // Removing the last selected event drops eventFilters from YAML (valid frontmatter),
    // and selecting a replacement event restores those filters seamlessly.
    await act(async () =>
      node
        .querySelector<HTMLButtonElement>('[data-testid="event-option-run.failed"]')!
        .click(),
    );
    await act(async () =>
      node
        .querySelector<HTMLButtonElement>('[data-testid="event-option-gate.failed"]')!
        .click(),
    );
    const afterZeroEvents = parseAgentDefinition("pkg:watcher", read());

    expect(afterZeroEvents.recommended?.events).toBeUndefined();
    expect(afterZeroEvents.recommended?.eventFilters).toBeUndefined();

    await act(async () =>
      node
        .querySelector<HTMLButtonElement>('[data-testid="event-option-task.created"]')!
        .click(),
    );
    const afterSwap = parseAgentDefinition("pkg:watcher", read());

    expect(afterSwap.recommended?.events).toEqual(["task.created"]);
    expect(afterSwap.recommended?.eventFilters).toEqual({
      actorTypes: ["agent"],
    });
  });

  it("keeps controls inert when readOnly=true without mutating content", async () => {
    const { node, read } = mountEditor(agentWithSiblings, true);
    const before = read();

    const gateBtn = node.querySelector<HTMLButtonElement>(
      '[data-testid="event-option-gate.failed"]',
    );

    expect(gateBtn).not.toBeNull();
    expect(gateBtn?.disabled).toBe(true);
    await act(async () => gateBtn!.click());

    const tzInput = node.querySelector<HTMLInputElement>(
      '[data-testid="timezone-combobox"] input[role="combobox"]',
    );

    expect(tzInput?.readOnly).toBe(true);
    await act(async () => {
      tzInput?.focus();
      tzInput?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(read()).toBe(before);
  });
});
