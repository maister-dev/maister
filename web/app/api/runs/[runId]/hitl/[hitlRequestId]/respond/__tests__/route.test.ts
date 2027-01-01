import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SQL } from "drizzle-orm";

import { PgDialect } from "drizzle-orm/pg-core";
import { NextRequest } from "next/server";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { requireActiveSession } from "@/lib/authz";
import {
  actorIdentities as actorIdentitiesTable,
  assignmentEvents as assignmentEventsTable,
  assignments as assignmentsTable,
  gateChatTurns as gateChatTurnsTable,
  hitlRequests as hitlRequestsTable,
  projects as projectsTable,
  runSessionIncarnations as runSessionIncarnationsTable,
  runSessions as runSessionsTable,
  runSyncAttempts as runSyncAttemptsTable,
  runs as runsTable,
  scratchRuns as scratchRunsTable,
  tasks as tasksTable,
  domainEvents as domainEventsTable,
  evaluationParticipants as evaluationParticipantsTable,
  webhookEvents as webhookEventsTable,
  workspaces as workspacesTable,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { resolveRunPlacementHost } from "@/lib/execution-host/resolver";
import { hasFlowPermissionResume } from "@/lib/flows/graph/permission-resume";
import { authorizeReviewFeedback } from "@/lib/services/human-hitl-authority";

vi.mock("@/lib/services/human-hitl-authority", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/human-hitl-authority")>()),
  authorizeReviewFeedback: vi.fn(),
}));

vi.mock("@/lib/brain/knowledge-run-disclosure", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/brain/knowledge-run-disclosure")
  >()),
  assertRunKnowledgeDisclosure: vi.fn(async () => undefined),
  authorizeRunKnowledgeDisclosure: vi.fn(async () => []),
}));

vi.mock("@/lib/review-comments/feedback-packet", () => ({
  assertReviewFeedbackPresent: vi.fn(),
  buildReviewFeedbackPreview: vi.fn(async () => ({
    reviewSource: { fingerprint: `sha256:${"a".repeat(64)}` },
    feedback: {
      fingerprint: `sha256:${"b".repeat(64)}`,
      target: { nodeId: "review" },
      openThreadIds: [],
      gateChatMessageCount: 0,
    },
  })),
}));

type Row = Record<string, unknown>;
type Tables = {
  runs: Row[];
  hitl_requests: Row[];
  projects: Row[];
  scratch_runs: Row[];
  assignments: Row[];
  actor_identities: Row[];
  assignment_events: Row[];
  webhook_events: Row[];
  domain_events: Row[];
  gate_chat_turns: Row[];
  workspaces: Row[];
  run_sessions: Row[];
  run_session_incarnations: Row[];
  run_sync_attempts: Row[];
  tasks: Row[];
  evaluation_participants: Row[];
};

const dbState: {
  tables: Tables;
  updates: Array<{ table: string; set: Row }>;
} = {
  tables: {
    runs: [],
    hitl_requests: [],
    projects: [],
    scratch_runs: [],
    assignments: [],
    actor_identities: [],
    assignment_events: [],
    webhook_events: [],
    domain_events: [],
    gate_chat_turns: [],
    workspaces: [],
    run_sessions: [],
    run_session_incarnations: [],
    // ADR-141: the permission-respond path re-stamps an active branch-sync
    // resolver attempt. Empty here → the guard no-ops for every non-resolver run.
    run_sync_attempts: [],
    tasks: [],
    // ADR-146 D15: the budget_breach restart checks launched-evaluation lineage
    // (isLaunchedEvaluationRun). Empty here → not a launched participant, so the
    // restart takes the plain force-relaunch path like a non-member.
    evaluation_participants: [],
  },
  updates: [],
};

function tableOf(t: unknown): keyof Tables {
  if (t === runsTable) return "runs";
  if (t === hitlRequestsTable) return "hitl_requests";
  if (t === projectsTable) return "projects";
  if (t === scratchRunsTable) return "scratch_runs";
  if (t === assignmentsTable) return "assignments";
  if (t === actorIdentitiesTable) return "actor_identities";
  if (t === assignmentEventsTable) return "assignment_events";
  if (t === webhookEventsTable) return "webhook_events";
  if (t === domainEventsTable) return "domain_events";
  if (t === gateChatTurnsTable) return "gate_chat_turns";
  if (t === workspacesTable) return "workspaces";
  if (t === runSessionsTable) return "run_sessions";
  if (t === runSessionIncarnationsTable) return "run_session_incarnations";
  if (t === runSyncAttemptsTable) return "run_sync_attempts";
  if (t === tasksTable) return "tasks";
  if (t === evaluationParticipantsTable) return "evaluation_participants";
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
      orderBy: () => query,
      innerJoin: () => query,
      for: () => query,
      limit: async (count: number) => project().slice(0, count),
      then: (
        onFulfilled?: ((value: Row[]) => unknown) | null,
        onRejected?: ((reason: unknown) => unknown) | null,
      ) => Promise.resolve(project()).then(onFulfilled, onRejected),
      catch: (onRejected?: ((reason: unknown) => unknown) | null) =>
        Promise.resolve(project()).catch(onRejected),
      finally: (onFinally?: (() => void) | null) =>
        Promise.resolve(project()).finally(onFinally ?? undefined),
    };

    return query;
  },
});

const updateChain = (table: unknown) => {
  const name = tableOf(table);

  return {
    set: (vals: Row) => ({
      where: (predicate: SQL) => {
        dbState.updates.push({ table: name, set: vals });
        // Terminal cleanup only closes unanswered, non-continuation questions.
        // Respect the actual WHERE guards even when a response was just stored.
        const rows = dbState.tables[name];
        const condition = name === "hitl_requests" ? new PgDialect().sqlToQuery(predicate) : null;
        const matches = (row: Row): boolean => {
          if (!condition) return true;
          const { sql, params } = condition;

          return (!sql.includes('"run_id" = $1') || row.runId === params[0]) &&
            (!sql.includes('"responded_at" is null') || row.respondedAt == null) &&
            (!sql.includes('"flow_node_attempt_id" is null') || row.flowNodeAttemptId == null) &&
            (!sql.includes('"assigned_question_version" is null') || row.assignedQuestionVersion == null);
        };
        const updated = rows.filter(matches).map((r) => {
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
  execute: async () => undefined,
  insert: insertChain,
  select: (cols?: Row) => selectChain(cols),
  update: updateChain,

  transaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
    return await fn({
      execute: async () => undefined,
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
  ): Promise<{ ok: true; replayed?: boolean }> => ({ ok: true }),
);
// I1/I4 observability: every queued `session.input` (with the tx it was
// queued in) and every one-shot delivery (the cancel path).
const prepareInputSpy = vi.fn();
const deliverInputSpy = vi.fn();
let commandSeq = 0;
// I4: when set, the ack transaction's domain write fails AFTER the wire
// delivery succeeded (the deferred is already resolved on the host).
let poisonAck = false;

function fakeBoundClient(runId: string) {
  return {
    assignment: { id: `assignment-${runId}`, runId, epoch: 1 },
    async prepareInput(
      tx: unknown,
      sessionId: string,
      payload: { requestId: string; optionId?: string },
    ) {
      commandSeq += 1;
      const commandId = `cmd-${commandSeq}`;

      prepareInputSpy(tx, sessionId, payload, commandId);

      return {
        commandId,
        payload,
        deliver: async (opts?: {
          onAck?: (
            tx: unknown,
            result: { ok: true; replayed: boolean },
          ) => Promise<void>;
        }) => {
          const wire = await deliverPermissionSpy(
            sessionId,
            payload.requestId,
            payload.optionId ?? "",
          );
          const result = {
            ok: true as const,
            replayed: wire.replayed ?? false,
          };

          await fakeDb.transaction(async (tx) =>
            opts?.onAck?.(
              poisonAck
                ? {
                    ...tx,
                    update: () => {
                      throw new Error("ack write failed");
                    },
                  }
                : tx,
              result,
            ),
          );

          return result;
        },
      };
    },
    deliverInput: async (sessionId: string, payload: unknown) => {
      deliverInputSpy(sessionId, payload);

      return { ok: true, replayed: false };
    },
    checkpoint: vi.fn(async (sessionId: string) => ({
      alreadyCheckpointed: false,
      sessionId,
      monotonicId: 1,
    })),
  };
}
const runFlowSpy = vi.fn(async (_runId: string): Promise<void> => undefined);
const launchRunSpy = vi.fn(async (..._args: unknown[]) => ({
  runId: "run-budget-restart",
  status: "Pending",
  queuePosition: 1,
}));
const addTaskCommentSpy = vi.fn(async (..._args: unknown[]) => ({
  id: "comment-budget",
}));

// M8 review finding #2 / #3: mocks for the idle-branch
// dependencies. Tests override these per-case.
const resumeRunSpy = vi.fn();
const scheduleResumedSessionDriveSpy = vi.fn();
const startAgentSessionSpy = vi.fn();
const launchAgentRunSpy = vi.fn();
const dropWorkbenchSpy = vi.fn(async (_runId: string) => ({
  ok: true,
  runId: "run-budget",
  runStatus: "Abandoned",
  workspaceRemoved: true,
  archivedBranch: null,
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => fakeDb,
}));

// `hasFlowPermissionResume` asks whether an authorized resume is already
// carrying this answer — a question whose whole meaning lives in its WHERE
// clause, which the fake select above ignores (it returns every row of the
// table). Control the seam explicitly instead: no resume in flight by default,
// so these cases exercise the ordinary delivery path. The refusal branch is
// pinned against a real database in
// lib/services/__tests__/hitl-permission-ledger.integration.test.ts.
vi.mock("@/lib/flows/graph/permission-resume", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/flows/graph/permission-resume")
  >()),
  hasFlowPermissionResume: vi.fn(async () => false),
}));

vi.mock("@/lib/agents/permission-resume", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agents/permission-resume")>()),
  reconcileAgentPermissionResume: vi.fn(async () => undefined),
}));

// ADR-166: the permission delivery is a `session.input` command queued in the
// Phase-1 claim tx (`prepareInput`) and delivered after it commits; the ack
// callback runs the Phase-2 domain writes. The fake client below keeps the
// wire-level spy (`deliverPermissionSpy`) and records the queue/cancel calls
// (I1–I4); the real ledger/tx semantics are pinned by
// lib/services/__tests__/hitl-permission-ledger.integration.test.ts.
vi.mock("@/lib/execution-host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/execution-host")>();

  return {
    ...actual,
    createExecutionHosts: () => ({
      forRun: async (runId: string) => fakeBoundClient(runId),
      forAssignment: vi.fn(),
      local: vi.fn(),
    }),
    mintPlacement: vi.fn(async (_tx: unknown, input: { runId: string }) => ({
      id: `assignment-${input.runId}-2`,
      epoch: 2,
    })),
    // The terminal writers release the run's generation inside their CAS tx;
    // the fake db models no execution_* tables.
    releaseAssignmentForRun: vi.fn(async () => null),
  };
});

vi.mock(import("@/lib/execution-host/resolver"), async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    resolveRunPlacementHost: vi.fn(actual.resolveRunPlacementHost),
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

vi.mock("@/lib/services/runs", () => ({
  launchRun: (...args: unknown[]) => launchRunSpy(...args),
}));

vi.mock("@/lib/agents/launch", () => ({
  startAgentSession: (...args: unknown[]) =>
    startAgentSessionSpy(...(args as unknown[])),
  launchAgentRun: (...args: unknown[]) =>
    launchAgentRunSpy(...(args as unknown[])),
}));

vi.mock("@/lib/social/comments", () => ({
  addTaskComment: (...args: unknown[]) => addTaskCommentSpy(...args),
}));

vi.mock("@/lib/social/relations", () => ({
  getOpenRelationBlockers: vi.fn(async () => new Map()),
}));

vi.mock("@/lib/workbench-lifecycle/service", () => ({
  archiveWorkbench: vi.fn(),
  createWorkbenchHandoffBranch: vi.fn(),
  dropWorkbench: (runId: string) => dropWorkbenchSpy(runId),
  getWorkbenchHandoffMetadata: vi.fn(),
  isCleanWorkbenchPrecondition: (err: unknown) =>
    err instanceof Error && err.message.includes("worktree is clean"),
  snapshotWorkbenchCommit: vi.fn(),
  stopThenArchive: vi.fn(),
  stopWorkbenchRun: vi.fn(),
}));

// Stub the authz boundary so the route's RBAC check passes without pulling
// in @/auth → next-auth (whose beta ESM trips the Vitest resolver). These
// cases exercise the two-phase/error logic, not authorization.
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
  runtimeRoot = await mkdtemp(join(tmpdir(), "hitl-resp-"));
  process.env.MAISTER_RUNTIME_ROOT = runtimeRoot;
  dbState.tables = {
    runs: [],
    hitl_requests: [],
    projects: [],
    scratch_runs: [],
    assignments: [],
    actor_identities: [],
    assignment_events: [],
    webhook_events: [],
    domain_events: [],
    gate_chat_turns: [],
    workspaces: [],
    run_sessions: [],
    run_session_incarnations: [],
    run_sync_attempts: [],
    tasks: [],
    evaluation_participants: [],
  };
  dbState.updates = [];
  vi.mocked(hasFlowPermissionResume).mockResolvedValue(false);
  deliverPermissionSpy.mockReset();
  deliverPermissionSpy.mockImplementation(async () => ({ ok: true }));
  prepareInputSpy.mockReset();
  deliverInputSpy.mockReset();
  poisonAck = false;
  runFlowSpy.mockReset();
  runFlowSpy.mockImplementation(async () => undefined);
  launchRunSpy.mockReset();
  launchRunSpy.mockResolvedValue({
    runId: "run-budget-restart",
    status: "Pending",
    queuePosition: 1,
  });
  addTaskCommentSpy.mockReset();
  addTaskCommentSpy.mockResolvedValue({ id: "comment-budget" });
  resumeRunSpy.mockReset();
  scheduleResumedSessionDriveSpy.mockReset();
  scheduleResumedSessionDriveSpy.mockImplementation(() => "drive-id");
  startAgentSessionSpy.mockReset();
  startAgentSessionSpy.mockResolvedValue(undefined);
  launchAgentRunSpy.mockReset();
  dropWorkbenchSpy.mockClear();
  dropWorkbenchSpy.mockResolvedValue({
    ok: true,
    runId: "run-budget",
    runStatus: "Abandoned",
    workspaceRemoved: true,
    archivedBranch: null,
  });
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
    runKind: "flow" | "scratch" | "agent";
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
      createdByUserId: "user-1",
      visibility: "project",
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
  kind: "form" | "human" = "form",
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

function seedBudgetBreachRow(
  overrides: Partial<{
    runStatus: string;
    response: unknown;
    respondedAt: Date | null;
    workspace: boolean;
    parentRunId: string | null;
    taskId: string | null;
    flowId: string | null;
    runKind: "flow" | "scratch" | "agent";
    agentId: string | null;
    agentWorkspace: "none" | "repo_read" | "worktree" | null;
  }> = {},
): { runId: string; hitlRequestId: string } {
  const runId = "run-budget";
  const hitlRequestId = "hitl-budget";

  dbState.tables.runs.push({
    id: runId,
    projectId: "proj-1",
    runKind: overrides.runKind ?? "flow",
    status: overrides.runStatus ?? "NeedsInput",
    currentStepId: "plan",
    taskId: overrides.taskId === undefined ? "task-1" : overrides.taskId,
    flowId: overrides.flowId === undefined ? "flow-1" : overrides.flowId,
    parentRunId:
      overrides.parentRunId === undefined ? null : overrides.parentRunId,
    agentId: overrides.agentId === undefined ? null : overrides.agentId,
    agentWorkspace:
      overrides.agentWorkspace === undefined ? null : overrides.agentWorkspace,
    budgetState: {
      notified: { run: "escalate" },
      ceilingOverride: {},
    },
  });
  dbState.tables.projects.push({ id: "proj-1", slug: "demo" });
  if (overrides.taskId !== null) {
    dbState.tables.tasks.push({
      id: overrides.taskId === undefined ? "task-1" : overrides.taskId,
      projectId: "proj-1",
      status: "InFlight",
      triageStatus: "triaged",
    });
  }
  dbState.tables.hitl_requests.push({
    id: hitlRequestId,
    runId,
    stepId: "plan",
    kind: "budget_breach",
    schema: {
      kind: "budget_breach",
      scope: "run",
      meter: "tokens",
      current: 1200,
      limit: 1000,
      decisions: ["raise", "abandon"],
    },
    response: overrides.response ?? null,
    respondedAt: overrides.respondedAt ?? null,
  });
  if (overrides.workspace ?? true) {
    dbState.tables.workspaces.push({
      id: "workspace-1",
      runId,
      removedAt: null,
      baseBranch: "main",
      targetBranch: "maister/budget",
    });
  }
  dbState.tables.run_sessions.push({
    id: "session-budget",
    runId,
    runnerId: "runner-1",
  });

  return { runId, hitlRequestId };
}

// Loading the route pulls in a large module graph — ~800 ms on an idle machine.
// Done lazily inside the first test that called invokePost, that cost was
// charged to a 5 s test budget, so under machine contention the first case
// timed out. Worse, a timed-out test's POST keeps running: it later reached the
// module-level spies, whose mockImplementation now belonged to the NEXT test,
// which is how `order` collected ["queued","queued","delivered","delivered"].
// Load it once in a hook instead, where the cost is outside every test budget.
let routeModule: typeof import("../route");

beforeAll(async () => {
  routeModule = await import("../route");
}, 60_000);

async function invokePost(runId: string, hitlRequestId: string, body: unknown) {
  const { POST } = routeModule;
  const req = new NextRequest(
    new Request(
      `http://localhost/api/runs/${runId}/hitl/${hitlRequestId}/respond`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
        },
        body: JSON.stringify(body),
      },
    ),
  );

  return POST(req, {
    params: Promise.resolve({ runId, hitlRequestId }),
  });
}

describe("HITL respond route — kind=permission", () => {
  it("serializes the resume-owned claim reason without private throw context", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    vi.mocked(hasFlowPermissionResume).mockResolvedValueOnce(true);
    const response = await invokePost(runId, hitlRequestId, {
      optionId: "allow",
    });
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toMatchObject({
      code: "CONFLICT",
      details: { reason: "permission_resume_in_flight" },
    });
    expect(body.details).toEqual({ reason: "permission_resume_in_flight" });
    expect(deliverPermissionSpy).not.toHaveBeenCalled();
  });

  it("happy two-phase: stores response, delivers, marks respondedAt; returns 200", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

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

  // ADR-166 I1: the `session.input` command is queued inside the Phase-1 claim
  // transaction (a tx handle, not the root db) BEFORE the wire delivery.
  it("I1: queues the session.input command in the Phase-1 tx, then delivers it", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();
    const order: string[] = [];

    prepareInputSpy.mockImplementation(() => order.push("queued"));
    deliverPermissionSpy.mockImplementation(async () => {
      order.push("delivered");

      return { ok: true };
    });

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(200);
    expect(order).toEqual(["queued", "delivered"]);
    expect(prepareInputSpy).toHaveBeenCalledTimes(1);
    const [tx, sessionId, payload] = prepareInputSpy.mock.calls[0];

    expect(tx).not.toBe(fakeDb);
    expect(tx).toMatchObject({ insert: expect.any(Function) });
    expect(sessionId).toBe("sup-1");
    expect(payload).toEqual({
      kind: "permission",
      action: "select",
      requestId: "req-1",
      optionId: "allow",
    });
  });

  // ADR-166 I2: a definitive 503 leaves respondedAt NULL; the user's retry
  // issues a NEW command (a fresh command id), never a replay of the failed one.
  it("I2: 503 leaves respondedAt NULL and the retry issues a NEW command", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    deliverPermissionSpy.mockRejectedValueOnce(
      new MaisterError("EXECUTOR_UNAVAILABLE", "supervisor 503"),
    );

    const first = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(first.status).toBe(503);
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();

    const second = await invokePost(runId, hitlRequestId, {
      optionId: "allow",
    });

    expect(second.status).toBe(200);
    expect(prepareInputSpy).toHaveBeenCalledTimes(2);
    expect(prepareInputSpy.mock.calls[0][3]).not.toBe(
      prepareInputSpy.mock.calls[1][3],
    );
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeInstanceOf(Date);
  });

  // ADR-166 I3: a host replay (the same command id re-sent after an unknown
  // outcome) is flagged beside the stored choice, which stays exactly what
  // the operator claimed.
  it("I3: a replayed delivery records _audit.deliveryReplayed and keeps the stored choice", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    deliverPermissionSpy.mockResolvedValueOnce({ ok: true, replayed: true });

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(200);
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      optionId: "allow",
      _audit: { deliveryReplayed: true },
    });
  });

  it("I3: a first-attempt delivery records no replay audit", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(200);
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      optionId: "allow",
    });
  });

  // ADR-166 I4: a delivery that fails terminally releases the live deferred
  // with exactly ONE `session.input{cancel}` command; a failure AFTER the wire
  // delivery (ack-tx write) cancels nothing — the deferred is already resolved.
  it("I4: terminal delivery failure issues exactly one session.input cancel", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    deliverPermissionSpy.mockRejectedValueOnce(
      new MaisterError("ACP_PROTOCOL", "409 from supervisor"),
    );

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(502);
    expect(deliverInputSpy).toHaveBeenCalledTimes(1);
    expect(deliverInputSpy).toHaveBeenCalledWith("sup-1", {
      kind: "permission",
      action: "cancel",
      requestId: "req-1",
      reason: "permission delivery failed: ACP_PROTOCOL",
    });
  });

  it("I4: a post-delivery (ack) failure never cancels the already-resolved deferred", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    poisonAck = true;

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(500);
    expect(deliverPermissionSpy).toHaveBeenCalledTimes(1);
    expect(deliverInputSpy).not.toHaveBeenCalled();
  });

  it("linked assignment is claimed by the responding actor and completed", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();
    const assignmentId = seedAssignment(hitlRequestId, runId);

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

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

  it("rejects a distinct actor response when the assignment is already claimed", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    seedAssignment(hitlRequestId, runId);
    dbState.tables.assignments[0].status = "claimed";
    dbState.tables.assignments[0].assigneeActorId = "actor-other";
    vi.mocked(requireActiveSession).mockResolvedValueOnce({
      id: "u-second",
      role: "member",
      mustChangePassword: false,
    } as Awaited<ReturnType<typeof requireActiveSession>>);

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(409);
    expect(deliverPermissionSpy).not.toHaveBeenCalled();
    expect(dbState.tables.assignments[0]).toMatchObject({
      status: "claimed",
      assigneeActorId: "actor-other",
      completedAt: null,
    });
    expect(dbState.tables.assignment_events).toHaveLength(0);
  });

  it("scratch permission delivery returns the dialog to Running", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      runKind: "scratch",
    });

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(200);
    expect(dbState.tables.scratch_runs[0].dialogStatus).toBe("Running");
    expect(dbState.tables.runs[0].status).toBe("Running");
  });

  it("rejects optionId not in declared options with 400", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      options: [{ optionId: "allow" }],
    });

    const res = await invokePost(runId, hitlRequestId, {
      optionId: "rogue",
    });

    expect(res.status).toBe(400);
    expect(deliverPermissionSpy).not.toHaveBeenCalled();
  });

  // ADR-177 amendment 2026-09-26 (D-G2): a dead session's answer is never a
  // terminal write — the crash boundary settles the run and closes the row.
  it("a host 410 with no reason is unproven: 409 session_ended, nothing written", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    deliverPermissionSpy.mockRejectedValueOnce(
      new MaisterError("HITL_TIMEOUT", "expired"),
    );

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      code: "CONFLICT",
      message:
        "The agent session ended before your answer arrived, so it was not delivered.",
      details: { reason: "session_ended" },
    });
    expect(dbState.tables.runs[0].status).toBe("NeedsInput");
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
    expect(dbState.tables.domain_events).toHaveLength(0);
  });

  it("scratch session_ended → 409, the dialog and the run are the boundary's to settle", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      runKind: "scratch",
    });

    deliverPermissionSpy.mockRejectedValueOnce(
      new MaisterError("HITL_TIMEOUT", "session ended", {
        details: { reason: "session_ended" },
      }),
    );

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "session_ended" },
    });
    expect(dbState.tables.runs[0].status).toBe("NeedsInput");
    expect(dbState.tables.scratch_runs[0]).toMatchObject({
      dialogStatus: "NeedsInput",
    });
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
  });

  it("permission_not_pending on a live session → 410, the row closes, the run is untouched", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    dbState.tables.run_session_incarnations.push({
      id: "inc-1",
      runId,
      hostSessionId: "sup-1",
      state: "active",
    });
    deliverPermissionSpy.mockRejectedValueOnce(
      new MaisterError("HITL_TIMEOUT", "not pending", {
        details: { reason: "permission_not_pending" },
      }),
    );

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({
      code: "HITL_TIMEOUT",
      message: "This request is no longer pending; the run has moved on.",
      details: { reason: "permission_not_pending" },
    });
    expect(dbState.tables.runs[0].status).toBe("NeedsInput");
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeInstanceOf(Date);
  });

  it("EXECUTOR_UNAVAILABLE from supervisor → 503 + state preserved", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    deliverPermissionSpy.mockRejectedValueOnce(
      new MaisterError("EXECUTOR_UNAVAILABLE", "no supervisor"),
    );

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      code: "EXECUTOR_UNAVAILABLE",
      message:
        "Your answer is saved; delivery is pending. Retry delivery to send it.",
      details: { reason: "delivery_unavailable" },
    });
    expect(dbState.tables.runs[0].status).toBe("NeedsInput");
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      optionId: "allow",
    });
  });

  it("retry after EXECUTOR_UNAVAILABLE with a DIFFERENT optionId returns 409 (atomic claim contract)", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    deliverPermissionSpy.mockRejectedValueOnce(
      new MaisterError("EXECUTOR_UNAVAILABLE", "no supervisor"),
    );

    const first = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(first.status).toBe(503);
    // First call claimed the row with `allow`. A second submission must
    // not silently overwrite the user's prior choice.
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      optionId: "allow",
    });

    const second = await invokePost(runId, hitlRequestId, {
      optionId: "deny",
    });

    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "option_mismatch" },
    });
    expect(deliverPermissionSpy).toHaveBeenCalledTimes(1);
  });

  it("retry after EXECUTOR_UNAVAILABLE with the SAME optionId is idempotent and succeeds", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    deliverPermissionSpy.mockRejectedValueOnce(
      new MaisterError("EXECUTOR_UNAVAILABLE", "no supervisor"),
    );

    const first = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(first.status).toBe(503);

    const second = await invokePost(runId, hitlRequestId, {
      optionId: "allow",
    });

    expect(second.status).toBe(200);
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      optionId: "allow",
    });
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeInstanceOf(Date);
    expect(deliverPermissionSpy).toHaveBeenCalledTimes(2);
  });

  it("already-delivered (respondedAt set) → 409", async () => {
    // Delivered with the other option: a delivered permission always carries
    // its answer.
    const { runId, hitlRequestId } = seedPermissionRow({
      respondedAt: new Date(),
      response: { optionId: "deny" },
    });

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(409);
    expect((await res.json()).details).toEqual({ reason: "already_delivered" });
    expect(deliverPermissionSpy).not.toHaveBeenCalled();
  });

  it("a row closed before anyone answered it → 409 not_awaiting_input, never 'already delivered'", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      respondedAt: new Date(),
      response: null,
    });

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(409);
    expect((await res.json()).details).toEqual({
      reason: "not_awaiting_input",
    });
    expect(deliverPermissionSpy).not.toHaveBeenCalled();
  });

  it("already-delivered with the SAME optionId is idempotent and returns 200", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      respondedAt: new Date(),
      response: { optionId: "allow" },
    });

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(200);
    expect(deliverPermissionSpy).not.toHaveBeenCalled();
  });

  it("HITL_TIMEOUT from supervisor when respondedAt is already set by a concurrent winner returns 200 (no run→Failed)", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    deliverPermissionSpy.mockImplementation(async () => {
      dbState.tables.hitl_requests[0].respondedAt = new Date();
      throw new MaisterError("HITL_TIMEOUT", "expired");
    });

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(200);
    expect(dbState.tables.runs[0].status).toBe("NeedsInput");
  });

  it("run in terminal state (Failed) → 409", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      runStatus: "Failed",
    });

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(409);
    expect((await res.json()).details).toEqual({
      reason: "not_awaiting_input",
    });
    expect(deliverPermissionSpy).not.toHaveBeenCalled();
  });

  it("missing optionId returns 400 CONFIG", async () => {
    const { runId, hitlRequestId } = seedPermissionRow();

    const res = await invokePost(runId, hitlRequestId, {});

    expect(res.status).toBe(400);
    expect(deliverPermissionSpy).not.toHaveBeenCalled();
  });
});

describe("HITL respond route — kind=form / kind=human", () => {
  it("form happy path: atomicWrite + commit + queueMicrotask runFlow; 200", async () => {
    const { runId, hitlRequestId, stepId } = seedFormRow("form");
    const payload = { approved: true };

    const res = await invokePost(runId, hitlRequestId, { response: payload });

    expect(res.status).toBe(200);

    const artifactPath = join(
      runtimeRoot,
      ".maister",
      "demo",
      "runs",
      runId,
      `input-${stepId}.json`,
    );

    expect(existsSync(artifactPath)).toBe(true);
    const onDisk = JSON.parse(await readFile(artifactPath, "utf8"));

    expect(onDisk).toEqual(payload);
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeInstanceOf(Date);
    // runs.status stays NeedsInput so runFlow's resume path fires
    // instead of restarting the flow at step 0. The runner is the one
    // that performs the NeedsInput → Running transition.
    expect(dbState.tables.runs[0].status).toBe("NeedsInput");
    await new Promise((r) => setImmediate(r));
    expect(runFlowSpy).toHaveBeenCalledWith(runId);
  });

  it("human round-trip identical to form except kind is human", async () => {
    const { runId, hitlRequestId, stepId } = seedFormRow("human");
    const payload = { decision: "approve", comments: "lgtm" };

    const res = await invokePost(runId, hitlRequestId, { response: payload });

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

  it("form already-delivered (respondedAt set) → 409", async () => {
    const { runId, hitlRequestId } = seedFormRow("form", {
      respondedAt: new Date(),
    });

    const res = await invokePost(runId, hitlRequestId, {
      response: { approved: true },
    });

    expect(res.status).toBe(409);
    expect((await res.json()).details).toEqual({ reason: "already_delivered" });
  });

  it("form with terminal run state → 409", async () => {
    const { runId, hitlRequestId } = seedFormRow("form", {
      runStatus: "Crashed",
    });

    const res = await invokePost(runId, hitlRequestId, {
      response: { approved: true },
    });

    expect(res.status).toBe(409);
    expect((await res.json()).details).toEqual({
      reason: "not_awaiting_input",
    });
  });

  it("missing response body returns 400 CONFIG", async () => {
    const { runId, hitlRequestId } = seedFormRow("form");
    const res = await invokePost(runId, hitlRequestId, {});

    expect(res.status).toBe(400);
  });

  it("schema validation: scalar response when fields are declared returns 422", async () => {
    const { runId, hitlRequestId } = seedFormRow("form", {
      schema: {
        fields: [{ name: "approved", type: "boolean", required: true }],
      },
    });
    const res = await invokePost(runId, hitlRequestId, {
      response: "yes",
    });

    expect(res.status).toBe(422);
  });

  it("schema validation: missing required field returns 422 and does NOT write the artifact", async () => {
    const { runId, hitlRequestId, stepId } = seedFormRow("form", {
      schema: {
        fields: [{ name: "approved", type: "boolean", required: true }],
      },
    });
    const res = await invokePost(runId, hitlRequestId, {
      response: { comments: "no opinion" },
    });

    expect(res.status).toBe(422);
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
    const artifactPath = join(
      runtimeRoot,
      ".maister",
      "demo",
      "runs",
      runId,
      `input-${stepId}.json`,
    );

    expect(existsSync(artifactPath)).toBe(false);
  });

  it("schema validation: enum value outside options returns 422", async () => {
    const { runId, hitlRequestId } = seedFormRow("form", {
      schema: {
        fields: [
          {
            name: "decision",
            type: "enum",
            required: true,
            options: ["approve", "reject"],
          },
        ],
      },
    });
    const res = await invokePost(runId, hitlRequestId, {
      response: { decision: "maybe" },
    });

    expect(res.status).toBe(422);
  });

  it("schema validation: typed payload that matches the schema is accepted", async () => {
    const { runId, hitlRequestId } = seedFormRow("form", {
      schema: {
        fields: [
          { name: "approved", type: "boolean", required: true },
          { name: "comments", type: "string" },
        ],
      },
    });
    const res = await invokePost(runId, hitlRequestId, {
      response: { approved: true, comments: "lgtm" },
    });

    expect(res.status).toBe(200);
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      approved: true,
      comments: "lgtm",
    });
  });

  it("concurrent same-payload double-submit is idempotent and returns 200 both times", async () => {
    const { runId, hitlRequestId } = seedFormRow("form");
    const payload = { approved: true };
    const first = await invokePost(runId, hitlRequestId, { response: payload });

    expect(first.status).toBe(200);

    const second = await invokePost(runId, hitlRequestId, {
      response: payload,
    });

    expect(second.status).toBe(200);
    expect(dbState.tables.hitl_requests[0].response).toEqual(payload);
  });

  it("concurrent DIFFERENT-payload double-submit: second returns 409 and does NOT overwrite the artifact", async () => {
    const { runId, hitlRequestId, stepId } = seedFormRow("form");
    const first = await invokePost(runId, hitlRequestId, {
      response: { approved: true },
    });

    expect(first.status).toBe(200);

    const artifactPath = join(
      runtimeRoot,
      ".maister",
      "demo",
      "runs",
      runId,
      `input-${stepId}.json`,
    );
    const before = JSON.parse(await readFile(artifactPath, "utf8"));

    expect(before).toEqual({ approved: true });

    const second = await invokePost(runId, hitlRequestId, {
      response: { approved: false },
    });

    expect(second.status).toBe(409);
    expect((await second.json()).details).toEqual({
      reason: "already_delivered",
    });
    const after = JSON.parse(await readFile(artifactPath, "utf8"));

    expect(after).toEqual({ approved: true });
  });

  it("rejects a different response while a form answer is stored but undelivered", async () => {
    const { runId, hitlRequestId } = seedFormRow("form", {
      response: { approved: true },
    });
    const res = await invokePost(runId, hitlRequestId, {
      response: { approved: false },
    });

    expect(res.status).toBe(409);
    expect((await res.json()).details).toEqual({ reason: "option_mismatch" });
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      approved: true,
    });
  });

  it("same-payload retry on an already-delivered row re-queues runFlow when the run is still NeedsInput", async () => {
    // Simulate a process restart between Phase 3 commit and the
    // queueMicrotask wake. We seed the row as already-delivered
    // with respondedAt set, response stored, runStatus=NeedsInput.
    // A second submission with the same payload should re-fire
    // runFlow even though the route already considers the request
    // delivered.
    const { runId, hitlRequestId } = seedFormRow("form", {
      respondedAt: new Date(),
      response: { approved: true },
    });
    const res = await invokePost(runId, hitlRequestId, {
      response: { approved: true },
    });

    expect(res.status).toBe(200);
    await new Promise((r) => setImmediate(r));
    expect(runFlowSpy).toHaveBeenCalledWith(runId);
  });

  it("same-payload retry does NOT re-queue runFlow if the run has already advanced past NeedsInput", async () => {
    const { runId, hitlRequestId } = seedFormRow("form", {
      respondedAt: new Date(),
      response: { approved: true },
      runStatus: "Running",
    });
    const res = await invokePost(runId, hitlRequestId, {
      response: { approved: true },
    });

    expect(res.status).toBe(200);
    await new Promise((r) => setImmediate(r));
    expect(runFlowSpy).not.toHaveBeenCalled();
  });

  it("artifact-write failure returns 503 retryable and does NOT mark respondedAt", async () => {
    const { runId, hitlRequestId } = seedFormRow("form");
    const payload = { approved: true };
    const writeSpy = vi
      .spyOn(await import("@/lib/atomic"), "atomicWriteJson")
      .mockRejectedValueOnce(new Error("EACCES"));
    const res = await invokePost(runId, hitlRequestId, { response: payload });

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "delivery_unavailable" },
    });
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
    // Response IS stored — the user's intent is captured durably
    // so a retry replays the same value.
    expect(dbState.tables.hitl_requests[0].response).toEqual(payload);
    writeSpy.mockRestore();
  });
});

describe("HITL respond route — graph review decision (M11a)", () => {
  const reviewSchema = {
    review: true,
    allowedDecisions: ["approve", "rework"],
    transitions: { approve: "done", rework: "implement" },
    reworkTargets: ["implement"],
    workspacePolicies: ["keep"],
  };

  it("valid rework decision: 200, persists decision/workspace_policy/rework_target", async () => {
    const { runId, hitlRequestId } = seedFormRow("human", {
      schema: reviewSchema,
    });

    const res = await invokePost(runId, hitlRequestId, {
      response: {
        decision: "rework",
        comments: "tighten errors",
        workspacePolicy: "keep",
      },
      reviewSourceFingerprint: `sha256:${"a".repeat(64)}`,
      reviewFeedbackFingerprint: `sha256:${"b".repeat(64)}`,
    });

    expect(res.status).toBe(200);
    const row = dbState.tables.hitl_requests[0];

    expect(authorizeReviewFeedback).toHaveBeenCalledWith(
      expect.anything(),
      runId,
      "proj-1",
      expect.objectContaining({ answeredVia: "session", ownerUserId: "u-test" }),
    );
    expect(row.decision).toBe("rework");
    expect(row.workspacePolicy).toBe("keep");
    expect(row.reworkTarget).toBe("implement");
    expect(row.respondedAt).toBeInstanceOf(Date);
  });

  it("approve decision (terminal target): 200, no rework_target/workspace_policy", async () => {
    const { runId, hitlRequestId } = seedFormRow("human", {
      schema: reviewSchema,
    });

    const res = await invokePost(runId, hitlRequestId, {
      response: { decision: "approve" },
    });

    expect(res.status).toBe(200);
    const row = dbState.tables.hitl_requests[0];

    expect(row.decision).toBe("approve");
    expect(row.reworkTarget).toBeNull();
    expect(row.workspacePolicy).toBeNull();
  });

  it("undeclared decision → 422 NEEDS_INPUT, no mutation (pre-claim)", async () => {
    const { runId, hitlRequestId } = seedFormRow("human", {
      schema: reviewSchema,
    });

    const res = await invokePost(runId, hitlRequestId, {
      response: { decision: "bogus" },
    });

    expect(res.status).toBe(422);
    const row = dbState.tables.hitl_requests[0];

    expect(row.respondedAt).toBeNull();
    expect(row.response).toBeNull();
    expect(row.decision ?? null).toBeNull();
  });

  it("rework with an unallowed workspacePolicy → 422, no mutation", async () => {
    const { runId, hitlRequestId } = seedFormRow("human", {
      schema: reviewSchema,
    });

    const res = await invokePost(runId, hitlRequestId, {
      response: { decision: "rework", workspacePolicy: "fresh-attempt" },
    });

    expect(res.status).toBe(422);
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
  });
});

describe("HITL respond route — consensus resolution decision (M41)", () => {
  const consensusSchema = {
    kind: "consensus_resolution",
    round: 1,
    allowedDecisions: [
      "pick-draft-1",
      "provide-resolution",
      "re-run-round",
      "abort",
    ],
    drafts: [
      {
        participantLabel: "Planner A",
        childRunId: "child-run-server-owned",
        excerpt: "Bounded draft excerpt.",
      },
    ],
  };

  it("stores an allow-listed draft pick without body-controlled ids", async () => {
    const { runId, hitlRequestId, stepId } = seedFormRow("human", {
      schema: consensusSchema,
    });

    const res = await invokePost(runId, hitlRequestId, {
      response: {
        decision: "pick-draft-1",
        childRunId: "body-controlled",
        participantId: "body-controlled",
      },
    });

    expect(res.status).toBe(200);
    const row = dbState.tables.hitl_requests[0];

    expect(row.response).toEqual({ decision: "pick-draft-1" });
    expect(row.decision).toBe("pick-draft-1");
    expect(row.respondedAt).toBeInstanceOf(Date);

    const artifactPath = join(
      runtimeRoot,
      ".maister",
      "demo",
      "runs",
      runId,
      `input-${stepId}.json`,
    );
    const onDisk = JSON.parse(await readFile(artifactPath, "utf8"));

    expect(onDisk).toEqual({ decision: "pick-draft-1" });
  });

  it("refuses an unavailable draft before mutating the HITL request", async () => {
    const { runId, hitlRequestId, stepId } = seedFormRow("human", {
      schema: {
        ...consensusSchema,
        allowedDecisions: ["pick-draft-1", "pick-draft-2", "abort"],
        drafts: [
          { decision: "pick-draft-1", classification: "partial" },
          { decision: "pick-draft-2", classification: "unavailable" },
        ],
      },
    });

    const res = await invokePost(runId, hitlRequestId, {
      response: { decision: "pick-draft-2" },
    });

    expect(res.status).toBe(422);
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
    expect(dbState.tables.hitl_requests[0].response).toBeNull();
    expect(
      existsSync(
        join(
          runtimeRoot,
          ".maister",
          "demo",
          "runs",
          runId,
          `input-${stepId}.json`,
        ),
      ),
    ).toBe(false);
  });

  it("stores a human resolution in the response artifact but not assignment events", async () => {
    const { runId, hitlRequestId, stepId } = seedFormRow("human", {
      schema: consensusSchema,
    });

    seedAssignment(hitlRequestId, runId);

    const res = await invokePost(runId, hitlRequestId, {
      response: {
        decision: "provide-resolution",
        resolution: "Use Planner A and defer analytics.",
      },
    });

    expect(res.status).toBe(200);
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      decision: "provide-resolution",
      resolution: "Use Planner A and defer analytics.",
    });

    const artifactPath = join(
      runtimeRoot,
      ".maister",
      "demo",
      "runs",
      runId,
      `input-${stepId}.json`,
    );
    const onDisk = JSON.parse(await readFile(artifactPath, "utf8"));

    expect(onDisk).toEqual({
      decision: "provide-resolution",
      resolution: "Use Planner A and defer analytics.",
    });
    expect(JSON.stringify(dbState.tables.assignment_events)).not.toContain(
      "Use Planner A and defer analytics.",
    );
    expect(JSON.stringify(dbState.tables.assignment_events)).toContain(
      "resolutionPresent",
    );
  });

  it("rejects undeclared decisions before mutation", async () => {
    const { runId, hitlRequestId } = seedFormRow("human", {
      schema: consensusSchema,
    });

    const res = await invokePost(runId, hitlRequestId, {
      response: { decision: "pick-draft-7" },
    });

    expect(res.status).toBe(422);
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
    expect(dbState.tables.hitl_requests[0].response).toBeNull();
  });
});

describe("HITL respond route — error cases", () => {
  it("rejects an unknown top-level field for a plan-review decision", async () => {
    const { runId, hitlRequestId } = seedFormRow("human");
    const hitl = dbState.tables.hitl_requests[0];

    hitl.kind = "decision_request";

    const res = await invokePost(runId, hitlRequestId, {
      optionId: "postgres",
      ignored: true,
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      code: "CONFIG",
      message: "decision_request requires exactly an optionId response",
    });
    expect(hitl.response).toBeNull();
    expect(hitl.respondedAt).toBeNull();
  });

  it("rejects a plan-review decision body with only the wrong field", async () => {
    const { runId, hitlRequestId } = seedFormRow("human");
    const hitl = dbState.tables.hitl_requests[0];

    hitl.kind = "decision_request";

    const res = await invokePost(runId, hitlRequestId, {
      decisionId: "postgres",
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      code: "CONFIG",
      message: "decision_request requires exactly an optionId response",
    });
    expect(hitl.response).toBeNull();
    expect(hitl.respondedAt).toBeNull();
  });

  it("unknown runId (empty runs table) returns 404 PRECONDITION run_unavailable", async () => {
    const res = await invokePost("run-missing", "unknown-hitl", {
      optionId: "allow",
    });

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_unavailable" },
    });
  });

  it("unknown hitlRequestId (empty hitl_requests table) returns 409 PRECONDITION", async () => {
    dbState.tables.runs.push({
      id: "run-x",
      projectId: "proj-1",
      runKind: "flow",
      status: "NeedsInput",
      currentStepId: "plan",
    });
    const res = await invokePost("run-x", "unknown-hitl", {
      optionId: "allow",
    });

    expect(res.status).toBe(409);
  });

  it("mismatched runId returns 409 PRECONDITION", async () => {
    seedPermissionRow();
    const res = await invokePost("other-run", "hitl-perm", {
      optionId: "allow",
    });

    expect(res.status).toBe(409);
  });

  it("malformed JSON body returns 400 CONFIG", async () => {
    const { POST } = routeModule;
    const { runId, hitlRequestId } = seedPermissionRow();
    const req = new NextRequest(
      new Request(
        `http://localhost/api/runs/${runId}/hitl/${hitlRequestId}/respond`,
        {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost" },
          body: "{not valid",
        },
      ),
    );

    const res = await POST(req, {
      params: Promise.resolve({ runId, hitlRequestId }),
    });

    expect(res.status).toBe(400);
  });
});

describe("HITL respond route — NeedsInputIdle branch", () => {
  it("identifies an unavailable agent idle host after saving the answer", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      runKind: "agent",
      runStatus: "NeedsInputIdle",
    });
    vi.mocked(resolveRunPlacementHost).mockRejectedValueOnce(
      new MaisterError("EXECUTOR_UNAVAILABLE", "host not ready"),
    );
    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      code: "EXECUTOR_UNAVAILABLE",
      message:
        "Your answer is saved; delivery is pending. Retry delivery to send it.",
      details: { reason: "delivery_unavailable" },
      terminal: false,
    });
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      optionId: "allow",
    });
  });
  it("schedules the driver and returns 202 on resumeRun success", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      runStatus: "NeedsInputIdle",
    });

    resumeRunSpy.mockResolvedValueOnce({
      ok: true,
      newSupervisorSessionId: "sup-2",
      acpSessionId: "acp-1",
    });

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(202);
    const body = (await res.json()) as { state?: string };

    expect(body.state).toBe("resume-in-progress");
    expect(resumeRunSpy).toHaveBeenCalledTimes(1);
    expect(scheduleResumedSessionDriveSpy).toHaveBeenCalledTimes(1);
    expect(scheduleResumedSessionDriveSpy.mock.calls[0]?.[0]).toMatchObject({
      runId,
      supervisorSessionId: "sup-2",
      acpSessionId: "acp-1",
      stepId: "plan",
    });
  });

  it("CLAIM_RACE → 202 resume-in-progress (NOT 410); driver NOT scheduled", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      runStatus: "NeedsInputIdle",
    });

    resumeRunSpy.mockResolvedValueOnce({
      ok: false,
      code: "CLAIM_RACE",
      retryable: false,
      message: "concurrent resume in progress",
    });

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(202);
    expect(scheduleResumedSessionDriveSpy).not.toHaveBeenCalled();
  });

  it("retryable EXECUTOR_UNAVAILABLE → 503 with terminal:false", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      runStatus: "NeedsInputIdle",
    });

    resumeRunSpy.mockResolvedValueOnce({
      ok: false,
      code: "EXECUTOR_UNAVAILABLE",
      retryable: true,
      message: "supervisor 503",
    });

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      code: "EXECUTOR_UNAVAILABLE",
      message:
        "Your answer is saved; delivery is pending. Retry delivery to send it.",
      details: { reason: "delivery_unavailable" },
      terminal: false,
    });
    expect(scheduleResumedSessionDriveSpy).not.toHaveBeenCalled();
  });

  it("terminal CHECKPOINT → 410 with terminal:true", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      runStatus: "NeedsInputIdle",
    });

    resumeRunSpy.mockResolvedValueOnce({
      ok: false,
      code: "CHECKPOINT",
      retryable: false,
      message: "supervisor 400",
    });

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(410);
    const body = (await res.json()) as { terminal?: boolean };

    expect(body.terminal).toBe(true);
    expect(scheduleResumedSessionDriveSpy).not.toHaveBeenCalled();
  });

  it("terminal rejected permission delivery identifies its own 410 reason", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      runStatus: "NeedsInputIdle",
    });

    resumeRunSpy.mockResolvedValueOnce({
      ok: false,
      code: "HITL_TIMEOUT",
      retryable: false,
      message:
        "The checkpointed permission could not accept your answer. Relaunch the run.",
    });
    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({
      code: "HITL_TIMEOUT",
      message:
        "The checkpointed permission could not accept your answer. Relaunch the run.",
      details: { reason: "permission_delivery_rejected" },
      terminal: true,
    });
  });

  it("[FIX-PASS2-F1] same-payload retry after resume started: noop-idempotent + NeedsInput + supervisor 404 → 202 (NOT Failed)", async () => {
    // Scenario: original /respond was for NeedsInputIdle; resumeRun
    // moved status to NeedsInput; driver is delivering against a fresh
    // requestId. Operator retries with the same payload. The route
    // sees noop-idempotent + NeedsInput, calls deliverPermission with
    // the STALE supervisorSessionId/requestId from the original
    // checkpointed session, supervisor returns 404 HITL_TIMEOUT. The
    // route MUST recognize this as a likely in-flight resume and
    // return 202, NOT mark the run Failed.
    //
    // ADR-177 amendment 2026-09-26 (D-G2): the host names why no deferred
    // exists — the stale request is not pending, and the parked incarnation it
    // was raised on is not dead — so the idempotent arm still answers.
    const { runId, hitlRequestId } = seedPermissionRow({
      runStatus: "NeedsInput",
      response: { optionId: "allow" } as Row,
    });

    dbState.tables.run_session_incarnations.push({
      id: "inc-parked",
      runId,
      hostSessionId: "sup-1",
      state: "checkpointed",
    });
    deliverPermissionSpy.mockRejectedValueOnce(
      new MaisterError("HITL_TIMEOUT", "stale checkpointed deferred", {
        details: { reason: "permission_not_pending" },
      }),
    );

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(202);
    // Critical: the run must NOT be Failed.
    expect(dbState.tables.runs[0].status).toBe("NeedsInput");
    // Critical: respondedAt must NOT be set — the in-flight driver
    // will set it once auto-delivery against the new requestId
    // succeeds.
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
  });

  it("a same-payload retry refused with no reason is unproven: 409 session_ended, nothing written", async () => {
    // A host older than D-G1 names nothing; unproven is never terminal, and
    // never an in-flight resume either.
    const { runId, hitlRequestId } = seedPermissionRow({
      runStatus: "NeedsInput",
      response: { optionId: "allow" } as Row,
    });

    deliverPermissionSpy.mockRejectedValueOnce(
      new MaisterError("HITL_TIMEOUT", "stale checkpointed deferred"),
    );

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(409);
    expect(dbState.tables.runs[0].status).toBe("NeedsInput");
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
  });

  it("same-payload retry from in-progress state behaves idempotently (claim already 'noop-idempotent') — does not double-spawn", async () => {
    const { runId, hitlRequestId } = seedPermissionRow({
      runStatus: "NeedsInputIdle",
      response: { optionId: "allow" } as Row,
    });

    // Phase 1 sees stored.optionId === optionId → noop-idempotent.
    // Phase 2 (idle branch) still routes through resumeRun. Test
    // that resumeRun being called once is fine even on a retry —
    // the second call would race on markResumed and the route maps
    // it to 202.
    resumeRunSpy.mockResolvedValueOnce({
      ok: false,
      code: "CLAIM_RACE",
      retryable: false,
      message: "concurrent resume in progress",
    });

    const res = await invokePost(runId, hitlRequestId, { optionId: "allow" });

    expect(res.status).toBe(202);
  });
});

describe("HITL respond route — auth-first ordering", () => {
  it("runs requireActiveSession BEFORE any resource lookup (no shape-leak)", async () => {
    // A forced-password-change caller. The gate MUST fire before the route
    // probes hitl_requests/runs — otherwise a must-change account could read
    // PRECONDITION "not found" shapes off this state-changing endpoint.
    vi.mocked(requireActiveSession).mockRejectedValueOnce(
      new MaisterError(
        "PASSWORD_CHANGE_REQUIRED",
        "Password change required before any action",
      ),
    );

    // dbState is empty: if the route looked up the row first it would answer
    // 409 PRECONDITION ("hitl request not found"). Auth-first yields 403.
    const res = await invokePost("ghost-run", "ghost-hitl", {
      optionId: "allow",
    });

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("PASSWORD_CHANGE_REQUIRED");
    // No write happened — the handler never reached the claim transaction.
    expect(dbState.updates).toHaveLength(0);
  });

  it("runs requireActiveSession before invalid body validation", async () => {
    vi.mocked(requireActiveSession).mockRejectedValueOnce(
      new MaisterError(
        "PASSWORD_CHANGE_REQUIRED",
        "Password change required before any action",
      ),
    );

    const res = await invokePost("ghost-run", "ghost-hitl", "not-an-object");

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("PASSWORD_CHANGE_REQUIRED");
    expect(dbState.updates).toHaveLength(0);
  });
});

describe("HITL respond route — kind=budget_breach", () => {
  it("accepts the canonical raise payload and stores the canonical response", async () => {
    const { runId, hitlRequestId } = seedBudgetBreachRow();

    const res = await invokePost(runId, hitlRequestId, {
      optionId: "raise",
      response: { dimension: "tokens", newLimit: 2000 },
    });

    expect(res.status).toBe(202);
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      optionId: "raise",
      dimension: "tokens",
      newLimit: 2000,
    });
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeInstanceOf(Date);
    expect(
      (dbState.tables.runs[0].budgetState as any).ceilingOverride.run.maxTokens,
    ).toBe(2000);
  });

  it("accepts top-level dropWorkspace as the abandon/drop alias", async () => {
    const { runId, hitlRequestId } = seedBudgetBreachRow();

    const res = await invokePost(runId, hitlRequestId, {
      optionId: "abandon",
      dropWorkspace: true,
    });

    expect(res.status).toBe(200);
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      optionId: "abandon",
      dropWorkspace: true,
    });
    expect(dbState.tables.runs[0].status).toBe("Failed");
    expect(dropWorkbenchSpy).toHaveBeenCalledWith(runId);
  });

  it("keeps bare abandon wire-compatible and leaves the workspace for TTL cleanup", async () => {
    const { runId, hitlRequestId } = seedBudgetBreachRow();

    const res = await invokePost(runId, hitlRequestId, {
      optionId: "abandon",
    });

    expect(res.status).toBe(200);
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      optionId: "abandon",
      dropWorkspace: false,
    });
    expect(dbState.tables.runs[0].status).toBe("Failed");
    expect(dropWorkbenchSpy).not.toHaveBeenCalled();
  });

  it("treats abandon/drop as a no-op when the run has no owned workspace", async () => {
    const { hitlRequestId, runId } = seedBudgetBreachRow({ workspace: false });

    const res = await invokePost(runId, hitlRequestId, {
      optionId: "abandon",
      response: { dropWorkspace: true },
    });

    expect(res.status).toBe(200);
    expect(dbState.tables.hitl_requests[0].response).toEqual({
      optionId: "abandon",
      dropWorkspace: true,
    });
    expect(dropWorkbenchSpy).not.toHaveBeenCalled();
  });

  it("refuses an unavailable restart before consuming the HITL row", async () => {
    const { runId, hitlRequestId } = seedBudgetBreachRow({
      parentRunId: "parent-run",
    });

    const res = await invokePost(runId, hitlRequestId, {
      optionId: "restart",
      restartLaunch: {
        taskId: "task-1",
        expectedTaskRevision: 0,
        expectedSettingsToken: "shown-settings",
        relaunchOfRunId: runId,
        flowId: "flow-1",
        runnerId: "runner-1",
      },
    });

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("PRECONDITION");
    expect(dbState.tables.hitl_requests[0].response).toBeNull();
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
    expect(launchRunSpy).not.toHaveBeenCalled();
  });

  it("refuses park when the worktree is unavailable before consuming the HITL row", async () => {
    const { runId, hitlRequestId } = seedBudgetBreachRow({ workspace: false });

    const res = await invokePost(runId, hitlRequestId, {
      optionId: "park",
      response: { mode: "snapshot" },
    });

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("PRECONDITION");
    expect(dbState.tables.hitl_requests[0].response).toBeNull();
    expect(dbState.tables.hitl_requests[0].respondedAt).toBeNull();
  });

  // NOTE (ADR-150 T3.3): the "restart terminalizes + relaunches with recovered
  // launch options" case moved to `hitl-budget-breach.integration.test.ts` — the
  // restart path now consults `isLaunchedLineageRun`, which reads
  // `evaluation_participants` (a real-DB-only table this mock cannot model). The
  // integration suite is the single home for that behavior.
  it("rejects a delivered budget response when the retry payload differs", async () => {
    const { runId, hitlRequestId } = seedBudgetBreachRow({
      response: {
        optionId: "raise",
        dimension: "tokens",
        newLimit: 2000,
      },
      respondedAt: new Date("2026-07-02T10:00:00.000Z"),
    });

    const res = await invokePost(runId, hitlRequestId, {
      optionId: "abandon",
    });

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("CONFLICT");
  });
});
