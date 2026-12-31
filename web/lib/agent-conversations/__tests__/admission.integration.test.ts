import { randomUUID } from "node:crypto";

import { expect, it, vi } from "vitest";

import { previewConversation, sendConversation } from "../intake";

import { readBindingImpact } from "@/lib/agents/binding-review";
import { detachAgent } from "@/lib/agents/project-links";
import { seedAcceptedReport } from "@/test-support/agent-completion";
import {
  activateConversationAdmission,
  seedConversationAdmission,
} from "@/test-support/conversation-admission";
import { seedOfflineAgentProject } from "@/test-support/offline-agent-admission";
import { raceBehindLock } from "@/test-support/conversation-concurrency";
import { poll } from "@/test-support/durable-workers-ledger";
import { declareCurrentTestDatabaseWriter } from "@/test-support/pg-container";
import { withSelectedHostCase } from "@/test-support/selected-host-case";
import { expectWebApiContract } from "@/test-support/web-api-contract";

const question = {
  kind: "new" as const,
  scope: { kind: "general" as const },
  question: "Can we discuss conventions?",
  references: [],
};
const mismatch = { details: { reason: "idempotency_payload_mismatch" } };

it("IT-EDGE-PAC-07 serializes duplicate sends and replay under the original link without minting capacity or task attempts", async () => {
  await withSelectedHostCase(
    "private_admission",
    async ({ database, root }) => {
      const { actor, host } = await seedConversationAdmission(database, root);
      const { db, pool } = database;
      const count = async () =>
        (
          await pool.query(
            `SELECT
      (SELECT count(*)::int FROM project_agent_conversations) AS threads,
      (SELECT count(*)::int FROM project_agent_conversation_turns) AS turns,
      (SELECT count(*)::int FROM runs WHERE agent_conversation_id IS NOT NULL) AS runs,
      (SELECT count(*)::int FROM run_sessions) AS sessions,
      (SELECT count(*)::int FROM execution_assignments WHERE execution_host_id=$1 AND state='active') AS assignments,
      (SELECT count(*)::int FROM task_launch_intents) AS launches`,
            [host.id],
          )
        ).rows[0];
      const before = await count();
      const preview = await previewConversation(db, actor, question);
      expectWebApiContract("ProjectAgentConversationPreview", preview);
      expect(await count()).toEqual(before);
      await pool.query(`CREATE FUNCTION refuse_private_placement() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'interrupted placement'; END $$;
        CREATE TRIGGER refuse_placement BEFORE INSERT ON execution_assignments FOR EACH ROW EXECUTE FUNCTION refuse_private_placement()`);
      await expect(
        sendConversation(db, actor, randomUUID(), {
          intent: question,
          proof: preview.proof,
        }),
      ).rejects.toThrow();
      expect(await count()).toEqual(before);
      await pool.query(
        "DROP TRIGGER refuse_placement ON execution_assignments",
      );
      const key = randomUUID();
      const request = { intent: question, proof: preview.proof };
      const submit = () => sendConversation(db, actor, key, request);
      const settledResponses = await raceBehindLock(
        pool,
        "SELECT id FROM projects WHERE id=$1 FOR UPDATE",
        [actor.projectId],
        [submit, submit],
      );
      expect(settledResponses.every((r) => r.status === "fulfilled")).toBe(
        true,
      );
      const responses = settledResponses.map((r) => {
        if (r.status !== "fulfilled") throw r.reason;
        return r.value;
      });
      expect(responses.map((r) => r.replayed).sort()).toEqual([false, true]);
      const { receipt } = responses[0];
      expectWebApiContract("ProjectAgentConversationTurnReceipt", receipt);
      expect(responses[1].receipt).toEqual(receipt);
      expect(receipt).toMatchObject({
        version: "1",
        runStatus: "Pending",
        disposition: "queued",
        released: false,
        stopRequested: false,
      });
      const one = {
        threads: 1,
        turns: 1,
        runs: 1,
        sessions: 1,
        assignments: 1,
        launches: 0,
      };
      expect(await count()).toEqual(one);
      const alternate = {
        ...question,
        question: "Can we discuss conventions again?",
      };
      const alternatePreview = await previewConversation(db, actor, alternate);
      const contested = randomUUID();
      const attempts = await raceBehindLock(
        pool,
        "SELECT id FROM projects WHERE id=$1 FOR UPDATE",
        [actor.projectId],
        [
          () => sendConversation(db, actor, contested, request),
          () =>
            sendConversation(db, actor, contested, {
              intent: alternate,
              proof: alternatePreview.proof,
            }),
        ],
      );
      expect(attempts.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect(attempts.find((x) => x.status === "rejected")).toMatchObject({
        reason: mismatch,
      });
      const two = {
        threads: 2,
        turns: 2,
        runs: 2,
        sessions: 2,
        assignments: 2,
        launches: 0,
      };
      expect(await count()).toEqual(two);
      await expect(
        sendConversation(db, actor, key, {
          ...request,
          intent: { ...question, question: "Other question" },
        }),
      ).rejects.toMatchObject(mismatch);
      await pool.query(
        "UPDATE project_agent_conversations SET version=version+1 WHERE id=$1",
        [receipt.conversationId],
      );
      const clock = vi
        .spyOn(Date, "now")
        .mockReturnValue(Date.parse(preview.expiresAt) + 1);
      try {
        await expect(submit()).resolves.toMatchObject({
          replayed: true,
          receipt: { ...receipt, version: "2" },
        });
      } finally {
        clock.mockRestore();
      }
      await pool.query(
        "UPDATE agent_project_links SET link_revision=link_revision+1,prompt_override='Changed' WHERE id=$1",
        [actor.agentLinkId],
      );
      await expect(
        sendConversation(db, actor, randomUUID(), request),
      ).rejects.toMatchObject({ details: { reason: "preview_mismatch" } });
      expect(await count()).toEqual(two);
      await pool.query("DELETE FROM agent_project_links WHERE id=$1", [
        actor.agentLinkId,
      ]);
      await expect(submit()).rejects.toMatchObject({
        details: { reason: "conversation_resource_not_found" },
      });
      await pool.query(
        "INSERT INTO agent_project_links(id,agent_id,project_id) VALUES($1,$2,$3)",
        [randomUUID(), actor.agentId, actor.projectId],
      );
      const replacement = await previewConversation(db, actor, question);
      const sameKey = () =>
        sendConversation(db, actor, key, {
          intent: question,
          proof: replacement.proof,
        });
      const next = await sameKey();
      expect(next.replayed).toBe(false);
      expect(next.receipt.conversationId).not.toBe(receipt.conversationId);
      expect(await sameKey()).toEqual({ ...next, replayed: true });
      await pool.query(
        "UPDATE projects SET archived_at=clock_timestamp() WHERE id=$1",
        [actor.projectId],
      );
      await expect(submit()).rejects.toMatchObject({
        details: { reason: "conversation_resource_not_found" },
      });
      await pool.query("UPDATE projects SET archived_at=NULL WHERE id=$1", [
        actor.projectId,
      ]);
      await pool.query(
        "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
        [actor.projectId, actor.userId],
      );
      await expect(submit()).rejects.toMatchObject({
        details: { reason: "conversation_resource_not_found" },
      });
      await pool.query(
        "UPDATE users SET account_status='disabled' WHERE id=$1",
        [actor.userId],
      );
      await expect(submit()).rejects.toMatchObject({
        details: { reason: "conversation_resource_not_found" },
      });
    },
  );
}, 120_000);

it("IT-EDGE-PAC-07 defers a locked primary without deadlocking detach or sending under a replaced attachment", async () => {
  await withSelectedHostCase("private_detach", async ({ database, root }) => {
    const { db, pool } = database;
    vi.stubEnv("AUTH_SECRET", randomUUID());
    await declareCurrentTestDatabaseWriter(database);
    const fixture = await seedOfflineAgentProject(database, root);
    const { userId, agentId, projectId, runnerId } = fixture;
    const agentLinkId = (
      await pool.query(
        "UPDATE agent_project_links SET task_participation='manual',link_revision=link_revision+1 WHERE project_id=$1 AND agent_id=$2 RETURNING id",
        [projectId, agentId],
      )
    ).rows[0].id;
    const slug = (
      await pool.query("SELECT slug FROM projects WHERE id=$1", [projectId])
    ).rows[0].slug;
    const { taskId, runId } = await seedAcceptedReport(
      database,
      {
        slug,
        projectId,
        runnerId,
        memberId: userId,
        reportAgentId: agentId,
        reportLinkId: agentLinkId,
      },
      2,
    );
    const { actor } = await activateConversationAdmission(database, fixture);
    const intent = {
      ...question,
      scope: { kind: "completed_attempt" as const, taskId, runId },
    };
    const { proof } = await previewConversation(db, actor, intent);
    const key = randomUUID();
    const send = () => sendConversation(db, actor, key, { intent, proof });
    const { guard } = await readBindingImpact(db, actor);
    const connection = await pool.connect();
    let detach: Promise<unknown> | undefined;
    try {
      await connection.query("BEGIN");
      await connection.query("SELECT id FROM runs WHERE id=$1 FOR UPDATE", [
        runId,
      ]);
      const conflict = { details: { reason: "version_conflict" } };
      await expect(send()).rejects.toMatchObject(conflict);
      detach = detachAgent(
        {
          projectId,
          agentId,
          actorUserId: userId,
          clearAssignedTasks: true,
          review: guard,
        },
        db,
      );
      await poll(
        async () => {
          await connection.query("SELECT pg_stat_clear_snapshot()");
          const { rows } = await connection.query(`
          SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
          return rows.length === 1 ? true : null;
        },
        10_000,
        "detach waiting for the primary Run",
        25,
      );
      await expect(send()).rejects.toMatchObject(conflict);
    } finally {
      await connection.query("ROLLBACK");
      connection.release();
      await detach;
    }
    await expect(send()).rejects.toMatchObject({
      details: { reason: "conversation_resource_not_found" },
    });
    expect(
      (
        await pool.query(
          "SELECT id FROM runs WHERE agent_conversation_id IS NOT NULL",
        )
      ).rows,
    ).toEqual([]);
  });
}, 120_000);
