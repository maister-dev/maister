import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, inArray } from "drizzle-orm";
import pino from "pino";

import {
  assertConversationPromptCurrent,
  buildAuthorizedPrompt,
} from "./prompt-authority";
import { conversationRefusal } from "./http-errors";
import { requireConversationReadiness } from "./profile";

import { conversationEnforcementProfile } from "../../../runtime/conversation-session";
import {
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { admitInitialAgentPrompt } from "@/lib/agents/initial-prompt-admission";
import { executionCommands, runSessionIncarnations } from "@/lib/db/schema";
import { getActiveAssignment } from "@/lib/execution-host/assignments";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import { redactPrivateLogger } from "@/lib/execution-host/private-logger";
import { PromptIncarnationPending } from "@/lib/execution-host/prompt-incarnation";
import { ADMISSIBLE_PROMPT_INCARNATION_STATES } from "@/lib/execution-host/session-binding";

const log = pino({
  name: "private-agent-dispatch",
  level: process.env.LOG_LEVEL ?? "info",
});

/** Recover the original launch by its immutable assignment and generation. Durable prompt delivery
 * and owner application continue through the ordinary execution command worker. */
export async function startConversationTurn(
  db: Db,
  runId: string,
): Promise<void> {
  const issued = await db
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        eq(executionCommands.kind, "session.prompt"),
      ),
    )
    .limit(1);
  if (issued.length) return;
  const assignment = await getActiveAssignment(db, runId);
  if (!assignment || assignment.epoch !== 1 || !assignment.executionWorkspaceId)
    throw conversationRefusal("execution_host_unavailable");

  const current = await db.transaction((tx) =>
    buildAuthorizedPrompt(tx, runId),
  );
  if (current.status !== "Running" || current.disposition !== "running")
    throw conversationRefusal("turn_not_active");
  const { profile, prompt, conversationId } = current;
  const ready = await requireConversationReadiness(db, profile);
  if (ready.hostId !== assignment.executionHostId)
    throw conversationRefusal("execution_host_unavailable");
  const { client } = await createExecutionHosts({
    db,
    logger: redactPrivateLogger(log),
  }).executionFor(runId, {
    assignmentId: assignment.id,
  });
  const snapshot = profile.resolution.runnerSnapshot;
  const owner = {
    variant: "project_agent_conversation",
    turnRunId: runId,
    conversationId,
    promptOrdinal: 0,
  } as const;
  const assertCommit = (tx: Db) =>
    assertConversationPromptCurrent(tx, runId, prompt);
  try {
    const { hostSessionId } = await client.createOwnedSession(
      owner,
      async () => ({
        purpose: "project_agent_conversation",
        sessionName: "default",
        agentKind: "code_delivery",
        stepId: "agent",
        reapOnEndTurn: true,
        runner: runnerSupervisorInput({ snapshot }),
        executor: runnerExecutorInput(snapshot),
        enforcementProfile: conversationEnforcementProfile(),
      }),
      { assertCommit },
    );

    const beforePrompt = await requireConversationReadiness(db, profile);
    if (beforePrompt.profileDigest !== ready.profileDigest)
      throw conversationRefusal("preview_mismatch");
    await client.prompt(
      hostSessionId,
      { prompt, stepId: "agent" },
      {
        admitOwner: async (tx) => {
          const [incarnation] = await tx
            .select({ id: runSessionIncarnations.id })
            .from(runSessionIncarnations)
            .where(
              and(
                eq(runSessionIncarnations.executionHostId, ready.hostId),
                eq(runSessionIncarnations.executionAssignmentId, assignment.id),
                eq(runSessionIncarnations.hostSessionId, hostSessionId),
                inArray(runSessionIncarnations.state, [
                  ...ADMISSIBLE_PROMPT_INCARNATION_STATES,
                ]),
              ),
            )
            .for("share");
          if (!incarnation)
            throw new PromptIncarnationPending({
              runId,
              assignmentId: assignment.id,
              hostSessionId,
            });
          return admitInitialAgentPrompt(tx, client, hostSessionId);
        },
      },
    );
    log.info({ state: "admitted", ordinal: 0 }, "Private prompt admitted");
  } catch (error) {
    if (
      error instanceof SessionCreatePending ||
      error instanceof PromptIncarnationPending
    ) {
      log.debug(
        { state: "pending" },
        "Private session awaiting ownership receipt",
      );
      return;
    }
    throw error;
  }
}
