import type { ConversationProfile } from "../profile";
import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  findActiveLocalHostMock,
  ensurePrimaryExecutionDataPlaneMock,
  configuredSelectedExecutionEndpointMock,
  previewConversationHostIdsMock,
  requireConversationHostIsolationMock,
  diagnosticsMock,
  createDbNotificationClientMock,
  registerDbShutdownMock,
} = vi.hoisted(() => ({
  findActiveLocalHostMock: vi.fn(),
  ensurePrimaryExecutionDataPlaneMock: vi.fn(),
  configuredSelectedExecutionEndpointMock: vi.fn(),
  previewConversationHostIdsMock: vi.fn(),
  requireConversationHostIsolationMock: vi.fn(),
  diagnosticsMock: vi.fn(),
  createDbNotificationClientMock: vi.fn(),
  registerDbShutdownMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/execution-host/hosts", () => ({
  findActiveLocalHost: findActiveLocalHostMock,
}));
vi.mock("@/lib/execution-host/event-plane", () => ({
  ensurePrimaryExecutionDataPlane: ensurePrimaryExecutionDataPlaneMock,
}));
vi.mock(
  "@/lib/execution-host/selected-endpoint",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/lib/execution-host/selected-endpoint")
    >()),
    configuredSelectedExecutionEndpoint:
      configuredSelectedExecutionEndpointMock,
    configuredExecutionEndpointForHost: configuredSelectedExecutionEndpointMock,
  }),
);
vi.mock("@/lib/execution-host/project-preference", () => ({
  previewConversationHostIds: previewConversationHostIdsMock,
}));
vi.mock("@/lib/execution-host/conversation-host-isolation", () => ({
  requireConversationHostIsolation: requireConversationHostIsolationMock,
}));
vi.mock("@/lib/execution-host/default-transport", () => ({
  defaultTransport: () => ({
    diagnostics: diagnosticsMock,
  }),
}));
vi.mock("@/lib/db/client", () => ({
  createDbNotificationClient: createDbNotificationClientMock,
  registerDbShutdown: registerDbShutdownMock,
}));

import { conversationErrorResponse } from "../http-errors";
import { requireConversationReadiness } from "../profile";
import { subscribeConversationWake } from "../stream-wake";

import { MaisterError } from "@/lib/errors";

function fakeProfile(): ConversationProfile {
  return {
    projectId: randomUUID(),
    agentId: "pkg:coder",
    agentLinkId: randomUUID(),
    defaultHostId: null,
    profileDigest: "a".repeat(64),
    resolution: {
      runnerId: "runner-claude",
      runnerSnapshot: {
        id: "runner-claude",
        adapter: "claude",
        capabilityAgent: "claude",
        permissionPolicy: "default",
        model: "claude-sonnet-4-6",
        provider: { kind: "anthropic" },
      },
      isolationDecision: {
        required: true,
        slot: "default",
        runnerId: "runner-claude",
        policyDigest: "b".repeat(64),
      },
    },
  } as unknown as ConversationProfile;
}

function fakeLocalHost(overrides: Record<string, unknown> = {}) {
  return {
    id: "host-local-1",
    hostKey: "host-key-1",
    kind: "local_direct",
    readiness: "ready",
    transport: { kind: "local_direct", url: "http://127.0.0.1:4100" },
    capabilities: {
      workspaceProtocol: [1],
      isolation: {
        protocolVersion: 1,
        driver: "darwin_seatbelt",
        os: "darwin",
      },
    },
    ...overrides,
  };
}

describe("requireConversationReadiness error translation and read-only preview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configuredSelectedExecutionEndpointMock.mockReturnValue(
      "http://127.0.0.1:4100",
    );
    previewConversationHostIdsMock.mockResolvedValue(["host-local-1"]);
  });

  it("never calls ensurePrimaryExecutionDataPlane when allowProvision is false and translates PRECONDITION isolation refusal to 422", async () => {
    const profile = fakeProfile();
    const host = fakeLocalHost();

    findActiveLocalHostMock.mockResolvedValue(host);
    requireConversationHostIsolationMock.mockRejectedValue(
      new MaisterError("PRECONDITION", "Isolation unavailable on host", {
        details: { reason: "isolation_unavailable", companion: "runner_smoke" },
      }),
    );

    let thrown: unknown;

    try {
      await requireConversationReadiness({} as Db, profile, {
        allowProvision: false,
      });
    } catch (error) {
      thrown = error;
    }

    expect(ensurePrimaryExecutionDataPlaneMock).not.toHaveBeenCalled();
    expect(thrown).toBeInstanceOf(MaisterError);
    expect(thrown).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "purpose_isolation_unavailable" },
    });

    const response = conversationErrorResponse(thrown);

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      code: "PRECONDITION",
      message: "Conversation isolation unavailable",
      details: { reason: "purpose_isolation_unavailable" },
    });
  });

  it("translates ensurePrimaryExecutionDataPlane transport failure to 503 execution_host_unavailable", async () => {
    const profile = fakeProfile();

    findActiveLocalHostMock.mockResolvedValue(null);
    ensurePrimaryExecutionDataPlaneMock.mockRejectedValue(
      new Error("ECONNREFUSED"),
    );

    let thrown: unknown;

    try {
      await requireConversationReadiness({} as Db, profile);
    } catch (error) {
      thrown = error;
    }

    expect(ensurePrimaryExecutionDataPlaneMock).toHaveBeenCalledTimes(1);
    const response = conversationErrorResponse(thrown);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      code: "EXECUTOR_UNAVAILABLE",
      message: "Execution host unavailable",
      details: { reason: "execution_host_unavailable" },
    });
  });

  it("translates diagnostics transport rejection to 503 execution_host_unavailable", async () => {
    const profile = fakeProfile();
    const host = fakeLocalHost({
      capabilities: {
        workspaceProtocol: [1],
        isolation: {
          protocolVersion: 1,
          driver: "linux_bwrap",
          os: "linux",
          verified: true,
        },
      },
    });

    findActiveLocalHostMock.mockResolvedValue(host);
    requireConversationHostIsolationMock.mockResolvedValue({ host });
    diagnosticsMock.mockRejectedValue(new Error("socket hang up"));

    let thrown: unknown;

    try {
      await requireConversationReadiness({} as Db, profile, {
        allowProvision: false,
      });
    } catch (error) {
      thrown = error;
    }

    const response = conversationErrorResponse(thrown);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      code: "EXECUTOR_UNAVAILABLE",
      message: "Execution host unavailable",
      details: { reason: "execution_host_unavailable" },
    });
  });
});

describe("subscribeConversationWake typed error and cleanup preservation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (
      globalThis as typeof globalThis & { maisterConversationWake?: unknown }
    ).maisterConversationWake = undefined;
  });

  it("throws MaisterError(EXECUTOR_UNAVAILABLE) when listener is closed during setup and does not mask primary error on close failure", async () => {
    const handlers = new Map<string, () => void>();
    const client = {
      on: vi.fn((event: string, cb: () => void) => {
        handlers.set(event, cb);
      }),
      connect: vi.fn(async () => {
        await Promise.resolve();
        handlers.get("end")?.();
      }),
      query: vi.fn(async () => ({})),
      end: vi.fn(async () => {
        throw new Error("secondary close failure");
      }),
    };

    createDbNotificationClientMock.mockReturnValue(client);
    registerDbShutdownMock.mockReturnValue(() => {});

    await expect(
      subscribeConversationWake({
        owner: {
          userId: "u1",
          projectId: "p1",
          agentId: "pkg:a",
          conversationId: "c1",
        },
        wake: () => {},
        lost: () => {},
      }),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "execution_host_unavailable" },
    });
  });
});
