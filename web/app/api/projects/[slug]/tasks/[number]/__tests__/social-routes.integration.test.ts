// ADR-083 T4.1 — HTTP wiring for the social-board routes: auth-first, role
// gates (commentTask/manageTaskRelations = member; reads = viewer), 404
// existence-hide on slug/number, recipient-owned inbox reads. Domain
// semantics live in lib/social/__tests__/social-domain.integration.test.ts.

import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schemaModule from "@/lib/db/schema";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { AGENT_TASK_CONTRACT_SHA256, buildAgentTaskContract } from "@/lib/run-results/agent-task-schema";
import { readAcrossWriters } from "@/test-support/fault-barriers";
import { insertDirectPrimaryAgentRun } from "@/test-support/primary-task-launch";
import { createTask, getTaskDTO } from "@/lib/services/tasks";
import { applyTriageVerdict } from "@/lib/services/triage";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = schemaModule as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase<typeof schemaModule>;

const sessionRef: { value: unknown } = { value: null };

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => sessionRef.value),
  signIn: vi.fn(),
  signOut: vi.fn(),
  handlers: {},
}));

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

let commentsGET: typeof import("@/app/api/projects/[slug]/tasks/[number]/comments/route").GET;
let commentsPOST: typeof import("@/app/api/projects/[slug]/tasks/[number]/comments/route").POST;
let relationsPOST: typeof import("@/app/api/projects/[slug]/tasks/[number]/relations/route").POST;
let relationsDELETE: typeof import("@/app/api/projects/[slug]/tasks/[number]/relations/route").DELETE;
let subscriptionPOST: typeof import("@/app/api/projects/[slug]/tasks/[number]/subscription/route").POST;
let subscriptionDELETE: typeof import("@/app/api/projects/[slug]/tasks/[number]/subscription/route").DELETE;
let inboxReadPATCH: typeof import("@/app/api/inbox/[itemId]/read/route").PATCH;
let inboxReadAllPOST: typeof import("@/app/api/inbox/read-all/route").POST;
let tasksPOST: typeof import("@/app/api/projects/[slug]/tasks/route").POST;
let taskPATCH: typeof import("@/app/api/projects/[slug]/tasks/[number]/route").PATCH;
let taskPUT: typeof import("@/app/api/projects/[slug]/tasks/[number]/route").PUT;

const SLUG = "social-routes";

const fx: {
  projectId: string;
  flowId: string;
  ownerId: string;
  memberId: string;
  viewerId: string;
  taskNumber: number;
  taskId: string;
  otherTaskNumber: number;
} = {
  projectId: "",
  flowId: "",
  ownerId: "",
  memberId: "",
  viewerId: "",
  taskNumber: 0,
  taskId: "",
  otherTaskNumber: 0,
};

function actAs(userId: string | null): void {
  sessionRef.value = userId ? { user: { id: userId } } : null;
}

function jsonRequest(method: string, body?: unknown): NextRequest {
  return new NextRequest("http://localhost/api/test", {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { "content-type": "application/json", origin: "http://localhost" },
  });
}

function routeParams(slug: string, number: number | string) {
  return { params: Promise.resolve({ slug, number: String(number) }) };
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "social_routes_test",
  });

  pool = testDatabase.pool;
  db = testDatabase.db;

  fx.projectId = randomUUID();
  fx.flowId = randomUUID();
  fx.ownerId = randomUUID();
  fx.memberId = randomUUID();
  fx.viewerId = randomUUID();

  await db.insert(schema.users).values(
    [
      { id: fx.ownerId, role: "member", suffix: "owner" },
      { id: fx.memberId, role: "member", suffix: "member" },
      { id: fx.viewerId, role: "member", suffix: "viewer" },
    ].map((u) => ({
      id: u.id,
      email: `${u.suffix}-${u.id.slice(0, 8)}@example.test`,
      name: `Social ${u.suffix}`,
      role: u.role,
      accountStatus: "active",
    })),
  );
  await db.insert(schema.projects).values({
    id: fx.projectId,
    slug: SLUG,
    name: "Social Routes",
    repoPath: `/tmp/${SLUG}`,
    maisterYamlPath: `/tmp/${SLUG}/maister.yaml`,
    taskKey: "SRT",
  });
  await db.insert(schema.projectMembers).values([
    {
      id: randomUUID(),
      projectId: fx.projectId,
      userId: fx.ownerId,
      role: "owner",
    },
    {
      id: randomUUID(),
      projectId: fx.projectId,
      userId: fx.memberId,
      role: "member",
    },
    {
      id: randomUUID(),
      projectId: fx.projectId,
      userId: fx.viewerId,
      role: "viewer",
    },
  ]);
  await db.insert(schema.flows).values({
    id: fx.flowId,
    projectId: fx.projectId,
    flowRefId: "bugfix",
    source: "github.com/x/y",
    version: "v1.0.0",
    installedPath: "/tmp/flows/bugfix",
    manifest: {
      schemaVersion: 1,
      name: "Bugfix",
      nodes: [
        {
          id: "run",
          type: "cli",
          action: { command: "true" },
          transitions: { success: "done" },
        },
      ],
    },
    schemaVersion: 1,
  });

  const created = await createTask(
    { title: "main task", prompt: "p", flowId: fx.flowId },
    { projectId: fx.projectId, actorUserId: fx.ownerId },
    db,
  );

  fx.taskId = created.taskId;
  fx.taskNumber = created.number;

  const other = await createTask(
    { title: "other task", prompt: "p", flowId: fx.flowId },
    { projectId: fx.projectId, actorUserId: fx.ownerId },
    db,
  );

  fx.otherTaskNumber = other.number;

  const routes =
    await import("@/app/api/projects/[slug]/tasks/[number]/comments/route");
  const relations =
    await import("@/app/api/projects/[slug]/tasks/[number]/relations/route");
  const subscription =
    await import("@/app/api/projects/[slug]/tasks/[number]/subscription/route");

  commentsGET = routes.GET;
  commentsPOST = routes.POST;
  relationsPOST = relations.POST;
  relationsDELETE = relations.DELETE;
  subscriptionPOST = subscription.POST;
  subscriptionDELETE = subscription.DELETE;
  inboxReadPATCH = (await import("@/app/api/inbox/[itemId]/read/route")).PATCH;
  inboxReadAllPOST = (await import("@/app/api/inbox/read-all/route")).POST;
  tasksPOST = (await import("@/app/api/projects/[slug]/tasks/route")).POST;
  const taskRoutes =
    await import("@/app/api/projects/[slug]/tasks/[number]/route");

  taskPATCH = taskRoutes.PATCH;
  taskPUT = taskRoutes.PUT;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

describe("comments routes", () => {
  it("member POSTs a comment; mentions expand; actor label is resolved", async () => {
    actAs(fx.memberId);

    const res = await commentsPOST(
      jsonRequest("POST", { body: `see SRT-${fx.otherTaskNumber}` }),
      routeParams(SLUG, fx.taskNumber),
    );

    expect(res.status).toBe(201);

    const { comment } = (await res.json()) as { comment: any };

    expect(comment.body).toBe(
      `see [SRT-${fx.otherTaskNumber}](/projects/${SLUG}/tasks/${fx.otherTaskNumber})`,
    );
    expect(comment.actor).toMatchObject({
      type: "user",
      id: fx.memberId,
      label: "Social member",
    });
  });

  it("accepts a large Markdown table without stalling", async () => {
    actAs(fx.memberId);
    const markdown = [
      "| Column A | Column B |",
      "| --- | --- |",
      ...Array.from(
        { length: 120 },
        (_, index) => `| row ${index} | ${"content ".repeat(8)}|`,
      ),
    ].join("\n");

    expect(markdown.length).toBeGreaterThan(8_000);
    expect(markdown.length).toBeLessThan(10_000);

    const res = await commentsPOST(
      jsonRequest("POST", { body: markdown }),
      routeParams(SLUG, fx.taskNumber),
    );

    expect(res.status).toBe(201);
    expect(
      ((await res.json()) as { comment: { body: string } }).comment.body,
    ).toBe(markdown);
  });

  // ADR-151 — the session route reports the same mention contract as the ext
  // route, so a UI or script learns whether its summon was accepted.
  it("reports resolved agent mentions and omits the field when none resolved", async () => {
    actAs(fx.memberId);

    await pool.query(
      `insert into agents
         (id, package_name, version_label, origin, name, description, workspace,
          mode, triggers, risk_tier, source_path)
       values ('core:triager', 'core', 'v1.0.0', 'git', 'triager', 'd', 'none',
               'session', '["domain_event"]'::jsonb, 'read_only', '/tmp/a.md')
       on conflict (id) do nothing`,
    );
    await pool.query(
      `insert into agent_project_links (id, agent_id, project_id) values ($1, 'core:triager', $2)`,
      [randomUUID(), fx.projectId],
    );
    await pool.query(
      `insert into agent_schedules (id, agent_id, project_id, trigger_type)
       values ($1, 'core:triager', $2, 'mention')`,
      [randomUUID(), fx.projectId],
    );

    const res = await commentsPOST(
      jsonRequest("POST", { body: "@core:triager please dedupe" }),
      routeParams(SLUG, fx.taskNumber),
    );

    expect(res.status).toBe(201);

    const payload = (await res.json()) as {
      comment: { body: string };
      mentionedAgents?: Array<{ id: string; summonable: boolean }>;
    };

    expect(payload.comment.body).toBe(
      "[@core:triager](/agents/core:triager) please dedupe",
    );
    expect(payload.mentionedAgents).toEqual([
      { id: "core:triager", name: "triager", summonable: true },
    ]);

    const plain = await commentsPOST(
      jsonRequest("POST", { body: "no handles" }),
      routeParams(SLUG, fx.taskNumber),
    );

    expect("mentionedAgents" in ((await plain.json()) as object)).toBe(false);
  });

  it("viewer can GET but cannot POST (403 UNAUTHORIZED)", async () => {
    actAs(fx.viewerId);

    const list = await commentsGET(
      jsonRequest("GET"),
      routeParams(SLUG, fx.taskNumber),
    );

    expect(list.status).toBe(200);
    expect(
      ((await list.json()) as { comments: unknown[] }).comments.length,
    ).toBeGreaterThan(0);

    const post = await commentsPOST(
      jsonRequest("POST", { body: "nope" }),
      routeParams(SLUG, fx.taskNumber),
    );

    expect(post.status).toBe(403);
    expect(((await post.json()) as { code: string }).code).toBe("UNAUTHORIZED");
  });

  it("unauthenticated callers get 401 before any existence probe", async () => {
    actAs(null);

    const res = await commentsGET(
      jsonRequest("GET"),
      routeParams("does-not-exist", 1),
    );

    expect(res.status).toBe(401);
  });

  it("unknown slug or number answers 404; malformed number too", async () => {
    actAs(fx.memberId);

    for (const [slug, number] of [
      ["ghost-project", fx.taskNumber],
      [SLUG, 999_999],
      [SLUG, "12abc"],
    ] as const) {
      const res = await commentsGET(
        jsonRequest("GET"),
        routeParams(slug, number),
      );

      expect(res.status).toBe(404);
    }
  });

  it("rejects an empty body with CONFIG (400, runs-family mapping)", async () => {
    actAs(fx.memberId);

    const res = await commentsPOST(
      jsonRequest("POST", { body: "" }),
      routeParams(SLUG, fx.taskNumber),
    );

    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("CONFIG");
  });
});

describe("relations routes", () => {
  it("member adds and removes a relation; viewer is refused", async () => {
    actAs(fx.memberId);

    const add = await relationsPOST(
      jsonRequest("POST", { kind: "blocks", toNumber: fx.otherTaskNumber }),
      routeParams(SLUG, fx.taskNumber),
    );

    expect(add.status).toBe(200);
    expect(((await add.json()) as { ok: boolean }).ok).toBe(true);

    actAs(fx.viewerId);

    const refused = await relationsPOST(
      jsonRequest("POST", { kind: "blocks", toNumber: fx.otherTaskNumber }),
      routeParams(SLUG, fx.taskNumber),
    );

    expect(refused.status).toBe(403);

    actAs(fx.memberId);

    const remove = await relationsDELETE(
      jsonRequest("DELETE", { kind: "blocks", toNumber: fx.otherTaskNumber }),
      routeParams(SLUG, fx.taskNumber),
    );

    expect(remove.status).toBe(200);
  });

  it("missing counterpart → 404; self-relation → 400 CONFIG; bad kind → 400", async () => {
    actAs(fx.memberId);

    const missing = await relationsPOST(
      jsonRequest("POST", { kind: "blocks", toNumber: 424_242 }),
      routeParams(SLUG, fx.taskNumber),
    );

    expect(missing.status).toBe(404);

    const self = await relationsPOST(
      jsonRequest("POST", { kind: "blocks", toNumber: fx.taskNumber }),
      routeParams(SLUG, fx.taskNumber),
    );

    expect(self.status).toBe(400);
    expect(((await self.json()) as { code: string }).code).toBe("CONFIG");

    const badKind = await relationsPOST(
      jsonRequest("POST", { kind: "relates_to", toNumber: fx.otherTaskNumber }),
      routeParams(SLUG, fx.taskNumber),
    );

    expect(badKind.status).toBe(400);
  });
});

describe("subscription routes", () => {
  it("follow + unfollow are recipient-owned and idempotent", async () => {
    actAs(fx.viewerId);

    for (let i = 0; i < 2; i += 1) {
      const res = await subscriptionPOST(
        jsonRequest("POST"),
        routeParams(SLUG, fx.taskNumber),
      );

      expect(res.status).toBe(200);
    }

    const subs = await pool.query(
      `select reason from task_subscribers where task_id = $1 and subscriber_id = $2`,
      [fx.taskId, fx.viewerId],
    );

    expect(subs.rows).toEqual([{ reason: "manual" }]);

    for (let i = 0; i < 2; i += 1) {
      const res = await subscriptionDELETE(
        jsonRequest("DELETE"),
        routeParams(SLUG, fx.taskNumber),
      );

      expect(res.status).toBe(200);
    }

    const after = await pool.query(
      `select count(*)::int as c from task_subscribers where task_id = $1 and subscriber_id = $2`,
      [fx.taskId, fx.viewerId],
    );

    expect(after.rows[0].c).toBe(0);
  });
});

describe("inbox routes", () => {
  async function seedInboxItem(recipientId: string): Promise<string> {
    const id = randomUUID();

    await pool.query(
      `insert into inbox_items (id, recipient_type, recipient_id, project_id, task_id, event_kind, source_ref)
       values ($1, 'user', $2, $3, $4, 'comment_added', '{}')`,
      [id, recipientId, fx.projectId, fx.taskId],
    );

    return id;
  }

  it("marks own items read; foreign items answer 404 (existence-hide)", async () => {
    const mine = await seedInboxItem(fx.memberId);
    const foreign = await seedInboxItem(fx.ownerId);

    actAs(fx.memberId);

    const ok = await inboxReadPATCH(jsonRequest("PATCH"), {
      params: Promise.resolve({ itemId: mine }),
    });

    expect(ok.status).toBe(200);

    const denied = await inboxReadPATCH(jsonRequest("PATCH"), {
      params: Promise.resolve({ itemId: foreign }),
    });

    expect(denied.status).toBe(404);

    const ghost = await inboxReadPATCH(jsonRequest("PATCH"), {
      params: Promise.resolve({ itemId: randomUUID() }),
    });

    expect(ghost.status).toBe(404);
  });

  it("read-all marks only the caller's unread items and reports the count", async () => {
    const a = await seedInboxItem(fx.viewerId);
    const b = await seedInboxItem(fx.viewerId);
    const foreign = await seedInboxItem(fx.ownerId);

    actAs(fx.viewerId);

    const res = await inboxReadAllPOST();

    expect(res.status).toBe(200);

    const body = (await res.json()) as { ok: boolean; updated: number };

    expect(body.ok).toBe(true);
    expect(body.updated).toBe(2);

    const rows = await pool.query(
      `select id, read_at from inbox_items where id = any($1::text[]) order by id`,
      [[a, b, foreign].sort()],
    );
    const byId = new Map(rows.rows.map((r) => [r.id, r.read_at]));

    expect(byId.get(a)).not.toBeNull();
    expect(byId.get(b)).not.toBeNull();
    expect(byId.get(foreign)).toBeNull();
  });
});

describe("execution target selection and atomic updates (T04)", () => {
  it("refuses inactive accounts before parsing any session task mutation", async () => {
    const { POST: complete } = await import("@/app/api/projects/[slug]/tasks/[number]/complete/route");
    const { POST: send } = await import("@/app/api/projects/[slug]/tasks/[number]/send-to-triage/route");
    const params = routeParams(SLUG, fx.taskNumber);

    actAs(fx.memberId);
    await pool.query("UPDATE users SET account_status='pending' WHERE id=$1", [fx.memberId]);
    try {
      const results = [
        await tasksPOST(jsonRequest("POST"), { params: Promise.resolve({ slug: SLUG }) }),
        await taskPATCH(jsonRequest("PATCH"), params),
        await complete(jsonRequest("POST"), params),
        await send(jsonRequest("POST"), params),
      ];

      for (const result of results) {
        expect(result.status).toBe(403);
        expect(await result.json()).toMatchObject({ code: "ACCOUNT_INACTIVE" });
      }
    } finally {
      await pool.query("UPDATE users SET account_status='active' WHERE id=$1", [fx.memberId]);
    }
  });

  it.each(["POST", "PATCH", "PUT"] as const)(
    "revalidates the %s authority at the write after an overlapping revocation",
    async (method) => {
      actAs(fx.memberId);
      const { rows: [membership] } = await pool.query(
        "SELECT id FROM project_members WHERE project_id=$1 AND user_id=$2", [fx.projectId, fx.memberId],
      );
      const snapshot = async () => (await pool.query(
        `SELECT t.revision,t.target_revision,t.flow_id,t.assigned_agent_link_id,t.launch_armed_at,
          p.next_task_number,(SELECT COUNT(*) FROM task_activity WHERE task_id=t.id) AS activity
         FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=$1`, [fx.taskId],
      )).rows[0];
      const before = await snapshot();
      const revoke = {
        POST: sql`UPDATE users SET account_status='pending' WHERE id=${fx.memberId}`,
        PATCH: sql`DELETE FROM project_members WHERE id=${membership.id}`,
        PUT: sql`UPDATE project_members SET role='viewer' WHERE id=${membership.id}`,
      };
      const executionTarget = { kind: "unassigned" };
      const fields = { title: "Revoked edit", prompt: "Not authorized", executionTarget };
      const params = routeParams(SLUG, fx.taskNumber);

      try {
        const response = await readAcrossWriters(db, "task-grant-" + method, [revoke[method]], () => {
          if (method === "POST") return tasksPOST(jsonRequest(method, fields), { params: Promise.resolve({ slug: SLUG }) });
          if (method === "PATCH") return taskPATCH(jsonRequest(method, fields), params);
          return taskPUT(jsonRequest(method, {
            ...fields, runnerId: null, baseBranch: null, targetBranch: null, promotionMode: null, executionPolicy: null,
          }), params);
        });

        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: "UNAUTHORIZED" });
        expect(await snapshot()).toEqual(before);
      } finally {
        await pool.query("UPDATE users SET account_status='active' WHERE id=$1", [fx.memberId]);
        await pool.query(
          `INSERT INTO project_members (id,project_id,user_id,role) VALUES ($1,$2,$3,'member')
           ON CONFLICT (id) DO UPDATE SET role='member'`, [membership.id, fx.projectId, fx.memberId],
        );
      }
    },
  );

  it("IT-DTA-03 makes explicit task execution target create, patch, clear, and protected reassignment atomic with activity and legacy write guards", async () => {
    const pkgDir = path.join(os.tmpdir(), `maister-dta03-${randomUUID()}`);

    await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
    await writeFile(
      path.join(pkgDir, "maister-agents", "dev.md"),
      `---
name: Dev
description: Direct task developer
workspace: worktree
mode: session
triggers:
  - manual
risk_tier: standard
---
Solve the task.
`,
      "utf8",
    );

    const runnerId = `runner-${randomUUID().slice(0, 8)}`;
    const pkgInstallId = randomUUID();
    const agentId = "dta03-pkg:dev";
    const eligibleLinkId = randomUUID();
    const offAgentId = "dta03-pkg:dev-off";
    const offLinkId = randomUUID();

    await writeFile(
      path.join(pkgDir, "maister-agents", "dev-off.md"),
      `---
name: Dev Off
description: Opted out developer
workspace: worktree
mode: session
triggers:
  - manual
risk_tier: standard
---
Solve the task.
`,
      "utf8",
    );

    try {
      await pool.query(
        `UPDATE flows
            SET enablement_state = 'Enabled',
                trust_status = 'trusted'
          WHERE id = $1`,
        [fx.flowId],
      );
      await db
        .insert(schema.platformAcpRunners)
        .values(testPlatformRunnerRow(runnerId, "codex"));
      await pool.query(
        `INSERT INTO platform_runtime_settings (id, default_runner_id)
         VALUES ('singleton', $1)
         ON CONFLICT (id) DO UPDATE SET default_runner_id = EXCLUDED.default_runner_id`,
        [runnerId],
      );
      await pool.query(
        `INSERT INTO package_installs (
           id, source_url, name, version_label, resolved_revision,
           manifest, manifest_digest, installed_path, package_status, trust_status
         ) VALUES ($1, 'github.com/acme/dta03-pkg', 'dta03-pkg', '1.0.0', 'rev-1', '{}'::jsonb, 'd', $2, 'Installed', 'trusted')`,
        [pkgInstallId, pkgDir],
      );
      await pool.query(
        `INSERT INTO project_package_attachments (id, project_id, package_install_id, package_name)
         VALUES ($1, $2, $3, 'dta03-pkg')`,
        [randomUUID(), fx.projectId, pkgInstallId],
      );
      await pool.query(
        `INSERT INTO agents (id, package_name, version_label, origin, name, description, kind, mode, workspace, risk_tier, triggers, source_path)
         VALUES
           ($1, 'dta03-pkg', '1.0.0', 'git', 'Dev', 'Direct task developer', 'code_delivery', 'session', 'worktree', 'standard', '["manual"]'::jsonb, $3),
           ($2, 'dta03-pkg', '1.0.0', 'git', 'Dev Off', 'Opted out developer', 'code_delivery', 'session', 'worktree', 'standard', '["manual"]'::jsonb, $4)`,
        [
          agentId,
          offAgentId,
          path.join(pkgDir, "maister-agents", "dev.md"),
          path.join(pkgDir, "maister-agents", "dev-off.md"),
        ],
      );
      await pool.query(
        `INSERT INTO agent_project_links (id, project_id, agent_id, enabled, task_participation)
         VALUES
           ($1, $3, $4, true, 'manual'),
           ($2, $3, $5, true, 'off')`,
        [eligibleLinkId, offLinkId, fx.projectId, agentId, offAgentId],
      );

      actAs(fx.memberId);

      // 1. Create rejects mixed aliases and ineligible (participation=off) attachments.
      const mixedRes = await tasksPOST(
        jsonRequest("POST", {
          title: "Mixed",
          prompt: "Mixed body",
          flowId: fx.flowId,
          executionTarget: { kind: "agent", attachmentId: eligibleLinkId },
        }),
        { params: Promise.resolve({ slug: SLUG }) },
      );

      expect(mixedRes.status).toBe(422);

      const ineligibleRes = await tasksPOST(
        jsonRequest("POST", {
          title: "Ineligible",
          prompt: "Off body",
          executionTarget: { kind: "agent", attachmentId: offLinkId },
        }),
        { params: Promise.resolve({ slug: SLUG }) },
      );

      expect(ineligibleRes.status).toBe(422);
      expect(await ineligibleRes.json()).toMatchObject({
        code: "PRECONDITION",
        details: { reason: "target_ineligible" },
      });

      // 2. Create with eligible agent persists target, target_revision=1, target_source='explicit', and activity.
      const createdRes = await tasksPOST(
        jsonRequest("POST", {
          title: "Direct agent task",
          prompt: "Implement feature",
          executionTarget: { kind: "agent", attachmentId: eligibleLinkId },
        }),
        { params: Promise.resolve({ slug: SLUG }) },
      );

      expect(createdRes.status).toBe(201);
      const created = (await createdRes.json()) as {
        taskId: string;
        number: number;
      };
      const dto1 = await getTaskDTO(created.taskId, fx.projectId, db);

      expect(dto1).toMatchObject({
        executionTarget: { kind: "agent", attachmentId: eligibleLinkId },
        flowId: null,
        targetRevision: 1,
        targetSource: "explicit",
        latestPrimaryRunId: null,
      });

      const createActivities = await pool.query(
        `SELECT event_kind, actor_type, actor_id, payload
           FROM task_activity
          WHERE task_id = $1 AND event_kind = 'execution_target_changed'`,
        [created.taskId],
      );

      expect(createActivities.rows).toHaveLength(1);
      expect(createActivities.rows[0]).toMatchObject({
        actor_type: "user",
        actor_id: fx.memberId,
        payload: {
          nextTarget: { kind: "agent", attachmentId: eligibleLinkId },
          nextTargetRevision: 1,
        },
      });

      const change = {
        executionTarget: { kind: "unassigned" },
        expectedTargetRevision: 1,
      };
      const params = routeParams(SLUG, created.number);

      for (const [id, status] of [[null, 401], [fx.viewerId, 403]] as const) {
        actAs(id);
        expect((await taskPATCH(jsonRequest("PATCH", change), params)).status).toBe(status);
      }
      actAs(fx.memberId);
      const crossOrigin = jsonRequest("PATCH", change);

      crossOrigin.headers.set("origin", "https://other.example");
      const refused = await taskPATCH(crossOrigin, params);

      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ details: { reason: "launch_interactive_origin_required" } });
      const stale = await taskPATCH(jsonRequest("PATCH", { ...change, expectedRevision: 99 }), params);

      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ code: "CONFLICT" });

      const oversized = await taskPATCH(jsonRequest("PATCH", { prompt: "x".repeat(1_048_576) }), params);

      expect(oversized.status).toBe(413);
      expect(await oversized.json()).toMatchObject({ details: { reason: "json_body_too_large" } });

      // 3. Reject Flow runnerId on agent target and stale expectedTargetRevision.
      const runnerOnAgentRes = await taskPATCH(
        jsonRequest("PATCH", {
          runnerId,
        }),
        routeParams(SLUG, created.number),
      );

      expect(runnerOnAgentRes.status).toBe(422);
      expect(await runnerOnAgentRes.json()).toMatchObject({
        code: "CONFIG",
        details: { reason: "execution_target_runner_forbidden" },
      });

      const staleTargetRevRes = await taskPATCH(
        jsonRequest("PATCH", {
          executionTarget: { kind: "unassigned" },
          expectedTargetRevision: 99,
        }),
        routeParams(SLUG, created.number),
      );

      expect(staleTargetRevRes.status).toBe(409);
      expect(await staleTargetRevRes.json()).toMatchObject({
        code: "CONFLICT",
        details: { reason: "assignment_changed" },
      });

      // 4. Legacy PUT sending flowId: null without executionTarget preserves assigned agent!
      const legacyPutRes = await taskPUT(
        jsonRequest("PUT", {
          title: "Direct agent task updated",
          prompt: "Implement feature v2",
          flowId: null,
          runnerId: null,
          baseBranch: "main",
          targetBranch: "main",
          promotionMode: "pull_request",
          executionPolicy: null,
        }),
        routeParams(SLUG, created.number),
      );

      expect(legacyPutRes.status).toBe(200);
      const afterLegacyPut = await getTaskDTO(created.taskId, fx.projectId, db);

      expect(afterLegacyPut).toMatchObject({
        title: "Direct agent task updated",
        baseBranch: "main",
        targetBranch: "main",
        promotionMode: "pull_request",
        executionTarget: { kind: "agent", attachmentId: eligibleLinkId },
        targetRevision: 1,
      });

      // 5. Guard legacy Flow writes (triage verdict) against overwriting an assigned agent.
      await expect(
        applyTriageVerdict(db, {
          taskId: created.taskId,
          projectId: fx.projectId,
          verdict: { flowId: fx.flowId },
          actor: { type: "agent", id: "core:triager" },
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "assignment_changed" },
      });

      // 6. Preserve manual hold & branches when switching target; invalidate old launch arm and hold pending_source request.
      await pool.query(
        `UPDATE tasks
            SET triage_status = 'flagged',
                triage_flag_origin = 'explicit',
                launch_mode = 'auto',
                launch_armed_at = now()
          WHERE id = $1`,
        [created.taskId],
      );
      const pendingReqId = randomUUID();

      const reqClient = await pool.connect();

      try {
        await reqClient.query("BEGIN");
        await reqClient.query("SET LOCAL maister.stage_d_placement_writer = 'v1'");
        await reqClient.query(
          `INSERT INTO task_launch_requests (
             id, project_id, task_id, principal_kind, principal_id, operation,
             request_key, payload_digest, state, reservation_lane, state_version,
             policy_version, policy_kind, requested_at, source_deadline, request_witness
           ) VALUES (
             $1, $2, $3, 'session_user', $4, 'launch',
             $5, $6, 'pending_source', 'ordinary', 1,
             2, 'anyEligible', clock_timestamp(), clock_timestamp() + interval '5 minutes', '{}'::jsonb
           )`,
          [
            pendingReqId,
            fx.projectId,
            created.taskId,
            fx.memberId,
            randomUUID(),
            "1".repeat(64),
          ],
        );
        await reqClient.query("COMMIT");
      } finally {
        reqClient.release();
      }

      const switchToFlowRes = await taskPATCH(
        jsonRequest("PATCH", {
          executionTarget: { kind: "flow", flowId: fx.flowId },
          expectedTargetRevision: 1,
        }),
        routeParams(SLUG, created.number),
      );

      expect(switchToFlowRes.status).toBe(200);
      const afterSwitch = await getTaskDTO(created.taskId, fx.projectId, db);

      expect(afterSwitch).toMatchObject({
        executionTarget: { kind: "flow", flowId: fx.flowId },
        flowId: fx.flowId,
        targetRevision: 2,
        targetSource: "explicit",
        baseBranch: "main",
        targetBranch: "main",
        triageStatus: "flagged",
        triageFlagOrigin: "explicit",
      });

      const pendingAfterEdit = await pool.query<{
        state: string;
        terminal_witness: Record<string, unknown> | null;
      }>(
        "SELECT state, terminal_witness FROM task_launch_requests WHERE id = $1",
        [pendingReqId],
      );

      expect(pendingAfterEdit.rows[0]).toMatchObject({
        state: "held",
        terminal_witness: { reason: "launch_settings_changed" },
      });

      // Cancel the held request so subsequent reassignment checks active Run ownership cleanly.
      const cancelClient = await pool.connect();

      try {
        await cancelClient.query("BEGIN");
        await cancelClient.query(
          "SET LOCAL maister.stage_d_placement_writer = 'v1'",
        );
        await cancelClient.query(
          `UPDATE task_launch_requests
              SET state = 'cancelled', state_version = state_version + 1
            WHERE id = $1`,
          [pendingReqId],
        );
        await cancelClient.query("COMMIT");
      } finally {
        cancelClient.release();
      }

      // 7. Switching from Flow (with runnerId) back to agent clears incompatible runnerId, keeps branches.
      await taskPATCH(
        jsonRequest("PATCH", { runnerId }),
        routeParams(SLUG, created.number),
      );
      const switchBackToAgentRes = await taskPATCH(
        jsonRequest("PATCH", {
          executionTarget: { kind: "agent", attachmentId: eligibleLinkId },
          expectedTargetRevision: 2,
        }),
        routeParams(SLUG, created.number),
      );

      expect(switchBackToAgentRes.status).toBe(200);
      const backToAgent = await getTaskDTO(created.taskId, fx.projectId, db);

      expect(backToAgent).toMatchObject({
        executionTarget: { kind: "agent", attachmentId: eligibleLinkId },
        flowId: null,
        runnerId: null,
        baseBranch: "main",
        targetRevision: 3,
      });

      // 8. Active primary owner (Review/Running) refuses reassignment; Failed primary while InFlight (displayed Backlog) allows reassignment!
      const flowRunId = randomUUID();

      await pool.query(`UPDATE tasks SET status = 'InFlight' WHERE id = $1`, [
        created.taskId,
      ]);
      await pool.query(
        `INSERT INTO runs (
           id, project_id, task_id, run_kind, flow_id, flow_version, status
         ) VALUES ($1, $2, $3, 'flow', $4, '1.0.0', 'Review')`,
        [flowRunId, fx.projectId, created.taskId, fx.flowId],
      );

      const blockedByOwnerRes = await taskPATCH(
        jsonRequest("PATCH", {
          executionTarget: { kind: "unassigned" },
          expectedTargetRevision: 3,
        }),
        routeParams(SLUG, created.number),
      );

      expect(blockedByOwnerRes.status).toBe(409);
      expect(await blockedByOwnerRes.json()).toMatchObject({
        code: "CONFLICT",
        details: { reason: "primary_owner_active" },
      });

      // Transition latest primary Run to Failed while tasks.status stays InFlight (displayed Backlog).
      await pool.query(
        "UPDATE runs SET status = 'Failed', ended_at = clock_timestamp() WHERE id = $1",
        [flowRunId],
      );

      const clearAfterFailureRes = await taskPATCH(
        jsonRequest("PATCH", {
          executionTarget: { kind: "unassigned" },
          expectedTargetRevision: 3,
        }),
        routeParams(SLUG, created.number),
      );

      expect(clearAfterFailureRes.status).toBe(200);
      const cleared = await getTaskDTO(created.taskId, fx.projectId, db);

      expect(cleared).toMatchObject({
        executionTarget: { kind: "unassigned" },
        flowId: null,
        targetRevision: 4,
        targetSource: "explicit",
      });

      const owned = await createTask(
        { title: "Bound agent", prompt: "Protected", executionTarget: { kind: "agent", attachmentId: eligibleLinkId } },
        { projectId: fx.projectId, actorUserId: fx.memberId }, db,
      );

      await pool.query("UPDATE tasks SET status='InFlight' WHERE id=$1", [owned.taskId]);
      await insertDirectPrimaryAgentRun(pool, {
        status: "Running", projectId: fx.projectId, slug: SLUG, taskId: owned.taskId,
        taskNumber: owned.number, targetRevision: 1, linkId: eligibleLinkId, agentId, runnerId,
        userId: fx.memberId, workspace: "worktree", contract: buildAgentTaskContract(),
        contractSha256: AGENT_TASK_CONTRACT_SHA256,
        deliveryPolicySnapshot: {
          strategy: "merge", push: "never", trigger: "manual", targetBranch: "main",
          deliveryObligation: "code_delivery",
        },
      });
      const activeAgent = await taskPATCH(jsonRequest("PATCH", change), routeParams(SLUG, owned.number));

      expect(activeAgent.status).toBe(409);
      expect(await activeAgent.json()).toMatchObject({ details: { reason: "primary_owner_active" } });
      expect(await getTaskDTO(owned.taskId, fx.projectId, db)).toMatchObject({
        targetRevision: 1, executionTarget: { kind: "agent", attachmentId: eligibleLinkId },
      });

      // Explicit clear stays protected from automatic triage Flow overwrite.
      await expect(
        applyTriageVerdict(db, {
          taskId: created.taskId,
          projectId: fx.projectId,
          verdict: { flowId: fx.flowId },
          actor: { type: "agent", id: "core:triager" },
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "assignment_changed" },
      });
    } finally {
      await rm(pkgDir, { recursive: true, force: true });
    }
  });
});

describe("POST complete and send-to-triage — project auth before task lookup and static validation errors", () => {
  it("returns 403 for both existing and missing task numbers for non-members and viewers, and returns static 422 copy", async () => {
    const { POST: completePOST } = await import(
      "@/app/api/projects/[slug]/tasks/[number]/complete/route"
    );
    const { POST: triagePOST } = await import(
      "@/app/api/projects/[slug]/tasks/[number]/send-to-triage/route"
    );
    const outsiderId = randomUUID();

    await db.insert(schema.users).values({
      id: outsiderId,
      email: `outsider-${outsiderId.slice(0, 8)}@example.test`,
      name: "Outsider",
      role: "member",
      accountStatus: "active",
    });

    for (const actorId of [outsiderId, fx.viewerId]) {
      actAs(actorId);
      for (const taskNum of [fx.taskNumber, 999999]) {
        const completeRes = await completePOST(
          jsonRequest("POST", {}),
          routeParams(SLUG, taskNum),
        );
        const triageRes = await triagePOST(
          jsonRequest("POST", {}),
          routeParams(SLUG, taskNum),
        );

        expect(completeRes.status).toBe(403);
        expect(triageRes.status).toBe(403);
      }
    }

    actAs(fx.memberId);
    const invalidComplete = await completePOST(
      jsonRequest("POST", { unexpectedField: true }),
      routeParams(SLUG, fx.taskNumber),
    );
    const invalidBody = (await invalidComplete.json()) as {
      code?: string;
      message?: string;
    };

    expect(invalidComplete.status).toBe(422);
    expect(invalidBody).toEqual({
      code: "CONFIG",
      message: "Invalid task completion request",
    });
  });
});
