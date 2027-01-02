// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (ns?: string) => (key: string) =>
    ns ? `${ns}.${key}` : key,
}));

import {
  FrontmatterArtifactEditor,
  type FrontmatterArtifactEditorLabels,
} from "@/components/flows/artifact-editors/frontmatter-artifact-editor";
import { validateArtifactContent } from "@/lib/flows/artifact-validate";
import { parseAgentDefinition } from "@/lib/agents/definition";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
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

const content = `---
name: reviewer
description: Reviews changes
workspace: repo_read
workspace_ref: trigger
mode: session
triggers: [manual]
risk_tier: read_only
capability_profile:
  mcps: [github]
---
Review the change.
`;

describe("FrontmatterArtifactEditor capability profile", () => {
  it("IT-OPA-06 changes kind and completion atomically while preserving workspace and body", () => {
    const initial = content.replace(
      "capability_profile:\n  mcps: [github]\n",
      "",
    );
    const drafts: string[] = [];
    const node = document.createElement("div");
    const root = createRoot(node);

    roots.push(root);
    document.body.append(node);
    function Host() {
      const [value, setValue] = useState(initial);

      return createElement(FrontmatterArtifactEditor, {
        content: value,
        kind: "agent_definition",
        labels,
        onChange: (next: string) => {
          drafts.push(next);
          setValue(next);
        },
      });
    }
    act(() => root.render(createElement(Host)));
    const field = [
      ...node.querySelectorAll<HTMLButtonElement>(
        'button[aria-haspopup="listbox"]',
      ),
    ].find((button) =>
      (button.getAttribute("aria-labelledby") ?? "")
        .split(" ")
        .map((id) => document.getElementById(id)?.textContent)
        .includes(labels.agentKind),
    );

    expect(field).toBeTruthy();
    for (const kind of ["operational", "code_delivery"]) {
      act(() => field!.click());
      const option = document.querySelector<HTMLElement>(
        `[role="option"][data-key="v:${kind}"]`,
      );

      act(() => option!.click());
      const parsed = parseAgentDefinition("test:reviewer", drafts.at(-1)!);

      expect(parsed.prompt).toBe(
        parseAgentDefinition("test:reviewer", initial).prompt,
      );
      expect(parsed).toMatchObject({
        kind,
        completion:
          kind === "operational" ? { contract: "operational_v1" } : null,
        workspace: "repo_read",
        workspaceRef: "trigger",
      });
    }
    expect(drafts).toHaveLength(2);
  });

  it("projects invalid JSON into canonical draft content and recovers on valid input", () => {
    let latest = content;
    const node = document.createElement("div");
    const root = createRoot(node);

    roots.push(root);
    document.body.append(node);

    function Host() {
      const [value, setValue] = useState(content);

      return createElement(FrontmatterArtifactEditor, {
        content: value,
        kind: "agent_definition",
        labels,
        onChange: (next: string) => {
          latest = next;
          setValue(next);
        },
      });
    }

    act(() => root.render(createElement(Host)));
    const textarea = node.querySelector<HTMLTextAreaElement>(
      '[data-testid="agent-capability-profile"] textarea',
    );

    expect(textarea).not.toBeNull();
    if (!textarea) throw new Error("capability profile field missing");

    const change = (next: string): void => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set;

      if (!setter) throw new Error("textarea value setter missing");
      setter.call(textarea, next);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    };

    act(() => {
      change("{broken");
    });

    const describedBy = (textarea.getAttribute("aria-describedby") ?? "")
      .split(/\s+/u)
      .map((id) => document.getElementById(id)?.textContent);

    expect(
      describedBy.some((message) =>
        message?.includes("Invalid capability profile"),
      ),
    ).toBe(true);
    expect(
      validateArtifactContent({
        manifest: null,
        files: [
          {
            kind: "agent_definition",
            path: "maister-agents/reviewer.md",
            content: latest,
          },
        ],
      }).some((issue) => issue.severity === "block"),
    ).toBe(true);

    act(() => {
      change('{"mcps":["linear"]}');
    });

    expect(node.querySelector('[role="alert"]')).toBeNull();
    expect(
      validateArtifactContent({
        manifest: null,
        files: [
          {
            kind: "agent_definition",
            path: "maister-agents/reviewer.md",
            content: latest,
          },
        ],
      }).filter((issue) => issue.severity === "block"),
    ).toEqual([]);
  });
});

// ADR-151 D13 regression. `editRecommended` REBUILDS the whole `recommended`
// object from its known sub-fields and writes it back, so a sub-field the
// function does not know about is silently stripped by ANY Studio edit — a
// silent data loss with no error and no failing test anywhere else.
describe("FrontmatterArtifactEditor recommended.mention round-trip", () => {
  function mountAgentEditor(initial: string): {
    node: HTMLDivElement;
    read: () => string;
  } {
    let latest = initial;
    const node = document.createElement("div");
    const root = createRoot(node);

    roots.push(root);
    document.body.append(node);

    function Host() {
      const [value, setValue] = useState(initial);

      return createElement(FrontmatterArtifactEditor, {
        content: value,
        kind: "agent_definition",
        packageChoices: {
          skills: ["design", "build"],
          mcps: ["github", "figma"],
        },
        labels,
        onChange: (next: string) => {
          latest = next;
          setValue(next);
        },
      });
    }

    act(() => root.render(createElement(Host)));

    return { node, read: () => latest };
  }

  it("round-trips omitted, empty and selected package skills with MCPs through both editor views", () => {
    const { node, read } = mountAgentEditor(content);
    const check = (name: string): HTMLInputElement => {
      const element = Array.from(node.querySelectorAll("label"))
        .find((l) => l.textContent?.trim() === name)
        ?.querySelector("input");

      if (!element) throw new Error("Missing package picker option " + name);

      return element;
    };

    expect(check("Use all package skills").checked).toBe(true);
    act(() => check("Use all package skills").click());
    expect(
      parseAgentDefinition("test:reviewer", read()).capabilityProfile?.skills,
    ).toEqual([]);
    act(() => check("design").click());
    act(() => check("figma").click());
    const profile = parseAgentDefinition(
      "test:reviewer",
      read(),
    ).capabilityProfile;

    expect(profile).toEqual({ skills: ["design"], mcps: ["github", "figma"] });
    const raw = node.querySelector<HTMLTextAreaElement>(
      '[data-testid="agent-capability-profile"] textarea',
    )!;

    expect(raw.value).toContain("design");
    act(() => check("Use all package skills").click());
    expect(
      parseAgentDefinition("test:reviewer", read()).capabilityProfile,
    ).toEqual({ mcps: ["github", "figma"] });
  });

  function mentionCheckbox(node: HTMLElement): HTMLInputElement {
    const box = node.querySelector<HTMLInputElement>(
      '[data-testid="agent-recommended-mention"] input',
    );

    if (!box) throw new Error("recommended.mention checkbox missing");

    return box;
  }

  it("SET → CLEAR → re-SET keeps the key exactly where the author put it", () => {
    const { node, read } = mountAgentEditor(content);

    act(() => {
      mentionCheckbox(node).click();
    });
    expect(read()).toContain("mention: true");

    act(() => {
      mentionCheckbox(node).click();
    });
    expect(read()).not.toContain("mention:");

    act(() => {
      mentionCheckbox(node).click();
    });
    expect(read()).toContain("mention: true");
  });

  it("survives an unrelated recommended edit (the silent-strip defect)", () => {
    const withMention = content.replace(
      "capability_profile:",
      "recommended:\n  mention: true\ncapability_profile:",
    );
    const { node, read } = mountAgentEditor(withMention);
    const runnerField = [
      ...node.querySelectorAll<HTMLInputElement>("input[type=text]"),
    ].find((input) =>
      Array.from(input.labels ?? []).some((label) =>
        label.textContent?.includes("Recommended runner"),
      ),
    );

    if (!runnerField) throw new Error("recommended runner field missing");

    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;

    if (!setter) throw new Error("input value setter missing");

    act(() => {
      setter.call(runnerField, "claude-default");
      runnerField.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(read()).toContain("runner: claude-default");
    expect(read()).toContain("mention: true");
  });

  it("round-trips route_when alongside unknown keys, runner clear, cron edits, and invalid >2000 draft (DAR-01)", () => {
    const withUnknownAndRunner = content.replace(
      "capability_profile:",
      [
        "runner: claude-default",
        "x_custom_marker: keep-me",
        "recommended:",
        "  cron:",
        '    expr: "0 9 * * 1-5"',
        "    timezone: UTC",
        "capability_profile:",
      ].join("\n"),
    );
    const { node, read } = mountAgentEditor(withUnknownAndRunner);
    const routeField = node.querySelector<HTMLTextAreaElement>(
      '[data-testid="agent-route-when"] textarea',
    );

    expect(routeField).not.toBeNull();
    if (!routeField) throw new Error("route_when field missing");

    const setTextarea = (el: HTMLTextAreaElement, next: string): void => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set;

      if (!setter) throw new Error("textarea setter missing");
      setter.call(el, next);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    const setInput = (el: HTMLInputElement, next: string): void => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;

      if (!setter) throw new Error("input setter missing");
      setter.call(el, next);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    const guidance =
      "Use for isolated API bugfixes; exclude DB schema migrations; expect unit tests.";

    act(() => {
      setTextarea(routeField, guidance);
    });

    expect(read()).toContain("route_when:");
    expect(read()).toContain("x_custom_marker: keep-me");
    expect(read()).toContain("0 9 * * 1-5");

    // Clear runner -> route_when and unknown key survive.
    const runnerInput = [
      ...node.querySelectorAll<HTMLInputElement>("input[type=text]"),
    ].find((input) =>
      Array.from(input.labels ?? []).some(
        (label) => label.textContent?.trim() === "Runner",
      ),
    );

    expect(runnerInput).toBeDefined();
    if (runnerInput) {
      act(() => {
        setInput(runnerInput, "");
      });
    }

    expect(read()).not.toContain("\nrunner:");
    expect(read()).toContain(guidance);
    expect(read()).toContain("x_custom_marker: keep-me");

    // Oversized route_when (>2000 chars) stays visible in draft and triggers BLOCK validation.
    act(() => {
      setTextarea(routeField, "z".repeat(2001));
    });
    expect(node.querySelector('[data-testid="agent-schema-warning"]')).not.toBeNull();
    expect(
      validateArtifactContent({
        manifest: null,
        files: [
          {
            kind: "agent_definition",
            path: "maister-agents/reviewer.md",
            content: read(),
          },
        ],
      }).some((issue) => issue.severity === "block"),
    ).toBe(true);

    // Clear route_when -> key removed cleanly.
    act(() => {
      setTextarea(routeField, "");
    });
    expect(read()).not.toContain("route_when:");
    expect(read()).toContain("x_custom_marker: keep-me");
  });
});
