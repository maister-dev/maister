import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import { previewConversation, sendConversation } from "../intake";
import { turnReceipt } from "../receipts";
import { startConversationTurn } from "../dispatch";
import { recoverConversationTurns } from "../recovery";

import { loadCandidates } from "@/lib/reconcile/candidates";
import {
  abandonRunInTransaction,
  crashRunningRun,
} from "@/lib/runs/state-transitions";
import { seedConversationAdmission } from "@/test-support/conversation-admission";
import {
  claimPrivateQuestion,
  privateReply,
  scriptConversationHost,
  waitForPrivatePrompt,
} from "@/test-support/private-agent-execution";
import { scriptAgentTurn } from "@/test-support/fake-execution-host";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

it("IT-EDGE-PAC-03 excludes private turns from generic reconciliation and retires expired and revoked turns despite locked peers", async () => {
  await withSelectedHostCase(
    "conversation_sweep",
    async ({ database, root }) => {
      const { actor } = await seedConversationAdmission(database, root);
      const { db, pool } = database;
      const intent = {
        kind: "new",
        scope: { kind: "general" },
        question: "Review queue",
        references: [],
      } as const;
      const request = { ...intent, references: [] };
      const send = async () => {
        const { proof } = await previewConversation(db, actor, request);
        const { receipt } = await sendConversation(db, actor, randomUUID(), {
          intent: request,
          proof,
        });
        return receipt.turnId;
      };
      const blocked = await send();
      const revoked = await send();
      await pool.query(`CREATE FUNCTION seed_past_queue() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.queue_deadline_at:=now()-interval '1 second'; RETURN NEW; END $$;
      CREATE TRIGGER a_clock BEFORE INSERT ON project_agent_conversation_turns FOR EACH ROW EXECUTE FUNCTION seed_past_queue()`);
      const expired = await send();
      await pool.query(
        "DROP TRIGGER a_clock ON project_agent_conversation_turns",
      );
      const active = await send();
      await pool.query("UPDATE runs SET status='Running' WHERE id=$1", [
        active,
      ]);
      await pool.query(
        "UPDATE project_agent_conversation_turns SET disposition='running',exec_deadline_at=now()-interval '1 second' WHERE run_id=$1",
        [active],
      );
      expect((await loadCandidates(db)).map((c) => c.runId)).not.toContain(
        active,
      );
      expect(
        await crashRunningRun(active, "agent-session-gone", { db }),
      ).toMatchObject({ ok: false });
      expect(
        await db.transaction((tx) => abandonRunInTransaction(tx, blocked)),
      ).toBe(false);
      const lock = await pool.connect();
      try {
        await lock.query("BEGIN");
        await lock.query("SELECT id FROM runs WHERE id=$1 FOR UPDATE", [
          blocked,
        ]);
        await pool.query(
          "UPDATE users SET account_status='disabled' WHERE id=$1",
          [actor.userId],
        );
        await Promise.all([
          recoverConversationTurns(db),
          recoverConversationTurns(db),
        ]);
        expect(await turnReceipt(db, blocked)).toMatchObject({
          runStatus: "Pending",
          stopRequested: false,
        });
        for (const [id, disposition] of [
          [expired, "queue_expired"],
          [revoked, "cancelled"],
          [active, "exec_expired"],
        ]) {
          expect(await turnReceipt(db, id)).toMatchObject({
            runStatus: "Abandoned",
            released: true,
            disposition,
          });
        }
      } finally {
        await lock.query("ROLLBACK");
        lock.release();
      }
      await recoverConversationTurns(db);
      expect(await turnReceipt(db, blocked)).toMatchObject({
        runStatus: "Abandoned",
        released: true,
      });
      expect(
        (
          await pool.query(
            `SELECT
        (SELECT count(*)::int FROM execution_commands) AS commands,
        (SELECT count(*)::int FROM domain_events WHERE run_id=ANY($1::text[])) AS events,
        (SELECT count(*)::int FROM execution_assignments WHERE state='active') AS active`,
            [[blocked, revoked, expired, active]],
          )
        ).rows[0],
      ).toEqual({ commands: 0, events: 0, active: 0 });
    },
  );
}, 120_000);

it("IT-EDGE-PAC-03 recovers a live dispatch without cancelling its winning prompt or starting another session", async () => {
  await withSelectedHostCase(
    "conversation_dispatch",
    async ({ database, root }) => {
      const { db, pool } = database;
      const { actor, fake } = await seedConversationAdmission(database, root);
      const intent = {
        kind: "new" as const,
        scope: { kind: "general" as const },
        question: "What are the project conventions?",
        references: [],
      };
      const { proof } = await previewConversation(db, actor, intent);
      const { receipt } = await sendConversation(db, actor, randomUUID(), {
        intent,
        proof,
      });
      const { turnId } = receipt;
      scriptConversationHost(fake);
      scriptAgentTurn(fake, { text: JSON.stringify(privateReply) });
      await claimPrivateQuestion(database, turnId);
      // A concurrent create has the Run and must still be able to take its
      // thread lock while the dispatch reader waits for the same Run.
      const creator = await pool.connect();
      let dispatch: Promise<void> | undefined;
      try {
        await creator.query("BEGIN");
        const {
          rows: [owner],
        } = await creator.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid FROM runs WHERE id=$1 FOR NO KEY UPDATE",
          [turnId],
        );
        dispatch = startConversationTurn(db, turnId);
        await expect
          .poll(async () => {
            const waiting = await pool.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))",
              [owner.pid],
            );
            return waiting.rowCount;
          })
          .toBe(1);
        const thread = await creator.query(
          "SELECT 1 FROM project_agent_conversations WHERE id=$1 FOR NO KEY UPDATE NOWAIT",
          [receipt.conversationId],
        );
        expect(thread.rowCount).toBe(1);
      } finally {
        await creator.query("ROLLBACK");
        creator.release();
        await Promise.all([dispatch, recoverConversationTurns(db)]);
      }
      await waitForPrivatePrompt(db, turnId);
      expect(await turnReceipt(db, turnId)).toMatchObject({
        stopRequested: false,
        disposition: "running",
        runStatus: "Running",
      });
      const { rows } = await pool.query(
        `SELECT kind FROM execution_commands
       WHERE run_id=$1 AND kind IN ('session.create','session.prompt') ORDER BY kind`,
        [turnId],
      );
      expect(rows).toEqual([
        { kind: "session.create" },
        { kind: "session.prompt" },
      ]);
      expect(fake.sessions.size).toBe(1);
    },
  );
}, 120_000);
