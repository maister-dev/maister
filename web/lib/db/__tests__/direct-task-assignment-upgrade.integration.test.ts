import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it, onTestFinished } from "vitest";

import * as schema from "@/lib/db/schema";
import { activeTaskLaunches } from "@/lib/queries/task-launch-status";
import { isDispatchedPrimaryIntent, lockTaskLaunchesForEdit } from "@/lib/tasks/launch-edit";
import { activeVersionedTaskLaunch, versionedLaunchPayloadDigest } from "@/lib/tasks/launch-v2";
import { isPrimaryExecutionRun } from "@/lib/tasks/primary-execution";
import { insertAssignedTaskInTransaction } from "@/test-support/assigned-task";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";

const MASTER_BASELINE_TAG = "0552_company_flow_namespace";

describe("direct task assignment upgrade from populated master (0552 -> current)", () => {
  it("applies all renumbered migrations monotonically and preserves master package-namespace and task rows", async () => {
    const database = await startMainPostgresTestDbUpTo(
      { databaseName: "dta_master_upgrade" },
      MASTER_BASELINE_TAG,
    );

    onTestFinished(() => database.stop());

    const projectId = randomUUID();
    const flowId = randomUUID();
    const packageInstallId = randomUUID();
    const agentId = "team-pkg:developer";
    const linkId = randomUUID();
    const taskId = randomUUID();
    const runId = randomUUID();
    const helperId = randomUUID();
    const helperTaskId = randomUUID();
    const helperRequestId = randomUUID();
    const capRecordId = randomUUID();

    // Seed realistic pre-upgrade master rows at 0552_company_flow_namespace.
    await database.pool.query(
      `INSERT INTO projects (id, name, slug, task_key, repo_path, main_branch)
       VALUES ($1, 'Master Project', 'master-proj', 'MP', '/tmp/master-proj', 'main')`,
      [projectId],
    );
    await database.pool.query(
      `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
       VALUES ($1, $2, 'bugfix', 'local:/tmp/bugfix', '1.0.0', '/tmp/bugfix', '{}'::jsonb, 1)`,
      [flowId, projectId],
    );
    await database.pool.query(
      `INSERT INTO package_installs (id, source_url, name, version_label, resolved_revision, manifest, manifest_digest, installed_path, package_status, trust_status)
       VALUES ($1, 'local:/tmp/team-pkg', 'team-pkg', '1.0.0', 'rev-1',
               '{"inventory":{"skills":["plan"]},"spec":{"capabilities":[]}}'::jsonb,
               $2, '/tmp/team-pkg', 'Installed', 'trusted')`,
      [packageInstallId, "a".repeat(64)],
    );
    await database.pool.query(
      `INSERT INTO project_package_attachments (id, project_id, package_name, package_install_id)
       VALUES ($1, $2, 'team-pkg', $3)`,
      [randomUUID(), projectId, packageInstallId],
    );
    await database.pool.query(
      `INSERT INTO capability_records (id, project_id, capability_ref_id, kind, source, label, agents, selectable, material)
       VALUES ($1, $2, 'team-pkg:plan', 'skill', 'flow-package', 'plan', '[]'::jsonb, true,
               jsonb_build_object('origin', 'package-attachment', 'packageInstallId', $3::text))`,
      [capRecordId, projectId, packageInstallId],
    );
    await database.pool.query(
      `INSERT INTO agents (id, package_name, version_label, origin, name, description, kind, workspace, mode, risk_tier, triggers, source_path, enabled)
       VALUES ($1, 'team-pkg', '1.0.0', 'git', 'Developer', 'Dev agent', 'code_delivery', 'worktree', 'session', 'standard', '["manual"]'::jsonb, '/tmp/team-pkg/maister-agents/developer.md', true)`,
      [agentId],
    );
    await database.pool.query(
      `INSERT INTO agent_project_links (id, project_id, agent_id, enabled)
       VALUES ($1, $2, $3, true)`,
      [linkId, projectId, agentId],
    );
    await database.pool.query(
      `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id)
       VALUES ($1, $2, 1, 'Existing Flow Task', 'Preserve this task', $3),
              ($4, $2, 3, 'Queued helper', 'Preserve this helper', $3)`,
      [taskId, projectId, flowId, helperTaskId],
    );
    const preClient = await database.pool.connect();

    try {
      await preClient.query("BEGIN");
      await preClient.query("SET LOCAL maister.task_launch_writer = 'v3'");
      await preClient.query("SET LOCAL maister.stage_d_placement_writer = 'v1'");
      // Master's implicit helper had request.agentId but no execution witness.
      const request = {
        taskId: helperTaskId, agentId, workspace: "worktree", expectedTaskRevision: 0,
        expectedSettingsToken: "a".repeat(64), placement: { kind: "anyEligible" },
      };
      await preClient.query(
        `INSERT INTO task_launch_requests (
           id, project_id, task_id, principal_kind, principal_id, operation, request_key,
           payload_digest, state, state_version, reservation_lane, policy_version, policy_kind,
           requested_at, source_deadline, request_witness
         ) VALUES ($1, $2, $3, 'session_user', $4, 'launch', $5, $6, 'pending_source', 1,
                   'ordinary', 2, 'anyEligible', now(), now() + interval '1 hour', $7::jsonb)`,
        [
          helperRequestId, projectId, helperTaskId, randomUUID(), randomUUID(),
          versionedLaunchPayloadDigest(request, "ordinary"), JSON.stringify({
            request, requestedRef: "main", sourceRevision: "1", preferenceRevision: 0, metadataToken: "b".repeat(64),
          }),
        ],
      );
      await preClient.query(
        `INSERT INTO runs (id, project_id, task_id, flow_id, flow_version, run_kind, status)
         VALUES ($1, $2, $3, $4, '1.0.0', 'flow', 'Done')`,
        [runId, projectId, taskId, flowId],
      );
      await preClient.query(
        `INSERT INTO runs (id, project_id, task_id, agent_id, agent_kind, agent_workspace, flow_version, run_kind, status)
         VALUES ($1, $2, $3, $4, 'code_delivery', 'none', 'agent', 'agent', 'Running')`,
        [helperId, projectId, taskId, agentId],
      );
      await preClient.query("COMMIT");
    } finally {
      preClient.release();
    }

    // Apply every pending migration to the populated master database.
    await upgradeMainTestDb(database, MASTER_BASELINE_TAG);

    const journal = JSON.parse(
      await readFile("./lib/db/migrations/meta/_journal.json", "utf8"),
    ) as { entries: Array<{ when: number }> };
    const { rows: ledgerRows } = await database.pool.query<{
      created_at: string;
    }>(
      "SELECT created_at FROM drizzle.__drizzle_migrations ORDER BY created_at ASC",
    );

    // Keep checking every direct assignment migration as the journal grows.
    expect(ledgerRows.map((row) => Number(row.created_at))).toEqual(
      journal.entries.map((entry) => entry.when),
    );

    // Verify existing master rows survived with exact defaults.
    const { rows: linkRows } = await database.pool.query<{
      task_participation: string;
      max_concurrent_runs: number | null;
      selected_skill_pins: unknown;
      tool_authority_override: unknown;
      native_subagent_policy: string;
      delivery_policy_override: unknown;
    }>(
      `SELECT task_participation, max_concurrent_runs, selected_skill_pins,
              tool_authority_override, native_subagent_policy, delivery_policy_override
       FROM agent_project_links WHERE id = $1`,
      [linkId],
    );

    expect(linkRows[0]).toEqual({
      task_participation: "off",
      max_concurrent_runs: null,
      selected_skill_pins: null,
      tool_authority_override: null,
      native_subagent_policy: "inherited",
      delivery_policy_override: null,
    });

    const { rows: taskRows } = await database.pool.query<{
      flow_id: string | null;
      assigned_agent_link_id: string | null;
      target_revision: number;
      target_source: string;
    }>(
      `SELECT flow_id, assigned_agent_link_id, target_revision, target_source
       FROM tasks WHERE id = $1`,
      [taskId],
    );

    expect(taskRows[0]).toEqual({
      flow_id: flowId,
      assigned_agent_link_id: null,
      target_revision: 0,
      target_source: "legacy",
    });

    const { rows: runRows } = await database.pool.query<{
      execution_role: string | null;
      primary_attempt_number: number | null;
      execution_witness: unknown;
    }>(
      `SELECT execution_role, primary_attempt_number, execution_witness
       FROM runs WHERE id = $1`,
      [runId],
    );

    expect(runRows[0]).toEqual({
      execution_role: null,
      primary_attempt_number: null,
      execution_witness: null,
    });

    const upgraded = drizzle(database.pool, { schema });
    expect(await activeVersionedTaskLaunch(upgraded, projectId, helperTaskId, "primary")).toBe("competing");
    expect(await activeVersionedTaskLaunch(upgraded, projectId, helperTaskId, "helper")).toMatchObject({
      lifecycle: { receipt: { kind: "pendingSource", requestId: helperRequestId } },
    });
    expect((await activeTaskLaunches(upgraded, [helperTaskId])).get(helperTaskId)).toMatchObject({
      auxiliary: true, state: "pending_source",
    });
    const legacy = await upgraded.select().from(schema.runs).where(inArray(schema.runs.id, [runId, helperId]));
    const primaryIds = legacy.filter(isPrimaryExecutionRun).map((run) => run.id);
    expect(primaryIds).toEqual([runId]);
    for (const run of legacy) {
      expect(isDispatchedPrimaryIntent({
        runId: run.id, executionWitness: null, dispatchCommittedAt: run.startedAt,
      }, primaryIds)).toBe(run.id === runId);
    }
    const locks = () => upgraded.transaction((tx) => lockTaskLaunchesForEdit(tx, projectId, taskId));

    expect((await locks()).hasActivePrimaryOwner).toBe(false);

    // Master's namespaced capability record and SQL helper remain intact.
    await database.pool.query("SELECT refresh_project_package_skills($1)", [
      projectId,
    ]);
    const { rows: capRows } = await database.pool.query<{
      capability_ref_id: string;
    }>("SELECT capability_ref_id FROM capability_records WHERE id = $1", [
      capRecordId,
    ]);

    expect(capRows[0]?.capability_ref_id).toBe("team-pkg:plan");

    // 0565: P6/P7 columns on task_participation='off' require writer capability.
    await expect(
      database.pool.query(
        `UPDATE agent_project_links
         SET native_subagent_policy = 'forbidden'
         WHERE id = $1`,
        [linkId],
      ),
    ).rejects.toThrow();

    await expect(
      database.pool.query(
        `UPDATE projects SET task_queue_settings = '{"allowAgentAutoLaunch":true}' WHERE id = $1`,
        [projectId],
      ),
    ).rejects.toMatchObject({ constraint: "direct_task_assignment_writer_required" });

    // 0569: queue_claimed_at, task-linked Flow runs, and project-scoped agent runs require direct writer capability,
    // while taskless Flow runs remain allowed for v3-only writers (DB02 compatibility).
    const v3OnlyClient = await database.pool.connect();

    try {
      await v3OnlyClient.query("SET maister.task_launch_writer = 'v3'");
      await expect(
        v3OnlyClient.query(
          `UPDATE tasks SET queue_claimed_at = clock_timestamp() WHERE id = $1`,
          [taskId],
        ),
      ).rejects.toMatchObject({
        constraint: "direct_task_assignment_writer_required",
      });
      await expect(
        v3OnlyClient.query(
          `INSERT INTO runs (id, project_id, task_id, flow_version, status, run_kind)
           VALUES ($1, $2, $3, '1.0.0', 'Pending', 'flow')`,
          [randomUUID(), projectId, taskId],
        ),
      ).rejects.toMatchObject({
        constraint: "direct_task_assignment_writer_required",
      });
      await expect(
        v3OnlyClient.query(
          `INSERT INTO runs (id, project_id, agent_id, agent_kind, agent_workspace, flow_version, status, run_kind)
           VALUES ($1, $2, $3, 'code_delivery', 'none', 'agent', 'Pending', 'agent')`,
          [randomUUID(), projectId, agentId],
        ),
      ).rejects.toMatchObject({
        constraint: "direct_task_assignment_writer_required",
      });
      // Taskless Flow run still succeeds under v3-only writer.
      await v3OnlyClient.query(
        `INSERT INTO runs (id, project_id, flow_version, status, run_kind)
         VALUES ($1, $2, '1.0.0', 'Pending', 'flow')`,
        [randomUUID(), projectId],
      );
    } finally {
      v3OnlyClient.release();
    }

    // Current writer capability enables direct task assignment writes post-upgrade.
    await declareCurrentTestDatabaseWriter(database);
    await database.db.transaction(async (tx) => {
      await tx
        .update(schema.agentProjectLinks)
        .set({ taskParticipation: "automatic", maxConcurrentRuns: 2, nativeSubagentPolicy: "allowed" })
        .where(eq(schema.agentProjectLinks.id, linkId));
      await insertAssignedTaskInTransaction(tx, {
        id: randomUUID(),
        projectId,
        number: 2,
        title: "Direct Agent Task",
        prompt: "Run directly",
        assignedAgentLinkId: linkId,
        targetRevision: 1,
        targetSource: "explicit",
      });
    });

    const client = await database.pool.connect();

    try {
      await client.query("BEGIN");
      // 0564 + 0565: legacy Flow Done -> Review reopen works even when an
      // unrelated concurrent-lane intent exists on the task.
      const actorUserId = randomUUID();

      await client.query(
        `INSERT INTO users (id, email, name, role, account_status)
         VALUES ($1, $2, 'Upgrade Actor', 'admin', 'active')`,
        [actorUserId, `upgrade-${actorUserId}@example.test`],
      );
      await client.query("SET LOCAL maister.task_launch_writer = 'v3'");
      const concurrentIntentId = randomUUID();
      const sha = "b".repeat(64);
      const inputSnapshot = {
        version: 2,
        projectId,
        taskId,
        number: 1,
        title: "Existing Flow Task",
        prompt: "Preserve this task",
        statementRevision: 1,
        sourceVersion: null,
        target: "main",
        deliveryTarget: "main",
        clarifications: [],
      };
      const settingsSnapshot = {
        version: 2,
        kind: "agent",
        workspace: "none",
        agentId,
        definitionSha256: sha,
        flowId: null,
        flowRefId: null,
        flowRevisionId: null,
        packageInstallId,
        sessions: [
          {
            sessionName: "default",
            runnerId: "runner-1",
            runnerSnapshot: { id: "runner-1" },
            runnerConfigDigest: sha,
          },
        ],
        baseBranch: "main",
        baseCommit: null,
        targetBranch: "main",
        promotionMode: "pull_request",
        autoPromote: false,
        deliveryPolicy: {
          strategy: "pull_request",
          push: "never",
          trigger: "manual",
          targetBranch: "main",
        },
        executionPolicy: {
          preset: "supervised",
          checks: "strict",
          humanGate: "stop",
          promotion: "manual",
        },
        taskSettingsDigest: sha,
        resolutionToken: sha,
        capabilityResolutionDigest: sha,
        resolvedCapabilitySet: null,
      };

      await client.query(
        `INSERT INTO task_launch_intents (
           id, schema_version, project_id, task_id, principal_kind, principal_id,
           actor_user_id, launch_source, operation, request_key, payload_digest,
           task_revision, input_revision, input_digest, input_snapshot,
           settings_digest, settings_snapshot, basis, state, state_version,
           reservation_lane, due_at, accepted_at
         )
         VALUES (
           $1, 1, $2, $3, 'session_user', $8,
           $8, 'web', 'launch', $4, $5,
           0, 1, $5, $6::jsonb,
           $5, $7::jsonb, jsonb_build_object('kind', 'manual', 'userId', $8::text), 'queued', 1,
           'concurrent', now(), now()
         )`,
        [
          concurrentIntentId,
          projectId,
          taskId,
          `rk-${concurrentIntentId}`,
          sha,
          JSON.stringify(inputSnapshot),
          JSON.stringify(settingsSnapshot),
          actorUserId,
        ],
      );
      await client.query(
        `UPDATE runs SET status = 'Review' WHERE id = $1`,
        [runId],
      );

      // 0569: deleting a user who authored an accepted agent-routed qualification
      // succeeds even after the referenced agent_project_links row is detached.
      const detachedLinkId = randomUUID();
      const detachedAgentId = "team-pkg:detached-agent";
      const qualUserId = randomUUID();
      const qualTaskId = randomUUID();
      const qualId = randomUUID();

      await client.query(
        `INSERT INTO agents (id, package_name, version_label, origin, name, description, kind, workspace, mode, risk_tier, triggers, source_path, enabled)
         VALUES ($1, 'team-pkg', '1.0.0', 'git', 'Detached', 'Detached agent', 'code_delivery', 'worktree', 'session', 'standard', '["manual"]'::jsonb, '/tmp/team-pkg/maister-agents/detached.md', true)`,
        [detachedAgentId],
      );
      await client.query(
        `INSERT INTO agent_project_links (id, project_id, agent_id, enabled, task_participation)
         VALUES ($1, $2, $3, true, 'manual')`,
        [detachedLinkId, projectId, detachedAgentId],
      );
      await client.query(
        `INSERT INTO users (id, email, name, role, account_status)
         VALUES ($1, $2, 'Qual Author', 'member', 'active')`,
        [qualUserId, `qual-author-${qualUserId}@example.test`],
      );
      await client.query(
        `INSERT INTO tasks (id, project_id, number, title, prompt, qualification_mode, qualification_revision_counter)
         VALUES ($1, $2, 99, 'Qualified Task', 'Qualify me', 'required', 1)`,
        [qualTaskId, projectId],
      );
      const validQualValue = JSON.stringify({
        schemaVersion: 1,
        requestType: "feature",
        decision: "ready",
        checks: [
          { dimension: "goal_scope", state: "pass", rationale: "Clear scope", evidenceIds: ["e1"] },
          { dimension: "acceptance", state: "pass", rationale: "Clear criteria", evidenceIds: ["e1"] },
          { dimension: "consistency", state: "pass", rationale: "Consistent", evidenceIds: ["e1"] },
          { dimension: "constraints_dependencies", state: "pass", rationale: "Checked", evidenceIds: ["e1"] },
          { dimension: "duplicates", state: "pass", rationale: "Unique", evidenceIds: ["e1"] },
          { dimension: "relevance", state: "pass", rationale: "Relevant", evidenceIds: ["e1"] },
          { dimension: "bug_evidence", state: "not_applicable", rationale: "Feature request", evidenceIds: [] },
        ],
        reasonCodes: [],
        nextActions: [],
        evidenceRefs: [{ id: "e1", kind: "repository", reference: "README.md" }],
      });
      await client.query(
        `INSERT INTO task_qualifications (
           id, project_id, task_id, revision, policy_version, input_revision,
           input_digest, request_key, payload_digest, author_kind, author_identity,
           author_user_id, evidence_target, evidence_sha, value, routing,
           publication_state, published_at
         ) VALUES (
           $1, $2, $3, 1, 1, 1,
           $4, $5, $4, 'user', $6,
           $6, 'main', $7,
           $9::jsonb,
           jsonb_build_object(
             'schemaVersion', 2,
             'targetKind', 'agent',
             'attachmentId', $8::text,
             'expectedLinkRevision', 1,
             'enqueue', false,
             'routeDigest', $4::text
           ),
           'accepted', now()
         )`,
        [
          qualId,
          projectId,
          qualTaskId,
          sha,
          `qual-rk-${qualId}`,
          qualUserId,
          "a".repeat(40),
          detachedLinkId,
          validQualValue,
        ],
      );
      await client.query("COMMIT");

      // In a subsequent transaction, detach the agent link first, then delete the authoring user.
      await client.query("BEGIN");
      await client.query(`SET LOCAL maister.direct_task_assignment_writer = 'v1'`);
      await client.query(`DELETE FROM agent_project_links WHERE id = $1`, [
        detachedLinkId,
      ]);
      await client.query(`DELETE FROM users WHERE id = $1`, [qualUserId]);
      const { rows: afterUserDelete } = await client.query<{
        author_user_id: string | null;
      }>(`SELECT author_user_id FROM task_qualifications WHERE id = $1`, [
        qualId,
      ]);

      expect(afterUserDelete[0]?.author_user_id).toBeNull();
      await client.query("COMMIT");

      // 0580: guard_agent_project_link_assignment_writer UPDATE gate covers all
      // 7 direct-assignment columns (non-default on OLD or NEW) and all 12
      // execution-affecting columns when tasks are assigned, plus
      // tasks_target_revision_monotonic rejects target_revision regression.
      const gateAgentId = "team-pkg:gate-agent";
      const gateLinkId = randomUUID();
      const gateRunnerId = randomUUID();
      const gateTaskId = randomUUID();
      const monotonicTaskId = randomUUID();

      await client.query("BEGIN");
      await client.query(`SET LOCAL maister.direct_task_assignment_writer = 'v1'`);
      await client.query(`SET LOCAL maister.project_agent_work_history_writer = 'v1'`);
      await client.query(
        `INSERT INTO agents (id, package_name, version_label, origin, name, description, kind, workspace, mode, risk_tier, triggers, source_path, enabled)
         VALUES ($1, 'team-pkg', '1.0.0', 'git', 'Gate Agent', 'Gate checks', 'code_delivery', 'worktree', 'session', 'standard', '["manual"]'::jsonb, '/tmp/team-pkg/maister-agents/gate.md', true)`,
        [gateAgentId],
      );
      await client.query(
        `INSERT INTO platform_acp_runners (id, adapter, capability_agent, model, provider, permission_policy)
         VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-5', '{"kind":"anthropic"}'::jsonb, 'default')`,
        [gateRunnerId],
      );
      await client.query(
        `INSERT INTO agent_project_links (id, project_id, agent_id, enabled)
         VALUES ($1, $2, $3, true)`,
        [gateLinkId, projectId, gateAgentId],
      );
      await client.query(
        `INSERT INTO tasks (id, project_id, number, title, prompt, target_revision, target_source)
         VALUES ($1, $2, 102, 'Monotonic Task', 'Target revision must not regress', 2, 'explicit')`,
        [monotonicTaskId, projectId],
      );
      await client.query("COMMIT");

      const legacyWriter = await database.pool.connect();

      try {
        await legacyWriter.query("SET maister.task_launch_writer = 'v3'");
        await legacyWriter.query("SET maister.direct_task_assignment_writer = ''");

        // Positive control: all 7 direct-assignment columns at defaults and no assigned tasks.
        await legacyWriter.query(
          `UPDATE agent_project_links SET enabled = false WHERE id = $1`,
          [gateLinkId],
        );
        await legacyWriter.query(
          `UPDATE agent_project_links SET enabled = true WHERE id = $1`,
          [gateLinkId],
        );

        // 7 direct-assignment columns: non-default OLD blocks even an unrelated column edit.
        const directAssignmentColumns: Array<{
          label: string;
          setNonDefault: string;
          resetDefault: string;
        }> = [
          {
            label: "task_participation",
            setNonDefault: "task_participation = 'manual'",
            resetDefault: "task_participation = 'off'",
          },
          {
            label: "max_concurrent_runs",
            setNonDefault: "max_concurrent_runs = 2",
            resetDefault: "max_concurrent_runs = NULL",
          },
          {
            label: "route_when_override",
            setNonDefault: "route_when_override = 'Database migrations'",
            resetDefault: "route_when_override = NULL",
          },
          {
            label: "selected_skill_pins",
            setNonDefault: "selected_skill_pins = '[]'::jsonb",
            resetDefault: "selected_skill_pins = NULL",
          },
          {
            label: "tool_authority_override",
            setNonDefault: "tool_authority_override = '{}'::jsonb",
            resetDefault: "tool_authority_override = NULL",
          },
          {
            label: "native_subagent_policy",
            setNonDefault: "native_subagent_policy = 'forbidden'",
            resetDefault: "native_subagent_policy = 'inherited'",
          },
          {
            label: "delivery_policy_override",
            setNonDefault: "delivery_policy_override = '{}'::jsonb",
            resetDefault: "delivery_policy_override = NULL",
          },
        ];

        for (const col of directAssignmentColumns) {
          await database.pool.query(
            `UPDATE agent_project_links SET ${col.setNonDefault} WHERE id = $1`,
            [gateLinkId],
          );
          await expect(
            legacyWriter.query(
              `UPDATE agent_project_links SET enabled = NOT enabled WHERE id = $1`,
              [gateLinkId],
            ),
            `legacy writer must be blocked when OLD.${col.label} is non-default`,
          ).rejects.toMatchObject({
            code: "23514",
            constraint: "direct_task_assignment_writer_required",
          });
          await database.pool.query(
            `UPDATE agent_project_links SET ${col.resetDefault} WHERE id = $1`,
            [gateLinkId],
          );
        }

        // Assign a task while keeping all 7 direct-assignment columns at their defaults.
        await database.db.transaction(async (tx) => {
          await insertAssignedTaskInTransaction(tx, {
            id: gateTaskId,
            projectId,
            number: 101,
            title: "Assigned Gate Task",
            prompt: "Keep link fenced",
            assignedAgentLinkId: gateLinkId,
            targetRevision: 1,
            targetSource: "explicit",
          });
        });

        // All 12 execution-affecting columns (including the 7 added in 0580) must be gated.
        const executionAffectingUpdates: Array<{
          label: string;
          sql: string;
          params: unknown[];
        }> = [
          {
            label: "enabled",
            sql: "UPDATE agent_project_links SET enabled = false WHERE id = $1",
            params: [gateLinkId],
          },
          {
            label: "runner_override_id",
            sql: "UPDATE agent_project_links SET runner_override_id = $2 WHERE id = $1",
            params: [gateLinkId, gateRunnerId],
          },
          {
            label: "prompt_override",
            sql: "UPDATE agent_project_links SET prompt_override = 'Custom prompt' WHERE id = $1",
            params: [gateLinkId],
          },
          {
            label: "memory_enabled",
            sql: "UPDATE agent_project_links SET memory_enabled = true WHERE id = $1",
            params: [gateLinkId],
          },
          {
            label: "memory_write_policy",
            sql: "UPDATE agent_project_links SET memory_write_policy = 'review' WHERE id = $1",
            params: [gateLinkId],
          },
          {
            label: "branch_base",
            sql: "UPDATE agent_project_links SET branch_base = 'develop' WHERE id = $1",
            params: [gateLinkId],
          },
          {
            label: "execution_policy_override",
            sql: "UPDATE agent_project_links SET execution_policy_override = '{\"autoApply\":false}'::jsonb WHERE id = $1",
            params: [gateLinkId],
          },
          {
            label: "config",
            sql: "UPDATE agent_project_links SET config = '{\"mode\":\"strict\"}'::jsonb WHERE id = $1",
            params: [gateLinkId],
          },
          {
            label: "can_read_brain",
            sql: "UPDATE agent_project_links SET can_read_brain = true WHERE id = $1",
            params: [gateLinkId],
          },
          {
            label: "can_write_brain",
            sql: "UPDATE agent_project_links SET can_write_brain = true WHERE id = $1",
            params: [gateLinkId],
          },
          {
            label: "cross_project_reach",
            sql: "UPDATE agent_project_links SET cross_project_reach = true WHERE id = $1",
            params: [gateLinkId],
          },
          {
            label: "context_repos",
            sql: "UPDATE agent_project_links SET context_repos = '[]'::jsonb WHERE id = $1",
            params: [gateLinkId],
          },
        ];

        for (const update of executionAffectingUpdates) {
          await expect(
            legacyWriter.query(update.sql, update.params),
            `legacy writer must be blocked from updating ${update.label} on an assigned link`,
          ).rejects.toMatchObject({
            code: "23514",
            constraint: "direct_task_assignment_writer_required",
          });
        }

        // Preserve trigger precedence: non-decreasing target edit by legacy writer
        // still raises direct_task_assignment_writer_required.
        await expect(
          legacyWriter.query(
            `UPDATE tasks SET assigned_agent_link_id = NULL WHERE id = $1`,
            [gateTaskId],
          ),
        ).rejects.toMatchObject({
          code: "23514",
          constraint: "direct_task_assignment_writer_required",
        });
      } finally {
        legacyWriter.release();
      }

      // tasks_target_revision_monotonic rejects decreasing target_revision even for current writers.
      await expect(
        database.pool.query(
          `UPDATE tasks SET target_revision = 1 WHERE id = $1`,
          [monotonicTaskId],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "tasks_target_revision_monotonic",
      });
      await expect(
        database.pool.query(
          `UPDATE tasks SET target_revision = 0 WHERE id = $1`,
          [monotonicTaskId],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "tasks_target_revision_monotonic",
      });
    } finally {
      client.release();
    }
    expect((await locks()).hasActivePrimaryOwner).toBe(true);
  }, 60_000);
});
