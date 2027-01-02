import { expect, it } from "vitest";

import { getProjectAgentWork } from "@/lib/agents/work-outcomes";
import { AGENT_TASK_CONTRACT_SHA256 } from "@/lib/run-results/agent-task-schema";
import { agentCompletionFixture } from "@/test-support/agent-completion";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

const cutoff = "0571_recover_retained_primary_flow";

it("IT-AWH-01 proves each pre-witness assignment from any readable attempt without borrowing newer or conflicting links", async () => {
  await withSelectedHostCase(
    "legacy_assignment_detail",
    async ({ database }) => {
      const { db, pool } = database;

      await declareCurrentTestDatabaseWriter(database);
      const fixture = agentCompletionFixture(database);
      const project = await fixture.seedAgentCompletionProject();
      const {
        projectId,
        reportAgentId,
        reportLinkId,
        memberId,
        worktreeAgentId,
        worktreeLinkId,
      } = project;
      const taskId = "legacy";
      const primary = {
        projectId,
        slug: project.slug,
        taskId,
        taskNumber: 1,
        targetRevision: 1,
        linkId: reportLinkId,
        agentId: reportAgentId,
        runnerId: project.runnerId,
        userId: memberId,
        workspace: "repo_read",
        deliveryPolicySnapshot: {
          strategy: "merge",
          push: "never",
          trigger: "manual",
          targetBranch: "main",
          deliveryObligation: "non_code_report",
        },
        contract: project.contract,
        contractSha256: AGENT_TASK_CONTRACT_SHA256,
      } as const;

      await pool.query(
        `INSERT INTO tasks (id, project_id, number, status, title, prompt, assigned_agent_link_id, target_revision, target_source)
        VALUES ($1,$2,1,'InFlight','Report','Review',$3,1,'explicit')`,
        [taskId, projectId, reportLinkId],
      );
      const first = await fixture.insertDirectPrimaryAgentRun({
        ...primary,
        runId: "b-readable",
      });
      const second = await fixture.insertDirectPrimaryAgentRun({
        ...primary,
        runId: "a-private",
        correction: {
          predecessorRunId: first,
          resultSha256: "1".repeat(64),
          inspectQueued: async () => {},
        },
      });

      await pool.query(
        `INSERT INTO task_activity(id,task_id,project_id,actor_type,event_kind,created_at,payload)
          VALUES ('handoff',$1,$2,'system','execution_target_changed',now(),$3)`,
        [
          taskId,
          projectId,
          {
            previousTarget: { kind: "agent", attachmentId: reportLinkId },
            nextTarget: { kind: "agent", attachmentId: worktreeLinkId },
            previousTargetRevision: 1,
            nextTargetRevision: 2,
          },
        ],
      );
      // Reuse an attachment id after the handoff, leaving only the primary Runs as historical proof.
      await pool.query("DELETE FROM agent_project_links WHERE id=$1", [
        worktreeLinkId,
      ]);
      await pool.query(
        "INSERT INTO agent_project_links(id,project_id,agent_id,task_participation) VALUES($1,$2,$3,'manual')",
        [worktreeLinkId, projectId, worktreeAgentId],
      );
      await pool.query(
        "UPDATE tasks SET assigned_agent_link_id=$1,target_revision=2,revision=revision+1 WHERE id=$2",
        [worktreeLinkId, taskId],
      );
      await pool.query("DELETE FROM agent_project_links WHERE id=$1", [
        reportLinkId,
      ]);
      await upgradeMainTestDb(database, cutoff);
      const conceal = (id: string) =>
        pool.query(
          `UPDATE runs SET knowledge_access='{"schemaVersion":1,"state":"unknown","generation":1,"restrictions":[]}' WHERE id=$1`,
          [id],
        );
      const detail = (agentId: string) =>
        getProjectAgentWork(db, {
          projectId,
          agentId,
          userId: memberId,
          taskId,
        });

      await conceal(second);
      for (const agentId of [reportAgentId, worktreeAgentId]) {
        const { assignments } = await detail(agentId);

        expect(assignments.items).toMatchObject([
          {
            activityId: "handoff",
            previousAgentId: reportAgentId,
            nextAgentId: null,
          },
        ]);
      }

      await conceal(first);
      expect((await detail(worktreeAgentId)).assignments.items).toMatchObject([
        {
          previousAgentId: null,
          nextAgentId: null,
        },
      ]);

      // A conflicting legacy link cannot identify a target even if the contradicting Runs are now private.
      await pool.query(`
        INSERT INTO agents(id,package_name,version_label,origin,name,description,kind,mode,workspace,risk_tier,triggers,source_path)
        VALUES ('team:replacement','team','1','git','Replacement','Developer','code_delivery','session','none','read_only','["manual"]','/unused.md')`);
      await pool.query(
        `INSERT INTO agent_project_links(id,project_id,agent_id,created_at)
         VALUES($1,$2,'team:replacement',now()-interval '2 days')`,
        [reportLinkId, projectId],
      );
      expect((await detail(worktreeAgentId)).assignments.items).toMatchObject([
        {
          previousAgentId: null,
          nextAgentId: null,
        },
      ]);
    },
    (options) => startMainPostgresTestDbUpTo(options, cutoff),
  );
}, 120_000);

it("retains 300-character non-code artifactVersion and breaks equal-timestamp closure ties deterministically by id", async () => {
  await withSelectedHostCase("closure_bounds_and_ties", async ({ database }) => {
    const { db, pool } = database;

    await declareCurrentTestDatabaseWriter(database);
    const fixture = agentCompletionFixture(database);
    const project = await fixture.seedAgentCompletionProject();
    const { projectId, reportAgentId, reportLinkId, memberId } = project;
    const taskId = "closure-task";
    const longVersion = `set:${"a".repeat(296)}`;
    const acceptedAt = "2027-01-01T12:00:00.000Z";
    const resultSha256 = "f".repeat(64);

    await insertAssignedTask(db, {
      id: taskId,
      projectId,
      number: 1,
      status: "Done",
      title: "Report",
      prompt: "Deliver report",
      assignedAgentLinkId: reportLinkId,
      targetRevision: 1,
      targetSource: "explicit",
    });
    const runId = await fixture.insertDirectPrimaryAgentRun({
      projectId,
      slug: project.slug,
      taskId,
      taskNumber: 1,
      targetRevision: 1,
      linkId: reportLinkId,
      agentId: reportAgentId,
      runnerId: project.runnerId,
      userId: memberId,
      workspace: "repo_read",
      deliveryPolicySnapshot: {
        strategy: "merge",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
        deliveryObligation: "non_code_report",
      },
      contract: project.contract,
      contractSha256: AGENT_TASK_CONTRACT_SHA256,
    });

    const payload = {
      runId,
      cause: "non_code_acceptance",
      decision: "accepted",
      actorUserId: memberId,
      acceptedAt,
      targetRevision: 1,
      resultRevision: 1,
      resultSha256,
      artifactVersion: longVersion,
    };

    await pool.query(
      `INSERT INTO task_activity (id, task_id, project_id, actor_type, actor_id, event_kind, created_at, payload)
       VALUES
         ('closure-a', $1, $2, 'user', $3, 'task_completed', $4::timestamptz, $5::jsonb),
         ('closure-b', $1, $2, 'user', $3, 'task_completed', $4::timestamptz, $5::jsonb)`,
      [taskId, projectId, memberId, acceptedAt, JSON.stringify(payload)],
    );

    const detail = await getProjectAgentWork(db, {
      projectId,
      agentId: reportAgentId,
      userId: memberId,
      taskId,
    });

    expect(detail.closures.items).toHaveLength(2);
    const byId = new Map(
      detail.closures.items.map((item) => [item.activityId, item]),
    );

    expect(byId.get("closure-b")).toMatchObject({
      activityId: "closure-b",
      cause: "non_code_acceptance",
      current: true,
      acceptance: {
        artifactVersion: longVersion,
        resultSha256,
        targetRevision: 1,
      },
    });
    expect(byId.get("closure-a")).toMatchObject({
      activityId: "closure-a",
      cause: "non_code_acceptance",
      current: false,
      acceptance: {
        artifactVersion: longVersion,
      },
    });
  });
}, 120_000);
