import { describe, expect, it } from "vitest";

import {
  getAdapterSupport,
  parsePlatformRuntimeConfig,
} from "@/lib/acp-runners/schema";

describe("platform ACP runner config schema", () => {
  it("parses platform runners and derives capability agent from adapter registry", () => {
    const config = parsePlatformRuntimeConfig({
      platform: { default_runner: "claude-code" },
      acp_runners: [
        {
          id: "claude-code",
          adapter: "claude",
          model: "claude-sonnet-4-6",
          provider: { kind: "anthropic" },
          permission_policy: "default",
        },
        {
          id: "claude-code-env-router",
          adapter: "claude",
          model: "glm-5.1",
          provider: {
            kind: "anthropic_compatible",
            auth_token: "env:ZAI_API_KEY",
          },
          permission_policy: "default",
        },
      ],
    });

    expect(config.platform.defaultRunnerId).toBe("claude-code");
    expect(config.acpRunners).toEqual([
      expect.objectContaining({
        id: "claude-code",
        adapter: "claude",
        capabilityAgent: "claude",
      }),
      expect.objectContaining({
        id: "claude-code-env-router",
        capabilityAgent: "claude",
        provider: expect.objectContaining({
          authToken: "env:ZAI_API_KEY",
        }),
      }),
    ]);
  });

  it("rejects raw provider tokens and accepts only env secret refs", () => {
    expect(() =>
      parsePlatformRuntimeConfig({
        platform: { default_runner: "codex-qwen" },
        acp_runners: [
          {
            id: "codex-qwen",
            adapter: "codex",
            model: "qwen3.6-plus",
            provider: {
              kind: "openai_compatible",
              base_url:
                "https://dashscope-intl.aliyuncs.com/api/v2/apps/protocols/compatible-mode/v1",
              api_key: "sk-raw-token",
              wire_api: "responses",
            },
            permission_policy: "default",
          },
        ],
      }),
    ).toThrow(/api_key.*env:/);
  });

  it("parses Gemini, OpenCode, MiMo, and agy runner providers from the shared adapter registry", () => {
    const config = parsePlatformRuntimeConfig({
      platform: { default_runner: "gemini-cli" },
      acp_runners: [
        {
          id: "gemini-cli",
          adapter: "gemini",
          model: "gemini-3-pro",
          provider: { kind: "google_gemini", api_key: "env:GEMINI_API_KEY" },
          permission_policy: "default",
        },
        {
          id: "opencode-native",
          adapter: "opencode",
          model: "opencode-default",
          provider: { kind: "agent_native" },
          permission_policy: "default",
        },
        {
          id: "mimo-code-native",
          adapter: "mimo",
          model: "mimo-native",
          provider: { kind: "agent_native" },
          permission_policy: "default",
        },
        {
          id: "agy-native",
          adapter: "agy",
          model: "gemini-4-neon",
          provider: { kind: "agent_native" },
          permission_policy: "dangerously_skip_permissions",
        },
      ],
    });

    expect(config.acpRunners).toEqual([
      expect.objectContaining({
        id: "gemini-cli",
        adapter: "gemini",
        capabilityAgent: "gemini",
        provider: { kind: "google_gemini", apiKey: "env:GEMINI_API_KEY" },
      }),
      expect.objectContaining({
        id: "opencode-native",
        adapter: "opencode",
        capabilityAgent: "opencode",
        provider: { kind: "agent_native" },
      }),
      expect.objectContaining({
        id: "mimo-code-native",
        adapter: "mimo",
        capabilityAgent: "mimo",
        provider: { kind: "agent_native" },
      }),
      expect.objectContaining({
        id: "agy-native",
        adapter: "agy",
        capabilityAgent: "agy",
        provider: { kind: "agent_native" },
        permissionPolicy: "dangerously_skip_permissions",
      }),
    ]);

    expect(() =>
      parsePlatformRuntimeConfig({
        platform: { default_runner: "agy-foreign-provider" },
        acp_runners: [
          {
            id: "agy-foreign-provider",
            adapter: "agy",
            model: "gemini-4-neon",
            provider: { kind: "google_gemini" },
            permission_policy: "default",
          },
        ],
      }),
    ).toThrow(/provider|agent_native|agy/i);
  });

  it("rejects unknown adapters and invalid defaults", () => {
    expect(() =>
      parsePlatformRuntimeConfig({
        platform: { default_runner: "unknown-default" },
        acp_runners: [
          {
            id: "codex-openai",
            adapter: "codex",
            model: "gpt-5-codex",
            provider: { kind: "openai" },
            permission_policy: "default",
          },
        ],
      }),
    ).toThrow(/default_runner.*unknown-default/);

    expect(() =>
      parsePlatformRuntimeConfig({
        platform: { default_runner: "gemini-runner" },
        acp_runners: [
          {
            id: "gemini-runner",
            adapter: "gemini",
            model: "gemini-3",
            provider: { kind: "openai_compatible" },
            permission_policy: "default",
          },
        ],
      }),
    ).toThrow(/adapter.*gemini.*provider.*openai_compatible/);
  });

  it("exposes adapters as code-owned diagnostics, not CRUD config", () => {
    expect(getAdapterSupport()).toEqual([
      expect.objectContaining({
        id: "claude",
        capabilityAgent: "claude",
        providerKinds: expect.arrayContaining(["anthropic"]),
      }),
      expect.objectContaining({
        id: "codex",
        capabilityAgent: "codex",
        providerKinds: expect.arrayContaining(["openai"]),
      }),
      expect.objectContaining({
        id: "gemini",
        capabilityAgent: "gemini",
        providerKinds: expect.arrayContaining([
          "google_gemini",
          "google_vertex",
          "google_gateway",
        ]),
      }),
      expect.objectContaining({
        id: "opencode",
        capabilityAgent: "opencode",
        providerKinds: expect.arrayContaining(["agent_native"]),
      }),
      expect.objectContaining({
        id: "mimo",
        capabilityAgent: "mimo",
        providerKinds: expect.arrayContaining(["agent_native"]),
      }),
      expect.objectContaining({
        id: "agy",
        capabilityAgent: "agy",
        providerKinds: expect.arrayContaining(["agent_native"]),
      }),
    ]);
  });
});
