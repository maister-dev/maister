import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import { previewConversation, sendConversation } from "../intake";
import { turnReceipt } from "../receipts";

import { loadCandidates } from "@/lib/reconcile/candidates";
import {
  abandonRunInTransaction,
  crashRunningRun,
} from "@/lib/runs/state-transitions";
import { seedConversationAdmission } from "@/test-support/conversation-admission";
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
      const { recoverConversationTurns } = await import("../recovery");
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
