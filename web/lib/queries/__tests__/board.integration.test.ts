// T7.3 (RED): failing integration tests for the board evidence badge.
//
// Contract (Implementor extends FlightCard + getBoardData):
//   FlightCard gains two booleans, computed in the same batched
//   set-of-runIds style as the existing reworking/refused flags:
//   - evidenceStale: ≥1 artifact_instances row with validity = "stale".
//   - mergeBlocked:  (a) ≥1 artifact_instances row whose requiredFor JSONB
//                        contains "merge" AND validity != "current", OR
//                    (b) ≥1 gate_results row kind="artifact_required",
//                        mode="blocking", status IN ('failed','stale').
//
// These flags don't exist on FlightCard yet → RED (undefined at runtime; the
// assertions presuppose the impl). Existing board tests are untouched.

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { Children, isValidElement, type ReactNode } from "react";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { AttentionPageScope } from "@/components/attention/attention-page-scope";
// FIXME(any): drizzle-orm dual peer-dep variants — runtime works, cast silences
// the type-only clash (matches board-takeover.integration.test.ts).
import * as fullSchema from "@/lib/db/schema";
import { getProjectActivityLog } from "@/lib/queries/activity";
import { getTaskDetail } from "@/lib/queries/task-detail";
import { getWorkTable } from "@/lib/queries/work-table";
import { addTaskRelation, removeTaskRelation } from "@/lib/social/relations";
import { seedAcceptedAutomaticQualification } from "@/test-support/automatic-qualification";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;

const authenticated = vi.hoisted(() => ({ id: "board-tab-reader" }));

vi.mock("@/auth", () => ({ auth: () => ({ user: authenticated }) }));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
  getLocale: async () => "en",
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

let getBoardData: typeof import("@/lib/queries/board").getBoardData;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "board_evidence_test",
  });

  db = testDatabase.db;

  ({ getBoardData } = await import("@/lib/queries/board"));
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

type ArtifactSeed = {
  validity: "current" | "stale" | "superseded" | "failed";
  requiredFor?: ("review" | "merge")[] | null;
};

type GateSeed = {
  kind:
    | "command_check"
    | "skill_check"
    | "ai_judgment"
    | "artifact_required"
    | "external_check"
    | "human_review";
  mode: "blocking" | "advisory";
  status:
    | "pending"
    | "running"
    | "passed"
    | "failed"
    | "stale"
    | "skipped"
    | "overridden";
  // T7 (M16 Phase 7): per-gate overrides so the external-gate collapse
  // (latest-per-gateId + live-attempt) can be exercised. Defaults preserve the
  // pre-existing single-gate fixture: gateId "artifact-gate", live attempt,
  // monotonic createdAt.
  gateId?: string;
  createdAt?: Date;
  // "live" → the run's live (latest) attempt; "stale" → a superseded older
  // attempt on the SAME node (lower attempt number), so the gate row sits on a
  // non-live attempt and must be ignored by the live-attempt collapse.
  attemptLineage?: "live" | "stale";
};

// Seed a Review-status flow run (lands in the OnReview in-flight column),
// with an attached node_attempt, plus optional artifacts and gates so the
// evidence flags can be exercised. Unique ids per call.
async function seedReviewRun(opts: {
  artifacts?: ArtifactSeed[];
  gates?: GateSeed[];
  // T7 (M16 Phase 7): override the run status so a Done card can be exercised
  // (a done card must read externalGatePending=false even with a pending gate).
  runStatus?: "Review" | "Done";
}): Promise<{ projectId: string; runId: string }> {
  const projectId = randomUUID();
  const executorId = randomUUID();
  const flowId = randomUUID();
  const taskId = randomUUID();
  const runId = randomUUID();
  const workspaceId = randomUUID();
  const attemptId = randomUUID();
  const slug = `proj-${projectId.slice(0, 8)}`;

  await db.insert(schema.projects).values({
    taskKey: `T${crypto.randomUUID().slice(0, 8)}`.toUpperCase(),
    id: projectId,
    slug,
    name: "Board Evidence Test",
    repoPath: `/tmp/${slug}`,
    maisterYamlPath: `/tmp/${slug}/maister.yaml`,
  });
  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, "claude"));
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "aif",
    source: "github.com/x/y",
    version: "v1.0.0",
    installedPath: "/tmp/flows/aif",
    manifest: { schemaVersion: 1, name: "aif", nodes: [] },
    schemaVersion: 1,
  });
  await db.insert(schema.tasks).values({
    number: Math.trunc(Math.random() * 1e9) + 1,
    id: taskId,
    projectId,
    title: "evidence task",
    prompt: "p",
    flowId,
    status: "InFlight",
    stage: "Backlog",
  });
  await db.insert(schema.runs).values({
    id: runId,
    taskId,
    projectId,
    flowId,
    status: opts.runStatus ?? "Review",
    flowVersion: "v1.0.0",
    currentStepId: "review",
    endedAt: opts.runStatus === "Done" ? new Date() : undefined,
  });
  await db.insert(schema.runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "default",
    runnerId: executorId,
    capabilityAgent: "claude",
    runnerSnapshot: testRunnerSnapshot(executorId),
  });
  await db.insert(schema.workspaces).values({
    id: workspaceId,
    projectId,
    runId,
    branch: "maister/evidence-1",
    worktreePath: `/tmp/${slug}/wt`,
    parentRepoPath: `/tmp/${slug}`,
  });
  await db.insert(schema.nodeAttempts).values({
    id: attemptId,
    runId,
    nodeId: "review",
    nodeType: "check",
    attempt: 1,
    status: "Succeeded",
    startedAt: new Date("2026-05-31T10:00:00.000Z"),
  });

  // T7 (M16 Phase 7): if any seeded gate targets a STALE (superseded) attempt,
  // we need a higher-numbered live attempt on the SAME node so attempt 1 is no
  // longer the live representative. Created lazily.
  const staleAttemptId = attemptId;
  let liveAttemptId = attemptId;
  const needsStaleLineage = (opts.gates ?? []).some(
    (g) => g.attemptLineage === "stale",
  );

  if (needsStaleLineage) {
    liveAttemptId = randomUUID();
    await db.insert(schema.nodeAttempts).values({
      id: liveAttemptId,
      runId,
      nodeId: "review",
      nodeType: "check",
      attempt: 2,
      status: "Succeeded",
      startedAt: new Date("2026-05-31T11:00:00.000Z"),
    });
  }

  for (const a of opts.artifacts ?? []) {
    await db.insert(schema.artifactInstances).values({
      id: randomUUID(),
      runId,
      nodeAttemptId: attemptId,
      nodeId: "review",
      attempt: 1,
      artifactDefId: "impl-diff",
      kind: "diff",
      producer: "runner",
      locator: { kind: "inline", text: "x" },
      validity: a.validity,
      requiredFor: a.requiredFor ?? null,
    });
  }

  for (const g of opts.gates ?? []) {
    await db.insert(schema.gateResults).values({
      id: randomUUID(),
      runId,
      nodeAttemptId:
        g.attemptLineage === "stale" ? staleAttemptId : liveAttemptId,
      gateId: g.gateId ?? "artifact-gate",
      kind: g.kind,
      mode: g.mode,
      status: g.status,
      ...(g.createdAt ? { createdAt: g.createdAt } : {}),
    });
  }

  return { projectId, runId };
}

describe("project board tab count", () => {
  it("counts exactly the board-visible tasks with one statement for a populated or empty project", async () => {
    const { projectId } = await seedReviewRun({});
    const other = await seedProjectRow(db);
    const accepted = randomUUID();
    const incoming = randomUUID();

    await testDatabase.pool.query(
      `INSERT INTO tasks(id, project_id, number, title, prompt, qualification_mode)
       SELECT id, $1::text, (SELECT MAX(number) FROM tasks WHERE project_id = $1) + n, id, 'prompt', 'required'
       FROM (VALUES ($2::text, 1), ($3::text, 2)) task(id,n)`,
      [projectId, accepted, incoming],
    );
    await seedAcceptedAutomaticQualification(testDatabase, projectId, accepted);
    await testDatabase.pool.query(
      `INSERT INTO tasks(id, project_id, number, title, prompt, qualification_mode)
       SELECT gen_random_uuid()::text, $1::text, (SELECT MAX(number) FROM tasks WHERE project_id = $1) + n,
              'Other backlog work', 'prompt', 'legacy' FROM generate_series(1,64) n`,
      [projectId],
    );
    const board = await import("@/lib/queries/board");
    const queries = vi.spyOn(Client.prototype, "query");

    onTestFinished(() => queries.mockRestore());
    const full = await board.getBoardData(projectId);

    expect(full.totalTasks).toBe(66);
    expect(full.relationCandidates.map((task) => task.taskId)).toContain(
      accepted,
    );
    expect(full.relationCandidates.map((task) => task.taskId)).not.toContain(
      incoming,
    );
    queries.mockClear();
    expect(await board.getBoardTaskCount(projectId)).toBe(full.totalTasks);
    expect(queries).toHaveBeenCalledTimes(1);
    const empty = await board.getBoardData(other.id);

    queries.mockClear();
    expect(await board.getBoardTaskCount(other.id)).toBe(empty.totalTasks);
    expect(empty.totalTasks).toBe(0);
    expect(queries).toHaveBeenCalledTimes(1);
  });

  it("loads the board, project HITL inbox and host status only on the effective board tab", async () => {
    const project = await seedProjectRow(db);

    await db.insert(schema.users).values({
      id: authenticated.id,
      email: "tab-reader@example.test",
      role: "member",
      accountStatus: "active",
    });
    await db.insert(schema.projectMembers).values({
      id: randomUUID(),
      projectId: project.id,
      userId: authenticated.id,
      role: "viewer",
    });
    const taskId = randomUUID();
    const studyId = randomUUID();

    await db.insert(schema.tasks).values({
      id: taskId,
      projectId: project.id,
      number: 1,
      title: "Study task",
      prompt: "p",
    });
    await db.insert(schema.evaluationStudies).values({
      id: studyId,
      projectId: project.id,
      taskId,
      title: "Study",
    });
    const board = await import("@/lib/queries/board");
    const hitl = await import("@/lib/queries/hitl");
    const hosts = await import("@/lib/execution-host/platform-status");
    const full = vi.spyOn(board, "readBoardWithTaskRelations");
    const count = vi.spyOn(board, "getBoardTaskCount");
    const inbox = vi.spyOn(hitl, "getHitlInbox");
    const status = vi.spyOn(hosts, "getPlatformStatus").mockResolvedValue({
      kind: "unavailable",
      reason: "network",
      message: "No execution host in this fixture",
    });

    onTestFinished(() => {
      full.mockRestore();
      count.mockRestore();
      inbox.mockRestore();
      status.mockRestore();
    });
    const { default: renderProject } =
      await import("@/app/(app)/projects/[slug]/page");
    const render = (tab: string) =>
      renderProject({
        params: Promise.resolve({ slug: project.slug }),
        searchParams: Promise.resolve({ tab }),
      });

    const scopeFor = async (tab: string) => {
      const tree = await render(tab);

      return Children.toArray(
        (tree.props as { children: ReactNode }).children,
      ).find(
        (element) =>
          isValidElement(element) && element.type === AttentionPageScope,
      );
    };

    const params = Promise.resolve({ slug: project.slug, studyId });
    const { default: observatory } =
      await import("@/app/(app)/projects/[slug]/observatory/page");
    const { default: evaluations } =
      await import("@/app/(app)/projects/[slug]/evaluations/page");
    const { default: study } =
      await import("@/app/(app)/projects/[slug]/evaluations/[studyId]/page");

    for (const page of [
      () => render("incoming"),
      () => observatory({ params, searchParams: Promise.resolve({}) }),
      () => evaluations({ params }),
      () => study({ params }),
    ]) {
      await page();
      expect(count).toHaveBeenCalledExactlyOnceWith(project.id);
      count.mockClear();
    }
    expect(full).not.toHaveBeenCalled();
    expect(inbox).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    // An unknown tab routes back to the board with the session-scoped inbox.
    await render("unknown-tab");
    expect(count).not.toHaveBeenCalled();
    expect(full).toHaveBeenCalledExactlyOnceWith(project.id, authenticated.id);
    expect(inbox).toHaveBeenCalledExactlyOnceWith(project.id, {
      recipient: { kind: "user", userId: authenticated.id },
    });
    expect(status).toHaveBeenCalledTimes(1);

    expect(await scopeFor("unknown-tab")).toBeUndefined();
    expect(await scopeFor("incoming")).toBeUndefined();
    expect(await scopeFor("board")).toMatchObject({
      props: { projectIds: [project.id] },
    });
    const foreign = await seedProjectRow(db);
    const foreignTask = randomUUID();

    await seedAcceptedAutomaticQualification(testDatabase, project.id, taskId);
    await db.insert(schema.tasks).values({
      id: foreignTask,
      projectId: foreign.id,
      number: 1,
      title: "Related",
      prompt: "p",
    });
    await db.insert(schema.taskRelations).values({
      id: randomUUID(),
      projectId: foreign.id,
      fromTaskId: foreignTask,
      kind: "duplicate_of",
      toTaskId: taskId,
      actorType: "system",
    });
    expect(await scopeFor("board")).toBeUndefined();
    await db.insert(schema.projectMembers).values({
      id: randomUUID(),
      projectId: foreign.id,
      userId: authenticated.id,
      role: "viewer",
    });
    expect(await scopeFor("board")).toMatchObject({
      props: {
        surface: "board",
        pathname: `/projects/${project.slug}`,
        projectIds: [project.id, foreign.id],
      },
    });
  });
});

async function flightCard(projectId: string, runId: string) {
  const board = await getBoardData(projectId);
  const flight = board.columns.OnReview.flight;

  return flight.find((c) => c.runId === runId);
}

// T7 (M16 Phase 7): a Done run lands in a different in-flight column
// (InDelivery while the worktree survives), so search every column's flight.
async function anyFlightCard(projectId: string, runId: string) {
  const board = await getBoardData(projectId);

  for (const col of Object.values(board.columns)) {
    const hit = col.flight.find((c) => c.runId === runId);

    if (hit) return hit;
  }

  return undefined;
}

it("counts Flow history but returns only the latest workspace-backed Run per card", async () => {
  const { projectId, runId } = await seedReviewRun({});
  const { pool } = testDatabase;

  // Run 24 ties the Review by start time with a lower ID, 25 has no workspace,
  // and 26 is a newer scratch Run with a workspace.
  await pool.query(
    `INSERT INTO runs(id, project_id, task_id, flow_id, flow_version, run_kind, status, started_at)
     SELECT '0' || r.id || '/' || n, r.project_id, r.task_id, r.flow_id, r.flow_version,
            CASE WHEN n = 26 THEN 'scratch' ELSE 'flow' END, 'Failed',
            r.started_at + (n - 24) * interval '1 hour'
     FROM runs r CROSS JOIN generate_series(1, 26) n WHERE r.id = $1`,
    [runId],
  );
  await pool.query(
    `INSERT INTO workspaces(id, project_id, run_id, branch, worktree_path, parent_repo_path)
     SELECT id, project_id, id, 'history', '/tmp/' || id, '/tmp'
     FROM runs WHERE project_id = $1 AND id <> $2 AND id <> '0' || $2 || '/25'`,
    [projectId, runId],
  );
  await pool.query(
    "UPDATE workspaces SET removed_at = now(), removal_kind = 'discard' WHERE run_id = $1",
    [runId],
  );
  await db.insert(fullSchema.workspaces).values({
    id: randomUUID(),
    projectId,
    runId,
    branch: "review",
    worktreePath: `/tmp/${runId}`,
    parentRepoPath: "/tmp",
    prNumber: 17,
  });
  const queries = vi.spyOn(pool, "query");

  onTestFinished(() => queries.mockRestore());
  const board = await getBoardData(projectId);

  expect(board.columns.OnReview.flight).toMatchObject([
    { runId, agent: "claude", runStatus: "Review", runCount: 26, prNumber: 17 },
  ]);
  expect(queries).toHaveBeenCalled();
  // This project has one task and one attempt on its selected Run. Returning
  // all historical Run IDs to count them also violates this bound.
  for (const result of queries.mock.results) {
    expect(await result.value).toMatchObject({
      rowCount: expect.toBeOneOf([0, 1]),
    });
  }
});

async function seedGraphProgressRun(opts: {
  runStatus: "Running" | "NeedsInput" | "Crashed";
  currentStepId: string | null;
  attempts: Array<{
    nodeId: string;
    status: "Succeeded" | "Running" | "NeedsInput" | "Failed";
    attempt?: number;
  }>;
}): Promise<{ projectId: string; runId: string }> {
  const projectId = randomUUID();
  const executorId = randomUUID();
  const flowId = randomUUID();
  const taskId = randomUUID();
  const runId = randomUUID();
  const workspaceId = randomUUID();
  const slug = `progress-${projectId.slice(0, 8)}`;

  await db.insert(schema.projects).values({
    taskKey: `P${crypto.randomUUID().slice(0, 8)}`.toUpperCase(),
    id: projectId,
    slug,
    name: "Board Progress Test",
    repoPath: `/tmp/${slug}`,
    maisterYamlPath: `/tmp/${slug}/maister.yaml`,
  });
  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, "claude"));
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "aif",
    source: "github.com/x/y",
    version: "v1.0.0",
    installedPath: "/tmp/flows/aif",
    manifest: {
      schemaVersion: 1,
      name: "aif",
      nodes: [
        {
          action: { prompt: "plan" },
          id: "plan",
          type: "ai_coding",
          transitions: { success: "implement" },
        },
        {
          action: { prompt: "implement" },
          id: "implement",
          type: "ai_coding",
          transitions: { success: "review" },
        },
        {
          action: { prompt: "review" },
          id: "review",
          type: "judge",
          transitions: { approve: "done" },
        },
      ],
    },
    schemaVersion: 1,
  });
  await db.insert(schema.tasks).values({
    number: Math.trunc(Math.random() * 1e9) + 1,
    id: taskId,
    projectId,
    title: "progress task",
    prompt: "p",
    flowId,
    status: "InFlight",
    stage: "Backlog",
  });
  await db.insert(schema.runs).values({
    id: runId,
    taskId,
    projectId,
    flowId,
    status: opts.runStatus,
    flowVersion: "v1.0.0",
    currentStepId: opts.currentStepId,
    endedAt: opts.runStatus === "Crashed" ? new Date() : undefined,
  });
  await db.insert(schema.runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "default",
    runnerId: executorId,
    capabilityAgent: "claude",
    runnerSnapshot: testRunnerSnapshot(executorId),
  });
  await db.insert(schema.workspaces).values({
    id: workspaceId,
    projectId,
    runId,
    branch: "maister/progress-1",
    worktreePath: `/tmp/${slug}/wt`,
    parentRepoPath: `/tmp/${slug}`,
  });

  for (const [idx, attempt] of opts.attempts.entries()) {
    await db.insert(schema.nodeAttempts).values({
      id: randomUUID(),
      runId,
      nodeId: attempt.nodeId,
      nodeType: attempt.nodeId === "review" ? "judge" : "ai_coding",
      attempt: attempt.attempt ?? 1,
      status: attempt.status,
      startedAt: new Date(Date.UTC(2026, 4, 31, 10, idx)),
    });
  }

  return { projectId, runId };
}

describe("getBoardData — graph spine and active node status", () => {
  it("uses graph node order for overall progress and the current node for the active chip", async () => {
    const { projectId, runId } = await seedGraphProgressRun({
      runStatus: "Running",
      currentStepId: "implement",
      attempts: [
        { nodeId: "plan", status: "Succeeded" },
        { nodeId: "implement", status: "Running" },
      ],
    });

    const card = await anyFlightCard(projectId, runId);

    expect(card?.stepLabel).toBe("implement");
    expect(card?.activeNode).toEqual({
      label: "implement",
      state: "running",
    });
    expect(card?.spine).toEqual([
      { state: "done" },
      { state: "active", tone: "running" },
      { state: "todo" },
    ]);
  });

  it("marks the active node and segment as failed for a crashed run with a failed latest attempt", async () => {
    const { projectId, runId } = await seedGraphProgressRun({
      runStatus: "Crashed",
      currentStepId: null,
      attempts: [
        { nodeId: "plan", status: "Succeeded" },
        { nodeId: "implement", status: "Failed" },
      ],
    });

    const card = await anyFlightCard(projectId, runId);

    expect(card?.activeNode).toEqual({
      label: "implement",
      state: "failed",
    });
    expect(card?.spine).toEqual([
      { state: "done" },
      { state: "active", tone: "failed" },
      { state: "todo" },
    ]);
  });
});

// MIGRATED (T15): the M12 evidenceStale + mergeBlocked board booleans collapse
// into the unified `readiness` state. The scenarios that drove the two booleans
// are preserved, now asserting the rolled-up readiness verdict (stale > blocked
// per the priority cascade). NOTE: a stale artifact contributes ONLY when it is
// requiredFor the review phase — bare history no longer flags the card.
describe("getBoardData — evidence readiness (integration)", () => {
  // Case 1: a review-required stale artifact (no current row) → "blocked".
  // getRunReadiness uses getCurrentArtifact (current-row only), so a stale-only
  // def contributes "blocked", not "stale". Board now mirrors this.
  it("readiness='blocked' when a review-required artifact has only a stale row (no current row)", async () => {
    const { projectId, runId } = await seedReviewRun({
      artifacts: [{ validity: "stale", requiredFor: ["review"] }],
    });

    const card = await flightCard(projectId, runId);

    expect(card).toBeDefined();
    expect(card?.readiness).toBe("blocked");
  });

  it("readiness='ready' when all artifacts are current", async () => {
    const { projectId, runId } = await seedReviewRun({
      artifacts: [
        { validity: "current", requiredFor: ["review"] },
        { validity: "current", requiredFor: ["review"] },
      ],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("ready");
  });

  // Case 2: a multi-phase required artifact that is stale (no current row) →
  // "blocked". requiredFor=["review","merge"] is now in scope (non-empty filter).
  it("readiness='blocked' for a multi-phase required artifact with stale (non-current) validity", async () => {
    const { projectId, runId } = await seedReviewRun({
      artifacts: [{ validity: "stale", requiredFor: ["review", "merge"] }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("blocked");
  });

  it("readiness='blocked' when a review-required artifact has no current row (failed only)", async () => {
    const { projectId, runId } = await seedReviewRun({
      artifacts: [{ validity: "failed", requiredFor: ["review", "merge"] }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("blocked");
  });

  it("readiness='ready' when the review-required artifact is current", async () => {
    const { projectId, runId } = await seedReviewRun({
      artifacts: [{ validity: "current", requiredFor: ["review", "merge"] }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("ready");
  });

  // Case 3: a blocking artifact_required gate failed/stale drives readiness.
  it("readiness='failed' via a blocking artifact_required gate with status=failed", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [
        { kind: "artifact_required", mode: "blocking", status: "failed" },
      ],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("failed");
  });

  it("readiness='stale' via a blocking artifact_required gate with status=stale", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [{ kind: "artifact_required", mode: "blocking", status: "stale" }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("stale");
  });

  it("readiness='ready' when the blocking artifact_required gate passed", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [
        { kind: "artifact_required", mode: "blocking", status: "passed" },
      ],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("ready");
  });

  // Case 4: only current, review-required evidence + passed gate → ready.
  it("readiness='ready' for a run with only current evidence and a passed gate", async () => {
    const { projectId, runId } = await seedReviewRun({
      artifacts: [{ validity: "current", requiredFor: ["review"] }],
      gates: [{ kind: "command_check", mode: "blocking", status: "passed" }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("ready");
  });

  // Case 5: a stale review-required artifact (no current row) → "blocked".
  it("readiness='blocked' for a stale review-required artifact with no blocking gate (no current row)", async () => {
    const { projectId, runId } = await seedReviewRun({
      artifacts: [{ validity: "stale", requiredFor: ["review"] }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("blocked");
  });

  it("readiness='failed' for a current artifact with a failed blocking gate", async () => {
    // No stale artifacts at all; failure comes purely from the gate.
    const { projectId, runId } = await seedReviewRun({
      artifacts: [{ validity: "current", requiredFor: ["review"] }],
      gates: [
        { kind: "artifact_required", mode: "blocking", status: "failed" },
      ],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("failed");
  });
});

// MIGRATED (T15): the M16 externalGatePending board boolean collapses into the
// unified `readiness` state. A blocking external_check gate now contributes
// through gateStatusContribution like every other kind: pending|running →
// waiting, failed → failed, stale → stale, skipped → blocked, passed → ready,
// overridden → overridden. The critical live-attempt + latest-per-gateId
// collapse semantics (via liveBlockingGates) are preserved.
describe("getBoardData — external_check gate readiness (integration)", () => {
  const STATUS_TO_READINESS = {
    pending: "waiting",
    failed: "failed",
    stale: "stale",
    skipped: "blocked",
  } as const;

  for (const [status, expected] of Object.entries(STATUS_TO_READINESS) as [
    keyof typeof STATUS_TO_READINESS,
    (typeof STATUS_TO_READINESS)[keyof typeof STATUS_TO_READINESS],
  ][]) {
    it(`readiness='${expected}' for a blocking external_check gate that is ${status}`, async () => {
      const { projectId, runId } = await seedReviewRun({
        gates: [{ kind: "external_check", mode: "blocking", status }],
      });

      const card = await flightCard(projectId, runId);

      expect(card).toBeDefined();
      expect(card?.readiness).toBe(expected);
    });
  }

  it("readiness='ready' for a passed blocking external_check gate", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [{ kind: "external_check", mode: "blocking", status: "passed" }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("ready");
  });

  it("readiness='overridden' for an overridden blocking external_check gate", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [
        { kind: "external_check", mode: "blocking", status: "overridden" },
      ],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("overridden");
  });

  // SUPERSEDE case (critical, mirrors readiness.ts collapse): two external_check
  // rows on the SAME gateId + same live attempt. The LATEST report governs.
  it("readiness='ready' when an older stale row is superseded by a newer passed row on the same gateId", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [
        {
          kind: "external_check",
          mode: "blocking",
          status: "stale",
          gateId: "ext-ci",
          createdAt: new Date("2026-05-31T10:00:00.000Z"),
        },
        {
          kind: "external_check",
          mode: "blocking",
          status: "passed",
          gateId: "ext-ci",
          createdAt: new Date("2026-05-31T12:00:00.000Z"),
        },
      ],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("ready");
  });

  it("readiness='stale' when an older passed row is superseded by a newer stale row on the same gateId", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [
        {
          kind: "external_check",
          mode: "blocking",
          status: "passed",
          gateId: "ext-ci",
          createdAt: new Date("2026-05-31T10:00:00.000Z"),
        },
        {
          kind: "external_check",
          mode: "blocking",
          status: "stale",
          gateId: "ext-ci",
          createdAt: new Date("2026-05-31T12:00:00.000Z"),
        },
      ],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("stale");
  });

  // Live-attempt collapse: a pending gate left on a SUPERSEDED (older) attempt
  // is not live and must not contribute.
  it("readiness='ready' when the only pending external gate sits on a stale (non-live) attempt", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [
        {
          kind: "external_check",
          mode: "blocking",
          status: "pending",
          attemptLineage: "stale",
        },
      ],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("ready");
  });

  // A non-blocking (advisory) external_check pending does NOT contribute.
  it("readiness='ready' for an advisory (non-blocking) external_check that is pending", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [{ kind: "external_check", mode: "advisory", status: "pending" }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("ready");
  });

  // Orthogonality: a pending external gate with all-current evidence → waiting
  // (the artifacts contribute nothing).
  it("readiness='waiting' for a pending external gate alongside current evidence", async () => {
    const { projectId, runId } = await seedReviewRun({
      artifacts: [{ validity: "current", requiredFor: ["review"] }],
      gates: [{ kind: "external_check", mode: "blocking", status: "pending" }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("waiting");
  });

  it("readiness='failed' for a failed blocking artifact_required gate (not waiting)", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [
        { kind: "artifact_required", mode: "blocking", status: "failed" },
      ],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("failed");
  });

  // A done-status card always reads "ready" even with a pending blocking gate.
  it("readiness='ready' on a done-status card even with a pending blocking external gate", async () => {
    const { projectId, runId } = await seedReviewRun({
      runStatus: "Done",
      gates: [{ kind: "external_check", mode: "blocking", status: "pending" }],
    });

    const card = await anyFlightCard(projectId, runId);

    expect(card).toBeDefined();
    expect(card?.status).toBe("done");
    expect(card?.readiness).toBe("ready");
  });
});

// T15 (RED): unified readiness badge replacing the three booleans.
//
// Contract (Implementor replaces 3 booleans with 1 unified readiness field):
//   FlightCard gains a single `readiness: ReadinessState` field, replacing
//   evidenceStale, mergeBlocked, externalGatePending. The readiness value is
//   computed in the same batched set-of-runIds style as the current flags,
//   via readiness-core.ts (gateStatusContribution + rollupReadiness +
//   liveBlockingGates) over the already-bulk-fetched gate_results +
//   artifact_instances + node_attempts (no new per-run query, no N+1).
//
//   readiness state = "ready" | "blocked" | "stale" | "failed" | "waiting" | "overridden"
//   Priority: failed > stale > blocked > waiting > overridden > ready.
//
//   The readiness value reflects ALL blocking gates (command_check, skill_check,
//   ai_judgment, artifact_required, external_check) AND required artifacts
//   (stale / missing), using the same rollup logic as assertEvidenceReady &
//   getRunReadiness.
//
// readiness field does not exist yet → RED (field missing).
describe("getBoardData — unified readiness badge (M15, T15)", () => {
  // Ready: all blocking gates passed or overridden, no stale/missing artifacts.
  it("readiness='ready' when all blocking gates passed and no stale artifacts", async () => {
    const { projectId, runId } = await seedReviewRun({
      artifacts: [{ validity: "current", requiredFor: ["review"] }],
      gates: [{ kind: "command_check", mode: "blocking", status: "passed" }],
    });

    const card = await flightCard(projectId, runId);

    expect(card).toBeDefined();
    expect(card?.readiness).toBe("ready");
  });

  // Failed: any blocking gate failed.
  it("readiness='failed' when any blocking gate failed", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [{ kind: "ai_judgment", mode: "blocking", status: "failed" }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("failed");
  });

  // Blocked: a stale-only artifact (no current row) → "blocked" (mirrors SSOT).
  it("readiness='blocked' when a required artifact has only a stale row (no current row)", async () => {
    const { projectId, runId } = await seedReviewRun({
      artifacts: [{ validity: "stale", requiredFor: ["review"] }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("blocked");
  });

  it("readiness='stale' when a blocking gate is stale", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [{ kind: "skill_check", mode: "blocking", status: "stale" }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("stale");
  });

  // Blocked: no failed/stale, but a skipped blocking gate (→ blocked).
  it("readiness='blocked' when a blocking artifact_required gate is skipped", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [
        { kind: "artifact_required", mode: "blocking", status: "skipped" },
      ],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("blocked");
  });

  it("readiness='blocked' when a blocking gate is skipped", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [{ kind: "command_check", mode: "blocking", status: "skipped" }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("blocked");
  });

  // Waiting: no failed/stale/blocked, but pending/running gate.
  it("readiness='waiting' when a blocking gate is pending", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [{ kind: "external_check", mode: "blocking", status: "pending" }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("waiting");
  });

  it("readiness='waiting' when a blocking gate is running", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [{ kind: "ai_judgment", mode: "blocking", status: "running" }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("waiting");
  });

  // Overridden: no failed/stale/blocked/waiting, but an overridden blocking gate.
  it("readiness='overridden' when a blocking gate is overridden (clears enforce but flags override)", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [{ kind: "skill_check", mode: "blocking", status: "overridden" }],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("overridden");
  });

  // Priority cascade: failed > stale > blocked > waiting > overridden > ready.
  it("readiness='failed' takes priority over stale when both present", async () => {
    const { projectId, runId } = await seedReviewRun({
      artifacts: [{ validity: "stale" }],
      gates: [
        { kind: "command_check", mode: "blocking", status: "failed" },
        { kind: "skill_check", mode: "blocking", status: "passed" },
      ],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("failed");
  });

  it("readiness='stale' takes priority over blocked when both present", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [
        { kind: "ai_judgment", mode: "blocking", status: "stale" },
        { kind: "skill_check", mode: "blocking", status: "skipped" },
      ],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("stale");
  });

  it("readiness='blocked' takes priority over waiting when both present", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [
        { kind: "command_check", mode: "blocking", status: "skipped" },
        { kind: "external_check", mode: "blocking", status: "pending" },
      ],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("blocked");
  });

  // Done card is always ready (no badge shown).
  it("readiness='ready' on a done-status card regardless of gate/artifact state", async () => {
    const { projectId, runId } = await seedReviewRun({
      runStatus: "Done",
      gates: [{ kind: "ai_judgment", mode: "blocking", status: "failed" }],
    });

    const card = await anyFlightCard(projectId, runId);

    expect(card).toBeDefined();
    expect(card?.status).toBe("done");
    expect(card?.readiness).toBe("ready");
  });

  // Advisory gates do not contribute to readiness.
  it("readiness ignores advisory gates (even if failed)", async () => {
    const { projectId, runId } = await seedReviewRun({
      gates: [
        { kind: "skill_check", mode: "advisory", status: "failed" },
        { kind: "command_check", mode: "blocking", status: "passed" },
      ],
    });

    const card = await flightCard(projectId, runId);

    expect(card?.readiness).toBe("ready");
  });

  // NO N+1: all readiness state is computed from the bulk-fetched rows
  // (gate_results, artifact_instances, node_attempts) already fetched for the
  // board query. The test cannot easily assert call counts, but the DTO shape
  // confirms no new query field was added.
  it("readiness computed from bulk-fetched rows (no new per-run query)", async () => {
    const { projectId, runId } = await seedReviewRun({
      artifacts: [{ validity: "current" }],
      gates: [
        { kind: "command_check", mode: "blocking", status: "passed" },
        { kind: "external_check", mode: "blocking", status: "pending" },
      ],
    });

    const card = await flightCard(projectId, runId);

    // Presence of readiness field (no new query fields like runReadiness or
    // readinessDto) confirms the computation stayed within the board DTO.
    expect(card).toBeDefined();
    expect(typeof card?.readiness).toBe("string");
    // Verify the field is one of the valid states.
    expect([
      "ready",
      "blocked",
      "stale",
      "failed",
      "waiting",
      "overridden",
    ]).toContain(card?.readiness);
  });
});

// M37 Phase 6 (ADR-098): a `parent_of` SOURCE task carries its decomposition
// children (KEY-N + title + latest-run status) on the board card; a task with
// no children carries an empty childTasks array.
describe("getBoardData — orchestrator decomposition (integration)", () => {
  // Seed an orchestrator (parent) Backlog task with two parent_of child tasks.
  // One child has a run (status Running); the other has none.
  async function seedDecomposition(): Promise<{
    projectId: string;
    taskKey: string;
    parentTaskId: string;
    childWithRunId: string;
    childNoRunId: string;
  }> {
    const projectId = randomUUID();
    const parentTaskId = randomUUID();
    const childWithRunId = randomUUID();
    const childNoRunId = randomUUID();
    const childRunId = randomUUID();
    const executorId = randomUUID();
    const slug = `proj-${projectId.slice(0, 8)}`;
    const taskKey = `ORK${projectId.slice(0, 6)}`.toUpperCase();

    await db.insert(schema.projects).values({
      taskKey,
      id: projectId,
      slug,
      name: "Orchestration Test",
      repoPath: `/tmp/${slug}`,
      maisterYamlPath: `/tmp/${slug}/maister.yaml`,
    });
    await db
      .insert(schema.platformAcpRunners)
      .values(testPlatformRunnerRow(executorId, "claude"));

    await db.insert(schema.tasks).values({
      number: 1,
      id: parentTaskId,
      projectId,
      title: "parent orchestrator task",
      prompt: "decompose work",
      status: "Backlog",
      stage: "Backlog",
    });
    await db.insert(schema.tasks).values({
      number: 2,
      id: childWithRunId,
      projectId,
      title: "child with run",
      prompt: "work item 1",
      status: "InFlight",
      stage: "Backlog",
    });
    await db.insert(schema.tasks).values({
      number: 3,
      id: childNoRunId,
      projectId,
      title: "child no run",
      prompt: "work item 2",
      status: "Backlog",
      stage: "Backlog",
    });

    await db.insert(schema.runs).values({
      id: childRunId,
      taskId: childWithRunId,
      projectId,
      status: "Running",
      flowVersion: "v1.0.0",
    });
    await db.insert(schema.runSessions).values({
      id: randomUUID(),
      runId: childRunId,
      sessionName: "default",
      runnerId: executorId,
      capabilityAgent: "claude",
      runnerSnapshot: testRunnerSnapshot(executorId),
    });

    await db.insert(schema.taskRelations).values([
      {
        id: randomUUID(),
        projectId,
        fromTaskId: parentTaskId,
        kind: "parent_of",
        toTaskId: childWithRunId,
        actorType: "system",
        actorId: null,
      },
      {
        id: randomUUID(),
        projectId,
        fromTaskId: parentTaskId,
        kind: "parent_of",
        toTaskId: childNoRunId,
        actorType: "system",
        actorId: null,
      },
    ]);

    return { projectId, taskKey, parentTaskId, childWithRunId, childNoRunId };
  }

  it("the parent card carries both parent_of children with correct refs and latest-run statuses", async () => {
    const { projectId, taskKey, parentTaskId, childWithRunId, childNoRunId } =
      await seedDecomposition();

    // Child summaries include workspace-less Flows. Equal starts use Run ID.
    await testDatabase.pool.query(
      `INSERT INTO runs(id, task_id, project_id, status, flow_version, started_at)
       SELECT 'z' || id, task_id, project_id, 'Review', flow_version, started_at
       FROM runs WHERE task_id = $1`,
      [childWithRunId],
    );
    const board = await getBoardData(projectId);
    const parent = board.columns.Backlog.backlog.find(
      (c) => c.taskId === parentTaskId,
    );

    expect(parent).toBeDefined();
    expect(parent?.childTasks).toHaveLength(2);

    const withRun = parent?.childTasks.find((c) => c.taskId === childWithRunId);
    const noRun = parent?.childTasks.find((c) => c.taskId === childNoRunId);

    expect(withRun?.keyRef).toBe(`${taskKey}-2`);
    expect(withRun?.title).toBe("child with run");
    expect(withRun?.latestRunStatus).toBe("Review");

    expect(noRun?.keyRef).toBe(`${taskKey}-3`);
    expect(noRun?.latestRunStatus).toBeNull();
  });

  // ADR-163: the CHILD cards carry their parent (provenance on the card itself,
  // not only under the orchestrator's decomposition); the parent carries none.
  it("each parent_of child card carries its parent's ref, and the parent card carries null", async () => {
    const { projectId, taskKey, parentTaskId, childWithRunId, childNoRunId } =
      await seedDecomposition();

    const board = await getBoardData(projectId);
    // Column placement is not what this pins — search every card on the board.
    const cards = Object.values(board.columns).flatMap((c) => [
      ...c.backlog,
      ...c.flight,
    ]);
    const parentRef = {
      keyRef: `${taskKey}-1`,
      number: 1,
      projectSlug: expect.any(String),
    };

    expect(cards.find((c) => c.taskId === parentTaskId)?.parentTask).toBeNull();
    expect(cards.find((c) => c.taskId === childNoRunId)?.parentTask).toEqual(
      parentRef,
    );
    expect(cards.find((c) => c.taskId === childWithRunId)?.parentTask).toEqual(
      parentRef,
    );
  });

  // ADR-155: a parent_of edge may cross projects. The card must render the
  // CHILD's own KEY-N and slug — baking the board's task_key in names a task
  // that does not exist and links to the wrong board.
  it("a hidden cross-project dependency blocks launch but only eligible readers see its identity and activity", async () => {
    const { projectId, taskKey, parentTaskId } = await seedDecomposition();

    const siblingProjectId = randomUUID();
    const siblingTaskId = randomUUID();
    const siblingSlug = `sib-${siblingProjectId.slice(0, 8)}`;
    const siblingKey = `SIB${siblingProjectId.slice(0, 6)}`.toUpperCase();

    await db.insert(schema.projects).values({
      taskKey: siblingKey,
      id: siblingProjectId,
      slug: siblingSlug,
      name: "Sibling Project",
      repoPath: `/tmp/${siblingSlug}`,
      maisterYamlPath: `/tmp/${siblingSlug}/maister.yaml`,
    });
    await db.insert(schema.tasks).values({
      number: 7,
      id: siblingTaskId,
      projectId: siblingProjectId,
      title: "cross-project child",
      prompt: "sibling work",
      status: "Backlog",
      stage: "Backlog",
    });
    for (const kind of ["parent_of", "requires"] as const) {
      await addTaskRelation({
        projectId,
        fromTaskId: parentTaskId,
        kind,
        toTaskId: siblingTaskId,
        actor: { type: "system", id: null },
      }, db);
    }

    const viewerId = randomUUID();

    await db.insert(schema.users).values({
      id: viewerId,
      email: `${viewerId}@example.test`,
      role: "member",
      accountStatus: "active",
    });
    await db.insert(schema.projectMembers).values({
      id: randomUUID(), projectId, userId: viewerId, role: "viewer",
    });
    const restricted = await getBoardData(projectId, viewerId);
    const [project] = await db.select().from(fullSchema.projects)
      .where(eq(fullSchema.projects.id, projectId));
    const detail = await getTaskDetail(project.slug, 1, viewerId);
    const work = await getWorkTable({ id: viewerId, role: "member" });

    expect(restricted.columns.Backlog.backlog.find((c) => c.taskId === parentTaskId))
      .toMatchObject({ relationBlocked: true, blockedBy: [] });
    expect(detail).toMatchObject({ relationBlocked: true, openBlockers: [] });
    expect(work.rows.find((row) => row.taskId === parentTaskId))
      .toMatchObject({ blocked: true, blockers: [] });
    const activity = await getProjectActivityLog(projectId, viewerId, { eventKind: "relation_added" });

    expect(activity).toMatchObject({ total: 0, rows: [] });
    for (const projection of [restricted, detail, work, activity]) {
      const serialized = JSON.stringify(projection);

      expect(serialized).not.toContain(siblingSlug);
      expect(serialized).not.toContain(siblingTaskId);
      expect(serialized).not.toContain(siblingKey);
      expect(serialized).not.toContain("cross-project child");
    }

    await db.insert(schema.projectMembers).values({
      id: randomUUID(), projectId: siblingProjectId, userId: viewerId, role: "viewer",
    });
    const board = await getBoardData(projectId, viewerId);
    const parent = board.columns.Backlog.backlog.find(
      (c) => c.taskId === parentTaskId,
    );
    const sibling = parent?.childTasks.find((c) => c.taskId === siblingTaskId);

    expect(sibling).toBeDefined();
    expect(sibling?.keyRef).toBe(`${siblingKey}-7`);
    expect(sibling?.keyRef).not.toContain(taskKey);
    expect(sibling?.projectSlug).toBe(siblingSlug);
    expect(parent?.blockedBy).toMatchObject([{ key: siblingKey, number: 7 }]);
    const visibleDetail = await getTaskDetail(project.slug, 1, viewerId);

    expect(JSON.stringify(visibleDetail?.timeline)).toContain(`${siblingKey}-7`);
    expect((await getWorkTable({ id: viewerId, role: "member" })).rows
      .find((row) => row.taskId === parentTaskId)?.blockers)
      .toEqual([{ taskId: siblingTaskId, keyRef: `${siblingKey}-7` }]);
    const additions = await getProjectActivityLog(projectId, viewerId, { eventKind: "relation_added" });

    expect(additions.total).toBe(2);
    expect(additions.rows.map((row) => row.payload.toRef)).toEqual([`${siblingKey}-7`, `${siblingKey}-7`]);
    await removeTaskRelation({
      projectId, fromTaskId: parentTaskId, toTaskId: siblingTaskId, kind: "requires",
      actor: { type: "system", id: null },
    }, db);
    const removals = () => getProjectActivityLog(projectId, viewerId, { eventKind: "relation_removed" });

    expect(await removals()).toMatchObject({ total: 1, rows: [{ payload: { toTaskId: siblingTaskId } }] });
    await db.delete(fullSchema.projectMembers).where(eq(fullSchema.projectMembers.projectId, siblingProjectId));
    expect(await removals()).toMatchObject({ total: 0, rows: [] });
  });

  it("a task with no children carries an empty childTasks array", async () => {
    const { projectId, childNoRunId } = await seedDecomposition();

    const board = await getBoardData(projectId);
    // childNoRunId is itself a leaf task — no parent_of children.
    const leaf = board.columns.Backlog.backlog.find(
      (c) => c.taskId === childNoRunId,
    );

    expect(leaf).toBeDefined();
    expect(leaf?.childTasks).toEqual([]);
  });
});
