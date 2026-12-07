import { describe, expect, it } from "vitest";

import {
  ADAPTER_IDS,
  getAdapterSupportById,
  mcpTransportsForAdapter,
} from "@/lib/acp-runners/adapter-support";

describe("adapter support descriptors", () => {
  it("declares read-only-session smoke requirements explicitly", () => {
    expect(getAdapterSupportById("claude")?.readOnlySessionSmoke).toBe(
      "not_required",
    );
    expect(getAdapterSupportById("codex")?.readOnlySessionSmoke).toBe(
      "not_required",
    );
    expect(getAdapterSupportById("gemini")?.readOnlySessionSmoke).toBe(
      "required",
    );
    expect(getAdapterSupportById("opencode")?.readOnlySessionSmoke).toBe(
      "required",
    );
    expect(getAdapterSupportById("mimo")?.readOnlySessionSmoke).toBe(
      "required",
    );
    expect(getAdapterSupportById("agy")?.readOnlySessionSmoke).toBe("required");
  });

  it("requires capability-enforcement smoke for every adapter (ADR-130)", () => {
    for (const id of ADAPTER_IDS) {
      expect(getAdapterSupportById(id)?.capabilityEnforcementSmoke).toBe(
        "required",
      );
    }
  });

  it("declares agy descriptor with agent_native, opt-in dangerous policy, set_session_model, and .agents skills", () => {
    expect(getAdapterSupportById("agy")).toMatchObject({
      id: "agy",
      capabilityAgent: "agy",
      providerKinds: ["agent_native"],
      permissionPolicies: ["default", "dangerously_skip_permissions"],
      binaryId: "agy",
      launchCommandHint: ["agy", "acp"],
      modelChannel: "set_session_model",
      resumeStrategy: "session_resume_pending_smoke",
      mcpTransports: ["stdio", "sse", "http"],
      capabilitySurface: { skills: true, subagents: false, skillSigil: "/" },
      materialization: { mode: "cwd-dir", dir: ".agents" },
      readOnlyMaterializer: "none",
    });
  });

  // ADR-179: the two VERIFIED adapter facts, read through the accessor that
  // makes `mcpTransports` load-bearing. Not a per-adapter enumeration — the
  // other three carry an explicit unverified marker and pinning them here would
  // assert a guess.
  it("codex cannot use sse — codex-acp throws invalidRequest building the config", () => {
    expect(mcpTransportsForAdapter("codex")).toEqual(["stdio", "http"]);
  });

  it("claude accepts sse", () => {
    expect(mcpTransportsForAdapter("claude")).toContain("sse");
  });
});
