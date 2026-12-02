import { describe, expect, it } from "vitest";

import { buildCompanyAmbientQuery } from "@/lib/agents/company-session-context";
import { MAX_QUERY_CHARS } from "@/lib/brain/hybrid-search";

describe("buildCompanyAmbientQuery", () => {
  it("combines objective, expectedOutcome, targetIds, and structured input into a normalized query", () => {
    const query = buildCompanyAmbientQuery({
      objective: "Restart stand-worker cleanly after draining queues",
      expectedOutcome: "Service healthy and accepting requests",
      targetIds: ["stand-alpha", "stand-beta"],
      input: { service: "stand-worker", region: "eu-west" },
    });

    expect(query).toContain(
      "Restart stand-worker cleanly after draining queues",
    );
    expect(query).toContain("Service healthy and accepting requests");
    expect(query).toContain("stand-alpha stand-beta");
    expect(query).toContain('"service":"stand-worker"');
  });

  it("omits empty/null fields and bounds output to MAX_QUERY_CHARS", () => {
    const longObjective = "x".repeat(MAX_QUERY_CHARS + 500);
    const query = buildCompanyAmbientQuery({
      objective: longObjective,
      expectedOutcome: null,
      targetIds: [],
      input: null,
    });

    expect(query.length).toBeLessThanOrEqual(MAX_QUERY_CHARS);

    const stringInput = buildCompanyAmbientQuery({
      objective: "Investigate outage",
      expectedOutcome: "   ",
      targetIds: [],
      input: "  plain text input  ",
    });

    expect(stringInput).toBe("Investigate outage\nplain text input");
  });
});
