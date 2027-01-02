import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { expect, it, vi } from "vitest";

import { previewConversation, sendConversation } from "../intake";
import {
  cancelConversationTurn,
  settleConversationFailure,
} from "../settlement";

import { seedConversationAdmission } from "@/test-support/conversation-admission";
import { raceBehindLock } from "@/test-support/fault-barriers";
import {
  holdPrivatePreparation,
  privateReply,
  runPrivateQuestion,
  scriptConversationHost,
} from "@/test-support/private-agent-execution";
import { scriptAgentTurn } from "@/test-support/fake-execution-host";
import { applyPromptOwner } from "@/lib/execution-host/prompt-owner-application";
import {
  countLiveAssignmentsForHost,
  listLiveRunIdsForHost,
} from "@/lib/execution-host/hosts";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { agentPromptOwners } from "@/lib/agents/prompt-owner";
import { executionAssignments } from "@/lib/db/schema";
import { eq, sql } from "drizzle-orm";
import { MaisterError } from "@/lib/errors";
import * as authority from "../prompt-authority";
import { turnReceipt } from "../receipts";
import * as promotionDispatch from "@/lib/scheduler/promotion-dispatch";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

it("IT-EDGE-PAC-03 serializes competing cancels, stale versions and retries before any private host effect", async () => {
  await withSelectedHostCase("private_cancel", async ({ database, root }) => {
    const db: Db = database.db;
    const { pool } = database;
    const { actor } = await seedConversationAdmission(database, root);
    const admit = async () => {
      const intent = {
        kind: "new" as const,
        scope: { kind: "general" as const },
        question: "Do we use a convention?",
        references: [],
      };
      const preview = await previewConversation(db, actor, intent);
      const { receipt } = await sendConversation(db, actor, randomUUID(), {
        intent,
        proof: preview.proof,
      });
      return {
        ...actor,
        conversationId: receipt.conversationId,
        turnId: receipt.turnId,
      };
    };
    const owner = await admit();
    const cancel = () => cancelConversationTurn(db, owner, "1");
    const hidden = { details: { reason: "conversation_resource_not_found" } };

    await expect(
      cancelConversationTurn(db, { ...owner, turnId: randomUUID() }, "1"),
    ).rejects.toMatchObject(hidden);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM runs WHERE id=$1 FOR UPDATE", [
        owner.turnId,
      ]);
      await expect(
        db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL lock_timeout='250ms'`);
          return cancelConversationTurn(
            tx,
            { ...owner, userId: randomUUID() },
            "1",
          );
        }),
      ).rejects.toMatchObject(hidden);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    await expect(cancelConversationTurn(db, owner, "2")).rejects.toMatchObject({
      details: { reason: "version_conflict" },
    });
    const settledCancels = await raceBehindLock(
      pool,
      "SELECT id FROM runs WHERE id=$1 FOR UPDATE",
      [owner.turnId],
      [cancel, cancel],
    );
    expect(settledCancels.every((r) => r.status === "fulfilled")).toBe(true);
    const responses = settledCancels.map((r) => {
      if (r.status !== "fulfilled") throw r.reason;
      return r.value;
    });
    const final = await cancel();
    expect(final).toMatchObject({
      pending: false,
      receipt: {
        turnId: owner.turnId,
        runStatus: "Abandoned",
        disposition: "cancelled",
        released: true,
      },
    });
    expect(responses.every((response) => response.receipt.released)).toBe(true);
    expect(responses[0]).toEqual(final);
    expect(responses[1]).toEqual(final);
    expect(await cancel()).toEqual(final);

    const second = await admit();
    await expect(
      cancelConversationTurn(db, { ...owner, turnId: second.turnId }, "1"),
    ).rejects.toMatchObject(hidden);
    await settleConversationFailure(db, second.turnId, "cancelled");
    const expired = await cancelConversationTurn(db, second, "1");
    expect(expired).toMatchObject({
      pending: false,
      receipt: {
        runStatus: "Abandoned",
        disposition: "cancelled",
        released: true,
      },
    });
    const result = await pool.query(
      `SELECT
      (SELECT count(*)::int FROM execution_assignments WHERE state='released') AS releases,
      (SELECT count(*)::int FROM execution_commands) AS commands,
      (SELECT count(*)::int FROM domain_events WHERE run_id=ANY($1::text[])) AS events`,
      [[owner.turnId, second.turnId]],
    );
    expect(result.rows[0]).toEqual({ releases: 2, commands: 0, events: 0 });

    const lost = await admit();
    await releaseAssignmentForRun(db, lost.turnId, "lost");
    await expect(cancelConversationTurn(db, lost, "1")).resolves.toMatchObject({
      pending: false,
      receipt: {
        runStatus: "Abandoned",
        disposition: "cancelled",
        released: true,
      },
    });

    // Stopping while workspace.prepare is actively delivering must hold the
    // assignment until workspace preparation becomes quiescent.
    const delivering = await admit();
    const { hostId } = await holdPrivatePreparation(db, delivering.turnId);
    const heldStop = await cancelConversationTurn(db, delivering, "1");
    expect(heldStop).toMatchObject({
      pending: true,
      receipt: {
        turnId: delivering.turnId,
        stopRequested: true,
        released: false,
      },
    });
    await expect(cancelConversationTurn(db, delivering, "1")).resolves.toEqual(
      heldStop,
    );
    const [stillActive] = await db
      .select({ state: executionAssignments.state })
      .from(executionAssignments)
      .where(eq(executionAssignments.runId, delivering.turnId));
    expect(stillActive.state).toBe("active");
    expect(await countLiveAssignmentsForHost(db, hostId)).toBe(1);
    expect(await listLiveRunIdsForHost(db, hostId)).toEqual([]);
  });
}, 120_000);

it("IT-EDGE-PAC-03 keeps a single outcome across cancellation, completion, revocation and repeated callbacks", async () => {
  await withSelectedHostCase("private_terminal", async ({ database, root }) => {
    const { db, pool } = database;
    const { actor, fake } = await seedConversationAdmission(database, root);
    scriptConversationHost(fake);
    for (const scenario of [
      "complete",
      "cancel",
      "race",
      "malformed",
      "config",
      "revoke",
    ] as const) {
      const intent = {
        kind: "new" as const,
        scope: { kind: "general" as const },
        question: "Explain this convention.",
        references: [],
      };
      const preview = await previewConversation(db, actor, intent);
      const { receipt } = await sendConversation(db, actor, randomUUID(), {
        intent,
        proof: preview.proof,
      });
      const { turnId, conversationId } = receipt;
      scriptAgentTurn(fake, {
        text:
          scenario === "malformed" ? "invalid" : JSON.stringify(privateReply),
      });
      const command = await runPrivateQuestion(database, turnId);
      const owner = { ...actor, turnId, conversationId };
      const version = (await turnReceipt(db, turnId)).version;
      const stop = () => cancelConversationTurn(db, owner, version);
      const apply = () =>
        applyPromptOwner({
          db,
          owners: agentPromptOwners,
          commandId: command.id,
          signal: new AbortController().signal,
        });

      if (scenario === "cancel") await stop();
      if (scenario === "revoke")
        await pool.query(
          "UPDATE users SET account_status='disabled' WHERE id=$1",
          [actor.userId],
        );
      if (scenario === "race" || scenario === "complete") {
        const competing =
          scenario === "race"
            ? await raceBehindLock<unknown>(
                pool,
                "SELECT id FROM runs WHERE id=$1 FOR UPDATE",
                [turnId],
                [stop, apply],
              )
            : await raceBehindLock(
                pool,
                "SELECT id FROM execution_commands WHERE id=$1 FOR UPDATE",
                [command.id],
                [apply, apply],
              );
        for (const contender of competing)
          if (contender.status === "rejected") throw contender.reason;
      } else if (scenario === "config") {
        const changed = vi
          .spyOn(authority, "buildAuthorizedPrompt")
          .mockRejectedValueOnce(
            new MaisterError("CONFIG", "Profile is no longer valid"),
          );
        try {
          await apply();
        } finally {
          changed.mockRestore();
        }
      } else {
        await apply();
      }
      const result = await turnReceipt(db, turnId);
      const cancelled =
        scenario === "cancel" ||
        scenario === "revoke" ||
        scenario === "config" ||
        (scenario === "race" && result.disposition === "cancelled");
      const answered = !cancelled && scenario !== "malformed";
      expect(result).toMatchObject({
        runStatus: cancelled ? "Abandoned" : "Done",
        disposition: cancelled
          ? "cancelled"
          : answered
            ? "answered"
            : "invalid_answer",
      });
      const { rows } = await pool.query(
        `SELECT t.answer_payload AS answer,a.state AS assignment
        FROM project_agent_conversation_turns t JOIN execution_assignments a ON a.run_id=t.run_id WHERE t.run_id=$1`,
        [turnId],
      );
      expect(rows).toEqual([
        {
          answer: answered ? privateReply : null,
          assignment: "released",
        },
      ]);
      if (scenario === "complete")
        expect(await stop()).toEqual({ pending: false, receipt: result });
      await apply();
      expect(await turnReceipt(db, turnId)).toEqual(result);
    }
  });
}, 120_000);

it("wakes promoteNextPending(agent) immediately after queued cancel, running cancel, and prompt settlement", async () => {
  await withSelectedHostCase("private_wake_promote", async ({ database, root }) => {
    const db: Db = database.db;
    const { actor, fake } = await seedConversationAdmission(database, root);
    scriptConversationHost(fake);
    const promoteSpy = vi
      .spyOn(promotionDispatch, "promoteNextPending")
      .mockResolvedValue({ promotedRunId: null });

    try {
      const admit = async () => {
        const intent = {
          kind: "new" as const,
          scope: { kind: "general" as const },
          question: "Explain this invariant.",
          references: [],
        };
        const preview = await previewConversation(db, actor, intent);
        const { receipt } = await sendConversation(db, actor, randomUUID(), {
          intent,
          proof: preview.proof,
        });

        return {
          ...actor,
          conversationId: receipt.conversationId,
          turnId: receipt.turnId,
        };
      };

      // 1. Queued in-tx cancel via cancelConversationTurn -> immediate agent pool wake.
      const queuedOwner = await admit();

      promoteSpy.mockClear();
      await cancelConversationTurn(db, queuedOwner, "1");
      expect(promoteSpy).toHaveBeenCalledTimes(1);
      expect(promoteSpy).toHaveBeenCalledWith({ db, pool: "agent" });

      // 2. Running turn cancel via settleConversationFailure -> completeStop -> immediate agent pool wake.
      const runningOwner = await admit();

      scriptAgentTurn(fake, { text: JSON.stringify(privateReply) });
      await runPrivateQuestion(database, runningOwner.turnId);
      promoteSpy.mockClear();
      await settleConversationFailure(db, runningOwner.turnId, "cancelled");
      expect(promoteSpy).toHaveBeenCalledTimes(1);
      expect(promoteSpy).toHaveBeenCalledWith({ db, pool: "agent" });

      // 3. Prompt settlement via applyPromptOwner (prepareConversationPrompt.afterCommit) -> immediate agent pool wake.
      const settledOwner = await admit();

      scriptAgentTurn(fake, { text: JSON.stringify(privateReply) });
      const command = await runPrivateQuestion(database, settledOwner.turnId);

      promoteSpy.mockClear();
      await applyPromptOwner({
        db,
        owners: agentPromptOwners,
        commandId: command.id,
        signal: new AbortController().signal,
      });
      expect(promoteSpy).toHaveBeenCalledTimes(1);
      expect(promoteSpy).toHaveBeenCalledWith({ db, pool: "agent" });
    } finally {
      promoteSpy.mockRestore();
    }
  });
}, 120_000);
