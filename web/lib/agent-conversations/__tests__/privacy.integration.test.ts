import type { TokenActor } from "@/lib/tokens/verify";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { ConversationFixture } from "@/test-support/project-agent-conversation";

import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

import { POST as retry } from "@/app/api/runs/[runId]/retry/route";
import { GET as retryOptions } from "@/app/api/runs/[runId]/retry-options/route";
import { GET as listAttempts } from "@/app/api/v1/ext/projects/[slug]/agents/[agentId]/attempts/route";
import {
  getAgentActivityDetail,
  listDetachedProjectAgents,
  requireAgentWorkAccess,
  resolveAgentActivityAccess,
  resolveTokenAgentActivityAccess,
} from "@/lib/agents/activity-access";
import {
  getActiveAgentExecutions,
  getAgentActivitySummaries,
  getAgentRunHistory,
} from "@/lib/agents/activity-queries";
import { readBindingImpact } from "@/lib/agents/binding-review";
import { detachAgent } from "@/lib/agents/project-links";
import { getAgentRetryBatchOptions } from "@/lib/agents/retry-batch";
import { issueAgentRunToken } from "@/lib/agents/tokens";
import { authorizedWorkRunIds } from "@/lib/agents/work-history-sources";
import { domainEvents, runCostRollups } from "@/lib/db/schema";
import {
  getPortfolioObservatory,
  getProjectObservatory,
} from "@/lib/queries/observatory";
import { tryStartRun } from "@/lib/scheduler/admission";
import { issueToken } from "@/lib/tokens/issue";
import { verifyToken } from "@/lib/tokens/verify";
import { insertActivePrincipal } from "@/test-support/active-principal";
import { addProjectMember } from "@/test-support/librarian-seed";
import {
  commitConversationWrite,
  conversationFixture,
  writePair,
} from "@/test-support/project-agent-conversation";
import { withSelectedHostCase } from "@/test-support/selected-host-case";
import { awaitTokenAuditWrites } from "@/test-support/token-audit-quiescence";

let database: StartedPostgresTestDb;
let actorId: string;

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => database.db,
}));
vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: actorId } }),
}));

async function retryProbes(runId: string, runnerId: string) {
  const base = "http://localhost/api/runs/" + runId;
  const params = { params: Promise.resolve({ runId }) };
  const preview = await retryOptions(
    new NextRequest(base + "/retry-options"),
    params,
  );
  const submit = await retry(
    new NextRequest(base + "/retry", {
      method: "POST",
      headers: {
        origin: "http://localhost",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        runnerId,
        requestKey: randomUUID(),
        previewFingerprint: "a".repeat(64),
      }),
    }),
    params,
  );

  expect([preview.status, submit.status]).toEqual([404, 404]);

  return [await preview.json(), await submit.json()];
}

async function sharedActivity(
  { projectId, agentId, userId }: ConversationFixture,
  actors: readonly string[],
  pat: TokenActor,
) {
  const { db } = database;
  const sessions = [];
  const filter = { projectId, agentId, limit: 1 };

  for (const id of actors) {
    actorId = id;
    const access = await resolveAgentActivityAccess(
      projectId,
      encodeURIComponent(agentId),
    );
    const { items, nextCursor } = await getAgentRunHistory(
      db,
      filter,
      access.permittedRunIds,
    );

    sessions.push({
      detail: await getAgentActivityDetail(access),
      items,
      nextCursor,
    });
  }

  const token = await resolveTokenAgentActivityAccess(
    db,
    projectId,
    agentId,
    pat,
  );
  const { items, nextCursor } = await getAgentRunHistory(db, filter);
  const summaries = await getAgentActivitySummaries(db, projectId, [agentId]);

  return {
    sessions,
    token: {
      displayName: token.displayName,
      items,
      nextCursor,
      summary: summaries.get(agentId),
    },
    active: await getActiveAgentExecutions(db, [projectId]),
    impact: await readBindingImpact(db, { projectId, agentId }),
    retries: await getAgentRetryBatchOptions(db, {
      projectId,
      agentId,
      userId,
    }),
  };
}

async function sharedObservatory(
  { projectId, userId }: ConversationFixture,
  adminId: string,
  now: Date,
) {
  const { db } = database;

  return {
    portfolio: await getPortfolioObservatory(adminId, "admin", { now }, db),
    project: await getProjectObservatory(
      projectId,
      {
        now,
        runKind: "agent",
        viewer: { userId: adminId, globalRole: "admin" },
      },
      db,
    ),
    owner: await getProjectObservatory(
      projectId,
      { now, viewer: { userId, globalRole: "member" } },
      db,
    ),
    withoutViewer: await getProjectObservatory(projectId, { now }, db),
  };
}

it("IT-EDGE-PAC-01 keeps private activity invisible to owners, peers, global admins and PATs, even after detach", async () => {
  await withSelectedHostCase("private_agent_activity", async (scope) => {
    vi.stubEnv("AUTH_SECRET", randomUUID());
    vi.stubEnv("AUTH_URL", "http://localhost");
    database = scope.database;
    const { db, pool } = database;
    const fixture = await conversationFixture(database, scope.root);
    const { projectId, agentId, linkId, userId, runId } = fixture;
    const member = await insertActivePrincipal(db, { role: "member" });
    const admin = await insertActivePrincipal(db, { role: "admin" });

    await addProjectMember(db, {
      projectId,
      userId: member.id,
      role: "member",
    });
    const actors = [userId, member.id, admin.id];
    const { secret } = await issueToken(
      {
        name: "member",
        tokenKind: "user",
        projectId: null,
        ownerUserId: member.id,
        scopes: ["agents:read", "runs:read"],
      },
      db,
    );
    const pat = await verifyToken(secret, db);

    scope.resources.defer(awaitTokenAuditWrites);
    const publicId = randomUUID();

    const insertPublic = async (id: string) =>
      pool.query(
        `INSERT INTO runs
        (id,project_id,created_by_user_id,run_kind,agent_kind,agent_id,source_agent_id,agent_link_id,
         agent_workspace,flow_version,flow_revision,trigger_source,activity_sort_at,
         activity_timestamp_provenance,launched_at,agent_activity_snapshot,status,
         isolation_capture_version,isolation_decisions)
        VALUES ($1,$2,$3,'agent','code_delivery',$4,$4,$5,'none','agent','manual','manual',
          now(),'launch',now(),$6,'Pending',1,$7)`,
        [
          id,
          projectId,
          userId,
          agentId,
          linkId,
          fixture.snapshot,
          fixture.capture,
        ],
      );

    await insertPublic(publicId);
    const now = new Date();
    const seedMetrics = async (id: string, inputTokens: number) => {
      await db
        .insert(runCostRollups)
        .values({ projectId, runId: id, inputTokens });
      await db.insert(domainEvents).values({
        projectId,
        runId: id,
        kind: "run.escalated",
        actorType: "system",
        payload: { reason: "budget_exceeded" },
        occurredAt: now,
      });
    };

    await seedMetrics(publicId, 42);
    const metrics = await sharedObservatory(fixture, admin.id, now);

    expect(metrics.portfolio.overview.totals.runs.agent).toBe(1);
    expect(metrics.project.funnel.runKinds).toEqual([
      { key: "agent", count: 1 },
    ]);
    expect(metrics.project.cost.totalTokens).toBe(42);
    expect(metrics.project.budget.budgetEscalations).toBe(1);
    const baseline = await sharedActivity(fixture, actors, pat);

    expect(baseline.token.items.map((row) => row.runId)).toEqual([publicId]);
    expect(baseline.active.map((row) => row.runId)).toEqual([publicId]);
    expect(baseline.impact.impacts).toContain("work=1");
    const hidden = {
      ...fixture,
      snapshot: { ...fixture.snapshot, displayName: "Private marker" },
    };
    const failedId = randomUUID();
    const runningId = randomUUID();

    await commitConversationWrite(database, async (client) => {
      await writePair(client, hidden);
      for (const id of [failedId, runningId]) {
        await writePair(client, {
          ...hidden,
          runId: id,
          conversationId: randomUUID(),
          sessionId: randomUUID(),
        });
        await client.query("UPDATE runs SET status='Running' WHERE id=$1", [
          id,
        ]);
        await client.query(
          "UPDATE project_agent_conversation_turns SET disposition='running',exec_deadline_at=now()+interval '2 minutes' WHERE run_id=$1",
          [id],
        );
      }
      await client.query(
        "UPDATE runs SET status='Failed',ended_at=now() WHERE id=$1",
        [failedId],
      );
      await client.query(
        "UPDATE project_agent_conversation_turns SET disposition='failed',settled_at=now(),released_at=now() WHERE run_id=$1",
        [failedId],
      );
    });
    // Even a stale projection attached to a private Run cannot affect the read model.
    await seedMetrics(failedId, 9876);
    expect
      .soft(await sharedObservatory(fixture, admin.id, now))
      .toEqual(metrics);
    expect.soft(await sharedActivity(fixture, actors, pat)).toEqual(baseline);
    expect
      .soft(
        await authorizedWorkRunIds(db, member.id, [publicId, runId, failedId]),
      )
      .toEqual(new Set([publicId]));
    actorId = userId;
    expect(await retryProbes(failedId, fixture.runner.id)).toEqual(
      await retryProbes(randomUUID(), fixture.runner.id),
    );
    await expect
      .soft(getAgentRetryBatchOptions(db, fixture, { runIds: [failedId] }))
      .rejects.toMatchObject({
        details: { reason: "retry_batch_source_unavailable" },
      });
    await expect
      .soft(issueAgentRunToken({ db, projectId, agentId, runId }))
      .rejects.toMatchObject({
        details: { reason: "token_run_binding_invalid" },
      });

    const laterId = randomUUID();

    await insertPublic(laterId);
    await pool.query(
      "UPDATE agent_project_links SET max_concurrent_runs=1 WHERE id=$1",
      [linkId],
    );
    await expect(tryStartRun(laterId, { db })).resolves.toMatchObject({
      started: false,
      queueReason: "launch_attachment_capacity_wait",
      queuePosition: 2,
    });
    const path = `/api/v1/ext/projects/${projectId}/agents/${encodeURIComponent(agentId)}/attempts`;
    const response = await listAttempts(
      new NextRequest("http://localhost" + path, {
        headers: { authorization: "Bearer " + secret },
      }),
      { params: Promise.resolve({ slug: projectId, agentId }) },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      items: [
        { runId: laterId, queuePosition: 2 },
        { runId: publicId, queuePosition: 1 },
      ],
    });
    await pool.query("DELETE FROM runs WHERE id IN ($1,$2)", [
      publicId,
      laterId,
    ]);
    const { guard } = await readBindingImpact(db, { projectId, agentId });

    await detachAgent(
      {
        projectId,
        agentId,
        review: guard,
        clearAssignedTasks: true,
        actorUserId: userId,
      },
      db,
    );
    actorId = member.id;
    expect.soft(await listDetachedProjectAgents(projectId)).toEqual([]);
    await expect
      .soft(requireAgentWorkAccess(db, fixture))
      .rejects.toMatchObject({
        details: { reason: "conversation_resource_not_found" },
      });
    await expect
      .soft(resolveAgentActivityAccess(projectId, encodeURIComponent(agentId)))
      .rejects.toMatchObject({
        details: { reason: "activity_not_found" },
      });
    await expect(
      resolveTokenAgentActivityAccess(db, projectId, agentId, pat),
    ).rejects.toMatchObject({
      details: { reason: "activity_not_found" },
    });
  });
}, 120_000);
