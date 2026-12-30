import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import { loadRunStructuredAskProjections } from "@/lib/queries/run-detail/structured-ask-projection";
import { structuredAskSchema } from "@/lib/structured-ask";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import {
  addProjectMember,
  seedActiveUser,
} from "@/test-support/librarian-seed";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDb: StartedPostgresTestDb;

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

describe("T09a — disclosure, historical reads and derived evidence (EDGE-DTA-01)", () => {
  it("IT-EDGE-DTA-01 enforces viewer vs member agent_task disclosure, preserves workspace-free primary reads over newer helpers, and protects reserved tasks from abandonment", async () => {
    const { createHash } = await import("node:crypto");
    const { eq } = await import("drizzle-orm");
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
    await testDb.pool.query(
      `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "revision", "assigned_agent_link_id", "target_revision", "target_source", "qualification_input_revision")
       VALUES ($1, $2, 8101, 'Disclosure task', 'Run primary', 'InFlight', 1, $3, 1, 'explicit', 1)`,
      [taskId, project.id, linkId],
    );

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
      packageInstallId: "pkg-1",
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

    await testDb.pool.query("BEGIN");
    try {
      await testDb.pool.query(
        `SELECT set_config('maister.task_launch_writer', 'v3', true)`,
      );
      await testDb.pool.query(
        `SELECT set_config('maister.direct_task_assignment_writer', 'v1', true)`,
      );
      await testDb.pool.query(
        `INSERT INTO "task_launch_intents" (
           "id", "schema_version", "project_id", "task_id", "task_revision", "input_revision",
           "principal_kind", "principal_id", "actor_user_id", "launch_source", "operation",
           "request_key", "payload_digest", "input_digest", "settings_digest",
           "input_snapshot", "settings_snapshot", "basis", "execution_witness",
           "reservation_lane", "state", "due_at"
         , agent_link_id) VALUES (
           $1, 1, $2, $3, 1, 1,
           'session_user', $4, $4, 'web', 'launch',
           $5, $6, $6, $6,
           $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb,
           'ordinary', 'queued', clock_timestamp()
         , $10::jsonb->>'attachmentId')`,
        [
          intentId,
          project.id,
          taskId,
          memberId,
          `rk-${primaryRunId}`,
          digest,
          JSON.stringify(inputSnapshot),
          JSON.stringify(settingsSnapshot),
          JSON.stringify({ kind: "manual", userId: memberId }),
          JSON.stringify(witness),
        ],
      );
      await testDb.pool.query(
        `UPDATE "task_launch_intents"
           SET "state" = 'preparing',
               "state_version" = 2,
               "lease_token" = 'lease-1',
               "lease_expires_at" = clock_timestamp() + interval '50 seconds',
               "preparation_identity" = $2::jsonb,
               "preparation_phase" = 'reserved'
         WHERE "id" = $1`,
        [intentId, JSON.stringify(preparationIdentity)],
      );
      await testDb.pool.query(
        `INSERT INTO "runs" (
           "id", "run_kind", "agent_kind", "project_id", "task_id", "agent_id", "source_agent_id",
           "status", "flow_version", "flow_revision", "agent_workspace",
           "task_launch_intent_id", "task_admission_snapshot",
           "execution_role", "primary_attempt_number", "execution_witness",
           "execution_policy", "result_contract",
           "launched_at", "activity_sort_at", "activity_timestamp_provenance",
           "agent_activity_snapshot"
         , agent_link_id) VALUES (
           $1, 'agent', 'code_delivery', $2, $3, $4, $4,
           'Pending', 'agent', 'manual', 'worktree',
           $5, $6::jsonb,
           'primary', 1, $7::jsonb,
           '{"preset":"supervised"}'::jsonb, $8::jsonb,
           now(), now(), 'launch',
           $9::jsonb
         , $7::jsonb->>'attachmentId')`,
        [
          primaryRunId,
          project.id,
          taskId,
          agentId,
          intentId,
          JSON.stringify({
            version: 2,
            policyVersion: 2,
            mode: "manual",
            basis: "manual",
            intentId,
            inputRevision: 1,
            qualificationId: null,
            qualificationRevision: null,
            evidenceTarget: "main",
            evidenceSha: baseCommit,
            parent: null,
          }),
          JSON.stringify(witness),
          JSON.stringify(contract),
          JSON.stringify({
            version: 1,
            agentId,
            definitionSha256: defSha,
            packageInstallId: "pkg-1",
            packageName: agentId.split(":")[0],
            versionLabel: "v1.0.0",
          }),
        ],
      );
      await testDb.pool.query(
        `UPDATE "task_launch_intents"
           SET "state" = 'run_bound',
               "state_version" = 3,
               "run_id" = $2,
               "original_run_id" = $2,
               "lease_token" = NULL,
               "lease_expires_at" = NULL,
               "preparation_phase" = 'run_bound'
         WHERE "id" = $1`,
        [intentId, primaryRunId],
      );
      await testDb.pool.query(
        `UPDATE "runs" SET "status" = 'Review' WHERE "id" = $1`,
        [primaryRunId],
      );
      await testDb.pool.query(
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
      await testDb.pool.query("COMMIT");
    } catch (err) {
      await testDb.pool.query("ROLLBACK");
      throw err;
    }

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

    // 5. Reserved unlaunched task (no runs row, but active task_launch_intents) is NOT abandoned by abandonUnlaunchedTasks.
    const reservedTaskId = randomUUID();
    const reservedIntentId = randomUUID();
    const reservedDigest = createHash("sha256")
      .update(reservedIntentId)
      .digest("hex");

    await testDb.pool.query(
      `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "revision", "assigned_agent_link_id", "target_revision", "target_source", "qualification_input_revision")
       VALUES ($1, $2, 8102, 'Reserved task', 'Do work', 'Backlog', 1, $3, 1, 'explicit', 1)`,
      [reservedTaskId, project.id, linkId],
    );
    await testDb.pool.query("BEGIN");
    try {
      await testDb.pool.query(
        `SELECT set_config('maister.task_launch_writer', 'v3', true)`,
      );
      await testDb.pool.query(
        `SELECT set_config('maister.direct_task_assignment_writer', 'v1', true)`,
      );
      await testDb.pool.query(
        `INSERT INTO "task_launch_intents" (
           "id", "schema_version", "project_id", "task_id", "task_revision", "input_revision",
           "principal_kind", "principal_id", "actor_user_id", "launch_source", "operation",
           "request_key", "payload_digest", "input_digest", "settings_digest",
           "input_snapshot", "settings_snapshot", "basis", "execution_witness",
           "reservation_lane", "state", "due_at"
         , agent_link_id) VALUES (
           $1, 1, $2, $3, 1, 1,
           'session_user', $4, $4, 'web', 'launch',
           $5, $6, $6, $6,
           $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb,
           'ordinary', 'queued', clock_timestamp()
         , $10::jsonb->>'attachmentId')`,
        [
          reservedIntentId,
          project.id,
          reservedTaskId,
          memberId,
          `rk-${reservedIntentId}`,
          reservedDigest,
          JSON.stringify({
            ...inputSnapshot,
            taskId: reservedTaskId,
            number: 8102,
            title: "Reserved task",
            prompt: "Do work",
          }),
          JSON.stringify(settingsSnapshot),
          JSON.stringify({ kind: "manual", userId: memberId }),
          JSON.stringify(witness),
        ],
      );
      await testDb.pool.query("COMMIT");
    } catch (err) {
      await testDb.pool.query("ROLLBACK");
      throw err;
    }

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
  }, 60_000);
});
