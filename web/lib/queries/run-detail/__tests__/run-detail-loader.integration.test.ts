import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { requireActiveUserById, requireProjectActionForUser } from "@/lib/authz";
import * as schema from "@/lib/db/schema";
import { librarianMessageDtos } from "@/lib/librarian/view";
import { getProductWorkOverview } from "@/lib/product-workspace/work-overview";
import { loadRunDetailLayoutData } from "@/lib/queries/run-detail/run-detail-loader";
import { loadRunStructuredAskProjections } from "@/lib/queries/run-detail/structured-ask-projection";
import { authorizePeekRun, peekSummaries } from "@/lib/runs/peek-read-model";
import { getSpaceWorkDetails } from "@/lib/spaces/overview";
import { createSpace, getSpace, setSpaceMember } from "@/lib/spaces/store";
import { structuredAskSchema } from "@/lib/structured-ask";
import { issueToken } from "@/lib/tokens/issue";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import {
  addProjectMember,
  removeProjectMember,
  seedActiveUser,
  seedLibrarianTurn,
} from "@/test-support/librarian-seed";
import {
  seedBoundPrimaryAgentRun,
  seedQueuedTaskIntent,
  withTaskLaunchTransaction,
} from "@/test-support/primary-task-launch";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { insertAssignedTask } from "@/test-support/assigned-task";

let testDb: StartedPostgresTestDb;
let sessionUserId: string | null = null;

vi.mock("@/auth", () => ({
  auth: async () => sessionUserId ? { user: { id: sessionUserId } } : null,
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => testDb.db }));

beforeAll(async () => {
  testDb = await startMainAndBrainPostgresTestDb({
    databaseName: "r4_phase4a_run_detail_test",
  });
}, 180_000);

afterAll(async () => {
  await testDb?.stop();
});

describe("Phase 4a run-detail structured-ask projection (real Postgres)", () => {
  it("skips DB queries completely when no pending HITL declares structuredAsk", async () => {
    const spy = vi.spyOn(testDb.pool, "query");

    try {
      const projection = await loadRunStructuredAskProjections(
        testDb.db,
        randomUUID(),
        {
          runId: randomUUID(),
          projectId: randomUUID(),
          pendingHitls: [
            {
              hitlRequestId: randomUUID(),
              schema: { review: true },
            },
          ],
        },
      );

      expect(projection.structuredAskIds).toEqual([]);
      expect(projection.structuredAsks.size).toBe(0);
      expect(spy.mock.calls.length).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("projects persisted questions from the requested run only in a single query", async () => {
    const project = await seedProjectRow(testDb.db);
    const userId = await seedActiveUser(testDb.db, { role: "member" });

    await addProjectMember(testDb.db, {
      projectId: project.id,
      userId,
      role: "member",
    });

    const runId = randomUUID();
    const hitlId = randomUUID();
    const requests = [
      { id: hitlId, runId },
      { id: randomUUID(), runId: randomUUID() },
    ];
    const askSchema = structuredAskSchema.parse({
      kind: "structured_ask",
      version: 1,
      sections: [
        {
          title: "Options",
          questions: [
            { id: "choice", type: "text", label: "Choice", required: true },
          ],
        },
      ],
    });

    for (const request of requests) {
      await testDb.db.insert(schema.runs).values({
        id: request.runId,
        projectId: project.id,
        runKind: "flow",
        status: "NeedsInput",
        flowVersion: "1.0.0",
      });
      await testDb.db.insert(schema.hitlRequests).values({
        ...request,
        stepId: "ask-1",
        kind: "form",
        prompt: "Pick a choice",
        schema: askSchema,
      });
    }

    const spy = vi.spyOn(testDb.pool, "query");

    try {
      const projection = await loadRunStructuredAskProjections(
        testDb.db,
        userId,
        {
          runId,
          projectId: project.id,
          pendingHitls: requests.map(({ id }) => ({
            hitlRequestId: id,
            schema: { structuredAsk: askSchema },
          })),
        },
      );

      expect(projection.structuredAskIds).toEqual(requests.map(({ id }) => id));
      expect([...projection.structuredAsks.keys()]).toEqual([hitlId]);
      expect(projection.structuredAsks.get(hitlId)?.schema).toEqual(askSchema);
      expect(spy.mock.calls).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });
});

async function seedLibrarianTaskUpdate(
  ownerId: string,
  projectId: string,
  taskId: string,
): Promise<schema.LibrarianMessageRow[]> {
  const turnId = await seedLibrarianTurn(testDb.db, ownerId);
  const [turn] = await testDb.db.select().from(schema.librarianTurns)
    .where(eq(schema.librarianTurns.id, turnId));
  const [event] = await testDb.db.insert(schema.domainEvents).values({
    kind: "task.comment_added", projectId, taskId, payload: {}, occurredAt: new Date(),
  }).returning();
  const [update] = await testDb.db.insert(schema.librarianUpdates).values({
    conversationId: turn.conversationId, domainEventId: event.id, taskId,
    kind: event.kind, status: "delivered",
  }).returning();

  return testDb.db.insert(schema.librarianMessages).values({
    conversationId: turn.conversationId, segmentId: turn.segmentId, seq: 1n,
    authorKind: "update", body: "Task activity", sourceProjectIds: [projectId], updateId: update.id,
  }).returning();
}

describe("T09a — disclosure, historical reads and derived evidence (EDGE-DTA-01)", () => {
  it("IT-EDGE-DTA-01 enforces viewer vs member agent_task disclosure, preserves workspace-free primary reads over newer helpers, and protects reserved tasks from abandonment", async () => {
    const { createHash } = await import("node:crypto");
    const {
      AGENT_TASK_CONTRACT_SHA256,
      buildAgentTaskContract,
    } = await import("@/lib/run-results/agent-task-schema");
    const { loadRunPublicResult } = await import("@/lib/runs/run-result-dto");
    const { loadRetainedResultForUser } = await import(
      "@/lib/run-results/retained-result"
    );
    const { listUnorganizedKnowledge } = await import(
      "@/lib/brain/knowledge-unorganized"
    );
    const { getBoardData } = await import("@/lib/queries/board");
    const { getWorkTable } = await import("@/lib/queries/work-table");
    const { abandonUnlaunchedTasks } = await import("@/lib/services/tasks");
    const { testPlatformRunnerRow } = await import(
      "@/lib/__tests__/runner-fixtures"
    );

    const project = await seedProjectRow(testDb.db);

    await testDb.pool.query(
      `UPDATE "projects" SET "brain_enabled" = true WHERE "id" = $1`,
      [project.id],
    );
    const memberId = await seedActiveUser(testDb.db, { role: "member" });
    const viewerId = await seedActiveUser(testDb.db, { role: "viewer" });
    const outsiderId = await seedActiveUser(testDb.db, { role: "viewer" });

    await addProjectMember(testDb.db, {
      projectId: project.id,
      userId: memberId,
      role: "member",
    });
    await addProjectMember(testDb.db, {
      projectId: project.id,
      userId: viewerId,
      role: "viewer",
    });

    const runnerId = randomUUID();

    await testDb.db
      .insert(schema.platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "claude"));

    const agentId = `team-${randomUUID().slice(0, 8)}:developer`;
    const linkId = randomUUID();
    const taskId = randomUUID();
    const intentId = randomUUID();
    const primaryRunId = randomUUID();
    const contract = buildAgentTaskContract();
    const digest = createHash("sha256").update(primaryRunId).digest("hex");
    const baseCommit = "a".repeat(40);
    const defSha = "b".repeat(64);
    const packageName = agentId.split(":")[0];
    const packageInstallId = randomUUID();
    const pinId = randomUUID();

    await testDb.db.insert(schema.packageInstalls).values({
      id: packageInstallId, name: packageName, versionLabel: "v1.0.0",
      resolvedRevision: baseCommit, manifest: { name: packageName }, manifestDigest: digest,
      sourceUrl: "file:///tmp/test-package", installedPath: "/tmp/test-package",
      packageStatus: "Installed", trustStatus: "trusted",
    });
    await testDb.db.insert(schema.projectPackageAttachments).values({
      id: pinId, projectId: project.id, packageInstallId, packageName,
    });

    await testDb.pool.query(
      `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "kind", "mode", "triggers", "risk_tier", "source_path", "enabled")
       VALUES ($1, $2, 'v1.0.0', 'git', 'Developer', 'Task dev', 'worktree', 'code_delivery', 'session', '["manual"]'::jsonb, 'workspace_write', '/tmp/dev.md', true)`,
      [agentId, agentId.split(":")[0]],
    );
    await testDb.pool.query(
      `INSERT INTO "agent_project_links" ("id", "project_id", "agent_id", "enabled", "task_participation", "link_revision")
       VALUES ($1, $2, $3, true, 'manual', 1)`,
      [linkId, project.id, agentId],
    );
    await insertAssignedTask(testDb.db, {
      id: taskId,
      projectId: project.id,
      number: 8101,
      title: "Disclosure task",
      prompt: "Run primary",
      status: "InFlight",
      revision: 1,
      assignedAgentLinkId: linkId,
      targetRevision: 1,
      targetSource: "explicit",
      qualificationInputRevision: 1,
    });

    const witness = {
      version: 1,
      role: "primary",
      targetKind: "agent",
      flowId: null,
      attachmentId: linkId,
      targetRevision: 1,
      inputRevision: 1,
      attachmentDigest: digest,
      resultContractSha256: AGENT_TASK_CONTRACT_SHA256,
      predecessorRunId: null,
    };
    const settingsSnapshot = {
      version: 2,
      kind: "agent",
      flowId: null,
      flowRefId: null,
      flowRevisionId: null,
      packageInstallId,
      agentId,
      definitionSha256: defSha,
      workspace: "worktree",
      baseBranch: "main",
      baseCommit,
      targetBranch: "main",
      promotionMode: "local_merge",
      capabilityResolutionDigest: digest,
      resolvedCapabilitySet: null,
      taskSettingsDigest: digest,
      resolutionToken: digest,
      sessions: [
        {
          sessionName: "default",
          runnerId,
          runnerSnapshot: {
            id: runnerId,
            adapter: "claude",
            capabilityAgent: "claude",
            model: "sonnet",
          },
          runnerConfigDigest: digest,
        },
      ],
      autoPromote: false,
      executionPolicy: { preset: "supervised" },
      deliveryPolicy: {
        strategy: "local_merge",
        push: "never",
        trigger: "manual",
      },
    };
    const inputSnapshot = {
      version: 2,
      projectId: project.id,
      taskId,
      number: 8101,
      title: "Disclosure task",
      prompt: "Run primary",
      statementRevision: null,
      sourceVersion: null,
      target: "main",
      deliveryTarget: "main",
      clarifications: [],
    };
    const preparationIdentity = {
      version: 2,
      kind: "agent",
      runId: primaryRunId,
      taskAttemptNumber: 1,
      workspace: "worktree",
      branch: `maister/${primaryRunId}`,
      parentRepoPath: "/repos/demo",
      worktreePath: `/tmp/wt-${primaryRunId}`,
      runtimePath: `/tmp/rt-${primaryRunId}`,
      resourceId: digest,
      incarnationId: randomUUID(),
      baseCommit,
      inputDigest: digest,
      settingsDigest: digest,
    };

    await withTaskLaunchTransaction(testDb.pool, async (client) => {
      await seedBoundPrimaryAgentRun(client, {
        intentId, userId: memberId, requestKey: `rk-${primaryRunId}`, taskRevision: 1, digest,
        inputSnapshot, settingsSnapshot, witness, preparationIdentity,
        packageName, displayName: "Pinned developer", contract,
      });
      await client.query(
        `UPDATE "runs" SET "status" = 'Review' WHERE "id" = $1`,
        [primaryRunId],
      );
      await client.query(
        `INSERT INTO "run_results" (
           "id", "run_id", "revision", "validity", "schema_ref", "schema_sha256",
           "schema_version", "producer_kind", "producer_ref", "value", "value_bytes",
           "engine_version"
         ) VALUES (
           $1, $2, 1, 'valid', $3, $4, 1, 'agent_session', 'session:default', $5::jsonb, 128, '3.18.0'
         )`,
        [
          randomUUID(),
          primaryRunId,
          contract.schemaRef,
          contract.sha256,
          JSON.stringify({
            schemaVersion: 1,
            outcome: "complete",
            summary: "Private repository findings",
            work: {
              summary: "Modified secret-internal.ts",
              changedPaths: ["src/secret-internal.ts"],
            },
            verification: { reportedChecks: [] },
            limitations: [],
          }),
        ],
      );
    });

    await testDb.db.delete(schema.projectPackageAttachments)
      .where(eq(schema.projectPackageAttachments.id, pinId));
    const member = await requireActiveUserById(memberId, testDb.db);
    const viewer = await requireActiveUserById(viewerId, testDb.db);

    sessionUserId = memberId;
    const historical = await loadRunDetailLayoutData(member, primaryRunId, testDb.db);

    expect(historical).toMatchObject({
      kind: "ok", canReadRepoFiles: true,
      detail: { sourceAgentDisplayName: "Pinned developer" },
      publicResult: { resultStatus: "valid", value: { summary: "Private repository findings" } },
    });
    sessionUserId = viewerId;
    const safeLayout = await loadRunDetailLayoutData(viewer, primaryRunId, testDb.db);

    expect(safeLayout).toMatchObject({
      kind: "ok", canReadRepoFiles: false,
      publicResult: { resultStatus: "valid", value: null }, reviewData: null,
    });
    expect(JSON.stringify(safeLayout)).not.toMatch(/secret-internal|Private repository findings/);
    expect((await authorizePeekRun(memberId, primaryRunId)).canReadTranscript).toBe(true);
    expect((await authorizePeekRun(viewerId, primaryRunId)).canReadTranscript).toBe(false);
    expect(await peekSummaries(viewer, [primaryRunId])).toMatchObject([
      { runId: primaryRunId, status: "Review", resultStatus: "valid" },
    ]);

    // 1. Authorized member receives full agent_task payload on BOTH run-result-dto and retained-result.
    const memberDto = await loadRunPublicResult(testDb.db, primaryRunId, {
      kind: "user",
      userId: memberId,
    });

    expect(memberDto?.resultStatus).toBe("valid");
    expect(memberDto?.value).toMatchObject({
      outcome: "complete",
      summary: "Private repository findings",
    });

    const memberRetained = await loadRetainedResultForUser(
      testDb.db,
      memberId,
      { runId: primaryRunId, revision: 1 },
    );

    expect(memberRetained?.value).toMatchObject({
      outcome: "complete",
      summary: "Private repository findings",
    });

    // 2. Viewer (readBoard only, no readRepoFiles) gets safe status with value withheld and null retained result.
    const viewerDto = await loadRunPublicResult(testDb.db, primaryRunId, {
      kind: "user",
      userId: viewerId,
    });

    expect(viewerDto?.resultStatus).toBe("valid");
    expect(viewerDto?.schemaRef).toBe(contract.schemaRef);
    expect(viewerDto?.value).toBeNull();
    expect(viewerDto?.valueBytes).toBeNull();

    const viewerRetained = await loadRetainedResultForUser(
      testDb.db,
      viewerId,
      { runId: primaryRunId, revision: 1 },
    );

    expect(viewerRetained).toBeNull();

    // Direct SQL knowledge preview (`listUnorganizedKnowledge`) excludes `agent_task`
    // runs for viewers lacking `readRepoFiles` while keeping them readable for members.
    const memberUnorganized = await listUnorganizedKnowledge(
      testDb.db,
      memberId,
      { projectId: project.id, q: "", offset: 0, kind: "run" },
    );

    expect(
      memberUnorganized.items.some((item) => item.source.id === primaryRunId),
    ).toBe(true);

    await expect(
      listUnorganizedKnowledge(testDb.db, viewerId, {
        projectId: project.id,
        q: "",
        offset: 0,
        kind: "run",
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    // 3. Non-member / revoked user gets null from retained-result and withheld payload.
    const outsiderRetained = await loadRetainedResultForUser(
      testDb.db,
      outsiderId,
      { runId: primaryRunId, revision: 1 },
    );

    expect(outsiderRetained).toBeNull();

    // 4. Workspace-free primary agent run stays visible on Board & Work even when
    // a newer auxiliary helper run exists on the same task.
    const helperRunId = randomUUID();

    await testDb.pool.query(
      `INSERT INTO "runs" (
         "id", "run_kind", "agent_kind", "project_id", "task_id", "agent_id", "source_agent_id",
         "status", "flow_version", "flow_revision", "agent_workspace",
         "execution_role", "execution_policy", "started_at", "ended_at",
         "launched_at", "activity_sort_at", "activity_timestamp_provenance"
       ) VALUES (
         $1, 'agent', 'code_delivery', $2, $3, $4, $4,
         'Done', 'agent', 'manual', 'none',
         'auxiliary', '{"preset":"supervised"}'::jsonb,
         now() + interval '5 minutes', now() + interval '6 minutes',
         now() + interval '5 minutes', now() + interval '5 minutes', 'launch'
       )`,
      [helperRunId, project.id, taskId, agentId],
    );

    // Also seed an unassigned historical legacy Flow task + newer auxiliary helper.
    const legacyFlowId = randomUUID();
    const legacyTaskId = randomUUID();
    const legacyFlowRunId = randomUUID();
    const legacyHelperRunId = randomUUID();

    await testDb.db.insert(schema.flows).values({
      id: legacyFlowId,
      projectId: project.id,
      flowRefId: "legacy-flow",
      source: "github.com/x/y",
      version: "v1.0.0",
      installedPath: "/tmp/flows/legacy-flow",
      manifest: { schemaVersion: 1, name: "legacy-flow", nodes: [] },
      schemaVersion: 1,
    });
    await testDb.db.insert(schema.tasks).values({
      id: legacyTaskId,
      projectId: project.id,
      number: 8103,
      title: "Historical Flow task",
      prompt: "Legacy work",
      flowId: null,
      status: "InFlight",
      stage: "Backlog",
      triageStatus: "triaged",
    });
    await testDb.db.insert(schema.runs).values({
      id: legacyFlowRunId,
      taskId: legacyTaskId,
      projectId: project.id,
      flowId: legacyFlowId,
      runKind: "flow",
      status: "Review",
      flowVersion: "v1.0.0",
      startedAt: new Date("2026-09-10T10:00:00.000Z"),
    });
    await testDb.db.insert(schema.workspaces).values({
      id: randomUUID(),
      projectId: project.id,
      runId: legacyFlowRunId,
      branch: `maister/${legacyFlowRunId}`,
      worktreePath: `/tmp/wt-${legacyFlowRunId}`,
      parentRepoPath: "/tmp/parent",
    });
    await testDb.pool.query(
      `INSERT INTO "runs" (
         "id", "run_kind", "agent_kind", "project_id", "task_id", "agent_id", "source_agent_id",
         "status", "flow_version", "flow_revision", "agent_workspace",
         "execution_role", "execution_policy", "started_at", "ended_at",
         "launched_at", "activity_sort_at", "activity_timestamp_provenance"
       ) VALUES (
         $1, 'agent', 'code_delivery', $2, $3, $4, $4,
         'Done', 'agent', 'manual', 'none',
         'auxiliary', '{"preset":"supervised"}'::jsonb,
         now() + interval '10 minutes', now() + interval '11 minutes',
         now() + interval '10 minutes', now() + interval '10 minutes', 'launch'
       )`,
      [legacyHelperRunId, project.id, legacyTaskId, agentId],
    );

    const board = await getBoardData(project.id);
    const primaryCard = board.columns.OnReview.flight.find(
      (card) => card.taskId === taskId,
    );
    const legacyCard = board.columns.OnReview.flight.find(
      (card) => card.taskId === legacyTaskId,
    );

    expect(primaryCard?.runId).toBe(primaryRunId);
    expect(primaryCard?.runStatus).toBe("Review");
    expect(primaryCard?.crashAction).toBeNull();
    expect(legacyCard?.runId).toBe(legacyFlowRunId);
    expect(legacyCard?.runStatus).toBe("Review");

    const workTable = await getWorkTable({ id: memberId, role: "member" });
    const primaryWorkRow = workTable.rows.find((row) => row.taskId === taskId);
    const legacyWorkRow = workTable.rows.find(
      (row) => row.taskId === legacyTaskId,
    );

    expect(primaryWorkRow?.runId).toBe(primaryRunId);
    expect(primaryWorkRow?.stage).toBe("Review");
    expect(legacyWorkRow?.runId).toBe(legacyFlowRunId);
    expect(legacyWorkRow?.stage).toBe("Review");

    const viewerBoard = await getBoardData(project.id, viewerId);
    const viewerTable = await getWorkTable(viewer);

    expect(viewerBoard.columns.OnReview.flight.find((card) => card.taskId === taskId)?.runId)
      .toBe(primaryRunId);
    expect(viewerTable.rows.find((row) => row.taskId === taskId)?.runId).toBe(primaryRunId);
    expect(JSON.stringify([viewerBoard, viewerTable])).not.toMatch(/secret-internal|Private repository findings/);
    await expect(requireProjectActionForUser(outsiderId, project.id, "readBoard", testDb.db))
      .rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect((await getWorkTable({ id: outsiderId, role: "viewer" })).rows).toHaveLength(0);
    const updates = await seedLibrarianTaskUpdate(viewerId, project.id, taskId);

    expect(await librarianMessageDtos(updates, viewerId, testDb.db)).toMatchObject([
      { update: { runId: primaryRunId, runStatus: "Review" } },
    ]);

    const owner = await requireActiveUserById(await seedActiveUser(testDb.db, { role: "admin" }), testDb.db);
    const space = await createSpace(testDb.db, owner, randomUUID(), {
      slug: `work-${project.slug}`, name: "Historical work", projectIds: [project.id],
    });

    for (const user of [member, viewer]) {
      const current = await getSpace(testDb.db, owner, space.id);

      await setSpaceMember(testDb.db, owner, space.id, user.id, current.revision, { role: "reader" });
      sessionUserId = user.id;
      const overview = await getProductWorkOverview(project.id);
      const details = await getSpaceWorkDetails(testDb.db, user, space.id);

      if (user.id === memberId) {
        expect(overview.inProgress.map((entry) => entry.id)).toContain(primaryRunId);
        expect(details.projects[0]?.work.inProgress.map((entry) => entry.id)).toContain(primaryRunId);
      } else {
        expect(overview.inProgress).toEqual([]);
        expect(details.projects[0]?.work.inProgress).toEqual([]);
        expect(JSON.stringify(details)).not.toContain(primaryRunId);
      }
    }

    // 5. Reserved unlaunched task (no runs row, but active task_launch_intents) is NOT abandoned by abandonUnlaunchedTasks.
    const reservedTaskId = randomUUID();
    const reservedIntentId = randomUUID();
    const reservedDigest = createHash("sha256")
      .update(reservedIntentId)
      .digest("hex");

    await insertAssignedTask(testDb.db, {
      id: reservedTaskId,
      projectId: project.id,
      number: 8102,
      title: "Reserved task",
      prompt: "Do work",
      status: "Backlog",
      revision: 1,
      assignedAgentLinkId: linkId,
      targetRevision: 1,
      targetSource: "explicit",
      qualificationInputRevision: 1,
    });
    await withTaskLaunchTransaction(testDb.pool, async (client) => {
      const reservedInput = {
        ...inputSnapshot, taskId: reservedTaskId, number: 8102, title: "Reserved task", prompt: "Do work",
      };

      await seedQueuedTaskIntent(client, {
        intentId: reservedIntentId, userId: memberId, requestKey: `rk-${reservedIntentId}`,
        taskRevision: 1, digest: reservedDigest, inputSnapshot: reservedInput, settingsSnapshot, witness,
      });
    });

    const abandoned = await abandonUnlaunchedTasks(
      testDb.db,
      [reservedTaskId],
      new Date(),
    );

    expect(abandoned).toEqual([]);
    const [reservedTaskRow] = await testDb.db
      .select({ status: schema.tasks.status })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, reservedTaskId));

    expect(reservedTaskRow.status).toBe("Backlog");
    const other = await seedProjectRow(testDb.db);

    await addProjectMember(testDb.db, { userId: memberId, projectId: other.id, role: "member" });
    const { tokenId } = await issueToken({
      projectId: other.id, ownerUserId: memberId, name: "Other project",
      tokenKind: "user", scopes: ["runs:read"],
    }, testDb.db);

    expect(await loadRunPublicResult(testDb.db, primaryRunId, { kind: "token", tokenId }))
      .toMatchObject({ value: null, valueBytes: null });
    expect(await loadRunPublicResult(testDb.db, primaryRunId)).toMatchObject({
      resultStatus: "valid", value: null, valueBytes: null,
    });
    await removeProjectMember(testDb.db, { projectId: project.id, userId: viewerId });
    expect(await librarianMessageDtos(updates, viewerId, testDb.db)).toMatchObject([{ update: null }]);
    expect((await getSpaceWorkDetails(testDb.db, viewer, space.id)).projects).toEqual([]);
    await removeProjectMember(testDb.db, { projectId: project.id, userId: memberId });
    sessionUserId = memberId;
    expect(await loadRunDetailLayoutData(member, primaryRunId, testDb.db)).toEqual({ kind: "not_found" });
    await expect(authorizePeekRun(memberId, primaryRunId)).rejects.toMatchObject({
      details: { reason: "run_unavailable" },
    });
    expect(await loadRetainedResultForUser(testDb.db, memberId, { runId: primaryRunId, revision: 1 }))
      .toBeNull();
    expect(await loadRunPublicResult(testDb.db, primaryRunId, {
      kind: "user", userId: memberId,
    }, { canReadRepoFiles: true })).toMatchObject({ value: null, valueBytes: null });
  }, 60_000);
});
