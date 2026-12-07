import { describe, expect, it } from "vitest";

import {
  clientCapabilitiesForAdapter,
  getAdapterRuntime,
  listAdapterRuntimes,
  resolveResumeAction,
} from "../adapter-registry";

describe("adapter registry", () => {
  it("defines ACP launch argv for Gemini, OpenCode, MiMo, and Antigravity (agy)", () => {
    expect(getAdapterRuntime("gemini")).toMatchObject({
      defaultBinary: "gemini",
      defaultArgs: ["--acp"],
      binaryOverrideEnv: "MAISTER_ADAPTER_BINARY_GEMINI",
    });
    expect(getAdapterRuntime("opencode")).toMatchObject({
      defaultBinary: "opencode",
      defaultArgs: ["acp"],
      binaryOverrideEnv: "MAISTER_ADAPTER_BINARY_OPENCODE",
    });
    expect(getAdapterRuntime("mimo")).toMatchObject({
      defaultBinary: "mimo",
      defaultArgs: ["acp"],
      binaryOverrideEnv: "MAISTER_ADAPTER_BINARY_MIMO",
    });
    expect(getAdapterRuntime("agy")).toMatchObject({
      defaultBinary: "agy",
      defaultArgs: ["acp"],
      binaryOverrideEnv: "MAISTER_ADAPTER_BINARY_AGY",
      versionProbeArgs: ["--version"],
      providerKinds: ["agent_native"],
      permissionPolicies: ["default", "dangerously_skip_permissions"],
      modelChannel: "set_session_model",
      resumeStrategy: "session_resume_pending_smoke",
    });
  });

  it("advertises compaction only to Claude and Codex and preserves no-FS", () => {
    for (const adapter of [
      "claude",
      "codex",
      "gemini",
      "opencode",
      "mimo",
      "agy",
    ] as const) {
      expect(clientCapabilitiesForAdapter(adapter)).toEqual({
        fs: {
          readTextFile: false,
          writeTextFile: false,
        },
        ...(["claude", "codex"].includes(adapter)
          ? { session: { compaction: {} } }
          : {}),
      });
    }
  });

  it("marks every declared adapter runtime read-only capable", () => {
    expect(
      listAdapterRuntimes().every((adapter) => adapter.readOnlyCapable),
    ).toBe(true);
  });

  it("requires capability-enforcement smoke for every adapter runtime (ADR-130)", () => {
    for (const adapter of listAdapterRuntimes()) {
      expect(adapter.capabilityEnforcementSmoke).toBe("required");
    }
  });

  it("selects adapter-aware resume behavior without falling back to newSession", () => {
    expect(
      resolveResumeAction("claude", {
        sessionCapabilities: { resume: true },
      }),
    ).toEqual({ kind: "resume_session" });
    expect(resolveResumeAction("codex", {})).toMatchObject({
      kind: "unsupported",
    });
    expect(
      resolveResumeAction("gemini", {
        sessionCapabilities: { load: true },
      }),
    ).toMatchObject({
      kind: "unsupported",
      reason: expect.stringContaining("Gemini loadSession"),
    });
    expect(resolveResumeAction("opencode", {})).toMatchObject({
      kind: "unsupported",
      reason: expect.stringContaining("opencode"),
    });
    expect(resolveResumeAction("mimo", {})).toMatchObject({
      kind: "unsupported",
      reason: expect.stringContaining("mimo"),
    });
    expect(resolveResumeAction("agy", {})).toMatchObject({
      kind: "unsupported",
      reason: expect.stringContaining("agy"),
    });
    expect(
      resolveResumeAction("agy", { sessionCapabilities: { resume: {} } }),
    ).toEqual({ kind: "resume_session" });
  });
});
