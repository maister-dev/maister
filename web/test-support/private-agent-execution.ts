import type { Db } from "@/lib/execution-host/db";
import type { StartedPostgresTestDb } from "./pg-container";

import { and, eq } from "drizzle-orm";
import { expect } from "vitest";

import {
  claimConversationTurn,
  preflightConversationClaim,
} from "@/lib/agent-conversations/admission";
import { startConversationTurn } from "@/lib/agent-conversations/dispatch";
import { claimDelivering } from "@/lib/execution-host/commands";
import { executionCommands, runs } from "@/lib/db/schema";

import { completeConversationWorkspace } from "./project-agent-conversation-host";

export const privateReply = {
  version: 1,
  facts: [],
  rationale: [],
  interpretations: [],
  missingEvidence: [],
  suggestions: [],
  generalAdvice: "Review the current project conventions.",
  clarification: null,
};

export { scriptConversationHost } from "./controlled-conversation-host";

export async function runPrivateQuestion(
  database: StartedPostgresTestDb,
  runId: string,
) {
  await claimPrivateQuestion(database, runId);
  await startConversationTurn(database.db, runId);
  return waitForPrivatePrompt(database.db, runId);
}

async function preparePrivateQuestion(db: Db, runId: string) {
  const claim = await preflightConversationClaim(db, runId);

  if (!claim) throw new Error("Missing private turn claim");
  expect(await db.transaction((tx) => claimConversationTurn(tx, claim))).toBe(
    "preparing",
  );
  return claim;
}

/** Pause after the real delivery CAS, before any private workspace receipt. */
export async function holdPrivatePreparation(db: Db, runId: string) {
  const claim = await preparePrivateQuestion(db, runId);
  const [command] = await db
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        eq(executionCommands.kind, "workspace.prepare"),
      ),
    );

  expect((await claimDelivering(db, command.id, 0)).changed).toBe(true);
  return claim;
}

export async function claimPrivateQuestion(
  database: StartedPostgresTestDb,
  runId: string,
) {
  const db: Db = database.db;
  const claim = await preparePrivateQuestion(db, runId);
  await completeConversationWorkspace(database, runId);
  await db.transaction(async (tx) => {
    expect(await claimConversationTurn(tx, claim)).toBe("running");
    await tx
      .update(runs)
      .set({ status: "Running", startedAt: new Date() })
      .where(eq(runs.id, runId));
  });
}

export async function waitForPrivatePrompt(db: Db, runId: string) {
  const command = async () => {
    const [row] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "session.prompt"),
        ),
      );

    return row;
  };

  await expect
    .poll(async () => (await command())?.state, { timeout: 5000 })
    .toEqual("succeeded");

  return command();
}
