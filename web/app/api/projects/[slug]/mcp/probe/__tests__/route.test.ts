import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors";

const mocks = vi.hoisted(() => ({
  authorizeCatalogRouteProject: vi.fn(),
  probeProjectMcp: vi.fn(),
}));

vi.mock("@/lib/catalog/route-auth", () => ({
  authorizeCatalogRouteProject: mocks.authorizeCatalogRouteProject,
}));

vi.mock("@/lib/mcp/project-probe", () => ({
  probeProjectMcp: mocks.probeProjectMcp,
}));

import { POST } from "@/app/api/projects/[slug]/mcp/probe/route";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authorizeCatalogRouteProject.mockResolvedValue({
    projectId: "proj-1",
    userId: "user-1",
  });
});

describe("POST /api/projects/[slug]/mcp/probe", () => {
  const ctx = { params: Promise.resolve({ slug: "demo" }) };

  function makeReq(body: unknown): NextRequest {
    return new NextRequest("http://localhost/api/projects/demo/mcp/probe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("returns 200 with probe result when the selected supervisor confirms the probe", async () => {
    mocks.probeProjectMcp.mockResolvedValueOnce({
      ok: true,
      toolCount: 4,
      latencyMs: 42,
    });

    const res = await POST(makeReq({ refId: "mcp-1" }), ctx);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, toolCount: 4, latencyMs: 42 });
    expect(mocks.probeProjectMcp).toHaveBeenCalledWith("proj-1", "user-1", {
      refId: "mcp-1",
    });
  });

  it("returns 503 EXECUTOR_UNAVAILABLE when the remote supervisor probe is unconfirmed", async () => {
    mocks.probeProjectMcp.mockRejectedValueOnce(
      new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The original execution host has not confirmed this MCP probe",
        { details: { reason: "effect_unconfirmed", operationId: "op-1" } },
      ),
    );

    const res = await POST(makeReq({ refId: "mcp-1" }), ctx);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      code: "EXECUTOR_UNAVAILABLE",
      message: "The original execution host has not confirmed this MCP probe",
      details: { reason: "effect_unconfirmed", operationId: "op-1" },
    });
  });
});
