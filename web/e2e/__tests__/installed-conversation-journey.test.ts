import { afterEach, expect, it, vi } from "vitest";

import {
  CONVERSATION_DIAGNOSTICS_HEADER,
  CONVERSATION_SMOKE_PROFILE,
  type ConversationSmokeV1,
} from "../../../runtime/conversation-smoke";
import {
  CAPABILITY_PROFILE_HEADER,
  EXECUTION_HOST_KEY_HEADER,
  EXECUTION_ISOLATION_HEADER,
} from "../../../runtime/execution-host-address";
import { runnerSmokeProfileDigest } from "../../../runtime/runner-smoke-profile";
import { smokeDiagnosticForAdapter } from "../../../supervisor/src/adapter-smoke-cache";
import { installedConversationJourney } from "../_seed/installed-conversation-journey";

const host = {
  hostKey: "disposable-host",
  bootId: "a8ded10b-e5f1-48cf-a6ae-81d659aa3c95",
};
const storeId = "55e4ee26-3c0b-4472-92eb-110bed7de2fc";
const runner = { runnerId: "conversation-runner", model: "test-model" };
const binding = JSON.stringify({
  ...host,
  storeId,
  ...runner,
  consent: "single-live-question",
  port: 34190,
});
const version = "0.109.1";

function probe(): ConversationSmokeV1 {
  return {
    ...CONVERSATION_SMOKE_PROFILE,
    adapterVersion: version,
    hostKey: host.hostKey,
    runnerProfileDigest: runnerSmokeProfileDigest({
      ...runner,
      version: 1,
      adapter: "claude",
      capabilityAgent: "claude",
      provider: { kind: "anthropic" },
    }),
    policyDigest: "a".repeat(64),
    status: "ok",
    toolsDenied: true,
    mcpDenied: true,
    nativeSubagentsDenied: true,
    checkedAt: new Date().toISOString(),
  };
}

// Exercise the preflight parser only. No installed service or provider is used.
function diagnostics(conversationV1?: ConversationSmokeV1): void {
  const generic = smokeDiagnosticForAdapter("claude", {
    entries: {},
    error: null,
  });

  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    const headers = new Headers(options.headers);

    expect(headers.get(EXECUTION_HOST_KEY_HEADER)).toBe(host.hostKey);
    expect(options.redirect).toBe("error");
    switch (url) {
      case "http://127.0.0.1:34190/health?includeStream=true":
        return Response.json({
          status: "ready",
          host,
          sessions: { live: 0, exited: 0, crashed: 0 },
          stream: { headSequence: null },
        });
      case "http://127.0.0.1:34190/capabilities":
        expect(headers.get(CAPABILITY_PROFILE_HEADER)).toBe("2");
        expect(headers.get(EXECUTION_ISOLATION_HEADER)).toBe("1");
        return Response.json({
          ...host,
          storeId,
          workspaceProtocol: [1],
          isolation: { ...host, storeId, os: "linux", driver: "linux_bwrap" },
        });
      case "http://127.0.0.1:34190/diagnostics?refresh=true":
        expect(headers.get(CONVERSATION_DIAGNOSTICS_HEADER)).toBe("1");
        return Response.json({
          adapters: [
            {
              id: "claude",
              available: true,
              version,
              smoke: { ...generic, conversationV1 },
            },
          ],
        });
      default:
        throw new Error("Unexpected supervisor URL");
    }
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("accepts the Claude diagnostics producer's normal status with a fresh conversation receipt", async () => {
  diagnostics(probe());
  await expect(installedConversationJourney(binding)).resolves.toMatchObject({
    scenario: "journey",
    supervisorUrl: "http://127.0.0.1:34190",
    hostKey: host.hostKey,
  });
});

it("refuses generic Claude diagnostics without the negotiated receipt", async () => {
  diagnostics();
  await expect(installedConversationJourney(binding)).rejects.toThrow(
    "conversationV1",
  );
});

it.each([
  { status: "error" as const },
  { checkedAt: new Date(Date.now() - 7 * 86_400_000).toISOString() },
  { runnerProfileDigest: "b".repeat(64) },
  { adapterVersion: "0.109.2" },
])("rejects a disqualified conversation receipt %o", async (change) => {
  diagnostics({ ...probe(), ...change });
  await expect(installedConversationJourney(binding)).rejects.toThrow(
    "does not qualify the requested host and runner",
  );
});
