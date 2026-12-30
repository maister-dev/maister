import type { Db } from "@/lib/execution-host/db";
import type { StartedPostgresTestDb } from "./pg-container";
import type { FakeExecutionHost } from "./fake-execution-host";

import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { expect, vi } from "vitest";

import { makeIsolationApplied } from "./isolation-create-receipt";
import { completeConversationWorkspace } from "./project-agent-conversation-host";
import {
  claimConversationTurn,
  preflightConversationClaim,
} from "@/lib/agent-conversations/admission";
import { startConversationTurn } from "@/lib/agent-conversations/dispatch";
import { executionCommands, runs } from "@/lib/db/schema";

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

/** Use the canonical fake host event sink with only the Linux create proof scripted.
 * This tests Web's durable owner and event projections, not Linux confinement.
 */
export function scriptConversationHost(fake: FakeExecutionHost) {
  vi.spyOn(fake.transport, "createSession").mockImplementation(
    async (request) => {
      const sessionId = randomUUID();
      const acpSessionId = randomUUID();
      const { runId, assignmentId, assignmentEpoch } = request.fence;
      fake.sessions.set(sessionId, {
        runId,
        sessionId,
        acpSessionId,
        assignmentEpoch,
        assignmentId,
        stepId: "agent",
        sessionName: "default",
        executionWorkspaceId: request.payload.executionWorkspaceId,
        createdByCommandId: request.command.id,
        status: "live",
        steeringSupported: false,
      });
      return {
        sessionId,
        acpSessionId,
        steeringSupported: false,
        isolationApplied: {
          ...makeIsolationApplied(request, sessionId),
          driver: "linux_bwrap",
        },
      };
    },
  );
}

export async function runPrivateQuestion(
  database: StartedPostgresTestDb,
  runId: string,
) {
  const db: Db = database.db;
  const claim = await preflightConversationClaim(db, runId);
  if (!claim) throw new Error("Missing private turn claim");
  expect(await db.transaction((tx) => claimConversationTurn(tx, claim))).toBe(
    "preparing",
  );
  await completeConversationWorkspace(database, runId);
  await db.transaction(async (tx) => {
    expect(await claimConversationTurn(tx, claim)).toBe("running");
    await tx
      .update(runs)
      .set({ status: "Running", startedAt: new Date() })
      .where(eq(runs.id, runId));
  });
  await startConversationTurn(db, runId);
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
