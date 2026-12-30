import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import { previewConversation, sendConversation } from "../intake";
import {
  cancelConversationTurn,
  settleConversationFailure,
} from "../settlement";

import { seedConversationAdmission } from "@/test-support/conversation-admission";
import {
  privateReply,
  runPrivateQuestion,
  scriptConversationHost,
} from "@/test-support/private-agent-execution";
import { scriptAgentTurn } from "@/test-support/fake-execution-host";
import { applyPromptOwner } from "@/lib/execution-host/prompt-owner-application";
import { agentPromptOwners } from "@/lib/agents/prompt-owner";
import { turnReceipt } from "../receipts";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

it("IT-EDGE-PAC-03 serializes competing cancels, stale versions and retries before any private host effect", async () => {
  await withSelectedHostCase("private_cancel", async ({ database, root }) => {
    const { db, pool } = database;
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
    await expect(
      cancelConversationTurn(db, { ...owner, userId: randomUUID() }, "1"),
    ).rejects.toMatchObject(hidden);
    await expect(cancelConversationTurn(db, owner, "2")).rejects.toMatchObject({
      details: { reason: "version_conflict" },
    });
    const responses = await Promise.all([cancel(), cancel()]);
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
    expect(responses.some((response) => response.receipt.released)).toBe(true);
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
      "malformed",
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
      await apply();
      const result = await turnReceipt(db, turnId);
      const cancelled = scenario === "cancel" || scenario === "revoke";
      expect(result).toMatchObject({
        runStatus: cancelled ? "Abandoned" : "Done",
        disposition: cancelled
          ? "cancelled"
          : scenario === "complete"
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
          answer: scenario === "complete" ? privateReply : null,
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
