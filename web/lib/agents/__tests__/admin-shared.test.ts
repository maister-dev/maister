import { describe, expect, it } from "vitest";

import {
  agentsErrorResponse,
  projectAgentSummary,
} from "@/lib/agents/admin-shared";
import { MaisterError } from "@/lib/errors";

describe("projectAgentSummary", () => {
  it("projects a logical package definition path instead of a host source path", () => {
    const summary = projectAgentSummary({
      id: "review-pack:triager",
      packageName: "review-pack",
      versionLabel: "1.0.0",
      origin: "git",
      name: "Triager",
      description: "Triage issues",
      workspace: "repo_read",
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      sourcePath: "/private/host-cache/review-pack/maister-agents/triager.md",
      enabled: true,
    });

    expect(summary).toMatchObject({
      definitionPath: "maister-agents/triager.md",
    });
    expect(summary).not.toHaveProperty("sourcePath");
    expect(JSON.stringify(summary)).not.toContain("/private/host-cache");
  });

  it("keeps valid dotted agent stems aligned with their package filename", () => {
    const summary = projectAgentSummary({
      id: "review-pack:triager.v2",
      packageName: "review-pack",
      versionLabel: "1.0.0",
      origin: "git",
      name: "Triager v2",
      description: "Triage issues",
      workspace: "repo_read",
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      enabled: true,
    });

    expect(summary).toMatchObject({
      definitionPath: "maister-agents/triager.v2.md",
    });
  });
});

describe("agentsErrorResponse", () => {
  it("maps CONFIG json_body_too_large to HTTP 413 with allowlisted details.reason", async () => {
    const res = agentsErrorResponse(
      new MaisterError("CONFIG", "JSON body exceeds its byte limit", {
        details: { reason: "json_body_too_large", extra: "hidden" },
      }),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      code: "CONFIG",
      message: "JSON body exceeds its byte limit",
      details: { reason: "json_body_too_large" },
    });
  });

  it("maps ordinary CONFIG errors to HTTP 422 without leaking non-allowlisted reasons", async () => {
    const res = agentsErrorResponse(
      new MaisterError("CONFIG", "Invalid field", {
        details: { reason: "internal_detail_reason" },
      }),
    );

    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      code: "CONFIG",
      message: "Invalid field",
    });
  });
});
