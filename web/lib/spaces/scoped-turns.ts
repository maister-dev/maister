import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { RunnerCatalogEntry } from "@/lib/acp-runners/resolve";
import type { BoundClient, ExecutionHosts } from "@/lib/execution-host/client";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { PromptOwnerAdmission } from "@/lib/execution-host/ledger";
import type { PromptOwner } from "@/lib/execution-host/prompt-owner-contract";
import type {
  PreparedPromptOwner,
  PromptOwnerOutcome,
  PromptOwnerRegistry,
} from "@/lib/execution-host/prompt-owners";
import type { SpaceDb } from "./access";
import type { SpaceDiscussionTurnActionBody } from "./schemas";
import type {
  SpaceDiscussionChangeKind,
  SpaceDiscussionEventType,
  SpaceDiscussionTurnDTO,
  SpaceDiscussionTurnStatus,
} from "./types";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import pino from "pino";

import {
  assertActiveSpaceActorInTx,
  assertSpaceWritable,
  isProjectVisibleToActorInTx,
  requireSpaceRole,
  spaceNotFound,
} from "./access";
import { findVisibleProposalHead, storeSpaceProposalInTx } from "./proposals";
import {
  parseSpaceProposalReply,
  spaceProposalPrompt,
} from "./proposal-contract";
import {
  parseSpaceAskReply,
  SPACE_ASK_OPEN,
  SPACE_ASK_PROMPT,
  SPACE_MEDIA_ASK_PROMPT,
} from "./structured-ask-contract";
import { captureOptionalRunIsolation } from "@/lib/execution-isolation/optional-capture";
import { spaceUuidSchema } from "./schemas";
import {
  gatherScopedTurnContext,
  recordDeliveredSpaceAmbient,
  sourcesWithinTurnScope,
} from "./source-context";
import { checkTurnCapsInTx, verifyActorTurnGrants } from "./turn-grants";
import {
  deriveVisibilityRefs,
  evaluateVisibilityRefForViewer,
} from "./visibility-refs";
import {
  ensureSpaceLibrarianWorkspace,
  materializeSpaceLibrarianAdapterSettings,
  spaceLibrarianEnforcementProfile,
  spaceLibrarianFacadeServer,
} from "./toolset";
import {
  issueSpaceLibrarianTurnToken,
  revokeSpaceLibrarianTurnToken,
} from "./turn-authority";
import {
  SPACE_DISCUSSION_ASSISTANT_BODY_MAX,
  SPACE_LIBRARIAN_TURN_MAX_MINUTES,
} from "./types";
import { structuredAskUsesRepositoryFiles } from "@/lib/structured-ask";
import { readMediaQuestionVersion } from "@/lib/services/structured-ask-media";
import { materializeDialogueAttachmentsToHost } from "@/lib/attachments/dialogue-attachments";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import { assertConversationQuestionMedia, pinConversationAuthorMaterial, prepareConversationQuestionMedia } from "@/lib/services/conversation-question-media";
import { pinConversationWorktree } from "@/lib/services/structured-ask-references";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import {
  assertAgentCancellationExecutionQuiescent,
  hasRejectedSpaceTurnCreateEvidence,
  lockUndispatchedAgentAssignment,
  stopCurrentAgentExecution,
} from "@/lib/agents/execution-quiescence";
import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { projectRolesForActions } from "@/lib/authz";
import { HYBRID_RANKER_VERSION } from "@/lib/brain/hybrid-search";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  createExecutionHosts,
  releaseAssignmentForRun,
} from "@/lib/execution-host";
import { markFailed } from "@/lib/execution-host/commands";
import { executionDataPlaneModeForHost } from "@/lib/execution-host/data-plane-capabilities";
import { mintPlacement } from "@/lib/execution-host/placement";
import {
  createPromptOwnerRegistry,
  definePromptOwnerAdapter,
  PromptOwnerInvariantError,
} from "@/lib/execution-host/prompt-owners";
import { localHost } from "@/lib/execution-host/resolver";
import {
  ADMISSIBLE_PROMPT_INCARNATION_STATES,
  lockCurrentSessionAssignment,
  staleSessionBinding,
} from "@/lib/execution-host/session-binding";
import {
  librarianRunnerIneligibility,
  readLibrarianSettings,
} from "@/lib/librarian/settings";
import { agentMessageText } from "@/lib/run-transcript/agent-text";

const log = pino({
  name: "spaces.scoped-turns",
  level: process.env.LOG_LEVEL ?? "info",
});

const {
  executionCommands,
  projectMembers,
  runSessionIncarnations,
  runSessions,
  runs,
  spaceDiscussionEvents,
  spaceDiscussionMessages,
  spaceDiscussions,
  spaceDiscussionTurnSources,
  spaceDiscussionTurns,
  spaceIdempotencyRecords,
  spaces,
} = schema;

export const SPACE_DISCUSSION_STEP_ID = "space_librarian";

type SpaceDiscussionRef = Extract<
  PromptOwner,
  { kind: "space_discussion_turn" }
>["ref"];

export type SpaceTurnSettlementOutcome =
  | Readonly<{ status: "completed"; reply: string; replyTruncated?: boolean }>
  | Readonly<{
      status: "failed";
      errorCode: string;
      errorReason: string;
    }>
  | Readonly<{
      status: "cancelled";
      errorCode?: string;
      errorReason?: string;
    }>
  | Readonly<{
      status: "timed_out";
      errorCode?: string;
      errorReason?: string;
    }>
  | Readonly<{
      status: "stale_scope";
      errorCode?: string;
      errorReason?: string;
    }>;

type SpaceTurnStopOutcome = NonNullable<
  (typeof spaceDiscussionTurns.$inferSelect)["stopOutcome"]
>;

export type SpaceTurnDispatchOptions = {
  hosts?: ExecutionHosts;
  now?: () => Date;
  runner?: RunnerCatalogEntry;
};

export type SpaceTurnActionOptions = SpaceTurnDispatchOptions & {
  afterCommitStop?: (turnId: string) => void;
  dispatch?: (turnId: string) => Promise<unknown> | void;
};

export type SpaceTurnSettlementResult = {
  turnId: string;
  discussionId: string;
  status: SpaceDiscussionTurnStatus;
  responseMessageId: string | null;
  runId: string | null;
};

const IDEMPOTENCY_TTL_MS = 24 * 3600_000;

function toTurnDto(
  row: typeof spaceDiscussionTurns.$inferSelect,
): SpaceDiscussionTurnDTO {
  return {
    turnId: row.id,
    discussionId: row.discussionId,
    attemptSeq: row.attemptSeq,
    retriedFromTurnId: row.retriedFromTurnId,
    status: row.status,
    scopeGeneration: row.scopeGeneration,
    contextEpoch: row.contextEpoch,
    errorReason: row.errorReason,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Global lock order: spaces (FOR UPDATE) -> space_discussions (FOR UPDATE).
 */
async function lockSpaceAndDiscussion(
  tx: SpaceDb,
  discussionId: string,
): Promise<{
  space: typeof spaces.$inferSelect | null;
  discussion: typeof spaceDiscussions.$inferSelect;
} | null> {
  const [peek] = await tx
    .select({ spaceId: spaceDiscussions.spaceId })
    .from(spaceDiscussions)
    .where(eq(spaceDiscussions.id, discussionId))
    .limit(1);

  if (!peek) return null;

  let space: typeof spaces.$inferSelect | null = null;

  if (peek.spaceId) {
    const [lockedSpace] = await tx
      .select()
      .from(spaces)
      .where(eq(spaces.id, peek.spaceId))
      .for("update");

    space = lockedSpace ?? null;
  }

  const [discussion] = await tx
    .select()
    .from(spaceDiscussions)
    .where(eq(spaceDiscussions.id, discussionId))
    .for("update");

  if (!discussion) return null;
  if (discussion.spaceId !== peek.spaceId)
    throw new MaisterError(
      "CONFLICT",
      "Discussion scope changed concurrently",
      {
        details: { reason: "scope_generation_mismatch" },
      },
    );

  return { space, discussion };
}

/**
 * Appends one pointer-only event to `space_discussion_events` and increments
 * `space_discussions.last_event_seq` atomically. Caller holds the discussion lock.
 */
export async function appendSpaceDiscussionEventInTx(
  tx: SpaceDb,
  input: {
    discussionId: string;
    eventType: SpaceDiscussionEventType;
    changeKind: SpaceDiscussionChangeKind | null;
    entityId: string | null;
    scopeGeneration: number;
    contextEpoch: number;
    occurredAt?: Date;
  },
): Promise<bigint> {
  const now = input.occurredAt ?? new Date();
  const [updated] = await tx
    .update(spaceDiscussions)
    .set({
      lastEventSeq: sql`${spaceDiscussions.lastEventSeq} + 1`,
      updatedAt: now,
    })
    .where(eq(spaceDiscussions.id, input.discussionId))
    .returning({ lastEventSeq: spaceDiscussions.lastEventSeq });

  if (!updated) {
    throw new MaisterError("PRECONDITION", "Discussion not found");
  }

  const seq = BigInt(updated.lastEventSeq);

  await tx.insert(spaceDiscussionEvents).values({
    discussionId: input.discussionId,
    seq,
    eventType: input.eventType,
    changeKind: input.changeKind,
    entityId: input.entityId,
    scopeGeneration: input.scopeGeneration,
    contextEpoch: input.contextEpoch,
    occurredAt: now,
  });

  return seq;
}

export function spaceDiscussionPromptOperationKey(
  assignmentId: string,
  promptOrdinal: number,
): string {
  return `space_discussion_turn:space_message:${assignmentId}:${promptOrdinal}`;
}

async function admitSpaceDiscussionPrompt(
  tx: ExecutionDb,
  client: BoundClient,
  hostSessionId: string,
  input: {
    discussionId: string;
    turnId: string;
    scopeGeneration: number;
    promptOrdinal: number;
  },
): Promise<PromptOwnerAdmission> {
  const runId = client.assignment.runId;
  const assignment = await lockCurrentSessionAssignment(tx, {
    runId,
    assignmentId: client.assignment.id,
  });

  if (!assignment) throw staleSessionBinding(runId, client.assignment.id);

  const [run] = await tx
    .select({ runKind: runs.runKind, status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));
  const [turn] = await tx
    .select({
      status: spaceDiscussionTurns.status,
      stopOutcome: spaceDiscussionTurns.stopOutcome,
      discussionId: spaceDiscussionTurns.discussionId,
      scopeGeneration: spaceDiscussionTurns.scopeGeneration,
      runId: spaceDiscussionTurns.runId,
    })
    .from(spaceDiscussionTurns)
    .where(eq(spaceDiscussionTurns.id, input.turnId))
    .for("update");

  if (
    run?.runKind !== "space_librarian" ||
    run.status !== "Running" ||
    !turn ||
    turn.status !== "running" ||
    turn.stopOutcome !== null ||
    turn.runId !== runId ||
    turn.discussionId !== input.discussionId ||
    turn.scopeGeneration !== input.scopeGeneration
  ) {
    throw new PromptOwnerInvariantError("space_discussion_admission_turn");
  }

  const [binding] = await tx
    .select({ session: runSessions, incarnation: runSessionIncarnations })
    .from(runSessions)
    .innerJoin(
      runSessionIncarnations,
      eq(runSessionIncarnations.runSessionId, runSessions.id),
    )
    .where(
      and(
        eq(runSessions.runId, runId),
        eq(runSessions.executionAssignmentId, assignment.id),
        eq(runSessions.hostSessionId, hostSessionId),
        eq(runSessionIncarnations.hostSessionId, hostSessionId),
        eq(runSessionIncarnations.executionHostId, client.host.id),
        inArray(runSessionIncarnations.state, [
          ...ADMISSIBLE_PROMPT_INCARNATION_STATES,
        ]),
      ),
    )
    .for("update")
    .limit(1);

  if (!binding) {
    throw new PromptOwnerInvariantError(
      "space_discussion_admission_incarnation",
    );
  }

  const ref: SpaceDiscussionRef = {
    version: 1,
    variant: "space_message",
    runId,
    runSessionId: binding.session.id,
    incarnationId: binding.incarnation.id,
    assignmentId: assignment.id,
    assignmentEpoch: assignment.epoch,
    discussionId: input.discussionId,
    turnId: input.turnId,
    scopeGeneration: input.scopeGeneration,
    promptOrdinal: input.promptOrdinal,
  };

  return {
    owner: { kind: "space_discussion_turn", ref },
    logicalOperationKey: spaceDiscussionPromptOperationKey(
      assignment.id,
      input.promptOrdinal,
    ),
  };
}

async function readSpaceTurnOutcome(
  outcome: PromptOwnerOutcome,
): Promise<SpaceTurnSettlementOutcome> {
  if (outcome.state === "failed") {
    return {
      status: "failed",
      errorCode: "EXECUTOR_UNAVAILABLE",
      errorReason: "host_lost",
    };
  }

  if (outcome.state !== "succeeded") {
    return {
      status: "cancelled",
      errorCode: "CANCELLED",
      errorReason: "cancelled",
    };
  }

  let reply = "";
  let replyTruncated = false;
  let halted = false;

  for await (const event of outcome.events) {
    if (
      event.eventType === "session.hook_trip" &&
      event.payload?.disposition === "halt"
    ) {
      halted = true;
    }

    if (event.eventType !== "session.update") continue;

    const text = agentMessageText(event.payload?.update);

    if (text !== null) {
      const left = SPACE_DISCUSSION_ASSISTANT_BODY_MAX - reply.length;

      replyTruncated ||= text.length > left;
      reply += text.slice(0, left);
    }
  }

  if (halted) {
    return {
      status: "failed",
      errorCode: "UNAUTHORIZED",
      errorReason: "capability_trip",
    };
  }

  if (outcome.response.stopReason === "cancelled") {
    return {
      status: "cancelled",
      errorCode: "CANCELLED",
      errorReason: "cancelled",
    };
  }

  return {
    status: "completed",
    reply: reply.slice(0, SPACE_DISCUSSION_ASSISTANT_BODY_MAX).trim() || "…",
    replyTruncated,
  };
}

async function quiesceSpaceTurnExecution(
  db: ExecutionDb,
  runId: string,
  assignmentId: string,
  hosts: ExecutionHosts,
): Promise<void> {
  const identity = { id: runId, executionAssignmentId: assignmentId };

  await stopCurrentAgentExecution(db, identity, hosts);
  await assertAgentCancellationExecutionQuiescent(db, identity, hosts);
}

/**
 * Single transactional settlement boundary for a scoped Space Librarian turn.
 *
 * For an assigned Run, the Run and assignment locks precede Space and turn
 * locks. The create and prompt owners also acquire their Run lock first.
 * Re-checks scope generation AND live actor/source grants before writing any
 * assistant message. Always revokes the turn's `space_librarian` token.
 */
export async function settleSpaceDiscussionTurnInTx(
  tx: SpaceDb,
  input: {
    turnId: string;
    outcome: SpaceTurnSettlementOutcome;
    fromStatuses?: readonly ("queued" | "running")[];
    quiescence?: { assignmentId: string; owner: "prompt" | "stop" };
    now?: Date;
  },
): Promise<SpaceTurnSettlementResult | null> {
  const now = input.now ?? new Date();
  const fromStatuses = input.fromStatuses ?? ["running"];

  const [turnPeek] = await tx
    .select({
      discussionId: spaceDiscussionTurns.discussionId,
      runId: spaceDiscussionTurns.runId,
    })
    .from(spaceDiscussionTurns)
    .where(eq(spaceDiscussionTurns.id, input.turnId))
    .limit(1);

  if (!turnPeek) return null;

  if (turnPeek.runId && input.quiescence) {
    const assignment = await lockCurrentSessionAssignment(
      tx as unknown as ExecutionDb,
      {
        runId: turnPeek.runId,
        assignmentId: input.quiescence.assignmentId,
      },
    );

    if (!assignment) return null;
  } else if (turnPeek.runId) {
    const [run] = await tx
      .select({ assignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, turnPeek.runId))
      .for("no key update");

    if (!run || run.assignmentId !== null) return null;
  }

  const locked = await lockSpaceAndDiscussion(tx, turnPeek.discussionId);

  if (!locked) return null;
  const { discussion } = locked;

  const [turn] = await tx
    .select()
    .from(spaceDiscussionTurns)
    .where(eq(spaceDiscussionTurns.id, input.turnId))
    .for("update");

  if (
    !turn ||
    turn.runId !== turnPeek.runId ||
    !fromStatuses.some((status) => status === turn.status)
  ) {
    return null;
  }

  if (turn.stopOutcome && input.quiescence?.owner === "prompt") return null;

  // Always revoke the turn's ephemeral `space_librarian` token on settlement.
  await revokeSpaceLibrarianTurnToken(tx, turn.id);

  let effectiveOutcome: SpaceTurnSettlementOutcome =
    turn.stopOutcome ?? input.outcome;
  let verifiedActor: Pick<SessionUser, "id" | "role"> | null = null;

  if (effectiveOutcome.status === "completed") {
    // 1. Scope generation fence (SDS-04 / EDGE-SDS-03).
    if (
      discussion.scopeGeneration !== turn.scopeGeneration ||
      discussion.status !== "open"
    ) {
      effectiveOutcome = {
        status: "stale_scope",
        errorCode: "CONFLICT",
        errorReason: "stale_scope",
      };
    } else if (!turn.requestedByUserId) {
      effectiveOutcome = {
        status: "failed",
        errorCode: "UNAUTHORIZED",
        errorReason: "source_access_revoked",
      };
    } else {
      // 2. Live actor & source grant recheck before disclosure (EDGE-SDS-03).
      try {
        const verified = await verifyActorTurnGrants(tx, {
          discussionId: discussion.id,
          actorUserId: turn.requestedByUserId,
          selectedProjectIds: turn.selectedProjectIds,
          expectedScopeGeneration: turn.scopeGeneration,
        });

        verifiedActor = verified.actor;

        // Also verify every disclosed source recorded during this turn is
        // still readable by the initiating actor.
        const recordedSources = await tx
          .select()
          .from(spaceDiscussionTurnSources)
          .where(
            and(
              eq(spaceDiscussionTurnSources.turnId, turn.id),
              eq(spaceDiscussionTurnSources.disclosed, true),
            ),
          );

        for (const src of recordedSources) {
          const readable = await evaluateVisibilityRefForViewer(
            tx,
            verified.actor,
            {
              sourceKind: src.sourceKind,
              projectId: src.projectId,
              sourceId: src.sourceId,
              sourceRevision: src.sourceRevision,
              restrictionClass: src.restrictionClass,
              knowledgeRestrictions: src.knowledgeRestrictions,
            },
          );

          if (!readable) {
            throw new MaisterError("CONFLICT", "Source access revoked", {
              details: { reason: "source_access_revoked" },
            });
          }
        }
      } catch (err) {
        const reason =
          isMaisterError(err) && typeof err.details?.reason === "string"
            ? err.details.reason
            : "source_access_revoked";

        if (reason === "stale_scope") {
          effectiveOutcome = {
            status: "stale_scope",
            errorCode: "CONFLICT",
            errorReason: "stale_scope",
          };
        } else {
          effectiveOutcome = {
            status: "failed",
            errorCode: "UNAUTHORIZED",
            errorReason: "source_access_revoked",
          };
        }
      }
    }
  }

  let responseMessageId: string | null = null;

  if (effectiveOutcome.status === "completed") {
    const sources = await tx
      .select()
      .from(spaceDiscussionTurnSources)
      .where(
        and(
          eq(spaceDiscussionTurnSources.turnId, turn.id),
          eq(spaceDiscussionTurnSources.disclosed, true),
        ),
      );

    const visibilityRefs = deriveVisibilityRefs(sources);

    const maxSeqResult = await tx.execute<{ max_seq: string }>(sql`
      SELECT COALESCE(MAX(seq), 0)::text AS max_seq
      FROM space_discussion_messages
      WHERE discussion_id = ${discussion.id}
    `);
    const nextSeq = BigInt(maxSeqResult.rows[0]?.max_seq ?? "0") + 1n;
    const msgId = randomUUID();
    const askReply = parseSpaceAskReply(
      effectiveOutcome.reply,
      effectiveOutcome.replyTruncated ? 0 : SPACE_DISCUSSION_ASSISTANT_BODY_MAX,
    );
    const hasAskTag = ("\n" + effectiveOutcome.reply).includes(SPACE_ASK_OPEN);
    const parsedReply = hasAskTag
      ? { text: askReply.text, envelope: null }
      : parseSpaceProposalReply(effectiveOutcome.reply);
    const candidate =
      verifiedActor && turn.requestedByUserId ? askReply.question : null;
    const unsupportedCatalog =
      candidate && structuredAskUsesRepositoryFiles(candidate.schema);
    const v2Question = candidate?.schema.version === 2;
    const mediaEnabled = v2Question && turn.runId &&
      await spaceMediaQuestionEnabled(tx, turn.runId);
    const structuredAsk = unsupportedCatalog || (v2Question && !mediaEnabled) ? null : candidate;

    if (unsupportedCatalog)
      log.warn(
        { discussionId: discussion.id, turnId: turn.id },
        "[FIX:R1] Space ask requires a run-only repository catalog",
      );
    const boundedBody =
      parsedReply.text.slice(0, SPACE_DISCUSSION_ASSISTANT_BODY_MAX).trim() ||
      candidate?.question ||
      "…";

    await tx.insert(spaceDiscussionMessages).values({
      id: msgId,
      discussionId: discussion.id,
      seq: nextSeq,
      role: "assistant",
      authorUserId: null,
      turnId: turn.id,
      scopeGeneration: turn.scopeGeneration,
      contextEpoch: turn.contextEpoch,
      body: boundedBody,
      visibilityRefs,
      restrictedOnBind: false,
      clientMessageId: null,
      structuredAsk,
      structuredAskRecipientId: structuredAsk ? turn.requestedByUserId : null,
      createdAt: now,
    });
    responseMessageId = msgId;
    if (structuredAsk)
      log.info(
        { discussionId: discussion.id, turnId: turn.id, questionId: msgId },
        "Space Structured Ask opened",
      );
    if (mediaEnabled && turn.runId && structuredAsk?.schema.version === 2 && turn.requestedByUserId) {
      const referenceWorktree = await pinConversationWorktree(tx as unknown as ExecutionDb, structuredAsk.schema,
        turn.requestedByUserId, turn.selectedProjectIds, structuredAsk.sourceRunId);
      await tx.insert(schema.mediaQuestionSubjects).values({
        id: msgId, runId: turn.runId, spaceMessageId: msgId, referenceWorktree,
      });
      await pinConversationAuthorMaterial(tx as unknown as ExecutionDb, structuredAsk.schema,
        msgId, turn.requestedByUserId, turn.selectedProjectIds);
    }
    if (parsedReply.envelope && verifiedActor) {
      await storeSpaceProposalInTx(tx, discussion, {
        actor: verifiedActor,
        turnId: turn.id,
        sourceMessageId: turn.triggerMessageId,
        projectIds: turn.selectedProjectIds,
        envelope: parsedReply.envelope,
        visibilityRefs,
      });
    }

    await tx
      .update(spaceDiscussionTurns)
      .set({
        status: "completed",
        responseMessageId: msgId,
        errorCode: null,
        errorReason: null,
        finishedAt: now,
        updatedAt: now,
      })
      .where(eq(spaceDiscussionTurns.id, turn.id));

    if (turn.runId) {
      await tx
        .update(runs)
        .set({ status: "Done", endedAt: now })
        .where(eq(runs.id, turn.runId));
      await releaseAssignmentForRun(
        tx as unknown as ExecutionDb,
        turn.runId,
        "completed",
      );
    }

    await appendSpaceDiscussionEventInTx(tx, {
      discussionId: discussion.id,
      eventType: "discussion.changed",
      changeKind: "message_created",
      entityId: msgId,
      scopeGeneration: discussion.scopeGeneration,
      contextEpoch: discussion.contextEpoch,
      occurredAt: now,
    });

    await appendSpaceDiscussionEventInTx(tx, {
      discussionId: discussion.id,
      eventType: "discussion.changed",
      changeKind: "turn_settled",
      entityId: turn.id,
      scopeGeneration: discussion.scopeGeneration,
      contextEpoch: discussion.contextEpoch,
      occurredAt: now,
    });
  } else {
    // Non-completed settlement: NEVER write an assistant message!
    const errorCode = effectiveOutcome.errorCode ?? null;
    const errorReason = effectiveOutcome.errorReason ?? effectiveOutcome.status;

    await tx
      .update(spaceDiscussionTurns)
      .set({
        status: effectiveOutcome.status,
        errorCode,
        errorReason,
        stopOutcome: null,
        finishedAt: now,
        updatedAt: now,
      })
      .where(eq(spaceDiscussionTurns.id, turn.id));

    if (turn.runId) {
      const terminalRunStatus =
        effectiveOutcome.status === "cancelled" ||
        effectiveOutcome.status === "stale_scope"
          ? "Abandoned"
          : "Failed";

      await tx
        .update(runs)
        .set({ status: terminalRunStatus, endedAt: now })
        .where(eq(runs.id, turn.runId));
      await releaseAssignmentForRun(
        tx as unknown as ExecutionDb,
        turn.runId,
        terminalRunStatus === "Abandoned" ? "abandoned" : "failed",
      );
    }

    await appendSpaceDiscussionEventInTx(tx, {
      discussionId: discussion.id,
      eventType: "discussion.changed",
      changeKind: "turn_settled",
      entityId: turn.id,
      scopeGeneration: discussion.scopeGeneration,
      contextEpoch: discussion.contextEpoch,
      occurredAt: now,
    });

    if (effectiveOutcome.status === "stale_scope") {
      await appendSpaceDiscussionEventInTx(tx, {
        discussionId: discussion.id,
        eventType: "discussion.reset",
        changeKind: "scope_updated",
        entityId: turn.id,
        scopeGeneration: discussion.scopeGeneration,
        contextEpoch: discussion.contextEpoch,
        occurredAt: now,
      });
    }
  }

  return {
    turnId: turn.id,
    discussionId: discussion.id,
    status: effectiveOutcome.status,
    responseMessageId,
    runId: turn.runId,
  };
}

async function retainSpaceTurnStopInTx(
  tx: SpaceDb,
  turn: typeof spaceDiscussionTurns.$inferSelect,
  stop: SpaceTurnStopOutcome,
  now: Date,
): Promise<void> {
  if (turn.status === "queued") {
    await settleSpaceDiscussionTurnInTx(tx, {
      turnId: turn.id,
      outcome: stop,
      fromStatuses: ["queued"],
      now,
    });

    return;
  }
  if (turn.status !== "running" || turn.stopOutcome) return;

  // No Run lock here. Prompt and create admissions take it before the turn
  // lock, and can no longer proceed once this stop transaction commits.
  await tx
    .update(spaceDiscussionTurns)
    .set({ stopOutcome: stop, updatedAt: now })
    .where(eq(spaceDiscussionTurns.id, turn.id));
  await revokeSpaceLibrarianTurnToken(tx, turn.id);
  log.info(
    { turnId: turn.id, runId: turn.runId, outcome: stop.status },
    "space discussion turn stop retained",
  );
}

async function retainSpaceTurnStop(
  db: SpaceDb,
  turnId: string,
  stop: SpaceTurnStopOutcome,
  now: Date,
): Promise<SpaceDiscussionTurnStatus | null> {
  return db.transaction(async (tx) => {
    const [peek] = await tx
      .select({ discussionId: spaceDiscussionTurns.discussionId })
      .from(spaceDiscussionTurns)
      .where(eq(spaceDiscussionTurns.id, turnId));

    if (!peek) return null;
    const locked = await lockSpaceAndDiscussion(tx, peek.discussionId);

    if (!locked) return null;
    const [turn] = await tx
      .select()
      .from(spaceDiscussionTurns)
      .where(eq(spaceDiscussionTurns.id, turnId))
      .for("update");

    if (!turn || (turn.status !== "running" && turn.status !== "queued"))
      return null;
    await retainSpaceTurnStopInTx(tx, turn, stop, now);

    return turn.status === "queued" ? stop.status : "running";
  });
}

async function stopOwnedSpaceExecution(
  db: ExecutionDb,
  runId: string,
  assignmentId: string,
  hosts: ExecutionHosts,
  turnId?: string,
): Promise<void> {
  const undispatched = await db.transaction(async (tx) => {
    const identity = { id: runId, executionAssignmentId: assignmentId };
    const assignment = await lockCurrentSessionAssignment(tx, {
      runId,
      assignmentId,
    });

    if (!assignment) throw staleSessionBinding(runId, assignmentId);
    const queuedCreates = await tx
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.executionAssignmentId, assignmentId),
          eq(executionCommands.kind, "session.create"),
          eq(executionCommands.state, "queued"),
          eq(executionCommands.attempts, 0),
        ),
      );

    for (const command of queuedCreates) {
      await markFailed(
        tx,
        command.id,
        0,
        {
          code: "CANCELLED",
          message: "Space discussion stopped before session delivery",
          reason: "space_turn_stop_before_session_delivery",
        },
        { transportState: "not_sent" },
      );
    }

    return (
      (await lockUndispatchedAgentAssignment(tx, identity)) ||
      (turnId !== undefined &&
        (await hasRejectedSpaceTurnCreateEvidence(tx, {
          runId,
          assignmentId,
          turnId,
        })))
    );
  });

  if (!undispatched)
    await quiesceSpaceTurnExecution(db, runId, assignmentId, hosts);
}

export async function finishRequestedSpaceTurnStop(
  db: SpaceDb,
  turnId: string,
  now: Date,
  hosts?: ExecutionHosts,
): Promise<SpaceTurnSettlementResult | null> {
  const [pending] = await db
    .select({
      runId: spaceDiscussionTurns.runId,
      stop: spaceDiscussionTurns.stopOutcome,
      assignmentId: runs.executionAssignmentId,
    })
    .from(spaceDiscussionTurns)
    .leftJoin(runs, eq(spaceDiscussionTurns.runId, runs.id))
    .where(
      and(
        eq(spaceDiscussionTurns.id, turnId),
        eq(spaceDiscussionTurns.status, "running"),
      ),
    );

  if (!pending?.stop) return null;
  const { runId, assignmentId, stop } = pending;

  try {
    if (runId && assignmentId) {
      const executionDb = db as unknown as ExecutionDb;

      await stopOwnedSpaceExecution(
        executionDb,
        runId,
        assignmentId,
        hosts ?? createExecutionHosts({ db: executionDb }),
        turnId,
      );
    }

    return await db.transaction((tx) =>
      settleSpaceDiscussionTurnInTx(tx, {
        turnId,
        outcome: stop,
        ...(assignmentId && { quiescence: { assignmentId, owner: "stop" } }),
        now,
      }),
    );
  } catch (err) {
    log.warn(
      { err, turnId, runId, assignmentId },
      "space discussion turn teardown pending",
    );
    await db
      .update(spaceDiscussionTurns)
      .set({ updatedAt: now })
      .where(
        and(
          eq(spaceDiscussionTurns.id, turnId),
          isNotNull(spaceDiscussionTurns.stopOutcome),
        ),
      );

    return null;
  }
}

export async function prepareSpaceDiscussionPrompt(input: {
  db: ExecutionDb;
  ref: SpaceDiscussionRef;
  outcome: PromptOwnerOutcome;
  hosts?: ExecutionHosts;
}): Promise<PreparedPromptOwner> {
  const { db, ref, outcome } = input;

  if (outcome.state === "fenced") {
    return { apply: async () => "superseded" as const };
  }

  const settledOutcome = await readSpaceTurnOutcome(outcome);

  const [turn] = await db
    .select({
      status: spaceDiscussionTurns.status,
      stop: spaceDiscussionTurns.stopOutcome,
    })
    .from(spaceDiscussionTurns)
    .where(eq(spaceDiscussionTurns.id, ref.turnId));

  if (!turn || turn.stop || turn.status !== "running")
    return { apply: async () => "superseded" as const };

  await quiesceSpaceTurnExecution(
    db,
    ref.runId,
    ref.assignmentId,
    input.hosts ?? createExecutionHosts({ db }),
  );

  return {
    apply: async (tx) => {
      const result = await settleSpaceDiscussionTurnInTx(
        tx as unknown as SpaceDb,
        {
          turnId: ref.turnId,
          outcome: settledOutcome,
          quiescence: { assignmentId: ref.assignmentId, owner: "prompt" },
        },
      );

      return result ? "applied" : "superseded";
    },
  };
}

export function createSpaceDiscussionPromptOwners(
  hosts?: ExecutionHosts,
): PromptOwnerRegistry {
  return createPromptOwnerRegistry([
    definePromptOwnerAdapter("space_discussion_turn", async (context) =>
      prepareSpaceDiscussionPrompt({
        db: context.db,
        ref: context.owner.ref,
        outcome: context.outcome,
        hosts,
      }),
    ),
  ]);
}

export const spaceDiscussionPromptOwners: PromptOwnerRegistry =
  createSpaceDiscussionPromptOwners();

/**
 * Claims a `queued` Space discussion turn, creates its isolated `space_librarian`
 * Run + `run_sessions` + placement + ephemeral turn token, gathers bounded
 * source-grounded context strictly for `selectedProjectIds`, executes the ACP
 * session with `MAISTER_MCP_TOOLSET="space-librarian"` and L1/L2 guards, and
 * settles through `spaceDiscussionPromptOwners`.
 */
export async function dispatchSpaceDiscussionTurn(
  db: SpaceDb,
  turnId: string,
  opts: SpaceTurnDispatchOptions = {},
): Promise<SpaceTurnSettlementResult | null> {
  const now = (opts.now ?? (() => new Date()))();
  const host = await localHost({ db: db as unknown as ExecutionDb });

  type PreparedDispatch =
    | { kind: "settled"; result: SpaceTurnSettlementResult | null }
    | {
        kind: "ready";
        turnId: string;
        triggerMessageId: string;
        discussionId: string;
        runId: string;
        assignmentId: string;
        actor: Pick<SessionUser, "id" | "role">;
        scopeGeneration: number;
        selectedProjectIds: string[];
        isSpaceDiscussion: boolean;
        triggerMessageBody: string;
        triggerMessageSeq: bigint;
        runner: RunnerCatalogEntry;
        tokenSecret: string;
        deadlineAt: Date;
      };

  const prepared: PreparedDispatch = await db.transaction(async (tx) => {
    const [peek] = await tx
      .select({ discussionId: spaceDiscussionTurns.discussionId })
      .from(spaceDiscussionTurns)
      .where(eq(spaceDiscussionTurns.id, turnId))
      .limit(1);

    if (!peek) return { kind: "settled", result: null };

    const locked = await lockSpaceAndDiscussion(tx, peek.discussionId);

    if (!locked) return { kind: "settled", result: null };
    const { discussion } = locked;

    const [turn] = await tx
      .select()
      .from(spaceDiscussionTurns)
      .where(eq(spaceDiscussionTurns.id, turnId))
      .for("update");

    if (!turn || turn.status !== "queued") {
      return { kind: "settled", result: null };
    }

    if (
      discussion.scopeGeneration !== turn.scopeGeneration ||
      discussion.status !== "open"
    ) {
      const result = await settleSpaceDiscussionTurnInTx(tx, {
        turnId: turn.id,
        outcome: {
          status: "stale_scope",
          errorCode: "CONFLICT",
          errorReason: "stale_scope",
        },
        fromStatuses: ["queued"],
        now,
      });

      return { kind: "settled", result };
    }

    if (!turn.requestedByUserId) {
      const result = await settleSpaceDiscussionTurnInTx(tx, {
        turnId: turn.id,
        outcome: {
          status: "failed",
          errorCode: "UNAUTHORIZED",
          errorReason: "source_access_revoked",
        },
        fromStatuses: ["queued"],
        now,
      });

      return { kind: "settled", result };
    }

    let verified: Awaited<ReturnType<typeof verifyActorTurnGrants>>;

    try {
      verified = await verifyActorTurnGrants(tx, {
        discussionId: discussion.id,
        actorUserId: turn.requestedByUserId,
        selectedProjectIds: turn.selectedProjectIds,
        expectedScopeGeneration: turn.scopeGeneration,
      });
    } catch (err) {
      const reason =
        isMaisterError(err) && err.details?.reason === "stale_scope"
          ? "stale_scope"
          : "source_access_revoked";
      const result = await settleSpaceDiscussionTurnInTx(tx, {
        turnId: turn.id,
        outcome:
          reason === "stale_scope"
            ? {
                status: "stale_scope",
                errorCode: "CONFLICT",
                errorReason: "stale_scope",
              }
            : {
                status: "failed",
                errorCode: "UNAUTHORIZED",
                errorReason: "source_access_revoked",
              },
        fromStatuses: ["queued"],
        now,
      });

      return { kind: "settled", result };
    }

    const runnerEntry = opts.runner ?? (await readLibrarianSettings(tx)).runner;

    if (
      !runnerEntry ||
      !runnerEntry.enabled ||
      !runnerEntry.ready ||
      librarianRunnerIneligibility(runnerEntry)
    ) {
      const result = await settleSpaceDiscussionTurnInTx(tx, {
        turnId: turn.id,
        outcome: {
          status: "failed",
          errorCode: "EXECUTOR_UNAVAILABLE",
          errorReason: "space_librarian_disabled",
        },
        fromStatuses: ["queued"],
        now,
      });

      return { kind: "settled", result };
    }

    const [triggerMessage] = await tx
      .select({
        body: spaceDiscussionMessages.body,
        seq: spaceDiscussionMessages.seq,
      })
      .from(spaceDiscussionMessages)
      .where(
        and(
          eq(spaceDiscussionMessages.discussionId, discussion.id),
          eq(spaceDiscussionMessages.id, turn.triggerMessageId),
        ),
      )
      .limit(1);

    if (!triggerMessage) {
      const result = await settleSpaceDiscussionTurnInTx(tx, {
        turnId: turn.id,
        outcome: {
          status: "failed",
          errorCode: "PRECONDITION",
          errorReason: "trigger_message_missing",
        },
        fromStatuses: ["queued"],
        now,
      });

      return { kind: "settled", result };
    }

    const runId = randomUUID();
    const snapshot = snapshotRunner(runnerEntry);
    const deadlineAt = new Date(
      now.getTime() + SPACE_LIBRARIAN_TURN_MAX_MINUTES * 60_000,
    );

    const isolationCapture = await captureOptionalRunIsolation(
      tx as unknown as ExecutionDb,
      {
        projectId: null,
        slots: [{ slotKey: "default", runnerId: runnerEntry.id }],
        authoritySource: [
          "space-librarian",
          ...(discussion.spaceId ? [discussion.spaceId] : []),
          turn.discussionId,
          turn.id,
        ],
      },
    );

    await tx.insert(runs).values({
      id: runId,
      runKind: "space_librarian",
      projectId: null,
      taskId: null,
      flowId: null,
      flowRevisionId: null,
      flowVersion: "space_librarian",
      flowRevision: "manual",
      status: "Running",
      persistent: false,
      createdByUserId: verified.actor.id,
      agentWorkspace: "none",
      executionDataPlaneMode: executionDataPlaneModeForHost(host),
      startedAt: now,
      ...isolationCapture,
    });

    await tx.insert(runSessions).values({
      id: randomUUID(),
      runId,
      sessionName: "default",
      runnerId: runnerEntry.id,
      runnerResolutionTier: "librarianDefault",
      capabilityAgent: snapshot.capabilityAgent as never,
      runnerSnapshot: snapshot as never,
      acpSessionId: null,
      resolutionSource: "platform_runtime_settings.librarian_runner_id",
    });

    const placement = await mintPlacement(tx as unknown as ExecutionDb, {
      runId,
      reason: "librarian_turn",
      host,
    });

    await tx
      .update(spaceDiscussionTurns)
      .set({
        status: "running",
        runId,
        runnerId: runnerEntry.id,
        startedAt: now,
        deadlineAt,
        updatedAt: now,
      })
      .where(eq(spaceDiscussionTurns.id, turn.id));

    await revokeSpaceLibrarianTurnToken(tx, turn.id);
    const token = await issueSpaceLibrarianTurnToken(tx, {
      turnId: turn.id,
      discussionId: discussion.id,
      ownerUserId: verified.actor.id,
      expiresAt: deadlineAt,
    });

    return {
      kind: "ready",
      turnId: turn.id,
      triggerMessageId: turn.triggerMessageId,
      discussionId: discussion.id,
      runId,
      assignmentId: placement.id,
      actor: verified.actor,
      scopeGeneration: turn.scopeGeneration,
      selectedProjectIds: verified.selectedProjectIds,
      isSpaceDiscussion: discussion.scopeKind === "space",
      triggerMessageBody: triggerMessage.body,
      triggerMessageSeq: BigInt(triggerMessage.seq),
      runner: runnerEntry,
      tokenSecret: token.secret,
      deadlineAt,
    };
  });

  if (prepared.kind === "settled") {
    return prepared.result;
  }

  const hosts =
    opts.hosts ?? createExecutionHosts({ db: db as unknown as ExecutionDb });
  const promptOwners = createSpaceDiscussionPromptOwners(hosts);
  const runnerSnapshot = snapshotRunner(prepared.runner);

  let promptAdmitted = false;

  try {
    const context = await gatherScopedTurnContext(db, {
      turnId: prepared.turnId,
      discussionId: prepared.discussionId,
      actor: prepared.actor,
      selectedProjectIds: prepared.selectedProjectIds,
      queryText: prepared.triggerMessageBody,
      triggerMessageSeq: prepared.triggerMessageSeq,
      expectedScopeGeneration: prepared.scopeGeneration,
    });

    const visibleProposal = await findVisibleProposalHead(
      db,
      prepared.discussionId,
      prepared.actor,
    );
    const selected = new Set(prepared.selectedProjectIds);
    const canIncludeProposal =
      visibleProposal &&
      visibleProposal.revision.items.every((item) =>
        selected.has(item.projectId),
      ) &&
      (await sourcesWithinTurnScope(
        db,
        visibleProposal.revision.visibilityRefs,
        selected,
        { allowCompanyKnowledge: context.allowCompanyKnowledge },
      ));
    const currentDraft = canIncludeProposal
      ? JSON.stringify({
          revision:
            visibleProposal.head.status === "draft"
              ? visibleProposal.revision.revision
              : null,
          amendsInitiativeId: visibleProposal.head.linkedInitiativeId,
          title: visibleProposal.revision.title,
          outcomeSummary: visibleProposal.revision.outcomeSummary,
          coverageKind: visibleProposal.revision.coverageKind,
          criteria: visibleProposal.revision.criteria,
          items: visibleProposal.revision.items,
          edges: visibleProposal.revision.edges,
        })
      : "No visible draft for the selected scope.";

    if (
      canIncludeProposal &&
      visibleProposal.revision.visibilityRefs.length > 0
    ) {
      await db
        .insert(spaceDiscussionTurnSources)
        .values(
          visibleProposal.revision.visibilityRefs.map((ref) => ({
            ...ref,
            knowledgeRestrictions: ref.knowledgeRestrictions,
            restrictionClass: ref.restrictionClass ?? ref.sourceKind,
            turnId: prepared.turnId,
            disclosed: true,
          })),
        )
        .onConflictDoNothing();
    }
    const draftInstructions =
      prepared.isSpaceDiscussion && prepared.selectedProjectIds.length
        ? [spaceProposalPrompt, "Current draft data:", currentDraft].join("\n")
        : "";
    const mediaInstructions = await spaceMediaQuestionEnabled(db, prepared.runId)
      ? SPACE_MEDIA_ASK_PROMPT : null;
    const prompt = [SPACE_ASK_PROMPT, mediaInstructions, draftInstructions, context.prompt]
      .filter(Boolean)
      .join("\n\n");
    const cwd = await ensureSpaceLibrarianWorkspace(
      prepared.discussionId,
      prepared.turnId,
    );

    await materializeSpaceLibrarianAdapterSettings(
      cwd,
      runnerSnapshot.capabilityAgent,
    );

    const execution = await hosts.executionFor(prepared.runId, {
      assignmentId: prepared.assignmentId,
    });

    const boundClient = execution.client;

    const session = await boundClient.createOwnedSession(
      {
        variant: "space_discussion",
        discussionId: prepared.discussionId,
        turnId: prepared.turnId,
        promptOrdinal: 0,
      },
      async () => ({
        stepId: SPACE_DISCUSSION_STEP_ID,
        sessionName: "default",
        executor: runnerExecutorInput(runnerSnapshot),
        runner: runnerSupervisorInput({ snapshot: runnerSnapshot }),
        adapterLaunch: mergeRunnerAdapterLaunch(runnerSnapshot),
        mcpServers: [spaceLibrarianFacadeServer(prepared.tokenSecret)],
        autoApprovePermissions: true,
        enforcementProfile: spaceLibrarianEnforcementProfile(),
      }),
    );

    const hostSessionId = session.hostSessionId;
    const mediaRecipient = {
      client: boundClient, turnId: prepared.turnId,
      authorize: async (tx: ExecutionDb) =>
        (await import("./conversations")).spaceQuestionFilesForTurn(
          tx, prepared.actor.id, prepared.discussionId, prepared.turnId, prepared.runId,
        ),
    };
    const resources = await prepareConversationQuestionMedia(db as unknown as ExecutionDb, mediaRecipient);
    const messageMedia = await materializeDialogueAttachmentsToHost(
      db as unknown as ExecutionDb,
      {
        client: boundClient,
        owner: {
          ownerKind: "space_message",
          spaceDiscussionId: prepared.discussionId,
          spaceMessageId: prepared.triggerMessageId,
        },
        scopeKey: `space:${prepared.turnId}:${prepared.assignmentId}`,
        existingBlockCount: 1 + resources.length,
      },
    );
    if (messageMedia.contentBlocks.length > 0) {
      log.info(
        {
          discussionId: prepared.discussionId,
          turnId: prepared.turnId,
          runId: prepared.runId,
          assignmentId: prepared.assignmentId,
          messageAttachmentCount: messageMedia.contentBlocks.length,
          questionAttachmentCount: resources.length,
        },
        "space discussion turn message attachments materialized",
      );
    }
    const allMediaBlocks = [...resources, ...messageMedia.contentBlocks];

    const handle = await boundClient.prompt(
      hostSessionId,
      { stepId: SPACE_DISCUSSION_STEP_ID, prompt,
        ...(allMediaBlocks.length && { contentBlocks: [{ type: "text" as const, text: prompt }, ...allMediaBlocks] }),
      },
      {
        admitOwner: async (tx) => {
          if (messageMedia.objectIds.length > 0) {
            await assertRuntimeObjectsReferenceable(tx, messageMedia.objectIds);
          }
          const admission = await admitSpaceDiscussionPrompt(
            tx,
            boundClient,
            hostSessionId,
            {
              discussionId: prepared.discussionId,
              turnId: prepared.turnId,
              scopeGeneration: prepared.scopeGeneration,
              promptOrdinal: 0,
            },
          );
          if (resources.length) await assertConversationQuestionMedia(tx, mediaRecipient, resources);
          await recordDeliveredSpaceAmbient(
            tx as unknown as Parameters<typeof recordDeliveredSpaceAmbient>[0],
            { turnId: prepared.turnId, userId: prepared.actor.id },
            context.deliveredSources,
          );
          if (context.ambientSnapshot) {
            await tx.execute(sql`
        INSERT INTO brain_snapshots (
          id, project_id, company_id, run_id, node_attempt_id,
          surface, librarian_turn_id, space_discussion_turn_id,
          scratch_message_id, scratch_turn_seq,
          actor_type, actor_id, trigger,
          query, query_hash, retrieval_mode, embedding_model,
          returned_items, rendered_chars, scope_counts, ranker_version
        )
        VALUES (
          ${randomUUID()}, NULL, NULL, NULL, NULL,
          'space_discussion', NULL, ${prepared.turnId},
          NULL, NULL,
          'user', ${prepared.actor.id}, 'ambient',
          ${context.ambientSnapshot.query},
          ${context.ambientSnapshot.queryHash},
          ${context.ambientSnapshot.retrievalMode},
          ${context.ambientSnapshot.embeddingModel},
          ${JSON.stringify(context.ambientSnapshot.returnedItems)}::jsonb,
          ${context.ambientSnapshot.renderedChars},
          ${JSON.stringify(context.ambientSnapshot.scopeCounts)}::jsonb,
          ${HYBRID_RANKER_VERSION}
        )
        ON CONFLICT DO NOTHING
      `);
          }

          return admission;
        },
      },
    );

    promptAdmitted = true;
    await boundClient.waitForPromptOwnerApplication(handle, {
      owners: promptOwners,
    });

    const [settled] = await db
      .select()
      .from(spaceDiscussionTurns)
      .where(eq(spaceDiscussionTurns.id, prepared.turnId))
      .limit(1);

    if (!settled) return null;

    return {
      turnId: settled.id,
      discussionId: settled.discussionId,
      status: settled.status,
      responseMessageId: settled.responseMessageId,
      runId: settled.runId,
    };
  } catch (err) {
    if (
      isMaisterError(err) &&
      err.details?.reason === "prompt_owner_superseded"
    ) {
      return null;
    }

    const reason =
      isMaisterError(err) && typeof err.details?.reason === "string"
        ? err.details.reason
        : "execution_failed";
    const outcome: SpaceTurnStopOutcome =
      reason === "stale_scope"
        ? {
            status: "stale_scope",
            errorCode: "CONFLICT",
            errorReason: "stale_scope",
          }
        : reason === "source_access_revoked"
          ? {
              status: "failed",
              errorCode: "UNAUTHORIZED",
              errorReason: "source_access_revoked",
            }
          : {
              status: "failed",
              errorCode: isMaisterError(err) ? err.code : "CRASH",
              errorReason: reason,
            };

    log.warn(
      {
        turnId: prepared.turnId,
        discussionId: prepared.discussionId,
        runId: prepared.runId,
        reason,
        err: err instanceof Error ? err.message : String(err),
      },
      "space discussion turn driver interrupted",
    );

    // Once the prompt has durable ownership, its result/teardown can be
    // recovered by the application worker. The deadline covers lost output.
    if (promptAdmitted) return null;
    await retainSpaceTurnStop(db, prepared.turnId, outcome, new Date());

    return finishRequestedSpaceTurnStop(db, prepared.turnId, new Date(), hosts);
  }
}

async function spaceMediaQuestionEnabled(db: SpaceDb, runId: string): Promise<boolean> {
  const [run] = await db.select({ assignmentId: runs.executionAssignmentId, runner: runSessions.runnerSnapshot })
    .from(runs).innerJoin(runSessions, eq(runSessions.runId, runs.id))
    .where(and(eq(runs.id, runId), eq(runs.runKind, "space_librarian"), eq(runSessions.sessionName, "default")))
    .limit(1);
  return !!run && await readMediaQuestionVersion(db as unknown as ExecutionDb, run.assignmentId, run.runner, { domain: "space" }) === "2";
}

async function assertDiscussionContributorInTx(
  tx: SpaceDb,
  discussion: typeof spaceDiscussions.$inferSelect,
  actor: Pick<SessionUser, "id" | "role">,
): Promise<void> {
  if (discussion.scopeKind === "unbound") {
    if (discussion.ownerUserId !== actor.id) {
      throw spaceNotFound();
    }

    return;
  }

  if (discussion.scopeKind === "project") {
    if (!discussion.projectId) throw spaceNotFound();

    const visible = await isProjectVisibleToActorInTx(
      tx,
      discussion.projectId,
      actor,
    );

    if (!visible) throw spaceNotFound();

    if (actor.role !== "admin") {
      const allowedRoles = projectRolesForActions(["commentTask"]);
      const [member] = await tx
        .select({ id: projectMembers.id })
        .from(projectMembers)
        .where(
          and(
            eq(projectMembers.projectId, discussion.projectId),
            eq(projectMembers.userId, actor.id),
            inArray(projectMembers.role, allowedRoles),
          ),
        )
        .limit(1);

      if (!member) {
        throw new MaisterError(
          "UNAUTHORIZED",
          "Insufficient project role to control discussion turns",
        );
      }
    }

    return;
  }

  // discussion.scopeKind === "space"
  if (!discussion.spaceId) throw spaceNotFound();

  const { space } = await requireSpaceRole(
    tx,
    discussion.spaceId,
    actor.id,
    "contributor",
    { forUpdate: false },
  );

  assertSpaceWritable(space);
}

/**
 * Handles `POST /api/space-discussions/[discussionId]/turns/[turnId]/actions`
 * for `cancel` and `retry` with `Idempotency-Key` + `expectedAttemptId` +
 * optional `expectedStatus` CAS.
 */
export async function actOnSpaceDiscussionTurn(
  db: SpaceDb,
  actor: SessionUser,
  discussionId: string,
  turnId: string,
  idempotencyKey: string,
  input: SpaceDiscussionTurnActionBody,
  opts: SpaceTurnActionOptions = {},
): Promise<SpaceDiscussionTurnDTO> {
  if (
    !spaceUuidSchema.safeParse(discussionId).success ||
    !spaceUuidSchema.safeParse(turnId).success
  ) {
    throw spaceNotFound();
  }

  const now = (opts.now ?? (() => new Date()))();
  const requestDigest = contentDigest({ discussionId, turnId, ...input });
  const resourceId = `${discussionId}:${turnId}`;

  const txResult = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
    await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`space-turn-action:${actor.id}:${resourceId}:${idempotencyKey}`}, 0))`,
    );

    const [existingIdem] = await tx
      .select()
      .from(spaceIdempotencyRecords)
      .where(
        and(
          eq(spaceIdempotencyRecords.principalUserId, actor.id),
          eq(spaceIdempotencyRecords.scopeKind, "discussion"),
          eq(spaceIdempotencyRecords.resourceId, resourceId),
          eq(spaceIdempotencyRecords.idempotencyKey, idempotencyKey),
        ),
      );

    if (existingIdem) {
      if (existingIdem.expiresAt > now) {
        if (existingIdem.requestDigest !== requestDigest) {
          throw new MaisterError(
            "CONFLICT",
            "Idempotency-Key reused with a different request payload",
            { details: { reason: "idempotency_payload_mismatch" } },
          );
        }

        const locked = await lockSpaceAndDiscussion(tx, discussionId);

        if (!locked) throw spaceNotFound();
        await assertDiscussionContributorInTx(tx, locked.discussion, actor);

        return {
          dto: existingIdem.responseJson as unknown as SpaceDiscussionTurnDTO,
          postCommit:
            input.action === "cancel"
              ? { kind: "cancel" as const, turnId }
              : null,
        };
      }

      await tx
        .delete(spaceIdempotencyRecords)
        .where(eq(spaceIdempotencyRecords.id, existingIdem.id));
    }

    await assertActiveSpaceActorInTx(tx, actor.id);

    const locked = await lockSpaceAndDiscussion(tx, discussionId);

    if (!locked) throw spaceNotFound();
    const { discussion } = locked;

    await assertDiscussionContributorInTx(tx, discussion, actor);

    const [turn] = await tx
      .select()
      .from(spaceDiscussionTurns)
      .where(
        and(
          eq(spaceDiscussionTurns.id, turnId),
          eq(spaceDiscussionTurns.discussionId, discussion.id),
        ),
      )
      .for("update");

    if (!turn) throw spaceNotFound();

    if (
      input.expectedAttemptId !== turn.id ||
      (input.expectedStatus !== undefined &&
        turn.status !== input.expectedStatus)
    ) {
      throw new MaisterError("CONFLICT", "Turn state changed", {
        details: { reason: "stale_revision" },
      });
    }

    if (input.action === "cancel") {
      if (turn.status !== "queued" && turn.status !== "running") {
        throw new MaisterError("CONFLICT", "Turn is already terminal", {
          details: { reason: "stale_revision" },
        });
      }

      await retainSpaceTurnStopInTx(
        tx,
        turn,
        {
          status: "cancelled",
          errorCode: "CANCELLED",
          errorReason: "cancelled",
        },
        now,
      );

      const [updated] = await tx
        .select()
        .from(spaceDiscussionTurns)
        .where(eq(spaceDiscussionTurns.id, turn.id))
        .limit(1);

      const dto = toTurnDto(updated);

      await tx.insert(spaceIdempotencyRecords).values({
        principalUserId: actor.id,
        spaceId: discussion.spaceId,
        scopeKind: "discussion",
        resourceId,
        idempotencyKey,
        requestDigest,
        responseStatus: 200,
        responseJson: dto as unknown as Record<string, unknown>,
        expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
      });

      return {
        dto,
        postCommit:
          turn.status === "running"
            ? {
                kind: "cancel" as const,
                turnId: turn.id,
              }
            : null,
      };
    }

    // action === "retry"
    if (
      !["failed", "cancelled", "timed_out", "stale_scope"].includes(turn.status)
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Only terminal failed/cancelled/timed_out/stale_scope turns can be retried",
        { details: { reason: "stale_revision" } },
      );
    }

    if (discussion.status !== "open") {
      throw new MaisterError("CONFLICT", "Discussion is closed", {
        details: { reason: "stale_scope" },
      });
    }

    const [activeTurn] = await tx
      .select({ id: spaceDiscussionTurns.id })
      .from(spaceDiscussionTurns)
      .where(
        and(
          eq(spaceDiscussionTurns.discussionId, discussion.id),
          inArray(spaceDiscussionTurns.status, ["queued", "running"]),
        ),
      )
      .limit(1);

    if (activeTurn) {
      throw new MaisterError(
        "CONFLICT",
        "Another turn is already active on this discussion",
        { details: { reason: "turn_in_progress" } },
      );
    }

    await checkTurnCapsInTx(tx, actor.id, now);

    const runnerEntry = opts.runner ?? (await readLibrarianSettings(tx)).runner;

    if (
      !runnerEntry ||
      !runnerEntry.enabled ||
      !runnerEntry.ready ||
      librarianRunnerIneligibility(runnerEntry)
    ) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Space Librarian runner is disabled or unavailable",
        { details: { reason: "space_librarian_disabled" } },
      );
    }

    // Re-verify actor's live grants on selectedProjectIds against current scope.
    await verifyActorTurnGrants(tx, {
      discussionId: discussion.id,
      actorUserId: actor.id,
      selectedProjectIds: turn.selectedProjectIds,
    });

    const maxAttemptResult = await tx.execute<{ max_attempt: number }>(sql`
      SELECT COALESCE(MAX(attempt_seq), 0)::integer AS max_attempt
      FROM space_discussion_turns
      WHERE discussion_id = ${discussion.id}
        AND trigger_message_id = ${turn.triggerMessageId}
    `);
    const nextAttemptSeq =
      Number(maxAttemptResult.rows[0]?.max_attempt ?? 0) + 1;
    const newTurnId = randomUUID();

    const [created] = await tx
      .insert(spaceDiscussionTurns)
      .values({
        id: newTurnId,
        discussionId: discussion.id,
        triggerMessageId: turn.triggerMessageId,
        attemptSeq: nextAttemptSeq,
        retriedFromTurnId: turn.id,
        requestedByUserId: actor.id,
        runId: null,
        status: "queued",
        scopeGeneration: discussion.scopeGeneration,
        contextEpoch: discussion.contextEpoch,
        selectedProjectIds: turn.selectedProjectIds,
        runnerId: null,
        responseMessageId: null,
        errorCode: null,
        errorReason: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    await appendSpaceDiscussionEventInTx(tx, {
      discussionId: discussion.id,
      eventType: "discussion.changed",
      changeKind: "turn_started",
      entityId: created.id,
      scopeGeneration: discussion.scopeGeneration,
      contextEpoch: discussion.contextEpoch,
      occurredAt: now,
    });

    const dto = toTurnDto(created);

    await tx.insert(spaceIdempotencyRecords).values({
      principalUserId: actor.id,
      spaceId: discussion.spaceId,
      scopeKind: "discussion",
      resourceId,
      idempotencyKey,
      requestDigest,
      responseStatus: 200,
      responseJson: dto as unknown as Record<string, unknown>,
      expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
    });

    return {
      dto,
      postCommit: { kind: "retry" as const, newTurnId: created.id },
    };
  });

  if (txResult.postCommit?.kind === "cancel") {
    if (opts.afterCommitStop) opts.afterCommitStop(txResult.postCommit.turnId);
    else
      await finishRequestedSpaceTurnStop(
        db,
        txResult.postCommit.turnId,
        now,
        opts.hosts,
      );
  } else if (txResult.postCommit?.kind === "retry") {
    const dispatchFn =
      opts.dispatch ??
      ((id: string) => dispatchSpaceDiscussionTurn(db, id, opts));

    void Promise.resolve(dispatchFn(txResult.postCommit.newTurnId)).catch(
      (err: unknown) => {
        log.error(
          {
            turnId:
              txResult.postCommit?.kind === "retry"
                ? txResult.postCommit.newTurnId
                : undefined,
            err: err instanceof Error ? err.message : String(err),
          },
          "space turn retry dispatch failed",
        );
      },
    );
  }

  return txResult.dto;
}

/**
 * Reconcile arm for `run_kind = 'space_librarian'` when the execution host
 * lost the running turn's session past grace.
 */
export async function failSpaceDiscussionTurnForHostLoss(
  db: SpaceDb,
  runId: string,
): Promise<"failed" | "none"> {
  const [turn] = await db
    .select({ id: spaceDiscussionTurns.id })
    .from(spaceDiscussionTurns)
    .where(
      and(
        eq(spaceDiscussionTurns.runId, runId),
        inArray(spaceDiscussionTurns.status, ["queued", "running"]),
      ),
    )
    .limit(1);

  if (turn) {
    const now = new Date();
    const status = await retainSpaceTurnStop(
      db,
      turn.id,
      {
        status: "failed",
        errorCode: "EXECUTOR_UNAVAILABLE",
        errorReason: "host_lost",
      },
      now,
    );
    const settled =
      status === "running"
        ? await finishRequestedSpaceTurnStop(db, turn.id, now)
        : null;

    return status === "failed" || settled?.status === "failed"
      ? "failed"
      : "none";
  }

  // Orphaned Running space_librarian run without an active turn.
  const [run] = await db
    .select({ assignmentId: runs.executionAssignmentId })
    .from(runs)
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.runKind, "space_librarian"),
        eq(runs.status, "Running"),
      ),
    );

  if (!run) return "none";
  if (run.assignmentId) {
    try {
      const executionDb = db as unknown as ExecutionDb;

      await stopOwnedSpaceExecution(
        executionDb,
        runId,
        run.assignmentId,
        createExecutionHosts({ db: executionDb }),
      );
    } catch (err) {
      log.warn(
        { err, runId, assignmentId: run.assignmentId },
        "orphaned Space discussion Run teardown pending",
      );

      return "none";
    }
  }
  const closed = await db.transaction(async (tx) => {
    const updated = await tx
      .update(runs)
      .set({ status: "Failed", endedAt: new Date() })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.runKind, "space_librarian"),
          eq(runs.status, "Running"),
          sql`${runs.executionAssignmentId} IS NOT DISTINCT FROM ${run.assignmentId}::text`,
        ),
      )
      .returning({ id: runs.id });

    if (updated.length === 0) return false;
    await releaseAssignmentForRun(
      tx as unknown as ExecutionDb,
      runId,
      "host_lost",
    );

    return true;
  });

  return closed ? "failed" : "none";
}

export type SpaceDiscussionTurnSweepSummary = {
  timedOut: number;
  staleScoped: number;
};

/** Discover expired/drifted attempts and retry teardown retained by any owner. */
export async function reconcileSpaceDiscussionTurns(
  db: SpaceDb = getDb() as unknown as SpaceDb,
  now: Date = new Date(),
  hosts?: ExecutionHosts,
): Promise<SpaceDiscussionTurnSweepSummary> {
  const summary: SpaceDiscussionTurnSweepSummary = {
    timedOut: 0,
    staleScoped: 0,
  };
  const needsStop = await db
    .select({
      id: spaceDiscussionTurns.id,
      stop: spaceDiscussionTurns.stopOutcome,
      stale: sql<boolean>`${spaceDiscussionTurns.scopeGeneration} <> ${spaceDiscussions.scopeGeneration}`,
    })
    .from(spaceDiscussionTurns)
    .innerJoin(
      spaceDiscussions,
      eq(spaceDiscussionTurns.discussionId, spaceDiscussions.id),
    )
    .where(
      and(
        inArray(spaceDiscussionTurns.status, ["queued", "running"]),
        or(
          isNotNull(spaceDiscussionTurns.stopOutcome),
          lt(spaceDiscussionTurns.deadlineAt, now),
          sql`${spaceDiscussionTurns.scopeGeneration} <> ${spaceDiscussions.scopeGeneration}`,
        ),
      ),
    )
    .orderBy(spaceDiscussionTurns.updatedAt, spaceDiscussionTurns.id)
    .limit(100);

  for (const row of needsStop) {
    const requested: SpaceTurnStopOutcome =
      row.stop ??
      (row.stale
        ? {
            status: "stale_scope",
            errorCode: "CONFLICT",
            errorReason: "stale_scope",
          }
        : {
            status: "timed_out",
            errorCode: "TIMEOUT",
            errorReason: "deadline",
          });

    try {
      const status = row.stop
        ? "running"
        : await retainSpaceTurnStop(db, row.id, requested, now);
      const result =
        status === "running"
          ? await finishRequestedSpaceTurnStop(db, row.id, now, hosts)
          : null;
      const terminal = result?.status ?? status;

      if (terminal === "timed_out") summary.timedOut += 1;
      if (terminal === "stale_scope") summary.staleScoped += 1;
    } catch (err) {
      log.error(
        { err, turnId: row.id, status: requested.status },
        "space discussion turn stop reconciliation failed",
      );
    }
  }

  return summary;
}
