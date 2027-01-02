import "server-only";

import type { AgentTurn } from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { AgentExecution, AgentSessionStartOptions } from "./launch-types";
import type { SessionDriverRun } from "./session-workspace-prep";

import { and, eq, inArray } from "drizzle-orm";
import pino from "pino";

import { lockVaultCutover } from "@/lib/agent-memory-vault/cutover";
import { assertMemorySessionSources } from "@/lib/agent-memory-vault/injection";
import {
  assertAgentCreateNotRefused,
  claimAgentContinuation,
  recordAgentContinuationFailure,
  recordAgentDispatchIntegrityFailure,
  settleAgentContinuation,
} from "@/lib/agents/continuation-episode";
import { settleAgentCreateFailure } from "@/lib/agents/create-failure";
import { bindAgentExecution } from "@/lib/agents/execution-binding";
import { prepareAgentRunFinalization } from "@/lib/agents/finalization";
import { assertOperationalDispatchIntegrity } from "@/lib/agents/operational-context";
import { assertAgentResumeTurn } from "@/lib/agents/permission-resume";
import {
  admitAgentTurnPrompt,
  AgentPromptContinuationPending,
  AgentPromptQuarantined,
  supersedeAgentMessage,
  waitForAgentPrompt,
  type AdmittedAgentRef,
} from "@/lib/agents/prompt-owner";
import { observeOwnedAgentSession } from "@/lib/agents/session-consumer";
import { executionCommands, runSessionIncarnations } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isFencedError } from "@/lib/execution-host";
import { latestOwnedCreate } from "@/lib/execution-host/create-intent";
import { OperationalIntegrityVerifyPendingError } from "@/lib/execution-host/operational-integrity";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import {
  PromptIncarnationPending,
  waitForPromptIncarnation,
} from "@/lib/execution-host/prompt-incarnation";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import { ADMISSIBLE_PROMPT_INCARNATION_STATES } from "@/lib/execution-host/session-binding";
import {
  admitConsensusDraftPrompt,
  waitForConsensusDraftPrompt,
} from "@/lib/flows/graph/consensus/draft-prompt-owner";
import { recordRunMemoryAuthoringDelivery } from "@/lib/memory-authoring/run-context";
import {
  assertAgentQuestionMedia,
  prepareAgentQuestionMedia,
} from "@/lib/services/agent-question-media";
import { confirmAssignedQuestionPromptAccepted } from "@/lib/services/hitl/assigned-question-state";
import { materializeSpecialistInputAttachments } from "@/lib/specialist-assignments/attachments";

const log = pino({
  name: "agents-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

export type DispatchStoredAgentTurnArgs = Readonly<{
  db: ExecutionDb;
  execution: AgentExecution;
  turn: AgentTurn;
  sessionId: string;
  signal?: AbortSignal;
  specialistPlacementId?: string;
  transport?: ExecutionHosts["transport"];
  yieldOnPendingIntegrity?: boolean;
}>;

export async function prepareAgentSpecialistInputMedia(
  db: ExecutionDb,
  input: {
    turn: Pick<AgentTurn, "id" | "runId" | "variant" | "ordinal">;
    client: AgentExecution["client"];
    existingBlockCount: number;
    signal?: AbortSignal;
  },
) {
  if (input.turn.variant !== "initial" || input.turn.ordinal !== 0) {
    return { contentBlocks: [], objectIds: [] };
  }

  return materializeSpecialistInputAttachments(db, {
    client: input.client,
    runId: input.turn.runId,
    scopeKey: `agent-initial:${input.turn.runId}:${input.turn.id}`,
    existingBlockCount: input.existingBlockCount,
    signal: input.signal,
  });
}

export async function dispatchStoredAgentTurn(
  args: DispatchStoredAgentTurnArgs,
): Promise<void> {
  const {
    db,
    execution,
    turn,
    sessionId,
    signal,
    specialistPlacementId,
    transport,
    yieldOnPendingIntegrity,
  } = args;

  signal?.throwIfAborted();
  const draft = turn.variant === "consensus_draft";

  observeOwnedAgentSession(
    db,
    execution,
    turn,
    sessionId,
    signal,
    specialistPlacementId,
  );
  await waitForPromptIncarnation(db, execution.client, sessionId, signal);
  try {
    await assertOperationalDispatchIntegrity(db, turn.runId, {
      verifyPhase: "pre_prompt",
      assignmentId: execution.client.assignment.id,
      dispatchKey: `pre_prompt:${execution.client.assignment.id}:${turn.id}`,
      yieldWhenPending: yieldOnPendingIntegrity,
      ...(transport ? { transport } : {}),
      signal,
    });
  } catch (error) {
    if (error instanceof OperationalIntegrityVerifyPendingError) throw error;
    if (
      await recordAgentDispatchIntegrityFailure(
        db,
        {
          runId: turn.runId,
          assignmentId: execution.client.assignment.id,
          turnId: turn.id,
          hostSessionId: sessionId,
        },
        error,
      )
    )
      return;
    throw error;
  }
  const recipient = { turn, client: execution.client };
  const resources = await prepareAgentQuestionMedia(db, recipient, signal);
  const specialistMedia = await prepareAgentSpecialistInputMedia(db, {
    turn,
    client: execution.client,
    existingBlockCount: 1 + (resources?.length ?? 0),
    signal,
  });
  const allMediaBlocks = [
    ...(resources ?? []).map(({ objectId, name, mimeType }) => ({
      type: "runtime_object" as const,
      objectId,
      name,
      mimeType,
    })),
    ...specialistMedia.contentBlocks,
  ];
  const handle = await execution.client.prompt(
    sessionId,
    {
      stepId: "agent",
      prompt: turn.prompt,
      ...(allMediaBlocks.length > 0 && {
        contentBlocks: [
          { type: "text" as const, text: turn.prompt },
          ...allMediaBlocks,
        ],
      }),
    },
    {
      admitOwner: async (tx) => {
        if (resources) await assertAgentQuestionMedia(tx, recipient, resources);
        if (specialistMedia.objectIds.length > 0) {
          await assertRuntimeObjectsReferenceable(
            tx,
            specialistMedia.objectIds,
          );
        }

        return draft
          ? admitConsensusDraftPrompt(tx, execution.client, sessionId, turn.id)
          : admitAgentTurnPrompt(tx, execution.client, sessionId, turn.id);
      },
    },
  );

  await confirmAssignedQuestionPromptAccepted(db, {
    runId: turn.runId,
    turnId: turn.id,
    variant: turn.variant,
    commandId: handle.commandId,
  });

  if (turn.prompt.includes("## MAIster memory-authoring ("))
    await recordRunMemoryAuthoringDelivery(
      db,
      turn.runId,
      handle.commandId,
      turn.prompt,
    );
  await (draft ? waitForConsensusDraftPrompt : waitForAgentPrompt)(
    db,
    execution.client,
    handle.commandId,
    signal,
  );
  // R07: If initial startAsyncPrompt returned in reconciliation_required and
  // waitForAgentPrompt subsequently reconciled acceptance/completion, confirm now.
  await confirmAssignedQuestionPromptAccepted(db, {
    runId: turn.runId,
    turnId: turn.id,
    variant: turn.variant,
    commandId: handle.commandId,
  });
}

/** ADR-184 amendment 2026-09-28: a prompt quarantined with no terminal
 * evidence has no writer left — no feed will settle it and its owner never
 * applies — so the driver that meets it ends the run. The session is stopped
 * first: nothing reaps a live session under a `Crashed` agent run. A stop the
 * host cannot confirm, or one a newer generation fences, leaves the run to
 * the next driver; any other refusal means the session is already gone. */
export async function endQuarantinedAgentRun(
  db: ExecutionDb,
  hosts: ExecutionHosts,
  commandId: string,
): Promise<void> {
  const [command] = await db
    .select()
    .from(executionCommands)
    .where(eq(executionCommands.id, commandId));

  if (!command) return;
  const logContext = {
    runId: command.runId,
    commandId,
    causeCode: command.applicationError?.causeCode ?? null,
  };

  if (command.targetSessionId) {
    try {
      const client = await hosts.forAssignment({
        id: command.executionAssignmentId,
      });

      await client.deleteSession(command.targetSessionId);
    } catch (err) {
      if (
        isFencedError(err) ||
        (isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE")
      ) {
        log.warn(logContext, "agent-prompt-quarantine-stop-unconfirmed");

        return;
      }
    }
  }
  const prepared = await prepareAgentRunFinalization(command.runId, "Crashed", {
    db,
    reason: "owner_poisoned",
    closeOpenHitl: true,
  });
  const application = await db.transaction(async (tx: ExecutionDb) => {
    const applied = await prepared.apply(tx);

    if (applied.finalized)
      await supersedeAgentMessage(
        tx,
        command.ownerRef as AdmittedAgentRef,
        command.id,
      );

    return applied;
  });

  await prepared.afterCommit(application);
  log.error(
    { ...logContext, finalized: application.finalized },
    "agent-prompt-quarantined",
  );
}

export async function driveRetainedAgentTurn(args: {
  db: ExecutionDb;
  hosts: ExecutionHosts;
  run: SessionDriverRun;
  runId: string;
  agentTurn: AgentTurn;
  assignmentId: string | null;
  specialistPlacementId: string | undefined;
  opts: AgentSessionStartOptions;
}): Promise<boolean> {
  const {
    db,
    hosts,
    run,
    runId,
    agentTurn,
    assignmentId,
    specialistPlacementId,
    opts,
  } = args;
  const execution = await bindAgentExecution(hosts, runId, assignmentId);

  try {
    await assertAgentResumeTurn(db, agentTurn, execution.client.assignment);
  } catch (error) {
    if (
      run.agentKind !== "operational" ||
      !run.projectId ||
      agentTurn.variant !== "resume" ||
      agentTurn.commandId ||
      !isMaisterError(error) ||
      error.details?.reason !== "prompt_owner_invariant"
    )
      throw error;
    const claim = await claimAgentContinuation(db, {
      runId,
      assignmentId: execution.client.assignment.id,
      logicalKey: agentTurn.logicalKey,
    });

    if (!claim) return true;
    if (claim.state === "settlement") {
      await settleAgentContinuation(db, hosts, claim);
    } else {
      await recordAgentContinuationFailure(db, claim, error, null, {
        runId,
        stage: "resume_source",
      });
    }

    return true;
  }
  if (!agentTurn.commandId && !run.companyId)
    await db.transaction(async (tx: ExecutionDb) => {
      if ((await lockVaultCutover(tx)) !== null)
        await assertMemorySessionSources(tx, runId);
    });
  if (agentTurn.commandId) {
    // R07: Crash recovery after markAccepted must also settle continuation_outcome
    // if the process crashed before post-acceptance confirmation committed.
    await confirmAssignedQuestionPromptAccepted(db, {
      runId: agentTurn.runId,
      turnId: agentTurn.id,
      variant: agentTurn.variant,
      commandId: agentTurn.commandId,
    });
    const [command] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, agentTurn.commandId));

    if (command?.targetSessionId)
      observeOwnedAgentSession(
        db,
        execution,
        agentTurn,
        command.targetSessionId,
        opts.signal,
        specialistPlacementId,
      );
    // A re-driven consensus draft must apply through the draft registry;
    // the ordinary agent owner refuses the variant and poisons the turn.
    await (
      agentTurn.variant === "consensus_draft"
        ? waitForConsensusDraftPrompt
        : waitForAgentPrompt
    )(db, execution.client, agentTurn.commandId, opts.signal);
    await confirmAssignedQuestionPromptAccepted(db, {
      runId: agentTurn.runId,
      turnId: agentTurn.id,
      variant: agentTurn.variant,
      commandId: agentTurn.commandId,
    });

    return true;
  }
  if (run.status !== "Running") return true;
  const createOwner = {
    variant: "agent" as const,
    turnId: agentTurn.id,
    promptOrdinal: agentTurn.ordinal,
  };
  const originalCreate = await latestOwnedCreate(db, {
    runId,
    assignmentId: execution.client.assignment.id,
    owner: createOwner,
  });

  if (originalCreate) {
    try {
      const session = await execution.client.createOwnedSession(
        createOwner,
        async () => {
          throw new MaisterError(
            "CONFLICT",
            "retained agent creation lost its original request",
            {
              details: {
                runId,
                turnId: createOwner.turnId,
                commandId: originalCreate.id,
              },
            },
          );
        },
        run.agentKind === "operational" && run.projectId
          ? {
              assertCommit: (tx) =>
                assertAgentCreateNotRefused(
                  tx,
                  runId,
                  execution.client.assignment.id,
                ),
            }
          : undefined,
      );

      await dispatchStoredAgentTurn({
        db,
        execution,
        turn: agentTurn,
        sessionId: session.sessionId,
        signal: opts.signal,
        specialistPlacementId,
        transport: hosts.transport,
        yieldOnPendingIntegrity: opts.yieldOnPendingIntegrity,
      });
    } catch (error) {
      if (error instanceof AgentPromptQuarantined) throw error;
      if (
        isFencedError(error) ||
        error instanceof SessionCreatePending ||
        error instanceof AgentPromptContinuationPending ||
        error instanceof PromptIncarnationPending ||
        error instanceof OperationalIntegrityVerifyPendingError
      ) {
        log.warn(
          { runId, turnId: agentTurn.id, commandId: originalCreate.id },
          "agent create continuation retained for recovery",
        );

        return true;
      }
      if (await settleAgentCreateFailure(db, execution.client, agentTurn))
        return true;
      throw error;
    }

    return true;
  }
  const [live]: Array<{ hostSessionId: string }> = await db
    .select({ hostSessionId: runSessionIncarnations.hostSessionId })
    .from(runSessionIncarnations)
    .where(
      and(
        eq(runSessionIncarnations.runSessionId, agentTurn.runSessionId ?? ""),
        eq(runSessionIncarnations.executionAssignmentId, assignmentId ?? ""),
        inArray(runSessionIncarnations.state, [
          ...ADMISSIBLE_PROMPT_INCARNATION_STATES,
        ]),
      ),
    )
    .limit(1);

  if (live) {
    await dispatchStoredAgentTurn({
      db,
      execution,
      turn: agentTurn,
      sessionId: live.hostSessionId,
      signal: opts.signal,
      specialistPlacementId,
      transport: hosts.transport,
      yieldOnPendingIntegrity: opts.yieldOnPendingIntegrity,
    });

    return true;
  }

  return false;
}
