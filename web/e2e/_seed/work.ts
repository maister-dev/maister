import type { Pool } from "pg";
import type {
  E2EWorkTableFixture,
  E2EDeskFixture,
  E2EActivityFeedFixture,
} from "./fixtures";

import { randomUUID } from "node:crypto";
import path from "node:path";

import { insertProjectRecord } from "./project-record";
import { insertUnpinnedFlowRun } from "./flow-run-record";
import {
  e2eClaudeRunnerSnapshot,
  PLATFORM_DEFAULT_RUNNER_ID,
  seedDefaultRunSession,
} from "./run-session";
import { insertUser } from "./users";

import { resolveTestWorktreesRoot } from "@/test-support/worktree-test-root";

const RUNTIME_ROOT = path.join(
  resolveTestWorktreesRoot("e2e", process.env),
  "fixtures",
);

// T3.4 (`E2E-STG-09`): two projects whose tasks share the /work table, and one
// member who belongs to exactly ONE of them. A single-project fixture cannot
// tell a working scope from a broken one — the member must be able to see
// something AND be denied something in the same run.
const WORK_ALPHA_SLUG = "e2e-work-alpha";
const WORK_BETA_SLUG = "e2e-work-beta";
const WORK_MEMBER_EMAIL = "e2e-work-member@maister.local";
const WORK_MEMBER_PASSWORD = "WorkMember!2345";

export async function seedWorkTableFixture(
  pool: Pool,
  adminId: string,
): Promise<E2EWorkTableFixture> {
  const member = await insertUser(pool, {
    email: WORK_MEMBER_EMAIL,
    password: WORK_MEMBER_PASSWORD,
    name: "E2E Work Member",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  });

  async function seedProject(
    slug: string,
    name: string,
    taskKey: string,
    nextTaskNumber: number,
  ): Promise<{ projectId: string; flowId: string }> {
    const projectId = randomUUID();
    const flowId = randomUUID();

    await insertProjectRecord(pool, {
      id: projectId,
      slug,
      name,
      taskKey,
      nextTaskNumber,
    });
    await pool.query(
      `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
       VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
      [
        flowId,
        projectId,
        "github.com/maister/maister-flow-aif",
        `${RUNTIME_ROOT}/flows/aif-work@v0.0.1`,
        JSON.stringify({ schemaVersion: 1, name: "aif", nodes: [] }),
      ],
    );
    await pool.query(
      `INSERT INTO project_members (id, project_id, user_id, role)
       VALUES ($1, $2, $3, 'admin')`,
      [randomUUID(), projectId, adminId],
    );

    return { projectId, flowId };
  }

  async function seedTask(
    project: { projectId: string; flowId: string },
    title: string,
    status: "InFlight" | "Backlog",
    number: number,
  ): Promise<string> {
    const taskId = randomUUID();

    await pool.query(
      `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage, triage_status)
       VALUES ($1, $2, $7, $3, $4, $5, $6, 'Backlog', 'triaged')`,
      [
        taskId,
        project.projectId,
        title,
        "work table fixture",
        project.flowId,
        status,
        number,
      ],
    );

    return taskId;
  }
  async function seedExecutingRun(
    project: { projectId: string; flowId: string },
    taskId: string,
    number: number,
  ): Promise<void> {
    const runId = randomUUID();

    await insertUnpinnedFlowRun(pool, {
      id: runId,
      taskId,
      projectId: project.projectId,
      flowId: project.flowId,
      status: "Running",
      currentStepId: "plan",
      flowVersion: "v0.0.1",
    });
    // The left rail renders active workspaces on EVERY page and refuses a run
    // whose snapshot carries no capability agent, so a workspace-bearing run
    // must have its session even though /work never reads one.
    await seedDefaultRunSession(pool, {
      capabilityAgent: "claude",
      runId,
      runnerId: PLATFORM_DEFAULT_RUNNER_ID,
      runnerSnapshot: e2eClaudeRunnerSnapshot(PLATFORM_DEFAULT_RUNNER_ID),
    });
    await pool.query(
      `INSERT INTO workspaces (id, project_id, run_id, branch, worktree_path, parent_repo_path)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        randomUUID(),
        project.projectId,
        runId,
        `maister/work-${number}-${runId.slice(0, 8)}`,
        `${RUNTIME_ROOT}/wt-${runId}`,
        `${RUNTIME_ROOT}/${project.projectId}`,
      ],
    );
  }

  const alphaKey = "WKA";
  const betaKey = "WKB";
  const alpha = await seedProject(
    WORK_ALPHA_SLUG,
    "MAIster E2E Work Alpha",
    alphaKey,
    3,
  );
  const beta = await seedProject(
    WORK_BETA_SLUG,
    "MAIster E2E Work Beta",
    betaKey,
    2,
  );

  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'member')`,
    [randomUUID(), alpha.projectId, member.id],
  );

  const alphaReady = 1;
  const alphaExecuting = 2;
  const betaReady = 1;

  await seedTask(alpha, "Work alpha ready task", "Backlog", alphaReady);
  const taskId = await seedTask(
    alpha,
    "Work alpha executing task",
    "InFlight",
    alphaExecuting,
  );

  await seedExecutingRun(alpha, taskId, alphaExecuting);
  await seedTask(beta, "Work beta ready task", "Backlog", betaReady);

  return {
    alphaSlug: WORK_ALPHA_SLUG,
    alphaName: "MAIster E2E Work Alpha",
    betaSlug: WORK_BETA_SLUG,
    betaName: "MAIster E2E Work Beta",
    alphaKeyRef: `${alphaKey}-${alphaReady}`,
    alphaExecutingKeyRef: `${alphaKey}-${alphaExecuting}`,
    betaKeyRef: `${betaKey}-${betaReady}`,
    member,
  };
}

const DESK_NOBODY_EMAIL = "e2e-desk-nobody@maister.local";
const DESK_NOBODY_PASSWORD = "DeskNobody!2345";

/**
 * `E2E-EDGE-NAV-01` needs the Desk's empty state, and the shared e2e database
 * always has projects. A member with zero project memberships is the one reader
 * for whom `getVisibleProjectIds` returns nothing, so the Desk renders its
 * first-run frame — no seeded project required, and nothing for another spec to
 * collide with.
 */
export async function seedDeskFixture(pool: Pool): Promise<E2EDeskFixture> {
  const nobody = await insertUser(pool, {
    email: DESK_NOBODY_EMAIL,
    password: DESK_NOBODY_PASSWORD,
    name: "E2E Desk Nobody",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  });

  return { nobody };
}

const ACTIVITY_SLUG = "e2e-activity";
const ACTIVITY_NAME = "MAIster E2E Activity";
const ACTIVITY_MEMBER_EMAIL = "e2e-activity-member@maister.local";
const ACTIVITY_MEMBER_PASSWORD = "ActivityMember!2345";

/**
 * `E2E-ATN-10` needs a reader whose two counters are BOTH small and BOTH known,
 * which the shared admin can never be — it sees every seeded project. So this
 * fixture owns one project, one member, one flagged task (`decisions` = 1) and
 * four activity rows straddling a read cursor (`updates` = 2).
 */
export async function seedActivityFeedFixture(
  pool: Pool,
  adminId: string,
): Promise<E2EActivityFeedFixture> {
  const member = await insertUser(pool, {
    email: ACTIVITY_MEMBER_EMAIL,
    password: ACTIVITY_MEMBER_PASSWORD,
    name: "E2E Activity Member",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  });

  const projectId = randomUUID();
  const flowId = randomUUID();
  const taskKey = "ACT";

  await insertProjectRecord(pool, {
    id: projectId,
    slug: ACTIVITY_SLUG,
    name: ACTIVITY_NAME,
    taskKey,
    nextTaskNumber: 3,
  });
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      flowId,
      projectId,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-activity@v0.0.1`,
      JSON.stringify({ schemaVersion: 1, name: "aif", nodes: [] }),
    ],
  );
  for (const [userId, role] of [
    [adminId, "admin"],
    [member.id, "member"],
  ] as const) {
    await pool.query(
      `INSERT INTO project_members (id, project_id, user_id, role)
       VALUES ($1, $2, $3, $4)`,
      [randomUUID(), projectId, userId, role],
    );
  }

  async function seedTask(
    title: string,
    triageStatus: "triaged" | "flagged",
    number: number,
  ): Promise<{ id: string; keyRef: string }> {
    const id = randomUUID();
    const { rows } = await pool.query<{ number: number }>(
      `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage, triage_status, triage_flag_origin)
       VALUES ($1, $2, $6, $3, 'activity fixture', $4, 'Backlog', 'Backlog', $5,
         CASE WHEN $5 = 'flagged' THEN 'explicit' ELSE NULL END)
       RETURNING number`,
      [id, projectId, title, flowId, triageStatus, number],
    );

    return { id, keyRef: `${taskKey}-${rows[0].number}` };
  }

  const carrier = await seedTask("Activity carrier task", "triaged", 1);
  const flagged = await seedTask("Activity flagged task", "flagged", 2);

  // The cursor sits between the two pairs, so the feed has a divider with a
  // non-empty half on either side of it.
  const cursorAt = "now() - interval '6 hours'";
  const offsets = [
    { hours: 10, seen: true },
    { hours: 8, seen: true },
    { hours: 4, seen: false },
    { hours: 2, seen: false },
  ];

  for (const offset of offsets) {
    await pool.query(
      `INSERT INTO task_activity (id, task_id, project_id, actor_type, actor_id, event_kind, payload, created_at)
       VALUES ($1, $2, $3, 'user', $4, 'comment_added', '{}'::jsonb, now() - ($5 || ' hours')::interval)`,
      [randomUUID(), carrier.id, projectId, adminId, String(offset.hours)],
    );
  }

  await pool.query(
    `INSERT INTO user_activity_cursors (user_id, seen_through)
     VALUES ($1, ${cursorAt})
     ON CONFLICT (user_id) DO UPDATE SET seen_through = ${cursorAt}`,
    [member.id],
  );

  return {
    projectSlug: ACTIVITY_SLUG,
    projectName: ACTIVITY_NAME,
    member,
    unreadKeyRefs: [carrier.keyRef],
    seenKeyRefs: [carrier.keyRef],
    flaggedKeyRef: flagged.keyRef,
    decisions: 1,
    unread: 2,
  };
}
