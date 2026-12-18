import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { jsonRequest, review } from "./binding-request";

import { MaisterError } from "@/lib/errors-core";

// P1.5 (ADR-111): the PATCH route folds `configValues` into the SAME aggregating
// `updateAgentLink` call, remapping the wire field to the service/column key
// `config` (SET = object, CLEAR = explicit null), and validates the body shape.

const mocks = vi.hoisted(() => ({
  requireActiveSession: vi.fn(),
  requireProjectAction: vi.fn(),
  projectRows: [] as unknown[],
  updateAgentLink: vi.fn(),
  detachAgent: vi.fn(),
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
  updateAgentLink: mocks.updateAgentLink,
  detachAgent: mocks.detachAgent,
}));

const params = (agentId = "core:triager") => ({
  params: Promise.resolve({ slug: "proj", agentId }),
});

let route: typeof import("../route");

beforeEach(async () => {
  mocks.requireActiveSession.mockResolvedValue({ id: "user-1" });
  mocks.requireProjectAction.mockResolvedValue({ role: "member" });
  mocks.projectRows = [{ id: "project-1", archivedAt: null }];
  mocks.updateAgentLink.mockResolvedValue(undefined);

  route = await import("../route");
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("PATCH /api/projects/[slug]/agents/[agentId] config (ADR-111)", () => {
  it("forwards configValues as patch.config (SET) in the aggregating call", async () => {
    const res = await route.PATCH(
      jsonRequest("PATCH", {
        configValues: { auto_enqueue: "always", detect_duplicates: false },
      }),
      params(),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mocks.requireProjectAction).toHaveBeenCalledWith(
      "project-1",
      "editSettings",
    );
    expect(mocks.updateAgentLink).toHaveBeenCalledTimes(1);
    expect(mocks.updateAgentLink).toHaveBeenCalledWith({
      projectId: "project-1",
      agentId: "core:triager",
      // ADR-157: the acting operator now rides along so the service can
      // authorize `contextRepos` against each sibling at write time.
      actorUserId: "user-1",
      review,
      patch: {
        config: { auto_enqueue: "always", detect_duplicates: false },
      },
    });
  });

  it("forwards an explicit null as patch.config: null (CLEAR)", async () => {
    await route.PATCH(jsonRequest("PATCH", { configValues: null }), params());

    expect(mocks.updateAgentLink).toHaveBeenCalledWith({
      projectId: "project-1",
      agentId: "core:triager",
      // ADR-157: the acting operator now rides along so the service can
      // authorize `contextRepos` against each sibling at write time.
      actorUserId: "user-1",
      review,
      patch: { config: null },
    });
  });

  it("omits config from the patch when configValues is absent (untouched)", async () => {
    await route.PATCH(jsonRequest("PATCH", { enabled: false }), params());

    const call = mocks.updateAgentLink.mock.calls[0][0] as {
      patch: Record<string, unknown>;
    };

    expect(call.patch).toEqual({ enabled: false });
    expect(Object.prototype.hasOwnProperty.call(call.patch, "config")).toBe(
      false,
    );
  });

  it("rides the same body as the other aggregating fields", async () => {
    await route.PATCH(
      jsonRequest("PATCH", {
        enabled: true,
        branchBase: "develop",
        configValues: { intake_mode: "clarify" },
      }),
      params(),
    );

    expect(mocks.updateAgentLink).toHaveBeenCalledWith({
      projectId: "project-1",
      agentId: "core:triager",
      // ADR-157: the acting operator now rides along so the service can
      // authorize `contextRepos` against each sibling at write time.
      actorUserId: "user-1",
      review,
      patch: {
        enabled: true,
        branchBase: "develop",
        config: { intake_mode: "clarify" },
      },
    });
  });

  it("rejects an unknown body field with 422 CONFIG before any write", async () => {
    const res = await route.PATCH(
      jsonRequest("PATCH", { configValues: {}, bogus: 1 }),
      params(),
    );

    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("CONFIG");
    expect(mocks.updateAgentLink).not.toHaveBeenCalled();
  });

  it("rejects an empty PATCH body with 422 CONFIG", async () => {
    const res = await route.PATCH(jsonRequest("PATCH", {}), params());

    expect(res.status).toBe(422);
    expect(mocks.updateAgentLink).not.toHaveBeenCalled();
  });

  it("refuses a non-editor with 403 before any write", async () => {
    mocks.requireProjectAction.mockRejectedValue(
      new MaisterError("UNAUTHORIZED", "requires member"),
    );

    const res = await route.PATCH(
      jsonRequest("PATCH", { configValues: {} }),
      params(),
    );

    expect(res.status).toBe(403);
    expect(mocks.updateAgentLink).not.toHaveBeenCalled();
  });
});

describe("PATCH project agent instance profile", () => {
  it.each([{ promptOverride: null }, { additionalMcpRefs: [] }])(
    "forwards the actor and propagates repository access refusal when clearing %j",
    async (profile) => {
      mocks.updateAgentLink.mockRejectedValueOnce(
        new MaisterError("UNAUTHORIZED", "repository access denied"),
      );

      const response = await route.PATCH(
        jsonRequest("PATCH", {
          schedulesRevision: 1,
          expectedInstallId: "install-1",
          ...profile,
        }),
        params(),
      );

      expect(response.status).toBe(403);
      expect(mocks.requireProjectAction).toHaveBeenCalledWith(
        "project-1",
        "editSettings",
      );
      expect(mocks.updateAgentLink).toHaveBeenCalledWith(
        expect.objectContaining({
          actorUserId: "user-1",
          review,
          patch: {
            ...profile,
            schedulesRevision: 1,
            expectedInstallId: "install-1",
          },
        }),
      );
    },
  );
});

describe("scheduled request HTTP input", () => {
  it.each([null, "multiline\n{{literal}}", ""])(
    "preserves explicit request presence through the aggregating boundary",
    async (requestAtLaunch) => {
      const schedule = {
        triggerType: "cron",
        cronExpr: "* * * * *",
        timezone: "UTC",
        requestAtLaunch,
      };
      const response = await route.PATCH(
        jsonRequest("PATCH", { schedulesRevision: 1, schedules: [schedule] }),
        params(),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(mocks.updateAgentLink).toHaveBeenCalledWith(
        expect.objectContaining({
          patch: { schedulesRevision: 1, schedules: [schedule] },
        }),
      );
    },
  );
  it("rejects a nonstring request and public launch snapshots", async () => {
    const invalid = [
      {
        schedulesRevision: 1,
        schedules: [
          {
            triggerType: "cron",
            cronExpr: "* * * * *",
            timezone: "UTC",
            requestAtLaunch: 4,
          },
        ],
      },
      { scheduledRequestSnapshot: { version: 1 } },
    ];

    for (const body of invalid) {
      const response = await route.PATCH(jsonRequest("PATCH", body), params());

      expect(response.status).toBe(422);
    }
    expect(mocks.updateAgentLink).not.toHaveBeenCalled();
  });
});
