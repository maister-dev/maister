import "server-only";

// Phase 4 (ADR-112): the auto_launch_triaged tick. A triaged + launch_mode=auto
// + flow task with a current accepted qualification, no live flow run and all relation blockers cleared is
// launched by the tick (reusing launchRun). Candidate selection, the
// dependency-wait, the flagged hold, the orchestrator disjointness, the
// live-run idempotency guard, the cap→Pending transient, and the stale-flow
// give-up are exercised here against a real Postgres with an injected launch fn
// (no real git/supervisor).

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  seedAcceptedAutomaticQualification,
  automaticSelectorAdmissionSnapshot,
} from "@/test-support/automatic-qualification";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { git, initRepo } from "@/test-support/git-fixture";
import { seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";
import { qualificationFixture } from "@/test-support/task-qualification";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { readBindingImpact } from "@/lib/agents/binding-review";
import { attachAgent } from "@/lib/agents/project-links";
import { registerPackageAgents } from "@/lib/agents/registry";
import * as schemaModule from "@/lib/db/schema";
import {
  GRAPH_ONLY_CUTOVER_REASON,
  GRAPH_ONLY_CUTOVER_SOURCE,
} from "@/lib/domain-events/cutover";
import { MaisterError } from "@/lib/errors";
import type { Db } from "@/lib/execution-host/db";
import { attachPackage, installPackageRevision } from "@/lib/packages/attach";
import { createTask } from "@/lib/services/tasks";
import { cancelTokenTaskLaunch } from "@/lib/tasks/launch-cancel";
import {
  automaticQualificationRequestKey,
  enqueueQualifiedAutomaticTaskLaunch,
} from "@/lib/tasks/launch-automatic-enqueue";
import {
  acceptAutomaticTaskLaunch,
  acceptTokenTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { tokenTaskLaunchPrincipal } from "@/lib/tasks/launch-token";
import { assertFrozenTaskAgentCurrent } from "@/lib/tasks/launch-agent-execution";
import {
  acceptVersionedSchedulerTaskLaunch,
  acceptVersionedTokenTaskLaunch,
  cancelVersionedTokenTaskLaunch,
  taskLaunchV2Preview,
} from "@/lib/tasks/launch-v2";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import {
  loadTaskQualificationInput,
  prepareTaskQualification,
} from "@/lib/tasks/qualification";
import { issueToken } from "@/lib/tokens/issue";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = schemaModule as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase;
let agentsRoot: string;
const oldWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

let runAutoLaunchTriagedJob: typeof import("@/lib/scheduler/handlers/auto-launch-triaged").runAutoLaunchTriagedJob;

beforeAll(async () => {
  agentsRoot = await mkdtemp(path.join(os.tmpdir(), "maister-autotriage-"));
  process.env.MAISTER_WORKTREES_ROOT = path.join(agentsRoot, "worktrees");

  testDatabase = await startMainPostgresTestDb({
    databaseName: "autotriage_test",
  });

  pool = testDatabase.pool;
  db = testDatabase.db;
  await fakeExecutionHosts(db as unknown as Db);

  ({ runAutoLaunchTriagedJob } =
    await import("@/lib/scheduler/handlers/auto-launch-triaged"));
}, 180_000);

afterAll(async () => {
  if (oldWorktreesRoot === undefined) delete process.env.MAISTER_WORKTREES_ROOT;
  else process.env.MAISTER_WORKTREES_ROOT = oldWorktreesRoot;
  await testDatabase?.stop();
  if (agentsRoot) await rm(agentsRoot, { recursive: true, force: true });
});

let projectId: string;
let executorId: string;
let flowId: string;

beforeEach(async () => {
  await pool.query(`DELETE FROM "task_activity"`);
  await pool.query(`DELETE FROM "inbox_items"`);
  await pool.query(`DELETE FROM "task_comments"`);
  await pool.query(`DELETE FROM "domain_events"`);
  await pool.query(`DELETE FROM "runs"`);
  await pool.query(`DELETE FROM "task_relations"`);
  await pool.query(`DELETE FROM "tasks"`);
  await pool.query(`DELETE FROM "flows"`);
  await pool.query(`DELETE FROM "flow_revisions"`);
  await pool.query(`DELETE FROM "platform_runtime_settings"`);
  await pool.query(`DELETE FROM "platform_acp_runners"`);
  await pool.query(`DELETE FROM "projects"`);

  projectId = randomUUID();
  executorId = randomUUID();

  await pool.query(
    `INSERT INTO "projects" ("id", "slug", "name", "repo_path", "main_branch", "branch_prefix", "maister_yaml_path", "task_key", "next_task_number")
     VALUES ($1, $2, 'P', $3, 'main', 'maister/', '/tmp/maister.yaml', $4, 1)`,
    [
      projectId,
      `p-${projectId.slice(0, 8)}`,
      `/repos/${projectId}`,
      `K${projectId
        .replace(/[^0-9A-Za-z]/g, "")
        .slice(0, 7)
        .toUpperCase()}`,
    ],
  );

  await (db as any)
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, "claude"));
  await pool.query(
    `INSERT INTO "platform_runtime_settings" ("id", "default_runner_id")
     VALUES ('singleton', $1)
     ON CONFLICT (id) DO UPDATE SET "default_runner_id" = $1`,
    [executorId],
  );

  const revisionId = randomUUID();

  await pool.query(
    `INSERT INTO "flow_revisions"
       ("id", "flow_ref_id", "source", "version_label", "resolved_revision",
        "manifest_digest", "manifest", "schema_version", "installed_path", "package_status")
     VALUES ($1, 'test-pkg', 'github.com/acme/test-pkg', 'v1.0.0', 'rev-1',
             'digest', '{}'::jsonb, 1, $2, 'Installed')`,
    [revisionId, agentsRoot],
  );

  flowId = randomUUID();
  await pool.query(
    `INSERT INTO "flows"
       ("id", "project_id", "flow_ref_id", "source", "version", "installed_path",
        "manifest", "schema_version", "enabled_revision_id", "enablement_state",
        "trust_status", "version_binding")
     VALUES ($1, $2, 'test-pkg', 'github.com/acme/test-pkg', 'v1.0.0', $3,
             '{}'::jsonb, 1, $4, 'Enabled', 'trusted', 'pinned')`,
    [flowId, projectId, agentsRoot, revisionId],
  );
});

// A triaged + auto-enqueued task. flowId defaults to the seeded launchable flow.
async function seedUnassessedTriagedTask(
  args: {
    flowId?: string | null;
    triageStatus?: "triaged" | "flagged" | null;
    launchMode?: "auto" | "manual" | null;
    launchArmedAt?: Date | null;
    delegationSpec?: Record<string, unknown> | null;
  } = {},
): Promise<string> {
  const taskId = randomUUID();
  const number = Math.trunc(Math.random() * 1e9) + 1;
  const resolvedFlowId = args.flowId === undefined ? flowId : args.flowId;

  await pool.query(
    `INSERT INTO "tasks"
       ("id", "project_id", "number", "title", "prompt", "status", "stage",
        "attempt_number", "flow_id", "triage_status", "launch_mode",
        "launch_armed_at", "delegation_spec", "triage_flag_origin")
     VALUES ($1, $2, $3, 'T', 'do it', 'Backlog', 'Backlog', 1, $4, $5, $6, $7, $8::jsonb, CASE WHEN $5='flagged' THEN 'explicit' ELSE NULL END)`,
    [
      taskId,
      projectId,
      number,
      resolvedFlowId,
      args.triageStatus === undefined ? "triaged" : args.triageStatus,
      args.launchMode === undefined ? "auto" : args.launchMode,
      args.launchArmedAt === undefined ? null : args.launchArmedAt,
      args.delegationSpec ? JSON.stringify(args.delegationSpec) : null,
    ],
  );

  return taskId;
}

// Positive automatic selectors require a current accepted assessment even when launch is injected.
async function seedTriagedAutoTask(
  args: Parameters<typeof seedUnassessedTriagedTask>[0] = {},
): Promise<string> {
  const taskId = await seedUnassessedTriagedTask(args);

  await seedAcceptedAutomaticQualification(testDatabase, projectId, taskId);

  return taskId;
}

// A blocker task (depends_on / blocks) in the given board status.
async function seedBlocker(status: "Backlog" | "Done"): Promise<string> {
  const taskId = randomUUID();
  const number = Math.trunc(Math.random() * 1e9) + 1;

  await pool.query(
    `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "stage", "attempt_number")
     VALUES ($1, $2, $3, 'B', 'b', $4, 'Backlog', 1)`,
    [taskId, projectId, number, status],
  );

  return taskId;
}

// fromTask depends_on toTask (open while toTask is Backlog|InFlight).
async function addDependsOn(
  fromTaskId: string,
  toTaskId: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO "task_relations" ("id", "project_id", "from_task_id", "kind", "to_task_id", "actor_type")
     VALUES ($1, $2, $3, 'depends_on', $4, 'system')`,
    [randomUUID(), projectId, fromTaskId, toTaskId],
  );
}

// Seed a live (non-terminal) flow run for a task.
async function seedLiveFlowRun(
  taskId: string,
  status = "Running",
): Promise<string> {
  const runId = randomUUID();

  await pool.query(
    `INSERT INTO "runs" ("id", "run_kind", "project_id", "task_id", "status", "flow_version", "flow_revision", "task_admission_snapshot")
     VALUES ($1, 'flow', $2, $3, $4, 'v1.0.0', 'rev-1', $5::jsonb)`,
    [
      runId,
      projectId,
      taskId,
      status,
      JSON.stringify(
        await automaticSelectorAdmissionSnapshot(testDatabase, taskId),
      ),
    ],
  );
  await pool.query(
    `INSERT INTO "run_sessions" ("id", "run_id", "session_name", "runner_id")
     VALUES ($1, $2, 'default', $3)`,
    [randomUUID(), runId, executorId],
  );

  return runId;
}

// Seed a TERMINAL flow run (Failed/Abandoned) that ended at `endedAt` — used to
// drive the failure cap + backoff.
async function seedTerminalFlowRun(
  taskId: string,
  status: "Failed" | "Abandoned",
  endedAt: Date,
): Promise<string> {
  const runId = randomUUID();

  await pool.query(
    `INSERT INTO "runs" ("id", "run_kind", "project_id", "task_id", "status", "flow_version", "flow_revision", "started_at", "ended_at", "task_admission_snapshot")
     VALUES ($1, 'flow', $2, $3, $4, 'v1.0.0', 'rev-1', $5, $6, $7::jsonb)`,
    [
      runId,
      projectId,
      taskId,
      status,
      new Date(endedAt.getTime() - 60_000),
      endedAt,
      JSON.stringify(
        await automaticSelectorAdmissionSnapshot(testDatabase, taskId),
      ),
    ],
  );
  await pool.query(
    `INSERT INTO "run_sessions" ("id", "run_id", "session_name", "runner_id")
     VALUES ($1, $2, 'default', $3)`,
    [randomUUID(), runId, executorId],
  );

  return runId;
}

async function seedGraphOnlyCutoverFailure(
  taskId: string,
  runId: string,
  occurredAt: Date,
): Promise<void> {
  await pool.query(
    `INSERT INTO "domain_events"
       ("kind", "project_id", "task_id", "run_id", "actor_type", "payload", "occurred_at")
     VALUES ('run.failed', $1, $2, $3, 'system', $4::jsonb, $5)`,
    [
      projectId,
      taskId,
      runId,
      JSON.stringify({
        reason: GRAPH_ONLY_CUTOVER_REASON,
        source: GRAPH_ONLY_CUTOVER_SOURCE,
      }),
      occurredAt,
    ],
  );
}

async function triageStatusOf(taskId: string): Promise<string | null> {
  const r = await pool.query(
    `SELECT "triage_status" FROM "tasks" WHERE "id" = $1`,
    [taskId],
  );

  return r.rows[0].triage_status;
}

async function commentCount(taskId: string): Promise<number> {
  const r = await pool.query(
    `SELECT count(*)::int AS n FROM "task_comments" WHERE "task_id" = $1`,
    [taskId],
  );

  return r.rows[0].n;
}

async function flowRunCount(taskId: string): Promise<number> {
  const r = await pool.query(
    `SELECT count(*)::int AS n FROM "runs" WHERE "task_id" = $1 AND "run_kind" = 'flow'`,
    [taskId],
  );

  return r.rows[0].n;
}

async function launchModeOf(taskId: string): Promise<string | null> {
  const r = await pool.query(
    `SELECT "launch_mode" FROM "tasks" WHERE "id" = $1`,
    [taskId],
  );

  return r.rows[0].launch_mode;
}

async function launchArmedAtOf(taskId: string): Promise<Date | null> {
  const r = await pool.query(
    `SELECT "launch_armed_at" FROM "tasks" WHERE "id" = $1`,
    [taskId],
  );

  return r.rows[0].launch_armed_at;
}

async function activityKinds(taskId: string): Promise<string[]> {
  const r = await pool.query(
    `SELECT "event_kind" FROM "task_activity" WHERE "task_id" = $1`,
    [taskId],
  );

  return r.rows.map((row) => row.event_kind as string);
}

// A launch stub that records calls and returns a canned terminal. Mirrors the
// auto-launch consumer's injectable launch seam — keeps the test off real git.
function recordingLaunch(
  result: { runId: string; status: string; queuePosition?: number } = {
    runId: "stub-run",
    status: "Running",
  },
) {
  const calls: string[] = [];
  const fn = vi.fn(async (input: { taskId: string }) => {
    calls.push(input.taskId);

    return result;
  });

  return { fn, calls };
}

describe("auto_launch_triaged tick", () => {
  it("launches a triaged + auto + flow + launchable candidate", async () => {
    const taskId = await seedTriagedAutoTask();
    const { fn, calls } = recordingLaunch();

    const summary = await runAutoLaunchTriagedJob({ launch: fn });

    expect(calls).toEqual([taskId]);
    expect(summary.launched).toBe(1);
    expect(await launchModeOf(taskId)).toBe("auto");
  });

  it("does NOT launch while a depends_on blocker is open; launches once it is Done", async () => {
    const taskId = await seedTriagedAutoTask();
    const blocker = await seedBlocker("Backlog");

    await addDependsOn(taskId, blocker);

    const first = recordingLaunch();

    await runAutoLaunchTriagedJob({ launch: first.fn });
    expect(first.calls).toEqual([]);

    // Blocker clears.
    await pool.query(`UPDATE "tasks" SET "status" = 'Done' WHERE "id" = $1`, [
      blocker,
    ]);

    const second = recordingLaunch();

    await runAutoLaunchTriagedJob({ launch: second.fn });
    expect(second.calls).toEqual([taskId]);
  });

  it("does NOT launch a flagged task (flagged is held)", async () => {
    await seedTriagedAutoTask({ triageStatus: "flagged" });
    const { fn, calls } = recordingLaunch();

    await runAutoLaunchTriagedJob({ launch: fn });
    expect(calls).toEqual([]);
  });

  it("does NOT launch a task with no flow", async () => {
    await seedTriagedAutoTask({ flowId: null });
    const { fn, calls } = recordingLaunch();

    await runAutoLaunchTriagedJob({ launch: fn });
    expect(calls).toEqual([]);
  });

  it("is disjoint from auto_launch_run_plan: an orchestrator as-plan task is NOT picked", async () => {
    // An as-plan task: launch_mode='auto', delegation_spec.agentId set, no flow.
    await seedTriagedAutoTask({
      flowId: null,
      triageStatus: null,
      delegationSpec: { agentId: "test-pkg:worker" },
    });
    const { fn, calls } = recordingLaunch();

    await runAutoLaunchTriagedJob({ launch: fn });
    expect(calls).toEqual([]);
  });

  // ADR-163: an as-plan task may now be a FLOW target — it carries a
  // `delegation_spec` with NO `agentId`, a flow_id, and nothing stops a later
  // triage from marking it triaged. The disjointness term is "carries a
  // delegation_spec at all", not "carries an agentId" — the exact inline shape
  // test ADR-163 forbids. No parent_of belt is seeded here on purpose: this pins
  // the PREDICATE, not the belt.
  it("is disjoint from auto_launch_run_plan: a FLOW-target as-plan task is NOT picked either", async () => {
    await seedTriagedAutoTask({
      triageStatus: "triaged",
      delegationSpec: { kind: "flow", flowId },
    });
    const { fn, calls } = recordingLaunch();

    await runAutoLaunchTriagedJob({ launch: fn });
    expect(calls).toEqual([]);
  });

  it("does NOT double-launch a task that already has a live flow run", async () => {
    const taskId = await seedTriagedAutoTask();

    await seedLiveFlowRun(taskId, "Running");

    const { fn, calls } = recordingLaunch();

    await runAutoLaunchTriagedJob({ launch: fn });
    expect(calls).toEqual([]);
  });

  it("excludes qualified Flow tasks in an archived project without consuming their arm", async () => {
    const taskId = await seedTriagedAutoTask();
    const { fn, calls } = recordingLaunch();

    await pool.query("UPDATE projects SET archived_at=now() WHERE id=$1", [projectId]);
    expect(await runAutoLaunchTriagedJob({ launch: fn })).toMatchObject({
      candidates: 0, launched: 0, gaveUp: 0,
    });
    expect(calls).toEqual([]);
    expect(await launchModeOf(taskId)).toBe("auto");
    await pool.query("UPDATE projects SET archived_at=NULL WHERE id=$1", [projectId]);
    expect(await runAutoLaunchTriagedJob({ launch: fn })).toMatchObject({ candidates: 1, launched: 1 });
    expect(calls).toEqual([taskId]);
  });

  it("does NOT select a task with an outstanding C2 claim — another admitter owns it", async () => {
    const taskId = await seedTriagedAutoTask();

    // The slot-free gate claimed it and is mid-launch: no run row exists yet. A
    // second launchRun would refuse on the claimer's worktree (PRECONDITION)
    // and give up a task whose launch is fine.
    await pool.query(
      `UPDATE "tasks" SET "queue_claimed_at" = now() WHERE "id" = $1`,
      [taskId],
    );

    const { fn, calls } = recordingLaunch();
    const summary = await runAutoLaunchTriagedJob({ launch: fn });

    expect(calls).toEqual([]);
    expect(summary.candidates).toBe(0);
    expect(await launchModeOf(taskId)).toBe("auto");
  });

  it("cap-hit (launch returns Pending) is transient — launch_mode stays auto, retried next tick", async () => {
    const taskId = await seedTriagedAutoTask();
    const capped = recordingLaunch({
      runId: "queued-run",
      status: "Pending",
      queuePosition: 3,
    });

    const summary = await runAutoLaunchTriagedJob({ launch: capped.fn });

    expect(capped.calls).toEqual([taskId]);
    expect(summary.launched).toBe(1);
    // NOT a give-up: still auto, no give-up activity.
    expect(await launchModeOf(taskId)).toBe("auto");
    expect(await activityKinds(taskId)).not.toContain("triage_requeued");
  });

  it("gives up on a terminal PRECONDITION (stale flow): clears launch_mode, flags + comments, not re-attempted", async () => {
    const taskId = await seedTriagedAutoTask();
    const refusing = {
      fn: vi.fn(async () => {
        throw new MaisterError(
          "PRECONDITION",
          `flow "x" package is Disabled, not launchable`,
        );
      }),
    };

    const summary = await runAutoLaunchTriagedJob({ launch: refusing.fn });

    expect(refusing.fn).toHaveBeenCalledTimes(1);
    expect(summary.gaveUp).toBe(1);
    // Held for a human (ADR-112 documented give-up): launch_mode cleared, the
    // task flagged, and a system comment posted with the reason.
    expect(await launchModeOf(taskId)).toBeNull();
    expect(await triageStatusOf(taskId)).toBe("flagged");
    expect(await commentCount(taskId)).toBe(1);
    expect(await activityKinds(taskId)).toContain("comment_added");
    expect(await flowRunCount(taskId)).toBe(0);

    // Next tick: the candidate predicate no longer matches (flagged AND
    // launch_mode null) → not re-attempted.
    const second = recordingLaunch();

    await runAutoLaunchTriagedJob({ launch: second.fn });
    expect(second.calls).toEqual([]);
  });

  it("gives up after the failed-attempt cap (3 failures): flags + comments instead of relaunching", async () => {
    const taskId = await seedTriagedAutoTask();
    // Three prior failures, all long past any backoff window.
    const past = new Date(Date.now() - 60 * 60 * 1000);

    await seedTerminalFlowRun(taskId, "Failed", past);
    await seedTerminalFlowRun(taskId, "Failed", past);
    await seedTerminalFlowRun(taskId, "Failed", past);

    const { fn, calls } = recordingLaunch();
    const summary = await runAutoLaunchTriagedJob({ launch: fn });

    // Cap reached → NOT relaunched.
    expect(calls).toEqual([]);
    expect(summary.gaveUp).toBe(1);
    expect(await launchModeOf(taskId)).toBeNull();
    expect(await triageStatusOf(taskId)).toBe("flagged");
    expect(await commentCount(taskId)).toBe(1);
  });

  it("holds a latest D2 graph-only cutover failure without retrying, then accepts a later re-triage arm", async () => {
    const armedBeforeCutover = new Date(Date.now() - 10 * 60 * 1000);
    const taskId = await seedTriagedAutoTask({
      launchArmedAt: armedBeforeCutover,
    });
    const cutoverAt = new Date(Date.now() - 5 * 60 * 1000);
    const runId = await seedTerminalFlowRun(taskId, "Failed", cutoverAt);

    await seedGraphOnlyCutoverFailure(taskId, runId, cutoverAt);

    const first = recordingLaunch();
    const firstSummary = await runAutoLaunchTriagedJob({ launch: first.fn });

    // The D2 terminal run is not a normal retryable failure. No post-upgrade
    // automatic launch is allowed before a human explicitly re-triages it.
    expect(first.calls).toEqual([]);
    expect(firstSummary.gaveUp).toBe(1);
    expect(await triageStatusOf(taskId)).toBe("flagged");
    expect(await launchModeOf(taskId)).toBeNull();
    expect(await commentCount(taskId)).toBe(1);

    // applyTriageVerdict(enqueue:true) writes this same fresh arm after a human
    // re-triage. It must not be clobbered by the older D2 event.
    await pool.query(
      `UPDATE "tasks"
       SET "triage_status" = 'triaged', "launch_mode" = 'auto', "launch_armed_at" = $2
       WHERE "id" = $1`,
      [taskId, new Date(cutoverAt.getTime() + 60_000)],
    );

    const retry = recordingLaunch();

    await runAutoLaunchTriagedJob({ launch: retry.fn });

    expect(retry.calls).toEqual([taskId]);
  });

  it("backs off after a recent failure (stays auto), then launches once the window passes", async () => {
    const taskId = await seedTriagedAutoTask();
    // One failure that just ended → within the 60s backoff window for failures=1.
    const recent = await seedTerminalFlowRun(taskId, "Failed", new Date());

    const first = recordingLaunch();
    const s1 = await runAutoLaunchTriagedJob({ launch: first.fn });

    expect(first.calls).toEqual([]);
    expect(s1.gaveUp).toBe(0);
    expect(await launchModeOf(taskId)).toBe("auto");

    // Move that failure to 2 minutes ago → past the 60s window → launches.
    await pool.query(`UPDATE "runs" SET "ended_at" = $2 WHERE "id" = $1`, [
      recent,
      new Date(Date.now() - 2 * 60 * 1000),
    ]);

    const second = recordingLaunch();

    await runAutoLaunchTriagedJob({ launch: second.fn });
    expect(second.calls).toEqual([taskId]);
  });

  it("launches multiple independent candidates in one tick", async () => {
    const a = await seedTriagedAutoTask();
    const b = await seedTriagedAutoTask();
    const { fn, calls } = recordingLaunch();

    const summary = await runAutoLaunchTriagedJob({ launch: fn });

    expect([...calls].sort()).toEqual([a, b].sort());
    expect(summary.launched).toBe(2);
  });

  it("does NOT give up on a transient EXECUTOR_UNAVAILABLE — stays auto", async () => {
    const taskId = await seedTriagedAutoTask();
    const refusing = {
      fn: vi.fn(async () => {
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "supervisor unavailable",
        );
      }),
    };

    const summary = await runAutoLaunchTriagedJob({ launch: refusing.fn });

    expect(refusing.fn).toHaveBeenCalledTimes(1);
    expect(summary.gaveUp).toBe(0);
    expect(await launchModeOf(taskId)).toBe("auto");
    expect(await activityKinds(taskId)).not.toContain("triage_requeued");
  });

  it("gives up on a terminal CONFIG (unlaunchable revision): flags + comments, not re-attempted", async () => {
    const taskId = await seedTriagedAutoTask();
    // A CONFIG refusal is a non-retryable misconfiguration (unsupported manifest
    // schemaVersion / incompatible engine / unknown role|capability|mcp ref) —
    // retrying can never succeed, so the tick must HOLD the task, not spin.
    const refusing = {
      fn: vi.fn(async () => {
        throw new MaisterError(
          "CONFIG",
          `flow "x" requires unsupported manifest schemaVersion 99`,
        );
      }),
    };

    const summary = await runAutoLaunchTriagedJob({ launch: refusing.fn });

    expect(refusing.fn).toHaveBeenCalledTimes(1);
    expect(summary.gaveUp).toBe(1);
    expect(await launchModeOf(taskId)).toBeNull();
    expect(await triageStatusOf(taskId)).toBe("flagged");
    expect(await commentCount(taskId)).toBe(1);

    // Next tick: flagged + launch_mode null → not re-attempted (no infinite loop).
    const second = recordingLaunch();

    await runAutoLaunchTriagedJob({ launch: second.fn });
    expect(second.calls).toEqual([]);
  });

  it("give-up does NOT clobber a task changed since selection (CAS): no flag, no comment", async () => {
    const taskId = await seedTriagedAutoTask();
    // The launch refuses terminally, but a concurrent action re-sent the task to
    // triage (cleared the stamp + the enqueue arm) before the give-up writes.
    const racing = {
      fn: vi.fn(async (input: { taskId: string }) => {
        await pool.query(
          `UPDATE "tasks" SET "triage_status" = NULL, "launch_mode" = NULL WHERE "id" = $1`,
          [input.taskId],
        );
        throw new MaisterError("PRECONDITION", `flow "x" no longer launchable`);
      }),
    };

    const summary = await runAutoLaunchTriagedJob({ launch: racing.fn });

    expect(racing.fn).toHaveBeenCalledTimes(1);
    // The newer state survives — give-up wrote nothing and posted no obsolete
    // comment; the CAS miss counts as skipped, not gaveUp.
    expect(summary.gaveUp).toBe(0);
    expect(summary.skipped).toBe(1);
    expect(await triageStatusOf(taskId)).toBeNull();
    expect(await launchModeOf(taskId)).toBeNull();
    expect(await commentCount(taskId)).toBe(0);
  });

  it("legacy auto metadata without an assessment never reaches launch or invents a fresh arm", async () => {
    const taskId = await seedUnassessedTriagedTask({ launchArmedAt: null });
    const launch = recordingLaunch();
    const summary = await runAutoLaunchTriagedJob({ launch: launch.fn });

    expect(summary.candidates).toBe(0);
    expect(launch.calls).toEqual([]);
    expect(await launchArmedAtOf(taskId)).toBeNull();
    expect(await launchModeOf(taskId)).toBe("auto");
  });

  it("give-up preserves a fresh re-triage arm when the accepted task had no previous arm", async () => {
    const taskId = await seedTriagedAutoTask({ launchArmedAt: null });
    const freshArm = new Date();
    const racing = {
      fn: vi.fn(async (input: { taskId: string }) => {
        await pool.query(
          `UPDATE "tasks"
           SET "launch_armed_at" = $2
           WHERE "id" = $1`,
          [input.taskId, freshArm],
        );
        throw new MaisterError("PRECONDITION", `flow "x" no longer launchable`);
      }),
    };

    const summary = await runAutoLaunchTriagedJob({ launch: racing.fn });

    expect(summary.gaveUp).toBe(0);
    expect(summary.skipped).toBe(1);
    expect(await triageStatusOf(taskId)).toBe("triaged");
    expect(await launchModeOf(taskId)).toBe("auto");
    expect(await launchArmedAtOf(taskId)).toEqual(freshArm);
    expect(await commentCount(taskId)).toBe(0);
  });

  it("the retry cap ignores failures from BEFORE launch_armed_at — a re-arm gets a fresh budget", async () => {
    const armedAt = new Date();
    const taskId = await seedTriagedAutoTask({ launchArmedAt: armedAt });
    // Three failures that all ended an hour BEFORE this enqueue was armed (a
    // prior intent / a previous flow / old manual launches). They must NOT
    // consume the current intent's budget — else the give-up's own "re-send to
    // triage to retry" recovery would immediately re-give-up.
    const past = new Date(armedAt.getTime() - 60 * 60 * 1000);

    await seedTerminalFlowRun(taskId, "Failed", past);
    await seedTerminalFlowRun(taskId, "Failed", past);
    await seedTerminalFlowRun(taskId, "Failed", past);

    const { fn, calls } = recordingLaunch();
    const summary = await runAutoLaunchTriagedJob({ launch: fn });

    // Pre-arm failures excluded → not given up → launched.
    expect(calls).toEqual([taskId]);
    expect(summary.gaveUp).toBe(0);
    expect(summary.launched).toBe(1);
  });

  it("the retry cap still counts failures AT/AFTER launch_armed_at (the current intent keeps failing)", async () => {
    const armedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const taskId = await seedTriagedAutoTask({ launchArmedAt: armedAt });
    // Three failures that ended after the arm and past the backoff window.
    const after = new Date(armedAt.getTime() + 30 * 60 * 1000);

    await seedTerminalFlowRun(taskId, "Failed", after);
    await seedTerminalFlowRun(taskId, "Failed", after);
    await seedTerminalFlowRun(taskId, "Failed", after);

    const { fn, calls } = recordingLaunch();
    const summary = await runAutoLaunchTriagedJob({ launch: fn });

    expect(calls).toEqual([]);
    expect(summary.gaveUp).toBe(1);
    expect(await triageStatusOf(taskId)).toBe("flagged");
    expect(await launchModeOf(taskId)).toBeNull();
  });
});

// ADR-121 (T13): the poll backstop is the shared C2 funnel — it honors edgeDrain,
// the flow-pool reserve (INV-8), and the per-project maxInFlightAuto share (INV-9),
// and counts liveAuto precisely off queue_admitted_at (F1).
describe("auto_launch_triaged ADR-121 capacity gates", () => {
  async function setQueueSettings(s: object | null): Promise<void> {
    await pool.query(
      `UPDATE "projects" SET "task_queue_settings" = $1 WHERE "id" = $2`,
      [s ? JSON.stringify(s) : null, projectId],
    );
  }

  // A non-candidate background live flow run (bumps countLiveRuns / liveAuto).
  async function seedBackgroundLiveRun(opts: { auto: boolean }): Promise<void> {
    const taskId = randomUUID();
    const runId = randomUUID();
    const number = Math.trunc(Math.random() * 1e9) + 1;

    await pool.query(
      `INSERT INTO "tasks" ("id","project_id","number","title","prompt","status","stage","attempt_number")
       VALUES ($1,$2,$3,'bg','b','InFlight','Backlog',1)`,
      [taskId, projectId, number],
    );
    await pool.query(
      `INSERT INTO "runs" ("id","run_kind","project_id","task_id","status","flow_version","flow_revision","queue_admitted_at")
       VALUES ($1,'flow',$2,$3,'Running','v1.0.0','rev-1',$4)`,
      [runId, projectId, taskId, opts.auto ? new Date() : null],
    );
  }

  it("INV-8: holds the flow-pool reserve (cap 6, reserve 2 → stops at 4 live)", async () => {
    process.env.MAISTER_MAX_CONCURRENT_RUNS = "6";
    process.env.MAISTER_TASK_QUEUE_AUTO_RESERVE = "2";

    try {
      await seedTriagedAutoTask();
      // 4 live flow runs → liveFlow = 4 = cap−reserve → C2 held.
      await seedBackgroundLiveRun({ auto: false });
      await seedBackgroundLiveRun({ auto: false });
      await seedBackgroundLiveRun({ auto: false });
      await seedBackgroundLiveRun({ auto: false });

      const held = recordingLaunch();
      const heldSummary = await runAutoLaunchTriagedJob({ launch: held.fn });

      expect(held.calls).toEqual([]);
      expect(heldSummary.launched).toBe(0);

      // Free one slot (3 live) → C2 admitted.
      await pool.query(
        `DELETE FROM "runs" WHERE "id" = (SELECT "id" FROM "runs" WHERE "status"='Running' LIMIT 1)`,
      );

      const ok = recordingLaunch();
      const okSummary = await runAutoLaunchTriagedJob({ launch: ok.fn });

      expect(ok.calls).toHaveLength(1);
      expect(okSummary.launched).toBe(1);
    } finally {
      delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
      delete process.env.MAISTER_TASK_QUEUE_AUTO_RESERVE;
    }
  });

  it("INV-9: holds at per-project maxInFlightAuto, counting only queue_admitted runs (F1)", async () => {
    await setQueueSettings({ maxInFlightAuto: 1 });
    await seedTriagedAutoTask();

    // One AUTO-drained live run already → liveAuto = 1 = max → held.
    await seedBackgroundLiveRun({ auto: true });

    const held = recordingLaunch();
    const heldSummary = await runAutoLaunchTriagedJob({ launch: held.fn });

    expect(held.calls).toEqual([]);
    expect(heldSummary.launched).toBe(0);

    // Replace it with a MANUAL live run (queue_admitted_at NULL) → liveAuto = 0 →
    // admitted. A force-relaunched manual run never consumes the auto share.
    await pool.query(
      `DELETE FROM "runs" WHERE "queue_admitted_at" IS NOT NULL`,
    );
    await seedBackgroundLiveRun({ auto: false });

    const ok = recordingLaunch();
    const okSummary = await runAutoLaunchTriagedJob({ launch: ok.fn });

    expect(ok.calls).toHaveLength(1);
    expect(okSummary.launched).toBe(1);
  });

  it("INV-7: edgeDrain off for the project → fresh task NOT pulled", async () => {
    await setQueueSettings({ edgeDrain: false });
    await seedTriagedAutoTask();

    const { fn, calls } = recordingLaunch();
    const summary = await runAutoLaunchTriagedJob({ launch: fn });

    expect(calls).toEqual([]);
    expect(summary.launched).toBe(0);

    // Re-enable → pulled.
    await setQueueSettings({ edgeDrain: true });

    const ok = recordingLaunch();

    await runAutoLaunchTriagedJob({ launch: ok.fn });
    expect(ok.calls).toHaveLength(1);
  });
});

describe("qualified automatic direct-agent admission across all roots", () => {
  async function seedAutomaticAgentRootFixture(opts?: {
    executionHostAutoPlacement?: boolean;
  }) {
    const uid = randomUUID();
    const pid = randomUUID();
    const slug = `dar07-${pid.slice(0, 8)}`;
    const repoPath = await initRepo(path.join(agentsRoot, slug));
    const headSha = await git(repoPath, "rev-parse", "HEAD");
    const rid = `runner-dar07-${pid.slice(0, 8)}`;

    await db.insert(schema.users).values({
      id: uid,
      email: `dar07-${uid.slice(0, 8)}@example.test`,
      role: "admin",
      accountStatus: "active",
    });
    await db
      .insert(schema.platformAcpRunners)
      .values(testPlatformRunnerRow(rid, "claude"));
    await pool.query(
      `INSERT INTO "platform_runtime_settings" ("id", "default_runner_id")
       VALUES ('singleton', $1)
       ON CONFLICT (id) DO UPDATE SET "default_runner_id" = $1`,
      [rid],
    );
    await db.insert(schema.projects).values({
      id: pid,
      slug,
      name: `DAR07 ${slug}`,
      repoPath,
      ...(opts?.executionHostAutoPlacement
        ? { repoUrl: `https://example.test/${slug}.git` }
        : {}),
      taskKey: `R${pid.slice(0, 7)}`.toUpperCase(),
      defaultRunnerId: rid,
      taskQualificationBaseline: "required",
      taskQualificationOverride: "required",
      taskQueueSettings: { edgeDrain: true, allowAgentAutoLaunch: true },
      executionHostAutoPlacement: opts?.executionHostAutoPlacement ?? false,
    });
    await db.insert(schema.projectMembers).values({
      id: randomUUID(),
      projectId: pid,
      userId: uid,
      role: "owner",
    });
    if (opts?.executionHostAutoPlacement) {
      await seedReadyProjectSupervisor(db as unknown as Db, {
        projectId: pid,
        adminId: uid,
        runnerId: rid,
        slots: 4,
      });
    }

    const pkgName = `dar07-team-${pid.slice(0, 6)}`;
    const pkgDir = path.join(agentsRoot, `pkg-${pid.slice(0, 8)}`);

    await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
    await writeFile(
      path.join(pkgDir, "maister-package.yaml"),
      `schemaVersion: 1\nname: ${pkgName}\ncompat:\n  engine_min: "3.19.0"\n`,
      "utf8",
    );
    await writeFile(
      path.join(pkgDir, "maister-agents", "dev.md"),
      [
        "---",
        "name: Developer",
        "description: Scoped direct task coder",
        "kind: code_delivery",
        "mode: session",
        "workspace: worktree",
        "triggers: [manual]",
        "risk_tier: standard",
        "route_when: Suitable for scoped direct tasks.",
        "---",
        "Deliver the requested change.",
      ].join("\n"),
      "utf8",
    );

    const installed = await installPackageRevision({
      source: pkgDir,
      version: `${pkgName}/v1.0.0`,
      trustStatus: "trusted",
      db: db as unknown as Db,
    });

    await attachPackage({
      db: db as unknown as Db,
      projectId: pid,
      projectSlug: slug,
      packageInstallId: installed.id,
      workspaceRoot: agentsRoot,
    });
    await registerPackageAgents(installed.id, db as unknown as Db);

    const agentId = `${pkgName}:dev`;
    const review = (
      await readBindingImpact(db as unknown as Db, {
        projectId: pid,
        agentId,
      })
    ).guard;
    const { linkId } = await attachAgent(
      {
        projectId: pid,
        agentId,
        review,
        enabled: true,
        taskParticipation: "automatic",
      },
      db as unknown as Db,
    );

    return { uid, pid, slug, repoPath, headSha, rid, agentId, linkId };
  }

  async function qualifyAndArm(args: {
    projectId: string;
    taskId: string;
    userId: string;
    linkId: string;
    expectedLinkRevision?: number;
  }) {
    const [linkRow] = await db
      .select({ linkRevision: schema.agentProjectLinks.linkRevision })
      .from(schema.agentProjectLinks)
      .where(eq(schema.agentProjectLinks.id, args.linkId));
    const input = await loadTaskQualificationInput(
      db as unknown as Db,
      args.projectId,
      args.taskId,
    );
    const prepared = await prepareTaskQualification(db as unknown as Db, {
      projectId: args.projectId,
      taskId: args.taskId,
      author: {
        kind: "user",
        identity: `user:${args.userId}`,
        userId: args.userId,
      },
      request: {
        expectedInputRevision: input.inputRevision,
        expectedQualificationRevision: input.currentQualificationRevision,
        requestKey: randomUUID(),
        qualification: qualificationFixture(),
        routing: {
          targetKind: "agent",
          attachmentId: args.linkId,
          expectedLinkRevision:
            args.expectedLinkRevision ?? Number(linkRow.linkRevision),
          enqueue: true,
        },
      },
    });

    return db.transaction((tx) => prepared.apply(tx as unknown as Db));
  }

  it("IT-DAR-07: admits qualified automatic agent work through local scheduler, pending-source v2, and PAT roots with target-revision-versioned keys and strict pre-dispatch rechecks", async () => {
    // 1. Local scheduler production path (no injected launcher)
    const local = await seedAutomaticAgentRootFixture();
    const localTask = await createTask(
      { title: "Local auto agent", prompt: "Implement via scheduler" },
      { projectId: local.pid },
      db as unknown as Db,
    );
    const localQual = await qualifyAndArm({
      projectId: local.pid,
      taskId: localTask.taskId,
      userId: local.uid,
      linkId: local.linkId,
    });
    const [armedLocalTask] = await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.id, localTask.taskId));
    const expectedKey = automaticQualificationRequestKey({
      qualificationId: localQual.qualificationId,
      targetRevision: armedLocalTask.targetRevision,
      attemptNumber: armedLocalTask.attemptNumber,
      launchArmedAt: armedLocalTask.launchArmedAt,
    });

    expect(expectedKey).toBe(
      `qualification:${localQual.qualificationId}:target:${armedLocalTask.targetRevision}:attempt:${armedLocalTask.attemptNumber}:arm:${armedLocalTask.launchArmedAt?.getTime()}`,
    );

    const summary = await runAutoLaunchTriagedJob({ db: db as unknown as Db });

    expect(summary.launched).toBeGreaterThanOrEqual(1);
    const [localIntent] = await db
      .select()
      .from(schema.taskLaunchIntents)
      .where(eq(schema.taskLaunchIntents.taskId, localTask.taskId));

    expect(localIntent).toBeTruthy();
    expect(localIntent.requestKey).toBe(expectedKey);
    expect(localIntent.principalKind).toBe("system");
    expect(localIntent.principalId).toBe("scheduler");
    expect(localIntent.settingsSnapshot.kind).toBe("agent");
    expect(localIntent.executionWitness).toMatchObject({
      role: "primary",
      targetKind: "agent",
      attachmentId: local.linkId,
      targetRevision: armedLocalTask.targetRevision,
    });

    // Idempotent replay on repeated enqueue returns the same intent
    const replayed = await enqueueQualifiedAutomaticTaskLaunch(
      db as unknown as Db,
      localTask.taskId,
    );

    expect(replayed?.intentId).toBe(localIntent.id);

    // 2. Old unversioned requestKey replays cleanly on acceptAutomaticTaskLaunch
    const legacyTask = await createTask(
      { title: "Legacy key replay", prompt: "Preserve historical key replay" },
      { projectId: local.pid },
      db as unknown as Db,
    );
    const legacyQual = await qualifyAndArm({
      projectId: local.pid,
      taskId: legacyTask.taskId,
      userId: local.uid,
      linkId: local.linkId,
    });
    const [legacyRow] = await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.id, legacyTask.taskId));
    const legacyKey = `qualification:${legacyQual.qualificationId}:attempt:${legacyRow.attemptNumber}`;
    const legacyToken = await taskLaunchSettingsToken(
      db as unknown as Db,
      legacyTask.taskId,
    );
    const legacyReq = {
      taskId: legacyTask.taskId,
      expectedTaskRevision: legacyRow.revision,
      expectedTargetRevision: legacyRow.targetRevision,
      expectedSettingsToken: legacyToken,
    };
    const legacyFirst = await acceptAutomaticTaskLaunch(
      db as unknown as Db,
      legacyReq,
      legacyKey,
    );
    const legacyReplay = await acceptAutomaticTaskLaunch(
      db as unknown as Db,
      legacyReq,
      legacyKey,
    );

    expect(legacyReplay.intentId).toBe(legacyFirst.intentId);

    // 3. Pending-source v2 scheduler root derives agent selection from stored attachment
    //    and pins expectedTargetRevision; pausing before promotion holds pending_source.
    const v2 = await seedAutomaticAgentRootFixture({
      executionHostAutoPlacement: true,
    });
    const v2Task = await createTask(
      { title: "Pending source auto agent", prompt: "Auto placement task" },
      { projectId: v2.pid },
      db as unknown as Db,
    );
    const v2Qual = await qualifyAndArm({
      projectId: v2.pid,
      taskId: v2Task.taskId,
      userId: v2.uid,
      linkId: v2.linkId,
    });
    const [v2TaskRow] = await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.id, v2Task.taskId));
    const v2Key = automaticQualificationRequestKey({
      qualificationId: v2Qual.qualificationId,
      targetRevision: v2TaskRow.targetRevision,
      attemptNumber: v2TaskRow.attemptNumber,
      launchArmedAt: v2TaskRow.launchArmedAt,
    });
    // The unlocked scheduler read may have observed a different assessment.
    await expect(acceptVersionedSchedulerTaskLaunch(
      db as unknown as Db,
      v2Task.taskId,
      automaticQualificationRequestKey({
        qualificationId: randomUUID(),
        targetRevision: v2TaskRow.targetRevision,
        attemptNumber: v2TaskRow.attemptNumber,
        launchArmedAt: v2TaskRow.launchArmedAt,
      }),
    )).rejects.toMatchObject({ details: { reason: "qualification_stale" } });
    const v2Receipt = await acceptVersionedSchedulerTaskLaunch(
      db as unknown as Db,
      v2Task.taskId,
      v2Key,
    );

    expect(v2Receipt.kind).toBe("pendingSource");
    const [v2RequestRow] = await db
      .select()
      .from(schema.taskLaunchRequests)
      .where(eq(schema.taskLaunchRequests.id, v2Receipt.requestId));

    expect(v2RequestRow.requestKey).toBe(v2Key);
    expect(v2RequestRow.requestWitness).toMatchObject({
      qualificationId: v2Qual.qualificationId,
      attemptNumber: v2TaskRow.attemptNumber,
    });
    expect(v2RequestRow.executionWitness).toMatchObject({
      role: "primary",
      targetKind: "agent",
      attachmentId: v2.linkId,
      targetRevision: v2TaskRow.targetRevision,
    });
    expect(
      (v2RequestRow.requestWitness as { request?: { expectedTargetRevision?: number } })
        ?.request?.expectedTargetRevision,
    ).toBe(v2TaskRow.targetRevision);

    // Pause before source promotion -> reconcilePendingTaskLaunchSources holds with queue_paused
    await db
      .update(schema.tasks)
      .set({ queuePaused: true })
      .where(eq(schema.tasks.id, v2Task.taskId));
    await reconcilePendingTaskLaunchSources(db as unknown as Db);
    const [heldV2Request] = await db
      .select()
      .from(schema.taskLaunchRequests)
      .where(eq(schema.taskLaunchRequests.id, v2Receipt.requestId));

    expect(heldV2Request.state).toBe("held");
    expect(heldV2Request.terminalWitness).toMatchObject({
      reason: "queue_paused",
    });

    // 4. PAT automatic root (v1 + v2): derives selection from attachment, refuses runnerId injection,
    //    rechecks SHA/authority before dispatch, and requalifies on stale SHA.
    const patTask = await createTask(
      { title: "PAT auto agent", prompt: "Launched via scoped user PAT" },
      { projectId: local.pid },
      db as unknown as Db,
    );

    await qualifyAndArm({
      projectId: local.pid,
      taskId: patTask.taskId,
      userId: local.uid,
      linkId: local.linkId,
    });
    const issuedPat = await issueToken(
      {
        projectId: local.pid,
        name: "dar07-pat",
        tokenKind: "user",
        ownerUserId: local.uid,
        scopes: ["runs:launch", "tasks:read"],
      },
      db as unknown as Db,
    );
    const patPrincipal = await tokenTaskLaunchPrincipal(
      db as unknown as Db,
      issuedPat.secret,
    );
    const [patTaskRow] = await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.id, patTask.taskId));
    const patToken = await taskLaunchSettingsToken(
      db as unknown as Db,
      patTask.taskId,
    );

    // Runner injection on an automatic agent root is refused
    await expect(
      acceptTokenTaskLaunch(
        db as unknown as Db,
        patPrincipal,
        {
          taskId: patTask.taskId,
          expectedTaskRevision: patTaskRow.revision,
          expectedTargetRevision: patTaskRow.targetRevision,
          expectedSettingsToken: patToken,
          runnerId: local.rid,
        },
        randomUUID(),
      ),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "execution_target_runner_forbidden" },
    });

    // Clean PAT automatic launch succeeds and binds strictly to stored attachment
    const patRequest = {
      taskId: patTask.taskId,
      expectedTaskRevision: patTaskRow.revision,
      expectedTargetRevision: patTaskRow.targetRevision,
      expectedSettingsToken: patToken,
    };
    const patKey = randomUUID();
    const patReceipt = await acceptTokenTaskLaunch(testDatabase.db, patPrincipal, patRequest, patKey);
    const [patIntent] = await db
      .select()
      .from(schema.taskLaunchIntents)
      .where(eq(schema.taskLaunchIntents.id, patReceipt.intentId));

    expect(patIntent.principalKind).toBe("project_token");
    expect(patIntent.executionWitness).toMatchObject({
      role: "primary",
      targetKind: "agent",
      attachmentId: local.linkId,
      targetRevision: patTaskRow.targetRevision,
    });

    // Disabling project opt-in before dispatch causes pre-dispatch recheck to refuse!
    await db
      .update(schema.projects)
      .set({
        taskQueueSettings: { edgeDrain: true, allowAgentAutoLaunch: false },
      })
      .where(eq(schema.projects.id, local.pid));
    await expect(
      assertFrozenTaskAgentCurrent(
        db as unknown as Db,
        patIntent as typeof schemaModule.taskLaunchIntents.$inferSelect,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "automatic_participation_unavailable" },
    });
    await db
      .update(schema.projects)
      .set({
        taskQueueSettings: { edgeDrain: true, allowAgentAutoLaunch: true },
      })
      .where(eq(schema.projects.id, local.pid));

    // A new issuer or transport key cannot reactivate the cancelled arm.
    await cancelTokenTaskLaunch(testDatabase.db, patPrincipal, patReceipt.intentId,
      { expectedStateVersion: patReceipt.stateVersion }, randomUUID());
    expect(await acceptTokenTaskLaunch(testDatabase.db, patPrincipal, patRequest, patKey))
      .toMatchObject({ intentId: patReceipt.intentId, state: "cancelled" });
    await expect(acceptTokenTaskLaunch(testDatabase.db, patPrincipal, patRequest, randomUUID()))
      .rejects.toMatchObject({ details: { reason: "launch_automation_not_armed" } });
    expect(await enqueueQualifiedAutomaticTaskLaunch(testDatabase.db, patTask.taskId)).toBeNull();

    // v2 PAT root on an un-armed task is refused synchronously before creating pending_source
    const v2Pat = await seedAutomaticAgentRootFixture({
      executionHostAutoPlacement: true,
    });
    const unarmedTask = await createTask(
      {
        title: "Unarmed v2 PAT task",
        prompt: "Not qualified yet",
        executionTarget: { kind: "agent", attachmentId: v2Pat.linkId },
      },
      { projectId: v2Pat.pid },
      db as unknown as Db,
    );
    const v2PatToken = await issueToken(
      {
        projectId: v2Pat.pid,
        name: "dar07-v2-pat",
        tokenKind: "user",
        ownerUserId: v2Pat.uid,
        scopes: ["runs:launch", "tasks:read"],
      },
      db as unknown as Db,
    );
    const v2PatPrincipal = await tokenTaskLaunchPrincipal(
      db as unknown as Db,
      v2PatToken.secret,
    );
    const unarmedPreview = await taskLaunchV2Preview(
      db as unknown as Db,
      unarmedTask.taskId,
      {},
    );

    await expect(
      acceptVersionedTokenTaskLaunch(
        db as unknown as Db,
        v2PatPrincipal,
        {
          taskId: unarmedTask.taskId,
          expectedTaskRevision: unarmedPreview.taskRevision,
          expectedSettingsToken: unarmedPreview.settingsToken,
        },
        randomUUID(),
        async () => {},
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "qualification_required" },
    });

    await qualifyAndArm({
      projectId: v2Pat.pid, taskId: unarmedTask.taskId, userId: v2Pat.uid, linkId: v2Pat.linkId,
    });
    const preview = await taskLaunchV2Preview(testDatabase.db, unarmedTask.taskId, {});
    const pending = await acceptVersionedTokenTaskLaunch(testDatabase.db, v2PatPrincipal, {
      taskId: unarmedTask.taskId, expectedTaskRevision: preview.taskRevision,
      expectedTargetRevision: preview.targetRevision, expectedSettingsToken: preview.settingsToken,
    }, randomUUID(), async () => {});
    expect(pending.kind).toBe("pendingSource");
    await cancelVersionedTokenTaskLaunch(testDatabase.db, v2PatPrincipal, pending.requestId,
      pending.stateVersion, randomUUID(), async () => {});
    await runAutoLaunchTriagedJob({ db: testDatabase.db });
    for (const taskId of [patTask.taskId, unarmedTask.taskId]) {
      const requests = await testDatabase.db.select().from(schemaModule.taskLaunchRequests)
        .where(eq(schemaModule.taskLaunchRequests.taskId, taskId));
      expect(requests.map(({ principalKind }) => principalKind)).toEqual(["project_token"]);
    }
    expect(await enqueueQualifiedAutomaticTaskLaunch(testDatabase.db, unarmedTask.taskId)).toBeNull();
    await qualifyAndArm({
      projectId: local.pid, taskId: patTask.taskId, userId: local.uid, linkId: local.linkId,
    });
    expect(await enqueueQualifiedAutomaticTaskLaunch(testDatabase.db, patTask.taskId))
      .toMatchObject({ basis: "automatic", state: "queued" });

    // 5. Advancing branch HEAD after qualification fails with qualification_evidence_stale
    //    and triggers requalification (inputRevision bumped).
    const staleTask = await createTask(
      { title: "Stale SHA task", prompt: "Branch moves before enqueue" },
      { projectId: local.pid },
      db as unknown as Db,
    );

    await qualifyAndArm({
      projectId: local.pid,
      taskId: staleTask.taskId,
      userId: local.uid,
      linkId: local.linkId,
    });
    const [beforeStale] = await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.id, staleTask.taskId));

    await writeFile(
      path.join(local.repoPath, "advance.txt"),
      "moved head\n",
      "utf8",
    );
    await git(local.repoPath, "add", "advance.txt");
    await git(local.repoPath, "commit", "-q", "-m", "advance main");

    await expect(
      enqueueQualifiedAutomaticTaskLaunch(db as unknown as Db, staleTask.taskId),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "qualification_evidence_stale" },
    });

    const [afterStale] = await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.id, staleTask.taskId));

    expect(afterStale.qualificationInputRevision).toBeGreaterThan(
      beforeStale.qualificationInputRevision,
    );
  }, 120_000);
});
