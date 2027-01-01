import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  actorIdentities as actorIdentitiesTable,
  assignmentEvents as assignmentEventsTable,
  assignments as assignmentsTable,
  gateChatTurns as gateChatTurnsTable,
  hitlRequests as hitlRequestsTable,
  domainEvents as domainEventsTable,
  projects as projectsTable,
  runs as runsTable,
  runSessionIncarnations as runSessionIncarnationsTable,
  runSyncAttempts as runSyncAttemptsTable,
  scratchRuns as scratchRunsTable,
  webhookEvents as webhookEventsTable,
  workspaces as workspacesTable,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { respondToHitl, HitlActor } from "@/lib/services/hitl";

vi.mock("@/lib/brain/knowledge-run-disclosure", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/brain/knowledge-run-disclosure")
  >()),
  assertRunKnowledgeDisclosure: vi.fn(async () => undefined),
  authorizeRunKnowledgeDisclosure: vi.fn(async () => []),
}));

type Row = Record<string, unknown>;
type Tables = {
  runs: Row[];
  hitl_requests: Row[];
  run_sync_attempts: Row[];
  projects: Row[];
  scratch_runs: Row[];
  assignments: Row[];
  actor_identities: Row[];
  assignment_events: Row[];
  webhook_events: Row[];
  domain_events: Row[];
  gate_chat_turns: Row[];
  workspaces: Row[];
  run_session_incarnations: Row[];
};

const dbState: {
  tables: Tables;
  updates: Array<{ table: string; set: Row }>;
} = {
  tables: {
    runs: [],
    hitl_requests: [],
    run_sync_attempts: [],
    projects: [],
    scratch_runs: [],
    assignments: [],
    actor_identities: [],
    assignment_events: [],
    webhook_events: [],
    domain_events: [],
    gate_chat_turns: [],
    workspaces: [],
    run_session_incarnations: [],
  },
  updates: [],
};

function tableOf(t: unknown): keyof Tables {
  if (t === runsTable) return "runs";
  if (t === hitlRequestsTable) return "hitl_requests";
  if (t === runSyncAttemptsTable) return "run_sync_attempts";
  if (t === projectsTable) return "projects";
  if (t === scratchRunsTable) return "scratch_runs";
  if (t === assignmentsTable) return "assignments";
  if (t === actorIdentitiesTable) return "actor_identities";
  if (t === assignmentEventsTable) return "assignment_events";
  if (t === webhookEventsTable) return "webhook_events";
  if (t === domainEventsTable) return "domain_events";
  if (t === workspacesTable) return "workspaces";
  if (t === gateChatTurnsTable) return "gate_chat_turns";
  if (t === runSessionIncarnationsTable) return "run_session_incarnations";
  throw new Error("unknown table");
}

const selectChain = (cols?: Row) => ({
  from: (table: unknown) => {
    const name = tableOf(table);
    const project = () =>
      cols
        ? (dbState.tables[name] ?? []).map((r) => {
            const o: Row = {};

            for (const k of Object.keys(cols)) o[k] = r[k];

            return o;
          })
        : (dbState.tables[name] ?? []);

    const query: any = {
      where: () => query,
      innerJoin: () => query,
      orderBy: () => query,
      limit: () => query,
      for: async () => project(),
      then: (
        onFulfilled?: ((value: Row[]) => unknown) | null,
        onRejected?: ((reason: unknown) => unknown) | null,
      ) => Promise.resolve(project()).then(onFulfilled, onRejected),
    };

    return query;
  },
});

const updateChain = (table: unknown) => {
  const name = tableOf(table);

  return {
    set: (vals: Row) => ({
      where: () => {
        dbState.updates.push({ table: name, set: vals });
        const updated = dbState.tables[name].map((r) => {
          Object.assign(r, vals);

          return r;
        });
        const result: any = Promise.resolve(updated);

        result.returning = async () => updated;

        return result;
      },
    }),
  };
};

const insertChain = (table: unknown) => {
  const name = tableOf(table);
  let inserted: Row | null = null;

  return {
    values: (row: Row) => {
      inserted = { ...row };

      if (name === "actor_identities") {
        const existing = dbState.tables.actor_identities.find(
          (actor) =>
            actor.projectId === row.projectId && actor.userId === row.userId,
        );

        if (existing) {
          Object.assign(existing, row);
          inserted = existing;
        } else {
          dbState.tables.actor_identities.push(inserted);
        }
      } else {
        dbState.tables[name].push(inserted);
      }

      const chain: any = Promise.resolve(undefined);

      chain.onConflictDoUpdate = () => chain;
      chain.returning = async () => (inserted ? [inserted] : []);

      return chain;
    },
  };
};

const fakeDb = {
  insert: insertChain,
  select: (cols?: Row) => selectChain(cols),
  update: updateChain,

  transaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
    return await fn({
      insert: insertChain,
      select: (cols?: Row) => selectChain(cols),
      update: updateChain,
    });
  },
};

const deliverPermissionSpy = vi.fn(
  async (
    _sessionId: string,
    _requestId: string,
    _optionId: string,
  ): Promise<{ ok: true }> => ({ ok: true }),
);
const cancelPermissionSpy = vi.fn(
  async (
    _sessionId: string,
    _requestId: string,
    _reason: string,
  ): Promise<{ ok: true }> => ({ ok: true }),
);
const runFlowSpy = vi.fn(async (_runId: string): Promise<void> => undefined);
const resumeRunSpy = vi.fn();
const scheduleResumedSessionDriveSpy = vi.fn();

vi.mock("@/lib/db/client", () => ({
  getDb: () => fakeDb,
}));

// The resume predicate's meaning lives entirely in its WHERE clause, which the
// fake select ignores. Control the seam: no resume in flight by default. The
// refusal branch runs against a real database in
// hitl-permission-ledger.integration.test.ts.
vi.mock("@/lib/flows/graph/permission-resume", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/flows/graph/permission-resume")
  >()),
  hasFlowPermissionResume: vi.fn(async () => false),
}));

vi.mock("@/lib/supervisor-client", () => ({
  listSessions: vi.fn(async () => []),
  cancelPrompt: vi.fn(async () => ({ cancelled: false })),
  createSession: vi.fn(),
  sendPrompt: vi.fn(),
  streamSession: async function* () {},
}));

// ADR-166: the permission delivery is a `session.input` command queued in the
// Phase-1 claim tx and delivered afterwards through the client bound to the
// run's assignment; the cancel on a failed delivery is the same command kind
// with `action:"cancel"`. This fake client keeps the wire-level spies.
vi.mock("@/lib/execution-host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/execution-host")>();

  return {
    ...actual,
    createExecutionHosts: () => ({
      forRun: async (runId: string) => ({
        assignment: { id: `assignment-${runId}`, runId, epoch: 1 },
        async prepareInput(
          _tx: unknown,
          sessionId: string,
          payload: { requestId: string; optionId?: string },
        ) {
          return {
            commandId: `cmd-${runId}`,
            payload,
            deliver: async (opts?: {
              onAck?: (
                tx: unknown,
                result: { ok: true; replayed: boolean },
              ) => Promise<void>;
            }) => {
              await deliverPermissionSpy(
                sessionId,
                payload.requestId,
                payload.optionId ?? "",
              );
              const result = { ok: true as const, replayed: false };

              await fakeDb.transaction(async (tx) => opts?.onAck?.(tx, result));

              return result;
            },
          };
        },
        deliverInput: async (
          sessionId: string,
          payload: { requestId: string; reason?: string },
        ) => {
          await cancelPermissionSpy(
            sessionId,
            payload.requestId,
            payload.reason ?? "",
          );

          return { ok: true, replayed: false };
        },
        checkpoint: vi.fn(async (sessionId: string) => ({
          alreadyCheckpointed: false,
          sessionId,
          monotonicId: 1,
        })),
      }),
      forAssignment: vi.fn(),
      local: vi.fn(),
    }),
    localHost: vi.fn(async () => ({ id: "host-1", hostKey: "eh_test" })),
    mintPlacement: vi.fn(async (_tx: unknown, input: { runId: string }) => ({
      id: `assignment-${input.runId}-2`,
      epoch: 2,
    })),
  };
});

vi.mock("@/lib/flows/runner", () => ({
  runFlow: (runId: string) => runFlowSpy(runId),
}));

vi.mock("@/lib/runs/resume", () => ({
  resumeRun: (...args: unknown[]) => resumeRunSpy(...(args as unknown[])),
}));

vi.mock("@/lib/runs/resume-driver", () => ({
  scheduleResumedSessionDrive: (...args: unknown[]) =>
    scheduleResumedSessionDriveSpy(...(args as unknown[])),
}));

// The unit fixture has no project membership tables. The review route exercises the real grant.
vi.mock("@/lib/services/human-hitl-authority", async (original) => ({
  ...await original<typeof import("@/lib/services/human-hitl-authority")>(),
  authorizeReviewFeedback: vi.fn(async () => {}),
}));

vi.mock("@/lib/authz", () => ({
  requireActiveSession: vi.fn(async () => ({
    id: "u-test",
    role: "member",
    mustChangePassword: false,
  })),
  requireProjectAction: vi.fn(async () => ({
    user: { id: "u-test", role: "member" },
    role: "member",
  })),
}));

let runtimeRoot: string;

beforeEach(async () => {
  runtimeRoot = await mkdtemp(join(tmpdir(), "hitl-service-"));
  process.env.MAISTER_RUNTIME_ROOT = runtimeRoot;
  dbState.tables = {
    runs: [],
    hitl_requests: [],
    run_sync_attempts: [],
    projects: [],
    scratch_runs: [],
    assignments: [],
    actor_identities: [],
    assignment_events: [],
    webhook_events: [],
    domain_events: [],
    gate_chat_turns: [],
    workspaces: [],
    run_session_incarnations: [],
  };
  dbState.updates = [];
  deliverPermissionSpy.mockReset();
  deliverPermissionSpy.mockImplementation(async () => ({ ok: true }));
  cancelPermissionSpy.mockReset();
  cancelPermissionSpy.mockImplementation(async () => ({ ok: true }));
  runFlowSpy.mockReset();
  runFlowSpy.mockImplementation(async () => undefined);
  resumeRunSpy.mockReset();
  scheduleResumedSessionDriveSpy.mockReset();
  scheduleResumedSessionDriveSpy.mockImplementation(() => "drive-id");
});

afterEach(async () => {
  delete process.env.MAISTER_RUNTIME_ROOT;
  await rm(runtimeRoot, { recursive: true, force: true });
});

function seedPermissionRow(
  overrides: Partial<{
    runStatus: string;
    respondedAt: Date | null;
    options: Array<{ optionId: string }>;
    response: Row | null;
    runKind: "flow" | "scratch";
    scratchDialogStatus: string;
  }> = {},
): { runId: string; hitlRequestId: string } {
  const runId = "run-perm";
  const hitlRequestId = "hitl-perm";

  dbState.tables.runs.push({
    id: runId,
    projectId: "proj-1",
    runKind: overrides.runKind ?? "flow",
    status: overrides.runStatus ?? "NeedsInput",
    currentStepId: "plan",
  });
  if (overrides.runKind === "scratch") {
    dbState.tables.scratch_runs.push({
      runId,
      projectId: "proj-1",
      dialogStatus: overrides.scratchDialogStatus ?? "NeedsInput",
      supervisorSessionId: "sup-1",
    });
  }
  dbState.tables.projects.push({ id: "proj-1", slug: "demo" });
  dbState.tables.hitl_requests.push({
    id: hitlRequestId,
    runId,
    stepId: "plan",
    kind: "permission",
    schema: {
      requestId: "req-1",
      supervisorSessionId: "sup-1",
      options: overrides.options ?? [
        { optionId: "allow" },
        { optionId: "deny" },
      ],
    },
    response: overrides.response ?? null,
    respondedAt: overrides.respondedAt ?? null,
  });

  return { runId, hitlRequestId };
}

function seedAssignment(hitlRequestId: string, runId: string): string {
  const assignmentId = `assignment-${hitlRequestId}`;

  dbState.tables.assignments.push({
    id: assignmentId,
    projectId: "proj-1",
    runId,
    taskId: null,
    nodeId: null,
    stepId: "plan",
    hitlRequestId,
    actionKind: "permission",
    status: "open",
    roleRefs: ["security_reviewer"],
    title: "Review permission",
    assigneeActorId: null,
    claimedAt: null,
    completedByActorId: null,
    completedAt: null,
    createdByActorId: null,
  });

  return assignmentId;
}

function seedFormRow(
  kind: "form" | "human" | "hook_trip" = "form",
  overrides: Partial<{
    runStatus: string;
    respondedAt: Date | null;
    schema: unknown;
    response: unknown;
  }> = {},
): { runId: string; hitlRequestId: string; stepId: string } {
  const runId = "run-form";
  const hitlRequestId = "hitl-form";

  dbState.tables.runs.push({
    id: runId,
    projectId: "proj-1",
    status: overrides.runStatus ?? "NeedsInput",
    currentStepId: "review",
  });
  dbState.tables.projects.push({ id: "proj-1", slug: "demo" });
  dbState.tables.hitl_requests.push({
    id: hitlRequestId,
    runId,
    stepId: "review",
    kind,
    schema: overrides.schema ?? { fields: [] },
    response: overrides.response ?? null,
    respondedAt: overrides.respondedAt ?? null,
  });

  return { runId, hitlRequestId, stepId: "review" };
}

describe("respondToHitl service — kind=permission", () => {
  it("happy two-phase: stores response, delivers, marks respondedAt; returns 200", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    const res = await respondToHitl(
      { runId, hitlRequestId, body: { optionId: "allow" } },
      actor,
      { db: fakeDb },
    );

    expect(res.status).toBe(200);
    expect(deliverPermissionSpy).toHaveBeenCalledWith(
      "sup-1",
      "req-1",
      "allow",
    );
    const hitl = dbState.tables.hitl_requests[0];

    expect(hitl.response).toEqual({ optionId: "allow" });
    expect(hitl.respondedAt).toBeInstanceOf(Date);
  });

  it("linked assignment is claimed by the responding actor and completed", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();
    const assignmentId = seedAssignment(hitlRequestId, runId);
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    const res = await respondToHitl(
      { runId, hitlRequestId, body: { optionId: "allow" } },
      actor,
      { db: fakeDb },
    );

    expect(res.status).toBe(200);
    expect(dbState.tables.actor_identities[0]).toMatchObject({
      projectId: "proj-1",
      kind: "user",
      userId: "u-test",
    });
    expect(dbState.tables.assignments[0]).toMatchObject({
      id: assignmentId,
      status: "completed",
      assigneeActorId: dbState.tables.actor_identities[0].id,
      completedByActorId: dbState.tables.actor_identities[0].id,
    });
    expect(
      dbState.tables.assignment_events.map((event) => event.eventKind),
    ).toEqual(["claimed", "responded"]);
  });

  it("rejects optionId not in declared options with CONFIG error", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      options: [{ optionId: "allow" }],
    });
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    await expect(
      respondToHitl(
        { runId, hitlRequestId, body: { optionId: "rogue" } },
        actor,
        { db: fakeDb },
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });
    expect(deliverPermissionSpy).not.toHaveBeenCalled();
  });

  // ADR-177 amendment 2026-09-26 (D-G2): the route dispatches on the host's
  // reason plus the session's incarnation, and never writes a terminal run
  // status — the crash boundary owns a dead session's run.
  function incarnation(state: string): void {
    dbState.tables.run_session_incarnations.push({
      id: "inc-1",
      runId: "run-perm",
      hostSessionId: "sup-1",
      state,
    });
  }

  function hostRefusal(reason?: string): MaisterError {
    return new MaisterError(
      "HITL_TIMEOUT",
      "no deferred",
      reason === undefined ? {} : { details: { reason } },
    );
  }

  it("permission_not_pending on a live session → 410, the row closes, the run is untouched", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    incarnation("active");
    deliverPermissionSpy.mockRejectedValueOnce(
      hostRefusal("permission_not_pending"),
    );

    const res = await respondToHitl(
      { runId, hitlRequestId, body: { optionId: "allow" } },
      { kind: "user", userId: "u-test", label: "Test User" },
      { db: fakeDb },
    );

    expect(res.status).toBe(410);
    await expect(res.json()).resolves.toMatchObject({
      code: "HITL_TIMEOUT",
      details: { reason: "permission_not_pending" },
    });
    expect(dbState.tables.runs[0].status).toBe("NeedsInput");
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeInstanceOf(Date);
    expect(dbState.tables.domain_events).toHaveLength(0);
  });

  it.each([
    ["the host names session_ended", "session_ended", "active"],
    ["the host names no reason (older host)", undefined, "active"],
    ["the incarnation is crashed", "permission_not_pending", "crashed"],
  ])(
    "%s → 409 session_ended, the answer is kept, no run write",
    async (_label, reason, incarnationState) => {
      const { runId, hitlRequestId } = seedPermissionRow();

      incarnation(incarnationState);
      deliverPermissionSpy.mockRejectedValueOnce(hostRefusal(reason));

      const res = await respondToHitl(
        { runId, hitlRequestId, body: { optionId: "allow" } },
        { kind: "user", userId: "u-test", label: "Test User" },
        { db: fakeDb },
      );

      expect(res.status).toBe(409);
      await expect(res.json()).resolves.toMatchObject({
        code: "CONFLICT",
        details: { reason: "session_ended" },
      });
      expect(dbState.tables.runs[0].status).toBe("NeedsInput");
      expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
      expect(dbState.tables.hitl_requests[0].response).toEqual({
        optionId: "allow",
      });
      expect(dbState.tables.domain_events).toHaveLength(0);
      expect(dbState.tables.webhook_events).toHaveLength(0);
    },
  );

  it("EXECUTOR_UNAVAILABLE from supervisor → 503 + state preserved", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    deliverPermissionSpy.mockRejectedValueOnce(
      new MaisterError("EXECUTOR_UNAVAILABLE", "no supervisor"),
    );

    const res = await respondToHitl(
      { runId, hitlRequestId, body: { optionId: "allow" } },
      actor,
      { db: fakeDb },
    );

    expect(res.status).toBe(503);
    expect(dbState.tables.runs[0].status).toBe("NeedsInput");
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      optionId: "allow",
    });
    // Unreachable supervisor → keep the deferred alive for retry; do NOT cancel.
    expect(cancelPermissionSpy).not.toHaveBeenCalled();
  });

  it("ACP_PROTOCOL from supervisor → releases the live deferred (cancelPermission once) and rethrows", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    deliverPermissionSpy.mockRejectedValueOnce(
      new MaisterError("ACP_PROTOCOL", "supervisor rejected delivery"),
    );

    await expect(
      respondToHitl(
        { runId, hitlRequestId, body: { optionId: "allow" } },
        actor,
        { db: fakeDb },
      ),
    ).rejects.toMatchObject({ code: "ACP_PROTOCOL" });

    // The delivery itself failed (deferred still live) → it MUST be released
    // exactly once with the live supervisor handles, or the agent leaks until
    // its keep-alive timeout.
    expect(cancelPermissionSpy).toHaveBeenCalledTimes(1);
    expect(cancelPermissionSpy).toHaveBeenCalledWith(
      "sup-1",
      "req-1",
      expect.stringContaining("ACP_PROTOCOL"),
    );
    // respondedAt stays null (marker was never committed) so a retry can recover.
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
  });

  it("retry after EXECUTOR_UNAVAILABLE with a DIFFERENT optionId throws CONFLICT", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    deliverPermissionSpy.mockRejectedValueOnce(
      new MaisterError("EXECUTOR_UNAVAILABLE", "no supervisor"),
    );

    const first = await respondToHitl(
      { runId, hitlRequestId, body: { optionId: "allow" } },
      actor,
      { db: fakeDb },
    );

    expect(first.status).toBe(503);
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      optionId: "allow",
    });

    deliverPermissionSpy.mockReset();
    deliverPermissionSpy.mockImplementation(async () => ({ ok: true }));

    await expect(
      respondToHitl(
        { runId, hitlRequestId, body: { optionId: "deny" } },
        actor,
        { db: fakeDb },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(deliverPermissionSpy).not.toHaveBeenCalled();
  });

  it("retry after EXECUTOR_UNAVAILABLE with the SAME optionId is idempotent and succeeds", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    deliverPermissionSpy.mockRejectedValueOnce(
      new MaisterError("EXECUTOR_UNAVAILABLE", "no supervisor"),
    );

    const first = await respondToHitl(
      { runId, hitlRequestId, body: { optionId: "allow" } },
      actor,
      { db: fakeDb },
    );

    expect(first.status).toBe(503);

    deliverPermissionSpy.mockReset();
    deliverPermissionSpy.mockImplementation(async () => ({ ok: true }));

    const second = await respondToHitl(
      { runId, hitlRequestId, body: { optionId: "allow" } },
      actor,
      { db: fakeDb },
    );

    expect(second.status).toBe(200);
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      optionId: "allow",
    });
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeInstanceOf(Date);
    expect(deliverPermissionSpy).toHaveBeenCalledTimes(1);
  });

  it("already-delivered with the SAME optionId is idempotent and returns 200", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      respondedAt: new Date(),
      response: { optionId: "allow" },
    });
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    const res = await respondToHitl(
      { runId, hitlRequestId, body: { optionId: "allow" } },
      actor,
      { db: fakeDb },
    );

    expect(res.status).toBe(200);
    expect(deliverPermissionSpy).not.toHaveBeenCalled();
  });

  it("missing optionId throws CONFIG error", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    await expect(
      respondToHitl({ runId, hitlRequestId, body: {} }, actor, { db: fakeDb }),
    ).rejects.toMatchObject({ code: "CONFIG" });
    expect(deliverPermissionSpy).not.toHaveBeenCalled();
  });

  it("run in terminal state (Failed) throws CONFLICT error", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      runStatus: "Failed",
    });
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    await expect(
      respondToHitl(
        { runId, hitlRequestId, body: { optionId: "allow" } },
        actor,
        { db: fakeDb },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(deliverPermissionSpy).not.toHaveBeenCalled();
  });
});

describe("respondToHitl service — kind=form / kind=human", () => {
  it("form happy path: atomicWrite + commit + queueMicrotask runFlow; 200", async () => {
    const { runId, hitlRequestId, stepId } = seedFormRow("form");
    const payload = { approved: true };
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    const res = await respondToHitl(
      { runId, hitlRequestId, body: { response: payload } },
      actor,
      { db: fakeDb },
    );

    expect(res.status).toBe(200);

    const artifactPath = join(
      runtimeRoot,
      ".maister",
      "demo",
      "runs",
      runId,
      `input-${stepId}.json`,
    );

    const onDisk = JSON.parse(await readFile(artifactPath, "utf8"));

    expect(onDisk).toEqual(payload);
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeInstanceOf(Date);
    expect(dbState.tables.runs[0].status).toBe("NeedsInput");
    await new Promise((r) => setImmediate(r));
    expect(runFlowSpy).toHaveBeenCalledWith(runId);
  });

  it("human round-trip identical to form except kind is human", async () => {
    const { runId, hitlRequestId, stepId } = seedFormRow("human");
    const payload = { decision: "approve", comments: "lgtm" };
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    const res = await respondToHitl(
      { runId, hitlRequestId, body: { response: payload } },
      actor,
      { db: fakeDb },
    );

    expect(res.status).toBe(200);
    const artifactPath = join(
      runtimeRoot,
      ".maister",
      "demo",
      "runs",
      runId,
      `input-${stepId}.json`,
    );
    const onDisk = JSON.parse(await readFile(artifactPath, "utf8"));

    expect(onDisk).toEqual(payload);
  });

  it("form already-delivered (respondedAt set) with different payload throws CONFLICT", async () => {
    const { runId, hitlRequestId } = seedFormRow("form", {
      respondedAt: new Date(),
      response: { approved: false },
    });
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    await expect(
      respondToHitl(
        { runId, hitlRequestId, body: { response: { approved: true } } },
        actor,
        { db: fakeDb },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("form with terminal run state throws CONFLICT error", async () => {
    const { runId, hitlRequestId } = seedFormRow("form", {
      runStatus: "Crashed",
    });
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    await expect(
      respondToHitl(
        { runId, hitlRequestId, body: { response: { approved: true } } },
        actor,
        { db: fakeDb },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("missing response body throws CONFIG error", async () => {
    const { runId, hitlRequestId } = seedFormRow("form");
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    await expect(
      respondToHitl({ runId, hitlRequestId, body: {} }, actor, { db: fakeDb }),
    ).rejects.toMatchObject({ code: "CONFIG" });
  });

  it("artifact-write failure returns 503 retryable and does NOT mark respondedAt", async () => {
    const { runId, hitlRequestId } = seedFormRow("form");
    const payload = { approved: true };
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };
    const writeSpy = vi
      .spyOn(await import("@/lib/atomic"), "atomicWriteJson")
      .mockRejectedValueOnce(new Error("EACCES"));

    const res = await respondToHitl(
      { runId, hitlRequestId, body: { response: payload } },
      actor,
      { db: fakeDb },
    );

    expect(res.status).toBe(503);
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
    expect(dbState.tables.hitl_requests[0].response).toEqual(payload);
    writeSpy.mockRestore();
  });
});

describe("respondToHitl service — graph review decision", () => {
  const reviewSchema = {
    review: true,
    allowedDecisions: ["approve", "rework"],
    transitions: { approve: "done", rework: "implement" },
    reworkTargets: ["implement"],
    workspacePolicies: ["keep"],
    commentsVar: "comments",
  };

  it("rejects a fresh rework decision without preview fingerprints before mutation", async () => {
    const { runId, hitlRequestId } = seedFormRow("human", {
      schema: reviewSchema,
    });
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    await expect(
      respondToHitl(
        {
          runId,
          hitlRequestId,
          body: {
            response: {
              decision: "rework",
              comments: "tighten errors",
              workspacePolicy: "keep",
            },
          },
        },
        actor,
        { db: fakeDb },
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
    const row = dbState.tables.hitl_requests[0];

    expect(row.response).toBeNull();
    expect(row.respondedAt).toBeNull();
  });

  it("approve decision (terminal target): 200, no rework_target/workspace_policy", async () => {
    const { runId, hitlRequestId } = seedFormRow("human", {
      schema: reviewSchema,
    });
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    const res = await respondToHitl(
      {
        runId,
        hitlRequestId,
        body: { response: { decision: "approve" } },
      },
      actor,
      { db: fakeDb },
    );

    expect(res.status).toBe(200);
    const row = dbState.tables.hitl_requests[0];

    expect(row.decision).toBe("approve");
    expect(row.reworkTarget).toBeNull();
    expect(row.workspacePolicy).toBeNull();
  });

  it("treats a rework retry with reordered response keys as idempotent", async () => {
    const storedResponse = {
      decision: "rework",
      comments: "tighten errors",
      workspacePolicy: "keep",
    };
    const { runId, hitlRequestId } = seedFormRow("human", {
      schema: reviewSchema,
      response: storedResponse,
      respondedAt: new Date(),
    });
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    const res = await respondToHitl(
      {
        runId,
        hitlRequestId,
        body: {
          response: {
            workspacePolicy: "keep",
            comments: "tighten errors",
            decision: "rework",
          },
          reviewSourceFingerprint: `sha256:${"a".repeat(64)}`,
          reviewFeedbackFingerprint: `sha256:${"b".repeat(64)}`,
        },
      },
      actor,
      { db: fakeDb },
    );

    expect(res.status).toBe(200);
    expect(dbState.tables.hitl_requests[0].response).toEqual(storedResponse);
  });

  it("undeclared decision throws NEEDS_INPUT, no mutation (pre-claim)", async () => {
    const { runId, hitlRequestId } = seedFormRow("human", {
      schema: reviewSchema,
    });
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    await expect(
      respondToHitl(
        {
          runId,
          hitlRequestId,
          body: { response: { decision: "bogus" } },
        },
        actor,
        { db: fakeDb },
      ),
    ).rejects.toMatchObject({ code: "NEEDS_INPUT" });
    const row = dbState.tables.hitl_requests[0];

    expect(row.respondedAt).toBeNull();
    expect(row.response).toBeNull();
    expect(row.decision ?? null).toBeNull();
  });
});

describe("respondToHitl service — error cases", () => {
  it("unknown runId returns PRECONDITION run_unavailable", async () => {
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    try {
      await respondToHitl(
        {
          runId: "run-missing",
          hitlRequestId: "unknown-hitl",
          body: { optionId: "allow" },
        },
        actor,
        { db: fakeDb },
      );
      expect.fail("should throw");
    } catch (err) {
      if (err instanceof MaisterError) {
        expect(err.code).toBe("PRECONDITION");
        expect(err.details).toEqual({ reason: "run_unavailable" });
      } else {
        throw err;
      }
    }
  });

  it("unknown hitlRequestId returns PRECONDITION error", async () => {
    dbState.tables.runs.push({
      id: "run-x",
      projectId: "proj-1",
      runKind: "flow",
      status: "NeedsInput",
      currentStepId: "plan",
    });
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    try {
      await respondToHitl(
        {
          runId: "run-x",
          hitlRequestId: "unknown-hitl",
          body: { optionId: "allow" },
        },
        actor,
        { db: fakeDb },
      );
      expect.fail("should throw");
    } catch (err) {
      if (err instanceof MaisterError) {
        expect(err.code).toBe("PRECONDITION");
        expect(err.message).toContain("hitl request not found");
      } else {
        throw err;
      }
    }
  });

  it("mismatched runId returns PRECONDITION error", async () => {
    seedPermissionRow();
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    try {
      await respondToHitl(
        {
          runId: "other-run",
          hitlRequestId: "hitl-perm",
          body: { optionId: "allow" },
        },
        actor,
        { db: fakeDb },
      );
      expect.fail("should throw");
    } catch (err) {
      if (err instanceof MaisterError) {
        expect(err.code).toBe("PRECONDITION");
      } else {
        throw err;
      }
    }
  });
});

describe("respondToHitl service — actor kind", () => {
  it("user actor (kind=user) processes request normally", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    const res = await respondToHitl(
      { runId, hitlRequestId, body: { optionId: "allow" } },
      actor,
      { db: fakeDb },
    );

    expect(res.status).toBe(200);
    expect(deliverPermissionSpy).toHaveBeenCalled();
  });

  it("api_token actor answers a permission HITL in its own project (D7 permits permission/form)", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();
    const actor: HitlActor = {
      kind: "api_token",
      tokenId: "t1",
      projectId: "proj-1",
      label: "token",
    };

    const res = await respondToHitl(
      { runId, hitlRequestId, body: { optionId: "allow" } },
      actor,
      { db: fakeDb },
    );

    expect(res.status).toBe(200);
  });

  it("api_token actor answering a human-kind HITL throws UNAUTHORIZED (D7)", async () => {
    const { runId, hitlRequestId } = seedFormRow("human");
    const actor: HitlActor = {
      kind: "api_token",
      tokenId: "t1",
      projectId: "proj-1",
      label: "token",
    };

    await expect(
      respondToHitl(
        { runId, hitlRequestId, body: { response: { approved: true } } },
        actor,
        { db: fakeDb },
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("api_token actor answering a hook_trip HITL throws UNAUTHORIZED (ADR-108: a guardrail trip is human-only)", async () => {
    const { runId, hitlRequestId } = seedFormRow("hook_trip");
    const actor: HitlActor = {
      kind: "api_token",
      tokenId: "t1",
      projectId: "proj-1",
      label: "token",
    };

    await expect(
      respondToHitl(
        { runId, hitlRequestId, body: { response: { resume: true } } },
        actor,
        { db: fakeDb },
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("api_token actor with a mismatched project throws UNAUTHORIZED", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();
    const actor: HitlActor = {
      kind: "api_token",
      tokenId: "t1",
      projectId: "other-project",
      label: "token",
    };

    await expect(
      respondToHitl(
        { runId, hitlRequestId, body: { optionId: "allow" } },
        actor,
        { db: fakeDb },
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});

// M17 ADR-054: human_confidence assessment field tests
describe("respondToHitl service — M17 human_confidence", () => {
  it("form response with confidence: 0.8 stores humanConfidence and echoes in response", async () => {
    const { runId, hitlRequestId } = seedFormRow("form");
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    const res = await respondToHitl(
      {
        runId,
        hitlRequestId,
        body: { response: { userComment: "looks good" }, confidence: 0.8 },
      },
      actor,
      { db: fakeDb },
    );

    expect(res.status).toBe(200);
    const stored = dbState.tables.hitl_requests.find(
      (r) => r.id === hitlRequestId,
    );

    expect(stored?.humanConfidence).toBe(0.8);
    expect((stored?.response as any)?.confidence).toBe(0.8);
    expect((stored?.response as any)?.userComment).toBe("looks good");
  });

  it("confidence absent in body leaves humanConfidence NULL", async () => {
    const { runId, hitlRequestId } = seedFormRow("form");
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    const res = await respondToHitl(
      { runId, hitlRequestId, body: { response: { userComment: "ok" } } },
      actor,
      { db: fakeDb },
    );

    expect(res.status).toBe(200);
    const stored = dbState.tables.hitl_requests.find(
      (r) => r.id === hitlRequestId,
    );

    expect(stored?.humanConfidence).toBeUndefined();
    expect((stored?.response as any)?.confidence).toBeUndefined();
  });

  it("confidence: 1.5 (out of range) throws NEEDS_INPUT", async () => {
    const { runId, hitlRequestId } = seedFormRow("form");
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    await expect(
      respondToHitl(
        {
          runId,
          hitlRequestId,
          body: { response: { field: "value" }, confidence: 1.5 },
        },
        actor,
        { db: fakeDb },
      ),
    ).rejects.toMatchObject({ code: "NEEDS_INPUT" });
    const stored = dbState.tables.hitl_requests.find(
      (r) => r.id === hitlRequestId,
    );

    expect(stored?.response).toBeNull();
    // seedFormRow always initialises respondedAt to null; the throw must not have
    // mutated it to a Date, so null (never written to) is correct here.
    expect(stored?.respondedAt).toBeNull();
  });

  it("confidence: -0.1 (out of range) throws NEEDS_INPUT", async () => {
    const { runId, hitlRequestId } = seedFormRow("form");
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    await expect(
      respondToHitl(
        {
          runId,
          hitlRequestId,
          body: { response: { field: "value" }, confidence: -0.1 },
        },
        actor,
        { db: fakeDb },
      ),
    ).rejects.toMatchObject({ code: "NEEDS_INPUT" });
  });

  it("permission response ignores confidence in body", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    const res = await respondToHitl(
      { runId, hitlRequestId, body: { optionId: "allow", confidence: 0.9 } },
      actor,
      { db: fakeDb },
    );

    expect(res.status).toBe(200);
    const stored = dbState.tables.hitl_requests.find(
      (r) => r.id === hitlRequestId,
    );

    expect(stored?.humanConfidence).toBeUndefined();
    expect((stored?.response as any)?.confidence).toBeUndefined();
    expect((stored?.response as any)?.optionId).toBe("allow");
  });

  it("idempotent retry with same confidence succeeds (200)", async () => {
    const { runId, hitlRequestId } = seedFormRow("form", {
      response: { data: "value", confidence: 0.7 },
      respondedAt: new Date(),
    });
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    const res = await respondToHitl(
      {
        runId,
        hitlRequestId,
        body: { response: { data: "value" }, confidence: 0.7 },
      },
      actor,
      { db: fakeDb },
    );

    expect(res.status).toBe(200);
  });

  it("conflicting retry with different confidence throws CONFLICT", async () => {
    const { runId, hitlRequestId } = seedFormRow("form", {
      response: { data: "value", confidence: 0.7 },
    });
    const actor: HitlActor = {
      kind: "user",
      userId: "u-test",
      label: "Test User",
    };

    await expect(
      respondToHitl(
        {
          runId,
          hitlRequestId,
          body: { response: { data: "value" }, confidence: 0.9 },
        },
        actor,
        { db: fakeDb },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
