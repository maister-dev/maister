import { randomUUID } from "node:crypto";

import { test as base, expect } from "@playwright/test";

import {
  withE2ETransaction,
  e2eClaudeRunnerSnapshot,
  seedDefaultRunSession,
} from "./_seed/db";
import { activeMemberForCase } from "./_seed/account";
import { loadBrowserBase, type E2EUserFixture } from "./_seed/fixtures";
import { PLATFORM_DEFAULT_RUNNER_ID } from "./_seed/run-session";
import { scenarioNamespace } from "./_seed/scenario-namespace";

const BRANCH = "maister/e2e-assignments";

const REVIEW_SCHEMA = {
  review: true,
  allowedDecisions: ["approve", "rework"],
  transitions: { approve: "done", rework: "implement" },
  reworkTargets: ["implement"],
  workspacePolicies: ["keep"],
};

const FLOW_MANIFEST = {
  schemaVersion: 1,
  name: "AIF Assignments (e2e)",
  compat: { engine_min: "1.3.0" },
  nodes: [
    {
      id: "review",
      type: "human",
      finish: {
        human: {
          role: "maintainer",
          decisions: ["approve", "rework"],
        },
      },
      transitions: { approve: "done", rework: "implement" },
    },
  ],
};

type SeededAssignmentFixture = {
  slug: string;
  assignmentId: string;
  runId: string;
};

async function seedAssignmentFixture(
  namespace: string,
  editTarget: E2EUserFixture,
): Promise<SeededAssignmentFixture> {
  const slug = `e2e-m13-assignments-${namespace}`;
  const admin = loadBrowserBase().users.admin;
  const ids = {
    project: randomUUID(),
    runner: PLATFORM_DEFAULT_RUNNER_ID,
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    hitl: randomUUID(),
    member: randomUUID(),
    role: randomUUID(),
    adminActor: randomUUID(),
    previousActor: randomUUID(),
    assignment: randomUUID(),
    createdEvent: randomUUID(),
    claimedEvent: randomUUID(),
  };
  const repoPath = `/tmp/maister-e2e/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-assignments`;

  await withE2ETransaction(async (pool) => {
    await pool.query(
      `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        ids.project,
        slug,
        "MAIster E2E Assignments",
        repoPath,
        `${repoPath}/maister.yaml`,
        `E${namespace.slice(0, 8).toUpperCase()}`,
      ],
    );
    await pool.query(
      `INSERT INTO project_flow_roles (id, project_id, role_ref, label)
       VALUES ($1, $2, 'maintainer', 'Maintainer')`,
      [ids.role, ids.project],
    );
    await pool.query(
      `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
       VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
      [
        ids.flow,
        ids.project,
        "github.com/maister/maister-flow-aif",
        `/tmp/maister-e2e/flows/aif-m13@v0.0.1`,
        JSON.stringify(FLOW_MANIFEST),
      ],
    );
    await pool.query(
      `WITH alloc AS (
         UPDATE projects SET next_task_number = next_task_number + 1
         WHERE id = $2 RETURNING next_task_number - 1 AS n
       )
       INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
       SELECT $1, $2, alloc.n, $3, $4, $5, 'InFlight', 'Backlog' FROM alloc`,
      [
        ids.task,
        ids.project,
        "E2E assignment queue",
        "review the work",
        ids.flow,
      ],
    );
    await pool.query(
      `INSERT INTO runs
         (id, task_id, project_id, flow_id,
          status, current_step_id, flow_version, started_at)
       VALUES ($1, $2, $3, $4, 'NeedsInput', 'review', 'v0.0.1', now())`,
      [ids.run, ids.task, ids.project, ids.flow],
    );
    await seedDefaultRunSession(pool, {
      runId: ids.run,
      runnerId: ids.runner,
      capabilityAgent: "claude",
      runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
    });
    await pool.query(
      `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [ids.workspace, ids.run, ids.project, BRANCH, worktreePath, repoPath],
    );
    await pool.query(
      `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
       VALUES ($1, $2, 'review', 'human', $3, $4)`,
      [
        ids.hitl,
        ids.run,
        JSON.stringify(REVIEW_SCHEMA),
        "Review the implementation assignment.",
      ],
    );
    await pool.query(
      `INSERT INTO project_members (id, project_id, user_id, role)
       VALUES ($1, $2, $3, 'owner')`,
      [ids.member, ids.project, admin.id],
    );
    await pool.query(
      `INSERT INTO actor_identities (id, project_id, kind, label, user_id)
       VALUES ($1, $2, 'user', $3, $4), ($5, $2, 'user', $6, $7)`,
      [
        ids.adminActor,
        ids.project,
        admin.name,
        admin.id,
        ids.previousActor,
        editTarget.name,
        editTarget.id,
      ],
    );
    await pool.query(
      `INSERT INTO assignments
         (id, project_id, run_id, task_id, step_id, hitl_request_id, action_kind, status, role_refs, title, assignee_actor_id, created_by_actor_id, branch, claimed_at)
       VALUES ($1, $2, $3, $4, 'review', $5, 'human_review', 'claimed', $6, $7, $8, $8, $9, now())`,
      [
        ids.assignment,
        ids.project,
        ids.run,
        ids.task,
        ids.hitl,
        JSON.stringify(["maintainer"]),
        "Review assignment",
        ids.previousActor,
        BRANCH,
      ],
    );
    await pool.query(
      `INSERT INTO assignment_events
         (id, assignment_id, project_id, run_id, event_kind, actor_id, from_status, to_status, payload)
       VALUES
         ($1, $2, $3, $4, 'created', $5, NULL, 'open', $6),
         ($7, $2, $3, $4, 'claimed', $5, 'open', 'claimed', $6)`,
      [
        ids.createdEvent,
        ids.assignment,
        ids.project,
        ids.run,
        ids.previousActor,
        JSON.stringify({ source: "e2e" }),
        ids.claimedEvent,
      ],
    );
  });

  return { slug, assignmentId: ids.assignment, runId: ids.run };
}

// The invocation database owns the assignment history and its actor references.
const test = base.extend<{ assignment: SeededAssignmentFixture }>({
  assignment: async ({}, provide, info) => {
    const actor = await activeMemberForCase(info);

    await provide(await seedAssignmentFixture(scenarioNamespace(info), actor));
  },
});

test("assignment queue actions: take over → release → claim stay consistent across inbox and run detail", async ({
  page,
  assignment: fx,
}) => {
  async function postAssignment(
    action: "take-over" | "release" | "claim",
    activate: () => Promise<void>,
  ): Promise<void> {
    const [request] = await Promise.all([
      page.waitForRequest(
        (r) =>
          r.url().endsWith(`/api/assignments/${fx.assignmentId}/${action}`) &&
          r.method() === "POST",
      ),
      activate(),
    ]);
    const response = await request.response();

    expect(response, request.failure()?.errorText ?? action).not.toBeNull();
    expect(response?.status(), action).toBe(200);
  }

  // The inbox does NOT name the claim owner — no surface on the board does for
  // an ASSIGNMENT claim. (`flight-card` renders "claimed by" only for an
  // ADR-030 manual takeover, where the RUN is HumanWorking; this fixture leaves
  // the run in review.) The owner name is a run-detail fact, asserted below.
  //
  // What the inbox does project is `actionForStatus`: open -> Claim, claimed by
  // me -> Release, claimed by someone else -> Take over. That single affordance
  // is a faithful, one-to-one read of the claim state, so drive the state
  // machine through it rather than through prose that the card never rendered.
  const inbox = page.getByRole("region", {
    name: "Human-in-the-loop inbox",
  });

  const takeOver = inbox.getByRole("button", {
    name: "Take over",
    exact: true,
  });
  const release = inbox.getByRole("button", { name: "Release", exact: true });
  const claim = inbox.getByRole("button", { name: "Claim", exact: true });

  // The page observes checkout state asynchronously. Hold just that read
  // until the assignment control can receive a real pointer press.
  const checkout = Promise.withResolvers<void>();

  await page.route(
    `**/api/projects/${fx.slug}/persist-config?view=workflow`,
    async (route) => {
      await checkout.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await page.goto(`/projects/${fx.slug}`);
    await expect(
      page.getByRole("heading", { name: "HITL inbox" }),
    ).toBeVisible();
    await expect(takeOver).toBeEnabled();
    await takeOver.hover();
    await postAssignment("take-over", async () => {
      await page.mouse.down();
      try {
        checkout.resolve();
        await expect(
          page.getByRole("main").getByTestId("config-persist-status"),
        ).toBeVisible();
      } finally {
        await page.mouse.up();
      }
    });
  } finally {
    checkout.resolve();
  }

  await expect(release).toBeVisible();
  await postAssignment("release", () => release.click());
  await expect(claim).toBeVisible();
  await postAssignment("claim", () => claim.click());
  await expect(release).toBeVisible();

  await page.goto(`/runs/${fx.runId}`);
  await expect(
    page.getByText("claimed by E2E Admin").filter({ visible: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Release" })).toBeVisible();
  await expect(
    page.getByRole("main").getByText("roles: maintainer"),
  ).toBeVisible();
});
