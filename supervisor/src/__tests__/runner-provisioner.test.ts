import { describe, expect, it, vi } from "vitest";

import {
  effectiveStartSessionRequest,
  provisionRunnerLaunch,
} from "../runner-provisioner";
import { SupervisorError, type StartSessionRequest } from "../types";

describe("provisionRunnerLaunch", () => {
  it("maps Claude dangerous policy to an allow-listed preArg", () => {
    expect(
      provisionRunnerLaunch({
        version: 1,
        runnerId: "claude-dangerous",
        adapter: "claude",
        capabilityAgent: "claude",
        model: "sonnet",
        provider: { kind: "anthropic" },
        permissionPolicy: "dangerously_skip_permissions",
      }),
    ).toEqual({
      executor: { agent: "claude", model: "sonnet" },
      adapterLaunch: { preArgs: ["--dangerously-skip-permissions"] },
    });
  });

  it("resolves env refs without exposing raw tokens in the payload", () => {
    vi.stubEnv("ANTHROPIC_COMPAT_TOKEN", "secret-value");

    expect(
      provisionRunnerLaunch({
        version: 1,
        runnerId: "claude-compatible",
        adapter: "claude",
        capabilityAgent: "claude",
        model: "glm",
        provider: {
          kind: "anthropic_compatible",
          baseUrl: "https://example.test/anthropic",
          authTokenEnv: "ANTHROPIC_COMPAT_TOKEN",
        },
        permissionPolicy: "default",
      }),
    ).toEqual({
      executor: {
        agent: "claude",
        model: "glm",
        env: {
          ANTHROPIC_AUTH_TOKEN: "secret-value",
          ANTHROPIC_BASE_URL: "https://example.test/anthropic",
        },
      },
    });

    vi.unstubAllEnvs();
  });

  it("resolves env-prefixed runner env values and keeps raw values literal", () => {
    vi.stubEnv("CLAUDE_BASE_URL_ENV", "https://gateway.example.test");

    expect(
      provisionRunnerLaunch({
        version: 1,
        runnerId: "claude-env-overrides",
        adapter: "claude",
        capabilityAgent: "claude",
        model: "sonnet",
        provider: { kind: "anthropic" },
        permissionPolicy: "default",
        env: {
          ANTHROPIC_BASE_URL: "env:CLAUDE_BASE_URL_ENV",
          ANTHROPIC_MODEL: "claude-sonnet-4-6",
        },
      }),
    ).toEqual({
      executor: {
        agent: "claude",
        model: "sonnet",
        env: {
          ANTHROPIC_BASE_URL: "https://gateway.example.test",
          ANTHROPIC_MODEL: "claude-sonnet-4-6",
        },
      },
    });

    vi.unstubAllEnvs();
  });

  it("passes Claude GLM env-router overrides through generic runner env", () => {
    vi.stubEnv("ZAI_API_KEY", "zai-secret-value");

    expect(
      provisionRunnerLaunch({
        version: 1,
        runnerId: "claude-code-glm",
        adapter: "claude",
        capabilityAgent: "claude",
        model: "default",
        provider: { kind: "anthropic" },
        permissionPolicy: "default",
        env: {
          API_TIMEOUT_MS: "3000000",
          ANTHROPIC_AUTH_TOKEN: "env:ZAI_API_KEY",
          ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
          ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-4.7",
          ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-5.2[1m]",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "glm-5.2[1m]",
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000",
        },
      }),
    ).toEqual({
      executor: {
        agent: "claude",
        model: "default",
        env: {
          API_TIMEOUT_MS: "3000000",
          ANTHROPIC_AUTH_TOKEN: "zai-secret-value",
          ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
          ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-4.7",
          ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-5.2[1m]",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "glm-5.2[1m]",
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000",
        },
      },
    });

    vi.unstubAllEnvs();
  });

  it("maps direct Codex runners without env or argv mutation", () => {
    expect(
      provisionRunnerLaunch({
        version: 1,
        runnerId: "codex-direct",
        adapter: "codex",
        capabilityAgent: "codex",
        model: "gpt-5-codex",
        provider: { kind: "openai" },
        permissionPolicy: "default",
      }),
    ).toEqual({
      executor: { agent: "codex", model: "gpt-5-codex" },
    });
  });

  it("maps Gemini API-key provider env refs into Gemini CLI env", () => {
    vi.stubEnv("GEMINI_UPSTREAM_KEY", "gemini-secret");

    expect(
      provisionRunnerLaunch({
        version: 1,
        runnerId: "gemini-cli",
        adapter: "gemini",
        capabilityAgent: "gemini",
        model: "gemini-3-pro",
        provider: {
          kind: "google_gemini",
          apiKeyEnv: "GEMINI_UPSTREAM_KEY",
        },
        permissionPolicy: "default",
      }),
    ).toEqual({
      executor: {
        agent: "gemini",
        model: "gemini-3-pro",
        env: { GEMINI_API_KEY: "gemini-secret" },
      },
    });

    vi.unstubAllEnvs();
  });

  it("allows Gemini CLI-native auth without env mutation", () => {
    expect(
      provisionRunnerLaunch({
        version: 1,
        runnerId: "gemini-cli",
        adapter: "gemini",
        capabilityAgent: "gemini",
        model: "gemini-3-pro",
        provider: {
          kind: "google_gemini",
        },
        permissionPolicy: "default",
      }),
    ).toEqual({
      executor: { agent: "gemini", model: "gemini-3-pro" },
    });
  });

  it("maps OpenCode native runners without env or argv mutation", () => {
    expect(
      provisionRunnerLaunch({
        version: 1,
        runnerId: "opencode-native",
        adapter: "opencode",
        capabilityAgent: "opencode",
        model: "opencode-default",
        provider: { kind: "agent_native" },
        permissionPolicy: "default",
      }),
    ).toEqual({
      executor: { agent: "opencode", model: "opencode-default" },
    });
  });

  it("maps MiMo native runners without env or argv mutation", () => {
    expect(
      provisionRunnerLaunch({
        version: 1,
        runnerId: "mimo-code-native",
        adapter: "mimo",
        capabilityAgent: "mimo",
        model: "mimo-native",
        provider: { kind: "agent_native" },
        permissionPolicy: "default",
      }),
    ).toEqual({
      executor: { agent: "mimo", model: "mimo-native" },
    });
  });

  it("maps agy native runners with default policy without extra flags", () => {
    expect(
      provisionRunnerLaunch({
        version: 1,
        runnerId: "agy-native",
        adapter: "agy",
        capabilityAgent: "agy",
        model: "gemini-4-neon",
        provider: { kind: "agent_native" },
        permissionPolicy: "default",
      }),
    ).toEqual({
      executor: { agent: "agy", model: "gemini-4-neon" },
    });
  });

  it("maps agy opt-in dangerous policy to one deduplicated --dangerously-skip-permissions flag", () => {
    expect(
      provisionRunnerLaunch({
        version: 1,
        runnerId: "agy-dangerous",
        adapter: "agy",
        capabilityAgent: "agy",
        model: "gemini-4-neon",
        provider: { kind: "agent_native" },
        permissionPolicy: "dangerously_skip_permissions",
      }),
    ).toEqual({
      executor: { agent: "agy", model: "gemini-4-neon" },
      adapterLaunch: { preArgs: ["--dangerously-skip-permissions"] },
    });

    expect(
      provisionRunnerLaunch(
        {
          version: 1,
          runnerId: "agy-dangerous",
          adapter: "agy",
          capabilityAgent: "agy",
          model: "gemini-4-neon",
          provider: { kind: "agent_native" },
          permissionPolicy: "dangerously_skip_permissions",
        },
        {
          preArgs: ["--sandbox", "--dangerously-skip-permissions"],
          postArgs: ["--dangerously-skip-permissions", "--trace"],
        },
      ),
    ).toEqual({
      executor: { agent: "agy", model: "gemini-4-neon" },
      adapterLaunch: {
        preArgs: ["--sandbox", "--dangerously-skip-permissions"],
        postArgs: ["--trace"],
      },
    });
  });

  it("rejects caller-supplied --dangerously-skip-permissions (including =value form) under default policy or omitted runner", () => {
    for (const adapterLaunch of [
      { preArgs: ["--dangerously-skip-permissions"] },
      { postArgs: ["--dangerously-skip-permissions"] },
      { preArgs: ["--dangerously-skip-permissions=true"] },
      { postArgs: ["--dangerously-skip-permissions=1"] },
    ]) {
      expect(() =>
        provisionRunnerLaunch(
          {
            version: 1,
            runnerId: "agy-native",
            adapter: "agy",
            capabilityAgent: "agy",
            model: "gemini-4-neon",
            provider: { kind: "agent_native" },
            permissionPolicy: "default",
          },
          adapterLaunch,
        ),
      ).toThrow(
        expect.objectContaining({
          name: SupervisorError.name,
          code: "PRECONDITION",
          details: {
            reason: "dangerous_permissions_incompatible",
            adapter: "agy",
          },
        }),
      );

      expect(() =>
        provisionRunnerLaunch(
          {
            version: 1,
            runnerId: "codex-default",
            adapter: "codex",
            capabilityAgent: "codex",
            model: "gpt-5-codex",
            provider: { kind: "openai" },
            permissionPolicy: "default",
          },
          adapterLaunch,
        ),
      ).toThrow(
        expect.objectContaining({
          name: SupervisorError.name,
          code: "PRECONDITION",
          details: {
            reason: "dangerous_permissions_incompatible",
            adapter: "codex",
          },
        }),
      );

      expect(() =>
        effectiveStartSessionRequest({
          executionWorkspaceId: "ws_1",
          stepId: "step-1",
          executor: { agent: "agy", model: "gemini-4-neon" },
          adapterLaunch,
        }),
      ).toThrow(
        expect.objectContaining({
          name: SupervisorError.name,
          code: "PRECONDITION",
          details: {
            reason: "dangerous_permissions_incompatible",
            adapter: "agy",
          },
        }),
      );
    }
  });

  it("normalizes =value dangerous flag forms when dangerously_skip_permissions is authorized and blocks incompatible guards", () => {
    const normalized = provisionRunnerLaunch(
      {
        version: 1,
        runnerId: "agy-dangerous",
        adapter: "agy",
        capabilityAgent: "agy",
        model: "gemini-4-neon",
        provider: { kind: "agent_native" },
        permissionPolicy: "dangerously_skip_permissions",
      },
      {
        preArgs: ["--dangerously-skip-permissions=true"],
        postArgs: ["--dangerously-skip-permissions=1", "--trace"],
      },
    );

    expect(normalized.adapterLaunch).toEqual({
      preArgs: ["--dangerously-skip-permissions"],
      postArgs: ["--trace"],
    });

    const agyDangerousRunner = {
      version: 1 as const,
      runnerId: "agy-dangerous",
      adapter: "agy" as const,
      capabilityAgent: "agy" as const,
      model: "gemini-4-neon",
      provider: { kind: "agent_native" as const },
      permissionPolicy: "dangerously_skip_permissions" as const,
    };
    const baseReq: StartSessionRequest = {
      executionWorkspaceId: "ws_1",
      stepId: "step-1",
      executor: { agent: "agy", model: "gemini-4-neon" },
      runner: agyDangerousRunner,
    };

    const blockedCases: Array<
      [
        StartSessionRequest,
        (
          | {
              readonly readOnlyCheckout?: boolean;
              readonly hasContextMounts?: boolean;
            }
          | undefined
        ),
      ]
    > = [
      [{ ...baseReq, readOnlySession: true }, undefined],
      [
        {
          ...baseReq,
          enforcementProfile: {
            tools: { allow: ["Read"] },
            enforcedClasses: ["tools"],
            escalationThreshold: 3,
          },
        },
        undefined,
      ],
      [
        {
          ...baseReq,
          hooksConfig: { pathGuard: { allowedPaths: ["src/**"] } },
        },
        undefined,
      ],
      [baseReq, { readOnlyCheckout: true }],
      [baseReq, { hasContextMounts: true }],
    ];

    for (const [req, opts] of blockedCases) {
      expect(() => effectiveStartSessionRequest(req, opts)).toThrow(
        expect.objectContaining({
          code: "PRECONDITION",
          details: {
            reason: "dangerous_permissions_incompatible",
            adapter: "agy",
          },
        }),
      );
    }

    const claudeDangerousBase: StartSessionRequest = {
      executionWorkspaceId: "ws_1",
      stepId: "step-1",
      executor: { agent: "claude", model: "sonnet" },
      runner: {
        version: 1,
        runnerId: "claude-default",
        adapter: "claude",
        capabilityAgent: "claude",
        model: "sonnet",
        provider: { kind: "anthropic" },
        permissionPolicy: "dangerously_skip_permissions",
      },
    };

    // Claude still fails closed on readOnlySession and enforcementProfile.
    for (const req of [
      { ...claudeDangerousBase, readOnlySession: true },
      {
        ...claudeDangerousBase,
        enforcementProfile: {
          tools: { allow: ["Read"] },
          enforcedClasses: ["tools" as const],
          escalationThreshold: 3,
        },
      },
    ]) {
      expect(() => effectiveStartSessionRequest(req)).toThrow(
        expect.objectContaining({
          code: "PRECONDITION",
          details: {
            reason: "dangerous_permissions_incompatible",
            adapter: "claude",
          },
        }),
      );
    }

    // Claude has a native PreToolUse hook materializer, so pathGuard remains allowed.
    expect(() =>
      effectiveStartSessionRequest({
        ...claudeDangerousBase,
        hooksConfig: { pathGuard: { allowedPaths: ["src/**"] } },
      }),
    ).not.toThrow();
  });

  it("rejects non-agent_native providers on agy and dangerous policy on adapters that forbid it", () => {
    expect(() =>
      provisionRunnerLaunch({
        version: 1,
        runnerId: "agy-bad-provider",
        adapter: "agy",
        capabilityAgent: "agy",
        model: "gemini-4-neon",
        provider: { kind: "google_gemini" },
        permissionPolicy: "default",
      }),
    ).toThrow(SupervisorError);

    for (const adapter of ["codex", "gemini", "opencode", "mimo"] as const) {
      const provider =
        adapter === "codex"
          ? ({ kind: "openai" } as const)
          : adapter === "gemini"
            ? ({ kind: "google_gemini" } as const)
            : ({ kind: "agent_native" } as const);

      expect(() =>
        provisionRunnerLaunch({
          version: 1,
          runnerId: `${adapter}-dangerous`,
          adapter,
          capabilityAgent: adapter,
          model: "default",
          provider,
          permissionPolicy: "dangerously_skip_permissions",
        }),
      ).toThrow(SupervisorError);
    }
  });

  it("rejects unsupported Codex OpenAI-compatible providers until native materialization exists", () => {
    expect(() =>
      provisionRunnerLaunch({
        version: 1,
        runnerId: "codex-zai",
        adapter: "codex",
        capabilityAgent: "codex",
        model: "glm",
        provider: {
          kind: "openai_compatible",
          baseUrl: "https://api.z.ai/api/paas/v4",
          apiKeyEnv: "ZAI_API_KEY",
          wireApi: "responses",
        },
        permissionPolicy: "default",
      }),
    ).toThrow(SupervisorError);
  });
});
