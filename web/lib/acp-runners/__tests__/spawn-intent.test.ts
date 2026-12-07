import { describe, expect, it } from "vitest";

import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";

describe("runner spawn intent", () => {
  it("converts a runner snapshot into the supervisor executor payload", () => {
    expect(
      runnerExecutorInput({
        id: "claude-code-env-router",
        adapter: "claude",
        capabilityAgent: "claude",
        model: "glm-5.1",
        providerKind: "anthropic_compatible",
        permissionPolicy: "default",
      }),
    ).toEqual({
      agent: "claude",
      model: "glm-5.1",
    });
  });

  it("adds Claude dangerous permission args and strips manager-derived path env", () => {
    expect(
      mergeRunnerAdapterLaunch(
        {
          id: "claude-code-dangerous",
          adapter: "claude",
          capabilityAgent: "claude",
          model: "claude-sonnet-4-6",
          providerKind: "anthropic",
          permissionPolicy: "dangerously_skip_permissions",
        },
        {
          env: {
            MAISTER_CAPABILITY_PROFILE_PATH: "/profile.json",
            SAFE_VALUE: "preserved",
          },
        },
      ),
    ).toEqual({
      env: { SAFE_VALUE: "preserved" },
      preArgs: ["--dangerously-skip-permissions"],
    });
  });

  it("builds the versioned supervisor runner payload from immutable snapshot details", () => {
    expect(
      runnerSupervisorInput({
        snapshot: {
          id: "claude-code-env-router",
          adapter: "claude",
          capabilityAgent: "claude",
          model: "glm-5.1",
          provider: {
            kind: "anthropic_compatible",
            baseUrl: "https://api.z.ai/api/anthropic",
          },
          providerKind: "anthropic_compatible",
          permissionPolicy: "default",
          env: {
            ANTHROPIC_MODEL: "env:CLAUDE_MODEL_ENV",
            ANTHROPIC_SMALL_FAST_MODEL: "claude-haiku-4-5",
          },
        },
      }),
    ).toEqual({
      version: 1,
      runnerId: "claude-code-env-router",
      adapter: "claude",
      capabilityAgent: "claude",
      model: "glm-5.1",
      provider: {
        kind: "anthropic_compatible",
        baseUrl: "https://api.z.ai/api/anthropic",
      },
      permissionPolicy: "default",
      env: {
        ANTHROPIC_MODEL: "env:CLAUDE_MODEL_ENV",
        ANTHROPIC_SMALL_FAST_MODEL: "claude-haiku-4-5",
      },
    });
  });

  it("maps direct Anthropic-compatible provider env refs into supervisor input", () => {
    expect(
      runnerSupervisorInput({
        snapshot: {
          id: "claude-code-env-router",
          adapter: "claude",
          capabilityAgent: "claude",
          model: "glm-5.1",
          provider: {
            kind: "anthropic_compatible",
            authToken: "env:ZAI_API_KEY",
            baseUrl: "https://api.z.ai/api/anthropic",
          },
          providerKind: "anthropic_compatible",
          permissionPolicy: "default",
        },
      }).provider,
    ).toEqual({
      kind: "anthropic_compatible",
      authTokenEnv: "ZAI_API_KEY",
      baseUrl: "https://api.z.ai/api/anthropic",
    });
  });

  it("maps Gemini, OpenCode, and MiMo providers into supervisor input", () => {
    expect(
      runnerSupervisorInput({
        snapshot: {
          id: "gemini-cli",
          adapter: "gemini",
          capabilityAgent: "gemini",
          model: "gemini-3-pro",
          provider: {
            kind: "google_gemini",
            apiKey: "env:GEMINI_API_KEY",
          },
          providerKind: "google_gemini",
          permissionPolicy: "default",
        },
      }),
    ).toMatchObject({
      runnerId: "gemini-cli",
      adapter: "gemini",
      capabilityAgent: "gemini",
      provider: {
        kind: "google_gemini",
        apiKeyEnv: "GEMINI_API_KEY",
      },
    });

    expect(
      runnerSupervisorInput({
        snapshot: {
          id: "opencode-native",
          adapter: "opencode",
          capabilityAgent: "opencode",
          model: "opencode-default",
          provider: { kind: "agent_native" },
          providerKind: "agent_native",
          permissionPolicy: "default",
        },
      }).provider,
    ).toEqual({ kind: "agent_native" });

    expect(
      runnerSupervisorInput({
        snapshot: {
          id: "mimo-code-native",
          adapter: "mimo",
          capabilityAgent: "mimo",
          model: "mimo-native",
          provider: { kind: "agent_native" },
          providerKind: "agent_native",
          permissionPolicy: "default",
        },
      }).provider,
    ).toEqual({ kind: "agent_native" });

    expect(
      runnerSupervisorInput({
        snapshot: {
          id: "agy-native",
          adapter: "agy",
          capabilityAgent: "agy",
          model: "gemini-4-neon",
          providerKind: "agent_native",
          permissionPolicy: "default",
        },
      }).provider,
    ).toEqual({ kind: "agent_native" });
  });

  it("omits bypass flags for agy default policy and deduplicates --dangerously-skip-permissions on opt-in", () => {
    expect(
      mergeRunnerAdapterLaunch({
        id: "agy-native",
        adapter: "agy",
        capabilityAgent: "agy",
        model: "gemini-4-neon",
        providerKind: "agent_native",
        permissionPolicy: "default",
      }),
    ).toBeUndefined();

    expect(
      mergeRunnerAdapterLaunch(
        {
          id: "agy-dangerous",
          adapter: "agy",
          capabilityAgent: "agy",
          model: "gemini-4-neon",
          providerKind: "agent_native",
          permissionPolicy: "dangerously_skip_permissions",
        },
        { preArgs: ["--dangerously-skip-permissions"] },
      ),
    ).toEqual({
      preArgs: ["--dangerously-skip-permissions"],
    });

    expect(
      mergeRunnerAdapterLaunch({
        id: "agy-dangerous",
        adapter: "agy",
        capabilityAgent: "agy",
        model: "gemini-4-neon",
        providerKind: "agent_native",
        permissionPolicy: "dangerously_skip_permissions",
      }),
    ).toEqual({
      preArgs: ["--dangerously-skip-permissions"],
    });

    // Non-supporting adapters must never receive --dangerously-skip-permissions.
    for (const adapter of ["codex", "mimo"] as const) {
      expect(
        mergeRunnerAdapterLaunch({
          id: `${adapter}-runner`,
          adapter,
          capabilityAgent: adapter,
          model: "model-x",
          providerKind: adapter === "codex" ? "openai" : "agent_native",
          permissionPolicy: "dangerously_skip_permissions",
        }),
      ).toBeUndefined();
    }
  });
});
