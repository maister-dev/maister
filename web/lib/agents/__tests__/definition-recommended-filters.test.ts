import { describe, expect, it } from "vitest";

import {
  agentDefinitionFrontmatterSchema,
  parseAgentDefinition,
  renderAgentDefinition,
} from "@/lib/agents/definition";

const BASE_FM = {
  name: "Failure Triage",
  description: "Investigates failed runs",
  workspace: "none" as const,
  mode: "session" as const,
  triggers: ["domain_event" as const],
  risk_tier: "read_only" as const,
};

describe("agent definition recommended.eventFilters", () => {
  it("accepts valid recommended.eventFilters when recommended.events is non-empty and round-trips", () => {
    const parsed = agentDefinitionFrontmatterSchema.safeParse({
      ...BASE_FM,
      recommended: {
        events: ["run.failed", "run.crashed"],
        eventFilters: {
          flowIds: ["aif-dev"],
          causes: ["budget_breach", "max_duration"],
          runKinds: ["flow"],
        },
      },
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.recommended?.eventFilters).toEqual({
      causes: ["budget_breach", "max_duration"],
      flowIds: ["aif-dev"],
      runKinds: ["flow"],
    });

    const md = renderAgentDefinition({
      id: "core:failure-triage",
      name: BASE_FM.name,
      description: BASE_FM.description,
      workspace: BASE_FM.workspace,
      mode: BASE_FM.mode,
      triggers: BASE_FM.triggers,
      riskTier: BASE_FM.risk_tier,
      recommended: {
        events: ["run.failed"],
        eventFilters: { actorTypes: ["user"], causes: ["budget_breach"] },
      },
      prompt: "Investigate failures.",
    });

    const roundTripped = parseAgentDefinition("core:failure-triage", md);

    expect(roundTripped.recommended?.eventFilters).toEqual({
      actorTypes: ["user"],
      causes: ["budget_breach"],
    });
  });

  it("refuses recommended.eventFilters (including empty {}) when recommended.events is omitted or empty", () => {
    const parsed = agentDefinitionFrontmatterSchema.safeParse({
      ...BASE_FM,
      recommended: {
        eventFilters: { flowIds: ["aif-dev"] },
      },
    });

    expect(parsed.success).toBe(false);

    const emptyWithoutEvents = agentDefinitionFrontmatterSchema.safeParse({
      ...BASE_FM,
      recommended: {
        eventFilters: {},
      },
    });

    expect(emptyWithoutEvents.success).toBe(false);

    const withEmptyEvents = agentDefinitionFrontmatterSchema.safeParse({
      ...BASE_FM,
      recommended: {
        events: [],
        eventFilters: { actorTypes: ["user"] },
      },
    });

    expect(withEmptyEvents.success).toBe(false);
  });

  it("refuses unknown filter keys or invalid enum values in recommended.eventFilters", () => {
    const unknownKey = agentDefinitionFrontmatterSchema.safeParse({
      ...BASE_FM,
      recommended: {
        events: ["run.failed"],
        eventFilters: { unknownField: ["x"] },
      },
    });

    expect(unknownKey.success).toBe(false);

    const invalidEnum = agentDefinitionFrontmatterSchema.safeParse({
      ...BASE_FM,
      recommended: {
        events: ["run.failed"],
        eventFilters: { actorTypes: ["bot"] },
      },
    });

    expect(invalidEnum.success).toBe(false);
  });
});
