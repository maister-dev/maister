import { randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

const projectId = randomUUID();
const remoteProject = {
  id: projectId,
  sourceKind: "remote" as const,
  defaultExecutionHostId: null,
  executionHostAutoPlacement: false,
  executionHostPreferenceRevision: 1,
  executionHostSourceRevision: 1n,
};

const fakeDb = {
  transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(fakeDb),
  select: vi.fn(() => ({
    from: () => ({
      leftJoin: () => ({
        where: () => ({
          for: async () => [{ project: remoteProject, runnerId: "runner-1" }],
        }),
      }),
      where: () => ({
        limit: async () => [{ sourceKind: "remote" }],
      }),
    }),
  })),
};

vi.mock("@/lib/db/client", () => ({
  getDb: () => fakeDb,
}));

const localHostSpy = vi.fn(() => {
  throw new Error("remote project must never fall back to executionHosts.local()");
});
vi.mock("@/lib/execution-host", () => ({
  executionHosts: {
    local: localHostSpy,
  },
}));

const probeAndCacheSpy = vi.fn(() => {
  throw new Error("remote project must never fall back to local probeAndCache()");
});
vi.mock("@/lib/mcp/probe-service", () => ({
  probeAndCache: probeAndCacheSpy,
  resolveProbeTarget: vi.fn(),
}));

describe("remote project MCP placement guard", () => {
  it("Finding 4: mcpAdminForProject and probeProjectMcp refuse remote projects without an approved host instead of falling back to local_direct", async () => {
    const { mcpAdminForProject } = await import("@/lib/mcp/readiness-host");
    const { probeProjectMcp } = await import("@/lib/mcp/project-probe");

    await expect(mcpAdminForProject(projectId)).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "host_ineligible" },
    });
    expect(localHostSpy).not.toHaveBeenCalled();

    await expect(
      probeProjectMcp(projectId, randomUUID(), { refId: "mcp-1" }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "host_ineligible" },
    });
    expect(probeAndCacheSpy).not.toHaveBeenCalled();
  });
});

it.each([null, { hostId: "selected-direct-host", runnerId: null }])(
  "refuses isolation-required project MCP probes before either direct dispatch (%j)",
  async (placement) => {
    const policy = await import("@/lib/acp-runners/isolation-settings");
    const placements = await import("@/lib/execution-host/project-mcp-placement");
    const selected = vi.spyOn(placements, "projectMcpPlacement").mockResolvedValue(placement);
    const required = vi.spyOn(policy, "probeRequiresIsolation").mockResolvedValue(true);
    probeAndCacheSpy.mockClear();

    try {
      const { probeProjectMcp } = await import("@/lib/mcp/project-probe");
      await expect(probeProjectMcp(projectId, randomUUID(), { refId: "mcp-1" }))
        .rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
      expect(required).toHaveBeenCalledWith({ projectId, runnerIds: ["runner-1"] }, fakeDb);
      expect(probeAndCacheSpy).not.toHaveBeenCalled();
    } finally {
      required.mockRestore();
      selected.mockRestore();
    }
  },
);
