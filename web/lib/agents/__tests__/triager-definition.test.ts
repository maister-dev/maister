// Phase 5 / T5.1 (ADR-112): the core-package Triager agent definition is
// CONTENT (a maister-agents/triager.md shipped in maister-plugins). Its
// acceptance is that the real parser accepts it and yields the declared shape:
// the 5 config params, risk_tier=read_only, workspace=repo_read, no flow, and the
// domain_event + manual triggers. The canonical hermetic fixture under
// test-support/fixtures/operational-core/ is byte-identical to the
// maister-plugins deliverable, so this test does not depend on the sibling repo
// being present.
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { parseAgentDefinition } from "@/lib/agents/definition";

const TRIAGER_MD = readFileSync(
  path.resolve(
    "test-support/fixtures/operational-core/maister-agents/triager.md",
  ),
  "utf8",
);

describe("core:triager definition (T5.1)", () => {
  it("parses into the declared platform-agent shape", () => {
    const parsed = parseAgentDefinition("core:triager", TRIAGER_MD);

    expect(parsed).toMatchObject({
      id: "core:triager",
      name: "Triager",
      workspace: "repo_read",
      workspaceRef: "task_target",
      taskQualification: { contract: "v1", role: "qualifier" },
      kind: "operational",
      completion: { contract: "operational_v1" },
      mode: "session",
      riskTier: "read_only",
      // No same-package flow: it runs as a standalone agent session.
      flow: null,
    });
    expect(parsed.triggers).toEqual(["domain_event", "manual"]);
    expect(parsed.description.length).toBeGreaterThan(0);
    expect(parsed.prompt.trim().length).toBeGreaterThan(0);
  });

  it("declares the clarification and auto-enqueue config params with defaults", () => {
    const parsed = parseAgentDefinition("core:triager", TRIAGER_MD);

    expect(parsed.config).not.toBeNull();
    const byKey = new Map((parsed.config ?? []).map((p) => [p.key, p]));

    expect([...byKey.keys()].sort()).toEqual([
      "auto_enqueue",
      "auto_enqueue_confidence",
      "detect_duplicates",
      "intake_mode",
      "max_clarification_rounds",
    ]);

    // auto_enqueue: enum off|when_confident|always, default off (quoted so YAML
    // does not coerce `off` to the boolean false).
    expect(byKey.get("auto_enqueue")).toMatchObject({
      type: "enum",
      values: ["off", "when_confident", "always"],
      default: "off",
    });
    expect(byKey.get("detect_duplicates")).toMatchObject({
      type: "boolean",
      default: true,
    });
    expect(byKey.get("intake_mode")).toMatchObject({
      type: "enum",
      values: ["triage_only", "clarify"],
      default: "clarify",
    });
    expect(byKey.get("max_clarification_rounds")).toMatchObject({
      type: "number",
      default: 3,
    });
    expect(byKey.get("auto_enqueue_confidence")).toMatchObject({
      type: "number",
      default: 0.8,
    });
  });

  it("recommends creation and Human-ask triage requeue bindings only", () => {
    const parsed = parseAgentDefinition("core:triager", TRIAGER_MD);

    expect(parsed.recommended?.events).toEqual([
      "task.created",
      "task.triage_requeued",
    ]);
    expect(parsed.recommended).toMatchObject({
      runner: "claude-code",
      executionPolicy: { autoApply: "off", onBudgetBreach: "terminate" },
    });
    expect(parsed.hooks).toMatchObject({ repetition: { max: 5 } });
    expect(parsed.prompt).toContain("ask_human");
    expect(parsed.prompt).toContain("reTriggerMode: 'agent'");
    expect(parsed.prompt).toContain('task_list({"slug":"<project slug>"})');
    expect(parsed.prompt).toContain("inline");
    expect(parsed.prompt).not.toContain("No shell");
  });

  // The flagged-hold invariant lives in the PROMPT — the agent's reasoning is
  // the enforcement point (the event trigger only self-excludes the agent's
  // own comments, so a human/system comment re-launches the triager on a
  // flagged task). Guard the guard: this text was once silently lost when the
  // fixture was overwritten from a diverged maister-plugins deliverable.
  it("prompt keeps the flagged-task early-stop guard (human-held hold)", () => {
    const parsed = parseAgentDefinition("core:triager", TRIAGER_MD);

    expect(parsed.prompt).toContain(
      "If its `triage_status` is already `flagged`, stop",
    );
    expect(parsed.prompt).toContain("must be a no-op");
    expect(parsed.prompt).toContain("task_target_list");
    expect(parsed.prompt).toContain("expectedLinkRevision");
    expect(parsed.prompt).toContain("enqueue: false");
  });
});
