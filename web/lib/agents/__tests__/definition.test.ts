import { describe, expect, it } from "vitest";

import {
  parseAgentDefinition,
  qualifyAgentId,
  renderAgentDefinition,
} from "@/lib/agents/definition";
import { isMaisterError } from "@/lib/errors-core";

const VALID = `---
name: Triager
description: Classifies new tasks
runner: claude-default
workspace: repo_read
mode: session
triggers:
  - manual
  - domain_event
capability_profile:
  mcps: []
risk_tier: read_only
---
You are the triager. Classify the task.
`;

function expectConfig(fn: () => unknown, match: RegExp): void {
  try {
    fn();
    expect.unreachable("expected CONFIG");
  } catch (err) {
    expect(isMaisterError(err)).toBe(true);
    if (isMaisterError(err)) {
      expect(err.code).toBe("CONFIG");
      expect(err.message).toMatch(match);
    }
  }
}

describe("parseAgentDefinition", () => {
  it("round-trips omitted, explicit empty and selected package skill inventories", () => {
    for (const skills of [undefined, [], ["frontend-design"]]) {
      const source =
        skills === undefined
          ? VALID
          : VALID.replace(
              "  mcps: []",
              "  mcps: []\n  skills: " + JSON.stringify(skills),
            );
      const parsed = parseAgentDefinition("design:prototype", source);

      expect(parsed.capabilityProfile?.skills).toEqual(skills);
      expect(
        parseAgentDefinition(parsed.id, renderAgentDefinition(parsed)),
      ).toEqual(parsed);
    }
  });

  it("IT-OPA-01 preserves code defaults and round-trips explicit operational completion", () => {
    expect(parseAgentDefinition("core:scan", VALID)).toMatchObject({
      kind: "code_delivery",
      completion: null,
    });
    const parsed = parseAgentDefinition(
      "core:scan",
      VALID.replace(
        "mode: session",
        "kind: operational\ncompletion:\n  contract: operational_v1\nmode: session",
      ),
    );

    expect(parsed).toMatchObject({
      kind: "operational",
      completion: { contract: "operational_v1" },
      mode: "session",
      workspace: "repo_read",
    });
    expect(
      parseAgentDefinition(parsed.id, renderAgentDefinition(parsed)),
    ).toEqual(parsed);
  });

  it("IT-EDGE-OPA-02 rejects incompatible kind/completion and execution combinations", () => {
    for (const declaration of [
      "kind: operational",
      "completion: {contract: operational_v1}",
      "kind: operational\ncompletion: {contract: future}",
      "kind: operational\ncompletion: {contract: operational_v1, autoApprove: true}",
      "kind: operational\ncompletion: {contract: operational_v1}\nflow: delivery",
    ]) {
      expectConfig(
        () =>
          parseAgentDefinition(
            "core:scan",
            VALID.replace("mode: session", `${declaration}\nmode: session`),
          ),
        /completion|operational|contract|unrecognized/i,
      );
    }
    expectConfig(
      () =>
        parseAgentDefinition(
          "core:scan",
          VALID.replace(
            "mode: session",
            "kind: operational\ncompletion: {contract: operational_v1}\nmode: subagent",
          ).replace("  - manual\n  - domain_event", "  - flow"),
        ),
      /operational|session/i,
    );
  });
  it("parses a valid definition into the typed shape (qualified id)", () => {
    const parsed = parseAgentDefinition("aif:triager", VALID);

    expect(parsed).toMatchObject({
      id: "aif:triager",
      name: "Triager",
      runner: "claude-default",
      workspace: "repo_read",
      workspaceRef: null,
      mode: "session",
      triggers: ["manual", "domain_event"],
      riskTier: "read_only",
      capabilityProfile: { mcps: [] },
      recommended: null,
    });
    expect(parsed.prompt).toContain("You are the triager.");
  });

  it("defaults hooks to null when absent", () => {
    expect(parseAgentDefinition("aif:triager", VALID).hooks).toBeNull();
  });

  it("parses an explicit hooks block (ADR-108, explicit agent arming)", () => {
    const withHooks = VALID.replace(
      "risk_tier: read_only",
      'risk_tier: read_only\nhooks:\n  repetition:\n    max: 5\n  pathGuard:\n    allowedPaths:\n      - "src/**"',
    );
    const parsed = parseAgentDefinition("aif:triager", withHooks);

    expect(parsed.hooks).toEqual({
      repetition: { max: 5 },
      pathGuard: { allowedPaths: ["src/**"] },
    });
  });

  it("refuses an invalid hooks block (non-positive cap)", () => {
    const bad = VALID.replace(
      "risk_tier: read_only",
      "risk_tier: read_only\nhooks:\n  repetition:\n    max: -1",
    );

    expectConfig(() => parseAgentDefinition("aif:triager", bad), /hooks|max/);
  });

  it("refuses unknown frontmatter keys (strict schema)", () => {
    const content = VALID.replace(
      "risk_tier: read_only",
      "risk_tier: read_only\nbogus_key: 1",
    );

    expectConfig(
      () => parseAgentDefinition("aif:triager", content),
      /bogus_key|unrecognized/i,
    );
  });

  it("refuses legacy capability_profile keys", () => {
    const content = VALID.replace("mcps: []", "mcp_servers: []");

    expectConfig(
      () => parseAgentDefinition("aif:triager", content),
      /capability_profile|mcp_servers/i,
    );
  });

  it("refuses the dead pre-rework scope/project keys loudly", () => {
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          VALID.replace("runner: claude-default", "scope: platform"),
        ),
      /scope|unrecognized/i,
    );
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          VALID.replace("runner: claude-default", "project: myapp"),
        ),
      /project|unrecognized/i,
    );
  });

  it("refuses missing required fields", () => {
    expectConfig(
      () => parseAgentDefinition("aif:triager", "---\nname: X\n---\nbody\n"),
      /description/,
    );
  });

  it("refuses a bad enum value", () => {
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          VALID.replace("workspace: repo_read", "workspace: read_write"),
        ),
      /workspace/,
    );
  });

  it("refuses standalone triggers on mode=subagent", () => {
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          VALID.replace("mode: session", "mode: subagent"),
        ),
      /subagent allows only the `flow` trigger/,
    );

    const flowOnly = VALID.replace("mode: session", "mode: subagent").replace(
      "triggers:\n  - manual\n  - domain_event",
      "triggers:\n  - flow",
    );

    expect(parseAgentDefinition("aif:triager", flowOnly).mode).toBe("subagent");
  });

  it("accepts workspace_ref only with workspace=repo_read", () => {
    const withRef = VALID.replace(
      "workspace: repo_read",
      "workspace: repo_read\nworkspace_ref: trigger",
    );

    expect(parseAgentDefinition("aif:triager", withRef).workspaceRef).toBe(
      "trigger",
    );

    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          VALID.replace(
            "workspace: repo_read",
            "workspace: none\nworkspace_ref: trigger",
          ),
        ),
      /workspace_ref is only valid with workspace=repo_read/,
    );
  });

  it("parses the recommended block and refuses unknown event kinds", () => {
    const withRecommended = VALID.replace(
      "risk_tier: read_only",
      [
        "risk_tier: read_only",
        "recommended:",
        "  runner: claude-default",
        "  cron:",
        '    expr: "*/30 * * * *"',
        "    timezone: UTC",
        "  events:",
        "    - run.failed",
        "    - gate.failed",
      ].join("\n"),
    );
    const parsed = parseAgentDefinition("aif:triager", withRecommended);

    expect(parsed.recommended).toEqual({
      runner: "claude-default",
      cron: { expr: "*/30 * * * *", timezone: "UTC" },
      events: ["run.failed", "gate.failed"],
    });

    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          VALID.replace(
            "risk_tier: read_only",
            "risk_tier: read_only\nrecommended:\n  events:\n    - not.a.kind",
          ),
        ),
      /events/,
    );
  });

  it("refuses internal projection facts as business trigger recommendations", () => {
    for (const kind of [
      "agent.activity_changed",
      "agent.incident_changed",
      "task.qualification_changed",
    ]) {
      expectConfig(
        () =>
          parseAgentDefinition(
            "core:scan",
            VALID.replace(
              "risk_tier: read_only",
              `risk_tier: read_only\nrecommended:\n  events:\n    - ${kind}`,
            ),
          ),
        /events/,
      );
    }
  });

  it("parses the ADR-106 fields: flow + recommended.branch_base/executionPolicy", () => {
    const withAdr106 = VALID.replace(
      "risk_tier: read_only",
      [
        "risk_tier: read_only",
        "flow: bugfix",
        "recommended:",
        "  runner: claude-default",
        "  branch_base: develop",
        "  executionPolicy:",
        "    autoApply: full",
        "    onBudgetBreach: terminate_restorable",
      ].join("\n"),
    );
    const parsed = parseAgentDefinition("aif:triager", withAdr106);

    expect(parsed.flow).toBe("bugfix");
    expect(parsed.recommended).toEqual({
      runner: "claude-default",
      branch_base: "develop",
      executionPolicy: {
        autoApply: "full",
        onBudgetBreach: "terminate_restorable",
      },
    });
  });

  it("defaults flow to null and refuses an invalid autoApply/onBudgetBreach", () => {
    expect(parseAgentDefinition("aif:triager", VALID).flow).toBeNull();

    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          VALID.replace(
            "risk_tier: read_only",
            "risk_tier: read_only\nrecommended:\n  executionPolicy:\n    autoApply: sometimes",
          ),
        ),
      /autoApply|executionPolicy/i,
    );
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          VALID.replace(
            "risk_tier: read_only",
            "risk_tier: read_only\nrecommended:\n  executionPolicy:\n    onBudgetBreach: kill",
          ),
        ),
      /onBudgetBreach|executionPolicy/i,
    );
  });

  // ADR-151: `recommended.mention` prefills a trigger_type='mention' binding
  // row in the attach modal — a recommendation, never an implicit grant.
  it("parses recommended.mention and keeps the block strict", () => {
    const withMention = VALID.replace(
      "risk_tier: read_only",
      ["risk_tier: read_only", "recommended:", "  mention: true"].join("\n"),
    );

    expect(
      parseAgentDefinition("aif:triager", withMention).recommended,
    ).toEqual({ mention: true });

    const withFalse = VALID.replace(
      "risk_tier: read_only",
      ["risk_tier: read_only", "recommended:", "  mention: false"].join("\n"),
    );

    expect(parseAgentDefinition("aif:triager", withFalse).recommended).toEqual({
      mention: false,
    });

    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          VALID.replace(
            "risk_tier: read_only",
            "risk_tier: read_only\nrecommended:\n  mention: yes-please",
          ),
        ),
      /mention/i,
    );
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          VALID.replace(
            "risk_tier: read_only",
            "risk_tier: read_only\nrecommended:\n  mentions: true",
          ),
        ),
      /recommended/i,
    );
  });

  it("refuses an unsafe flow value (bad chars / dot-dot)", () => {
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          VALID.replace(
            "risk_tier: read_only",
            "risk_tier: read_only\nflow: ../evil",
          ),
        ),
      /flow/,
    );
  });

  it("refuses missing frontmatter, malformed yaml, and an empty body", () => {
    expectConfig(
      () => parseAgentDefinition("aif:triager", "just a body\n"),
      /missing frontmatter/,
    );
    expectConfig(
      () => parseAgentDefinition("aif:triager", "---\nname: [unterminated\n"),
      /malformed frontmatter/,
    );
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          VALID.split("---")[0] +
            "---\n" +
            VALID.split("---")[1] +
            "---\n   \n",
        ),
      /body prompt must not be empty/,
    );
  });

  it("refuses an unsafe agent id (two colons, dot-dot, bad chars)", () => {
    expectConfig(() => parseAgentDefinition("../evil", VALID), /agent id/);
    expectConfig(() => parseAgentDefinition("a:b:c", VALID), /agent id/);
    expectConfig(() => parseAgentDefinition("aif:..", VALID), /agent id/);
  });
});

// T-C2a / REQ-C2 (ADR-152). The frontmatter schema is `.strict()`, so a package
// shipping `memory:` is REFUSED — not ignored — until the field is known here.
// And `renderAgentDefinition` self-validates by re-parsing its own output, so a
// field added to the schema but not the renderer is silently DROPPED rather
// than caught: the round-trip assertion below is that specific guard.
describe("T-C2a — agent definition `memory` field", () => {
  const WITH_MEMORY = VALID.replace(
    "risk_tier: read_only",
    "risk_tier: read_only\nmemory: enabled",
  );

  it("REQ-C2 AC1 — a definition declaring `memory: enabled` parses and surfaces on the parsed shape", () => {
    expect(parseAgentDefinition("aif:triager", WITH_MEMORY).memory).toBe(
      "enabled",
    );
  });

  it("REQ-C2 AC1 — a definition omitting `memory` defaults to `none`", () => {
    expect(parseAgentDefinition("aif:triager", VALID).memory).toBe("none");
  });

  it("REQ-C2 AC1 — an unknown `memory` value is refused with CONFIG", () => {
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          VALID.replace(
            "risk_tier: read_only",
            "risk_tier: read_only\nmemory: sometimes",
          ),
        ),
      /memory/,
    );
  });

  it("REQ-C2 AC2 — renderAgentDefinition round-trips `memory` byte-identically", () => {
    const parsed = parseAgentDefinition("aif:triager", WITH_MEMORY);
    const rendered = renderAgentDefinition({
      id: parsed.id,
      name: parsed.name,
      description: parsed.description,
      runner: parsed.runner,
      workspace: parsed.workspace,
      workspaceRef: parsed.workspaceRef,
      mode: parsed.mode,
      triggers: parsed.triggers,
      capabilityProfile: parsed.capabilityProfile,
      riskTier: parsed.riskTier,
      flow: parsed.flow,
      recommended: parsed.recommended,
      hooks: parsed.hooks,
      config: parsed.config,
      memory: parsed.memory,
      prompt: parsed.prompt,
    });

    expect(rendered).toContain("memory: enabled");
    expect(parseAgentDefinition("aif:triager", rendered).memory).toBe(
      "enabled",
    );
  });

  it("REQ-C2 AC2 — `memory: none` is not emitted, and still round-trips to `none`", () => {
    const parsed = parseAgentDefinition("aif:triager", VALID);
    const rendered = renderAgentDefinition({
      id: parsed.id,
      name: parsed.name,
      description: parsed.description,
      runner: parsed.runner,
      workspace: parsed.workspace,
      workspaceRef: parsed.workspaceRef,
      mode: parsed.mode,
      triggers: parsed.triggers,
      capabilityProfile: parsed.capabilityProfile,
      riskTier: parsed.riskTier,
      flow: parsed.flow,
      recommended: parsed.recommended,
      hooks: parsed.hooks,
      config: parsed.config,
      memory: parsed.memory,
      prompt: parsed.prompt,
    });

    expect(rendered).not.toContain("memory:");
    expect(parseAgentDefinition("aif:triager", rendered).memory).toBe("none");
  });
});

describe("parseAgentDefinition config block (ADR-111)", () => {
  function withConfig(block: string[]): string {
    return VALID.replace(
      "risk_tier: read_only",
      ["risk_tier: read_only", "config:", ...block].join("\n"),
    );
  }

  it("defaults config to null when absent", () => {
    expect(parseAgentDefinition("aif:triager", VALID).config).toBeNull();
  });

  it("parses each param type with default/label/description", () => {
    const parsed = parseAgentDefinition(
      "aif:triager",
      withConfig([
        "  - key: detect_duplicates",
        "    type: boolean",
        "    default: true",
        "    label: Detect duplicates",
        "    description: Flag likely duplicate tasks",
        "  - key: intake_mode",
        "    type: enum",
        "    values:",
        "      - triage_only",
        "      - clarify",
        "    default: clarify",
        "  - key: persona",
        "    type: string",
        '    default: "default"',
        "  - key: max_rounds",
        "    type: number",
        "    default: 3",
      ]),
    );

    expect(parsed.config).toEqual([
      {
        key: "detect_duplicates",
        type: "boolean",
        default: true,
        label: "Detect duplicates",
        description: "Flag likely duplicate tasks",
      },
      {
        key: "intake_mode",
        type: "enum",
        values: ["triage_only", "clarify"],
        default: "clarify",
      },
      { key: "persona", type: "string", default: "default" },
      { key: "max_rounds", type: "number", default: 3 },
    ]);
  });

  it("parses a minimal param (key + type only, no default)", () => {
    const parsed = parseAgentDefinition(
      "aif:triager",
      withConfig(["  - key: verbose", "    type: boolean"]),
    );

    expect(parsed.config).toEqual([{ key: "verbose", type: "boolean" }]);
  });

  it("refuses an enum param without values (CONFIG)", () => {
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          withConfig([
            "  - key: intake_mode",
            "    type: enum",
            "    default: clarify",
          ]),
        ),
      /values|enum/i,
    );
  });

  it("refuses a default not in the enum values (CONFIG)", () => {
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          withConfig([
            "  - key: intake_mode",
            "    type: enum",
            "    values:",
            "      - triage_only",
            "      - clarify",
            "    default: nonsense",
          ]),
        ),
      /default|values/i,
    );
  });

  it("refuses an unknown param type (CONFIG)", () => {
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          withConfig(["  - key: weird", "    type: object"]),
        ),
      /type|config/i,
    );
  });

  it("refuses a duplicate config key (CONFIG)", () => {
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          withConfig([
            "  - key: dup",
            "    type: boolean",
            "  - key: dup",
            "    type: string",
          ]),
        ),
      /duplicate|unique|key/i,
    );
  });

  it("refuses a default whose type does not match the declared type (CONFIG)", () => {
    // number param, string default
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          withConfig([
            "  - key: max_rounds",
            "    type: number",
            '    default: "three"',
          ]),
        ),
      /default|number/i,
    );

    // boolean param, string default
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          withConfig([
            "  - key: verbose",
            "    type: boolean",
            '    default: "yes"',
          ]),
        ),
      /default|boolean/i,
    );

    // string param, number default
    expectConfig(
      () =>
        parseAgentDefinition(
          "aif:triager",
          withConfig([
            "  - key: persona",
            "    type: string",
            "    default: 42",
          ]),
        ),
      /default|string/i,
    );
  });
});

describe("qualifyAgentId", () => {
  it("composes <packageName>:<stem> and refuses unsafe stems", () => {
    expect(qualifyAgentId("aif", "triager")).toBe("aif:triager");
    expect(() => qualifyAgentId("aif", "..")).toThrow(/stem/);
    expect(() => qualifyAgentId("aif", "a:b")).toThrow(/stem/);
  });
});

describe("renderAgentDefinition", () => {
  it("round-trips: render → parse yields the same shape", () => {
    const rendered = renderAgentDefinition({
      id: "aif:reviewer",
      name: "Reviewer",
      description: "Reviews diffs",
      runner: null,
      workspace: "worktree",
      mode: "session",
      triggers: ["manual", "flow"],
      capabilityProfile: { mcps: ["github"] },
      riskTier: "standard",
      recommended: { events: ["run.done"] },
      hooks: {
        repetition: { max: 5 },
        pathGuard: { allowedPaths: ["src/**"] },
      },
      prompt: "Review the diff.",
    });

    const parsed = parseAgentDefinition("aif:reviewer", rendered);

    expect(parsed).toMatchObject({
      name: "Reviewer",
      runner: null,
      workspace: "worktree",
      triggers: ["manual", "flow"],
      capabilityProfile: { mcps: ["github"] },
      riskTier: "standard",
      recommended: { events: ["run.done"] },
      hooks: {
        repetition: { max: 5 },
        pathGuard: { allowedPaths: ["src/**"] },
      },
    });
  });

  it("round-trips the ADR-106 flow + executionPolicy recommendation", () => {
    const rendered = renderAgentDefinition({
      id: "aif:driver",
      name: "Driver",
      description: "Drives the bugfix flow",
      workspace: "worktree",
      mode: "session",
      triggers: ["manual"],
      riskTier: "standard",
      flow: "bugfix",
      recommended: {
        branch_base: "main",
        executionPolicy: {
          autoApply: "permissions",
          onBudgetBreach: "escalate",
        },
      },
      prompt: "Drive it.",
    });
    const parsed = parseAgentDefinition("aif:driver", rendered);

    expect(parsed.flow).toBe("bugfix");
    expect(parsed.recommended).toEqual({
      branch_base: "main",
      executionPolicy: { autoApply: "permissions", onBudgetBreach: "escalate" },
    });
  });

  it("round-trips the ADR-111 config declaration block", () => {
    const config = [
      { key: "detect_duplicates", type: "boolean" as const, default: true },
      {
        key: "intake_mode",
        type: "enum" as const,
        values: ["triage_only", "clarify"],
        default: "clarify",
        label: "Intake mode",
      },
    ];
    const rendered = renderAgentDefinition({
      id: "aif:triager",
      name: "Triager",
      description: "Classifies tasks",
      workspace: "none",
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      config,
      prompt: "Triage it.",
    });

    expect(parseAgentDefinition("aif:triager", rendered).config).toEqual(
      config,
    );
  });

  it("omitted optional fields stay absent (CLEAR-able on re-render)", () => {
    const rendered = renderAgentDefinition({
      id: "aif:minimal",
      name: "Minimal",
      description: "d",
      workspace: "none",
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      prompt: "p",
    });

    expect(rendered).not.toContain("runner:");
    expect(rendered).not.toContain("capability_profile:");
    expect(rendered).not.toContain("recommended:");
    expect(rendered).not.toContain("workspace_ref:");
    expect(rendered).not.toContain("hooks:");
    expect(rendered).not.toContain("config:");
    expect(rendered).not.toContain("route_when:");
  });

  it("parses, validates bounds, and round-trips optional route_when guidance (DAR-01)", () => {
    const guidance =
      "Use for isolated backend bugs and small TypeScript fixes. Avoid cross-service schema migrations. Expect a concise summary and test proof.";
    const rendered = renderAgentDefinition({
      id: "team:developer",
      name: "Developer",
      description: "Implements routine tasks",
      routeWhen: guidance,
      workspace: "worktree",
      mode: "session",
      triggers: ["manual"],
      riskTier: "standard",
      prompt: "Deliver the requested task.",
    });

    const parsed = parseAgentDefinition("team:developer", rendered);

    expect(parsed.routeWhen).toBe(guidance);
    expect(rendered).toContain("route_when:");

    // Exact 2000-char bound is accepted; 2001 chars and whitespace-only are refused.
    const maxLen = "a".repeat(2000);
    const maxRendered = renderAgentDefinition({
      id: "team:developer",
      name: "Developer",
      description: "Implements routine tasks",
      routeWhen: maxLen,
      workspace: "worktree",
      mode: "session",
      triggers: ["manual"],
      riskTier: "standard",
      prompt: "Deliver the requested task.",
    });

    expect(parseAgentDefinition("team:developer", maxRendered).routeWhen).toBe(
      maxLen,
    );

    expectConfig(
      () =>
        parseAgentDefinition(
          "team:developer",
          VALID.replace("risk_tier: read_only", 'risk_tier: read_only\nroute_when: "   \\t  "'),
        ),
      /route_when/i,
    );

    expectConfig(
      () =>
        parseAgentDefinition(
          "team:developer",
          VALID.replace("risk_tier: read_only", `risk_tier: read_only\nroute_when: "${"x".repeat(2001)}"`),
        ),
      /route_when|2000/i,
    );
  });

  it("refuses qualifier-only workspace_ref=task_target on non-qualifier code_delivery definitions (F24)", () => {
    const badDesigner = [
      "---",
      "name: Broken designer",
      'description: "Attempts qualifier-only workspace_ref."',
      "kind: code_delivery",
      "workspace: repo_read",
      "workspace_ref: task_target",
      "mode: session",
      "triggers: [manual]",
      "risk_tier: read_only",
      "---",
      "Produce a design report.",
    ].join("\n");

    expectConfig(
      () => parseAgentDefinition("project-team:broken-designer", badDesigner),
      /workspace_ref=task_target is supported only for task qualifier agents/,
    );
  });
});
