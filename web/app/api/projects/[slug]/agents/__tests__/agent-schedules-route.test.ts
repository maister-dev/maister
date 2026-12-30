import type { NextRequest } from "next/server";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AGENT_TRIGGER_EVENT_KINDS } from "@/lib/domain-events/taxonomy";
import { MaisterError } from "@/lib/errors-core";

const mocks = vi.hoisted(() => ({
  requireActiveSession: vi.fn(),
  requireProjectAction: vi.fn(),
  updateAgentLink: vi.fn(),
  projectRows: [] as unknown[],
}));

vi.mock("@/lib/authz", () => ({
  requireActiveSession: mocks.requireActiveSession,
  requireProjectAction: mocks.requireProjectAction,
}));
vi.mock("@/lib/db/client", () => ({
  getDb: () => ({
    select: () => ({
      from: () => ({ where: async () => mocks.projectRows }),
    }),
  }),
}));
vi.mock("@/lib/agents/project-links", () => ({
  detachAgent: vi.fn(),
  updateAgentLink: mocks.updateAgentLink,
}));

function patchRequest(body: Record<string, unknown>): NextRequest {
  return new Request("http://x/api/projects/proj/agents/core%3Atriager", {
    method: "PATCH",
    headers: { origin: "http://x", "content-type": "application/json" },
    body: JSON.stringify({
      review: {
        installRevision: "install",
        linkId: "link",
        expectedRevision: 1,
        schedulesRevision: 1,
        impactDigest: "a".repeat(64),
      },
      ...body,
    }),
  }) as NextRequest;
}

let route: typeof import("../[agentId]/route");

beforeEach(async () => {
  mocks.requireActiveSession.mockResolvedValue({ id: "user-1" });
  mocks.requireProjectAction.mockResolvedValue({ role: "admin" });
  mocks.projectRows = [{ id: "project-1", archivedAt: null }];
  mocks.updateAgentLink.mockResolvedValue(undefined);
  route = await import("../[agentId]/route");
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("PATCH /api/projects/[slug]/agents/[agentId] schedules contract (ADR-240)", () => {
  it("accepts all 19 AGENT_TRIGGER_EVENT_KINDS (max 32) and structured eventFilters on event schedules", async () => {
    expect(AGENT_TRIGGER_EVENT_KINDS.length).toBeGreaterThan(16);

    const res = await route.PATCH(
      patchRequest({
        schedulesRevision: 1,
        schedules: [
          {
            triggerType: "event",
            eventKinds: [...AGENT_TRIGGER_EVENT_KINDS],
            eventFilters: {
              flowIds: ["aif-dev"],
              actorTypes: ["user"],
              causes: ["budget_breach"],
            },
            enabled: true,
          },
        ],
      }),
      {
        params: Promise.resolve({ slug: "proj", agentId: "core%3Atriager" }),
      },
    );

    expect(res.status).toBe(200);
    expect(mocks.updateAgentLink).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-1",
        agentId: "core:triager",
        patch: expect.objectContaining({
          schedules: [
            expect.objectContaining({
              triggerType: "event",
              eventKinds: [...AGENT_TRIGGER_EVENT_KINDS],
              eventFilters: {
                flowIds: ["aif-dev"],
                actorTypes: ["user"],
                causes: ["budget_breach"],
              },
            }),
          ],
        }),
      }),
    );
  });

  it("refuses eventFilters (including null) on cron and mention schedules at Zod boundary with CONFIG (422)", async () => {
    for (const schedule of [
      {
        triggerType: "cron",
        cronExpr: "0 9 * * *",
        timezone: "UTC",
        eventFilters: { flowIds: ["aif-dev"] },
      },
      {
        triggerType: "cron",
        cronExpr: "0 9 * * *",
        timezone: "UTC",
        eventFilters: null,
      },
      {
        triggerType: "mention",
        eventFilters: { actorTypes: ["user"] },
      },
      {
        triggerType: "mention",
        eventFilters: null,
      },
    ]) {
      const res = await route.PATCH(
        patchRequest({ schedulesRevision: 1, schedules: [schedule] }),
        {
          params: Promise.resolve({ slug: "proj", agentId: "core%3Atriager" }),
        },
      );

      expect(res.status).toBe(422);
      expect((await res.json()).code).toBe("CONFIG");
    }

    expect(mocks.updateAgentLink).not.toHaveBeenCalled();
  });

  it("accepts eventFilters: null on event schedules (clear path) and rejects invalid eventFilters / missing schedulesRevision / bad JSON with 422 CONFIG", async () => {
    const existingScheduleId = "11111111-1111-4111-8111-111111111111";
    const clearRes = await route.PATCH(
      patchRequest({
        schedulesRevision: 2,
        schedules: [
          {
            id: existingScheduleId,
            triggerType: "event",
            eventKinds: ["task.created"],
            eventFilters: null,
            enabled: true,
          },
        ],
      }),
      { params: Promise.resolve({ slug: "proj", agentId: "core%3Atriager" }) },
    );

    expect(clearRes.status).toBe(200);
    expect(mocks.updateAgentLink).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: expect.objectContaining({
          schedulesRevision: 2,
          schedules: [
            expect.objectContaining({
              id: existingScheduleId,
              triggerType: "event",
              eventFilters: null,
            }),
          ],
        }),
      }),
    );

    mocks.updateAgentLink.mockClear();

    for (const badBody of [
      // Unknown filter key
      {
        schedulesRevision: 2,
        schedules: [
          {
            triggerType: "event",
            eventKinds: ["task.created"],
            eventFilters: { unknownKey: ["x"] },
          },
        ],
      },
      // Unpaired UTF-16 surrogate in flowIds
      {
        schedulesRevision: 2,
        schedules: [
          {
            triggerType: "event",
            eventKinds: ["task.created"],
            eventFilters: { flowIds: ["\uD800"] },
          },
        ],
      },
      // Missing schedulesRevision when schedules provided
      {
        schedules: [{ triggerType: "event", eventKinds: ["task.created"] }],
      },
    ]) {
      const res = await route.PATCH(patchRequest(badBody), {
        params: Promise.resolve({ slug: "proj", agentId: "core%3Atriager" }),
      });

      expect(res.status).toBe(422);
      expect((await res.json()).code).toBe("CONFIG");
    }

    const badJsonRes = await route.PATCH(
      new Request("http://localhost/api/projects/proj/agents/core%3Atriager", {
        method: "PATCH",
        headers: { origin: "http://localhost", "content-type": "application/json" },
        body: "{not-json",
      }) as NextRequest,
      { params: Promise.resolve({ slug: "proj", agentId: "core%3Atriager" }) },
    );

    expect(badJsonRes.status).toBe(422);
    expect(mocks.updateAgentLink).not.toHaveBeenCalled();
  });

  it("refuses eventKinds > 32 and enforces 401/403 auth-first before body parsing or validation", async () => {
    const tooMany = Array.from({ length: 33 }, (_, i) => `event.${i}`);
    const overLimit = await route.PATCH(
      patchRequest({
        schedulesRevision: 1,
        schedules: [{ triggerType: "event", eventKinds: tooMany }],
      }),
      { params: Promise.resolve({ slug: "proj", agentId: "core%3Atriager" }) },
    );

    expect(overLimit.status).toBe(422);
    expect(mocks.updateAgentLink).not.toHaveBeenCalled();

    mocks.requireActiveSession.mockRejectedValueOnce(
      new MaisterError("UNAUTHENTICATED", "Sign in required"),
    );
    const unauthed = await route.PATCH(
      new Request("http://localhost/api/projects/proj/agents/core%3Atriager", {
        method: "PATCH",
        headers: { origin: "http://localhost", "content-type": "application/json" },
        body: "{bad json",
      }) as NextRequest,
      { params: Promise.resolve({ slug: "proj", agentId: "core%3Atriager" }) },
    );

    expect(unauthed.status).toBe(401);

    mocks.requireProjectAction.mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "editSettings required"),
    );
    const forbidden = await route.PATCH(
      new Request("http://localhost/api/projects/proj/agents/core%3Atriager", {
        method: "PATCH",
        headers: { origin: "http://localhost", "content-type": "application/json" },
        body: "{bad json",
      }) as NextRequest,
      { params: Promise.resolve({ slug: "proj", agentId: "core%3Atriager" }) },
    );

    expect(forbidden.status).toBe(403);
    expect(mocks.updateAgentLink).not.toHaveBeenCalled();
  });

  it("accepts empty eventFilters {}, refuses >16 schedules, and maps 404/409 project/link failures", async () => {
    const emptyFilters = await route.PATCH(
      patchRequest({
        schedulesRevision: 2,
        schedules: [
          {
            triggerType: "event",
            eventKinds: ["task.created"],
            eventFilters: {},
          },
        ],
      }),
      { params: Promise.resolve({ slug: "proj", agentId: "core%3Atriager" }) },
    );

    expect(emptyFilters.status).toBe(200);
    expect(mocks.updateAgentLink).toHaveBeenCalledTimes(1);
    mocks.updateAgentLink.mockClear();

    const tooManySchedules = await route.PATCH(
      patchRequest({
        schedulesRevision: 2,
        schedules: Array.from({ length: 17 }, () => ({
          triggerType: "mention" as const,
        })),
      }),
      { params: Promise.resolve({ slug: "proj", agentId: "core%3Atriager" }) },
    );

    expect(tooManySchedules.status).toBe(422);
    expect(mocks.updateAgentLink).not.toHaveBeenCalled();

    mocks.updateAgentLink.mockRejectedValueOnce(
      new MaisterError("CONFLICT", "schedulesRevision mismatch"),
    );
    const staleRev = await route.PATCH(
      patchRequest({
        schedulesRevision: 1,
        schedules: [{ triggerType: "mention" }],
      }),
      { params: Promise.resolve({ slug: "proj", agentId: "core%3Atriager" }) },
    );

    expect(staleRev.status).toBe(409);

    mocks.updateAgentLink.mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "Agent core:triager is not attached"),
    );
    const unattached = await route.PATCH(
      patchRequest({
        schedulesRevision: 1,
        schedules: [{ triggerType: "mention" }],
      }),
      { params: Promise.resolve({ slug: "proj", agentId: "core%3Atriager" }) },
    );

    expect(unattached.status).toBe(404);
  });
});
