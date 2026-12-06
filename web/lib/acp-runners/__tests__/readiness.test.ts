import { describe, expect, it } from "vitest";

import { evaluateRunnerReadiness } from "@/lib/acp-runners/readiness";
import { claudeContextWindow } from "../../../../runtime/acp-context";

it.each([
  ["anthropic_compatible", undefined, "window_unverified", null],
  ["anthropic_compatible", "0", "window_unverified", null],
  ["anthropic_compatible", "200000", null, 200000],
  ["anthropic", undefined, null, null],
] as const)(
  "derives window guidance for %s with %s configured",
  (providerKind, configured, windowAdvisory, configuredWindowTokens) => {
    expect(
      claudeContextWindow({ adapter: "claude", providerKind, configured }),
    ).toEqual({ windowAdvisory, configuredWindowTokens });
  },
);

const diagnostics = {
  adapters: [
    {
      id: "claude",
      available: true,
      smoke: {
        status: "not_required",
        reason: null,
        checkedAt: null,
        protocolVersion: null,
      },
    },
    {
      id: "codex",
      available: true,
      smoke: {
        status: "not_required",
        reason: null,
        checkedAt: null,
        protocolVersion: null,
      },
    },
    {
      id: "gemini",
      available: true,
      smoke: {
        status: "pending",
        reason: "gemini ACP compatibility smoke has not been cached",
        checkedAt: null,
        protocolVersion: null,
      },
    },
    {
      id: "opencode",
      available: true,
      smoke: {
        status: "pending",
        reason: "opencode ACP compatibility smoke has not been cached",
        checkedAt: null,
        protocolVersion: null,
      },
    },
    {
      id: "mimo",
      available: true,
      smoke: {
        status: "pending",
        reason: "mimo ACP compatibility smoke has not been cached",
        checkedAt: null,
        protocolVersion: null,
      },
    },
    {
      id: "agy",
      available: true,
      smoke: {
        status: "pending",
        reason: "agy ACP compatibility smoke has not been cached",
        checkedAt: null,
        protocolVersion: null,
      },
    },
  ],
  envRefs: [
    { name: "ANTHROPIC_AUTH_TOKEN", present: true },
    { name: "GEMINI_API_KEY", present: true },
    { name: "GOOGLE_API_KEY", present: true },
    { name: "ZAI_API_KEY", present: false },
  ],
} as const;

const smokeReadyDiagnostics = {
  ...diagnostics,
  adapters: diagnostics.adapters.map((adapter) =>
    adapter.id === "gemini" ||
    adapter.id === "opencode" ||
    adapter.id === "mimo" ||
    adapter.id === "agy"
      ? {
          ...adapter,
          smoke: {
            status: "ok" as const,
            reason: null,
            checkedAt: "2026-06-11T12:00:00.000Z",
            protocolVersion: 1,
          },
        }
      : adapter,
  ),
} as const;

describe("evaluateRunnerReadiness", () => {
  // ADR-182: family-level steering evidence is informational — no readiness
  // verdict may depend on it, whichever way it reads.
  it("returns the same verdict whatever smoke.steering says", () => {
    const runners = [
      {
        adapter: "claude",
        capabilityAgent: "claude",
        enabled: true,
        permissionPolicy: "default",
        provider: { kind: "anthropic" },
      },
      {
        adapter: "gemini",
        capabilityAgent: "gemini",
        enabled: true,
        permissionPolicy: "default",
        provider: { kind: "google_gemini", apiKey: "env:GEMINI_API_KEY" },
      },
    ] as const;

    for (const supported of [true, false, null]) {
      const withSteering = {
        ...diagnostics,
        adapters: diagnostics.adapters.map((adapter) => ({
          ...adapter,
          smoke: {
            ...adapter.smoke,
            steering: { supported, checkedAt: null },
          },
        })),
      };

      for (const runner of runners) {
        expect(
          evaluateRunnerReadiness({ runner, diagnostics: withSteering }),
        ).toEqual(evaluateRunnerReadiness({ runner, diagnostics }));
      }
    }
  });

  it("marks supported direct Claude and Codex runners ready", () => {
    expect(
      evaluateRunnerReadiness({
        runner: {
          adapter: "claude",
          capabilityAgent: "claude",
          enabled: true,
          permissionPolicy: "default",
          provider: { kind: "anthropic" },
        },
        diagnostics,
      }),
    ).toEqual({ status: "Ready", reasons: [] });

    expect(
      evaluateRunnerReadiness({
        runner: {
          adapter: "codex",
          capabilityAgent: "codex",
          enabled: true,
          permissionPolicy: "default",
          provider: { kind: "openai" },
        },
        diagnostics,
      }),
    ).toEqual({ status: "Ready", reasons: [] });
  });

  it("marks Gemini, OpenCode, and MiMo runners Ready even when smoke is pending (smoke is advisory)", () => {
    // `diagnostics` carries smoke=pending for all three; readiness must not gate
    // on it. A genuine handshake failure is already folded into adapter
    // `available` (supervisor side), so pending/skipped smoke no longer blocks.
    expect(
      evaluateRunnerReadiness({
        runner: {
          adapter: "gemini",
          capabilityAgent: "gemini",
          enabled: true,
          permissionPolicy: "default",
          provider: { kind: "google_gemini", apiKey: "env:GEMINI_API_KEY" },
        },
        diagnostics,
      }),
    ).toEqual({ status: "Ready", reasons: [] });

    expect(
      evaluateRunnerReadiness({
        runner: {
          adapter: "gemini",
          capabilityAgent: "gemini",
          enabled: true,
          permissionPolicy: "default",
          provider: { kind: "google_gemini" },
        },
        diagnostics,
      }),
    ).toEqual({ status: "Ready", reasons: [] });

    expect(
      evaluateRunnerReadiness({
        runner: {
          adapter: "opencode",
          capabilityAgent: "opencode",
          enabled: true,
          permissionPolicy: "default",
          provider: { kind: "agent_native" },
        },
        diagnostics,
      }),
    ).toEqual({ status: "Ready", reasons: [] });

    expect(
      evaluateRunnerReadiness({
        runner: {
          adapter: "mimo",
          capabilityAgent: "mimo",
          enabled: true,
          permissionPolicy: "default",
          provider: { kind: "agent_native" },
        },
        diagnostics,
      }),
    ).toEqual({ status: "Ready", reasons: [] });
  });

  it("marks a keyless (ambient) Gemini runner Ready without an API-key env ref", () => {
    expect(
      evaluateRunnerReadiness({
        runner: {
          adapter: "gemini",
          capabilityAgent: "gemini",
          enabled: true,
          permissionPolicy: "default",
          provider: { kind: "google_gemini" },
        },
        diagnostics,
      }),
    ).toEqual({ status: "Ready", reasons: [] });
  });

  it("marks Gemini, OpenCode, and MiMo runners Ready when smoke is cached", () => {
    expect(
      evaluateRunnerReadiness({
        runner: {
          adapter: "gemini",
          capabilityAgent: "gemini",
          enabled: true,
          permissionPolicy: "default",
          provider: { kind: "google_gemini", apiKey: "env:GEMINI_API_KEY" },
        },
        diagnostics: smokeReadyDiagnostics,
      }),
    ).toEqual({ status: "Ready", reasons: [] });

    expect(
      evaluateRunnerReadiness({
        runner: {
          adapter: "gemini",
          capabilityAgent: "gemini",
          enabled: true,
          permissionPolicy: "default",
          provider: { kind: "google_gemini" },
        },
        diagnostics: smokeReadyDiagnostics,
      }),
    ).toEqual({ status: "Ready", reasons: [] });

    expect(
      evaluateRunnerReadiness({
        runner: {
          adapter: "opencode",
          capabilityAgent: "opencode",
          enabled: true,
          permissionPolicy: "default",
          provider: { kind: "agent_native" },
        },
        diagnostics: smokeReadyDiagnostics,
      }),
    ).toEqual({ status: "Ready", reasons: [] });

    expect(
      evaluateRunnerReadiness({
        runner: {
          adapter: "mimo",
          capabilityAgent: "mimo",
          enabled: true,
          permissionPolicy: "default",
          provider: { kind: "agent_native" },
        },
        diagnostics: smokeReadyDiagnostics,
      }),
    ).toEqual({ status: "Ready", reasons: [] });
  });

  it("requires env refs for Anthropic-compatible providers", () => {
    const result = evaluateRunnerReadiness({
      runner: {
        adapter: "claude",
        capabilityAgent: "claude",
        enabled: true,
        permissionPolicy: "default",
        provider: {
          kind: "anthropic_compatible",
          authToken: "env:ZAI_API_KEY",
          baseUrl: "https://api.z.ai/api/anthropic",
        },
      },
      diagnostics,
    });

    expect(result.status).toBe("NotReady");
    expect(result.reasons).toContain("env ref is missing: ZAI_API_KEY");
  });

  it("keeps direct Anthropic-compatible providers NotReady without env diagnostics", () => {
    const result = evaluateRunnerReadiness({
      runner: {
        adapter: "claude",
        capabilityAgent: "claude",
        enabled: true,
        permissionPolicy: "default",
        provider: {
          kind: "anthropic_compatible",
          authToken: "env:ZAI_API_KEY",
          baseUrl: "https://api.z.ai/api/anthropic",
        },
      },
    });

    expect(result.status).toBe("NotReady");
    expect(result.reasons).toContain(
      "adapter diagnostics are unavailable: claude",
    );
    expect(result.reasons).toContain(
      "env diagnostics are unavailable for: ZAI_API_KEY",
    );
  });

  it("requires adapter diagnostics for direct runners", () => {
    const result = evaluateRunnerReadiness({
      runner: {
        adapter: "claude",
        capabilityAgent: "claude",
        enabled: true,
        permissionPolicy: "default",
        provider: { kind: "anthropic" },
      },
    });

    expect(result.status).toBe("NotReady");
    expect(result.reasons).toContain(
      "adapter diagnostics are unavailable: claude",
    );
  });

  it("requires a provider env ref for direct Anthropic-compatible providers", () => {
    const result = evaluateRunnerReadiness({
      runner: {
        adapter: "claude",
        capabilityAgent: "claude",
        enabled: true,
        permissionPolicy: "default",
        provider: {
          kind: "anthropic_compatible",
          baseUrl: "https://api.z.ai/api/anthropic",
        },
      },
      diagnostics,
    });

    expect(result.status).toBe("NotReady");
    expect(result.reasons).toContain(
      "anthropic-compatible provider requires auth token env ref",
    );
  });

  it("keeps Codex OpenAI-compatible providers NotReady until materialization exists", () => {
    const result = evaluateRunnerReadiness({
      runner: {
        adapter: "codex",
        capabilityAgent: "codex",
        enabled: true,
        permissionPolicy: "default",
        provider: {
          kind: "openai_compatible",
          apiKey: "env:ZAI_API_KEY",
          baseUrl: "https://api.z.ai/api/paas/v4",
          wireApi: "responses",
        },
      },
      diagnostics,
    });

    expect(result.status).toBe("NotReady");
    expect(result.reasons).toContain(
      "Codex OpenAI-compatible provider materialization is not verified",
    );
  });

  it("requires env refs for direct Gemini API providers", () => {
    const result = evaluateRunnerReadiness({
      runner: {
        adapter: "gemini",
        capabilityAgent: "gemini",
        enabled: true,
        permissionPolicy: "default",
        provider: {
          kind: "google_gemini",
          apiKey: "env:MISSING_GEMINI_API_KEY",
        },
      },
      diagnostics,
    });

    expect(result.status).toBe("NotReady");
    expect(result.reasons).toContain(
      "env ref is missing: MISSING_GEMINI_API_KEY",
    );
  });

  it("allows Google Vertex readiness with only an API-key env ref", () => {
    const result = evaluateRunnerReadiness({
      runner: {
        adapter: "gemini",
        capabilityAgent: "gemini",
        enabled: true,
        permissionPolicy: "default",
        provider: {
          kind: "google_vertex",
          apiKey: "env:GOOGLE_API_KEY",
        },
      },
      diagnostics: smokeReadyDiagnostics,
    });

    expect(result).toEqual({ status: "Ready", reasons: [] });
  });

  it("evaluates agy readiness across pending smoke, dangerously_skip_permissions, binary unavailable, and foreign provider", () => {
    expect(
      evaluateRunnerReadiness({
        runner: {
          adapter: "agy",
          capabilityAgent: "agy",
          enabled: true,
          permissionPolicy: "dangerously_skip_permissions",
          provider: { kind: "agent_native" },
        },
        diagnostics,
      }),
    ).toEqual({ status: "Ready", reasons: [] });

    const unavailable = evaluateRunnerReadiness({
      runner: {
        adapter: "agy",
        capabilityAgent: "agy",
        enabled: true,
        permissionPolicy: "default",
        provider: { kind: "agent_native" },
      },
      diagnostics: {
        ...diagnostics,
        adapters: diagnostics.adapters.map((adapter) =>
          adapter.id === "agy"
            ? {
                ...adapter,
                available: false,
                smoke: {
                  status: "error" as const,
                  reason: "agy binary exited with code 1",
                  checkedAt: "2026-06-11T12:00:00.000Z",
                  protocolVersion: null,
                },
              }
            : adapter,
        ),
      },
    });

    expect(unavailable.status).toBe("NotReady");
    expect(unavailable.reasons).toContain("adapter binary is unavailable: agy");

    const foreignProvider = evaluateRunnerReadiness({
      runner: {
        adapter: "agy",
        capabilityAgent: "agy",
        enabled: true,
        permissionPolicy: "default",
        provider: { kind: "anthropic" },
      },
      diagnostics: smokeReadyDiagnostics,
    });

    expect(foreignProvider.status).toBe("NotReady");
    expect(foreignProvider.reasons.some((r) => r.includes("anthropic"))).toBe(
      true,
    );
  });
});
