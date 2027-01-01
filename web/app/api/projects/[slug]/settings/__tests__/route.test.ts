import type { NextRequest } from "next/server";

import { getTableName } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors";

type Row = Record<string, unknown>;
type OrderedRows = Promise<Row[]> & { for: (mode: "update") => Promise<Row[]> };
type FakeDb = {
  transaction: <T>(fn: (tx: FakeDb) => Promise<T>) => Promise<T>;
  select: () => {
    from: (table: unknown) => {
      where: () => OrderedRows & { orderBy: () => OrderedRows };
    };
  };
  update: (table: unknown) => {
    set: (values: Row) => {
      where: () => Promise<void> & { returning: () => Promise<Row[]> };
    };
  };
};

const mocks = vi.hoisted(() => ({
  lockProjectSettingsGrant: vi.fn(),
  lockTaskLaunchReservation: vi.fn(),
  requireActiveSession: vi.fn(),
  requireProjectAction: vi.fn(),
}));

const state: {
  projects: Row[];
  runners: Row[];
  armedTasks: Array<{ id: string }>;
  updates: Array<{ tableName: string; values: Row }>;
} = {
  projects: [],
  runners: [],
  armedTasks: [],
  updates: [],
};

function rowsForTable(table: unknown): Row[] {
  const tableName = getTableName(table as never);

  if (tableName === "projects") return state.projects;
  if (tableName === "platform_acp_runners") return state.runners;
  if (tableName === "tasks") return state.armedTasks;

  return [];
}

const fakeDb: FakeDb = {
  transaction: async <T>(fn: (tx: typeof fakeDb) => Promise<T>) => fn(fakeDb),
  select: () => ({
    from: (table: unknown) => ({
      where: () => {
        const rows = Promise.resolve(rowsForTable(table));
        const ordered = Object.assign(rows, { for: () => rows });

        return Object.assign(ordered, { orderBy: () => ordered });
      },
    }),
  }),
  update: (table: unknown) => ({
    set: (values: Row) => {
      const tableName = getTableName(table as never);

      state.updates.push({ tableName, values });

      return {
        where: () => {
          const run = async () => {
            if (tableName !== "projects") return;

            Object.assign(state.projects[0], values);
          };
          const promise = run() as Promise<void> & {
            returning: () => Promise<Row[]>;
          };

          promise.returning = async () => {
            await promise;

            return rowsForTable(table);
          };

          return promise;
        },
      };
    },
  }),
};

vi.mock("@/lib/project-action-authority", () => ({
  lockProjectSettingsGrant: mocks.lockProjectSettingsGrant,
}));
vi.mock("@/lib/tasks/launch-locks", () => ({
  lockTaskLaunchReservation: mocks.lockTaskLaunchReservation,
}));
vi.mock("@/lib/authz", () => ({
  requireActiveSession: mocks.requireActiveSession,
  requireProjectAction: mocks.requireProjectAction,
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => fakeDb }));

function request(body: unknown): NextRequest {
  return new Request("http://x/api/projects/demo/settings", {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      origin: new URL(process.env.AUTH_URL || "http://x").origin,
    },
    body: JSON.stringify(body),
  }) as NextRequest;
}

async function patch(slug: string, body: unknown) {
  const { PATCH } = await import("../route");

  return PATCH(request(body), { params: Promise.resolve({ slug }) });
}

describe("PATCH /api/projects/[slug]/settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.projects = [
      {
        id: "project-1",
        slug: "demo",
        archivedAt: null,
        defaultRunnerId: "runner-1",
        deliveryPolicyDefault: null,
      },
    ];
    state.runners = [
      {
        id: "runner-1",
        enabled: true,
        readinessStatus: "Ready",
      },
    ];
    state.updates = [];
    state.armedTasks = [];
    mocks.lockProjectSettingsGrant.mockResolvedValue(true);
    mocks.requireActiveSession.mockResolvedValue({ id: "user-1" });
    mocks.requireProjectAction.mockResolvedValue({ role: "owner" });
  });

  it("refuses a grant revoked after the initial project check before writing settings", async () => {
    mocks.lockProjectSettingsGrant.mockResolvedValueOnce(false);

    const response = await patch("demo", { runnerId: null });

    expect(response.status).toBe(403);
    expect(mocks.lockProjectSettingsGrant).toHaveBeenCalledWith(
      fakeDb,
      "project-1",
      "user-1",
    );
    expect(state.updates).toEqual([]);
  });

  it("sets, clears, and re-sets the delivery-policy default through one aggregate PATCH", async () => {
    const firstPolicy = {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
    };
    const secondPolicy = {
      strategy: "rebase_merge",
      push: "on_success",
      trigger: "auto_on_ready",
      targetBranch: "release",
    };

    const restrictions = { allowedStrategies: ["merge"], allowAutoPush: false };
    const setRes = await patch("demo", {
      deliveryPolicyDefault: firstPolicy,
      deliveryPolicyRestrictions: restrictions,
    });
    const clearRes = await patch("demo", {
      deliveryPolicyDefault: null,
      deliveryPolicyRestrictions: null,
    });
    const resetRes = await patch("demo", {
      deliveryPolicyDefault: secondPolicy,
    });
    const resetBody = (await resetRes.json()) as {
      deliveryPolicyDefault: unknown;
    };

    expect(setRes.status).toBe(200);
    expect(clearRes.status).toBe(200);
    expect(await setRes.json()).toMatchObject({
      deliveryPolicyRestrictions: restrictions,
    });
    expect(await clearRes.json()).toMatchObject({
      deliveryPolicyRestrictions: null,
    });
    expect(resetRes.status).toBe(200);
    expect(resetBody.deliveryPolicyDefault).toEqual(secondPolicy);
    expect(state.updates.map((entry) => entry.values)).toEqual([
      {
        deliveryPolicyDefault: firstPolicy,
        deliveryPolicyRestrictions: restrictions,
      },
      { deliveryPolicyDefault: null, deliveryPolicyRestrictions: null },
      { deliveryPolicyDefault: secondPolicy },
    ]);
    expect(mocks.requireProjectAction).toHaveBeenCalledWith(
      "project-1",
      "editSettings",
    );
  });

  it("persists taskQueueSettings { edgeDrain, maxInFlightAuto, allowAgentAutoLaunch } and disarms waiting agent tasks when disabled (DAR-06)", async () => {
    const settings = {
      edgeDrain: false,
      maxInFlightAuto: 3,
      allowAgentAutoLaunch: true,
    };

    const setRes = await patch("demo", { taskQueueSettings: settings });
    const setBody = (await setRes.json()) as { taskQueueSettings: unknown };

    expect(setRes.status).toBe(200);
    expect(setBody.taskQueueSettings).toEqual(settings);

    state.armedTasks = [{ id: "armed-agent-task" }];
    const clearRes = await patch("demo", { taskQueueSettings: null });

    expect(clearRes.status).toBe(200);
    expect(mocks.lockTaskLaunchReservation).toHaveBeenCalledWith(
      fakeDb,
      "armed-agent-task",
    );
    expect(state.updates).toEqual([
      { tableName: "projects", values: { taskQueueSettings: settings } },
      { tableName: "projects", values: { taskQueueSettings: null } },
      {
        tableName: "tasks",
        values: {
          launchMode: null,
          launchArmedAt: null,
          queueClaimedAt: null,
        },
      },
    ]);
    expect(mocks.requireProjectAction).toHaveBeenCalledWith(
      "project-1",
      "editSettings",
    );
  });

  it("rejects maxInFlightAuto < 1 with 422 (schema range)", async () => {
    const res = await patch("demo", {
      taskQueueSettings: { maxInFlightAuto: 0 },
    });
    const body = (await res.json()) as { code: string };

    expect(res.status).toBe(422);
    expect(body.code).toBe("CONFIG");
    expect(state.updates).toEqual([]);
  });

  it("returns 403 when the caller lacks editSettings", async () => {
    mocks.requireProjectAction.mockRejectedValue(
      new MaisterError("UNAUTHORIZED", "forbidden"),
    );

    const res = await patch("demo", {
      taskQueueSettings: { edgeDrain: true },
    });

    expect(res.status).toBe(403);
    expect(state.updates).toEqual([]);
  });

  it("rejects body project identifiers instead of trusting them", async () => {
    const res = await patch("demo", {
      projectId: "attacker-project",
      deliveryPolicyDefault: null,
    });
    const body = (await res.json()) as { code: string };

    expect(res.status).toBe(422);
    expect(body.code).toBe("CONFIG");
    expect(state.updates).toEqual([]);
    // Codex-4 (auth-first): the project is resolved from the URL slug and authorized
    // BEFORE the body is parsed, so the body projectId is never trusted — and authz
    // now runs ahead of the strict-schema rejection.
    expect(mocks.requireProjectAction).toHaveBeenCalledWith(
      "project-1",
      "editSettings",
    );
  });

  it("Codex-4: an unauthenticated malformed PATCH returns 401 (auth-first), not 422", async () => {
    mocks.requireActiveSession.mockRejectedValue(
      new MaisterError("UNAUTHENTICATED", "no session"),
    );

    // A body that WOULD fail schema validation (422) if parsed — auth must win.
    const res = await patch("demo", {
      taskQueueSettings: { maxInFlightAuto: 0 },
    });

    expect(res.status).toBe(401);
    expect(state.updates).toEqual([]);
    // The request body was never parsed/authorized against.
    expect(mocks.requireProjectAction).not.toHaveBeenCalled();
  });
});
