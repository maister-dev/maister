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
  SpaceDiscussionVisibilityRef,
} from "./types";

import { randomUUID } from "node:crypto";

import { and, count, eq, gte, inArray, lt, sql } from "drizzle-orm";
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
import { spaceUuidSchema } from "./schemas";
import {
  evaluateVisibilityRefForViewer,
  gatherScopedTurnContext,
  verifyActorTurnGrants,
} from "./source-context";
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
  SPACE_DISCUSSION_MAX_CITATIONS,
  SPACE_LIBRARIAN_DAILY_TURNS_PER_USER,
  SPACE_LIBRARIAN_MAX_CONCURRENT_TURNS_PER_USER,
  SPACE_LIBRARIAN_TURN_MAX_MINUTES,
} from "./types";

import { snapshotRunner } from "@/lib/acp-runners/resolve";
import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { projectRolesForActions } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  createExecutionHosts,
  releaseAssignmentForRun,
} from "@/lib/execution-host";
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
  | Readonly<{ status: "completed"; reply: string }>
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

export type SpaceTurnDispatchOptions = {
  hosts?: ExecutionHosts;
  now?: () => Date;
  runner?: RunnerCatalogEntry;
};

export type SpaceTurnActionOptions = SpaceTurnDispatchOptions & {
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

    if (text !== null && reply.length < SPACE_DISCUSSION_ASSISTANT_BODY_MAX) {
      reply += text;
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
  };
}

async function closeSpaceTurnSession(
  db: ExecutionDb,
  runId: string,
  assignmentId: string,
  hostSessionId: string | null,
  hosts?: ExecutionHosts,
): Promise<void> {
  if (!hostSessionId) return;

  const [run] = await db
    .select({ assignmentId: runs.executionAssignmentId })
    .from(runs)
    .where(eq(runs.id, runId));

  if (run?.assignmentId !== assignmentId) return;

  try {
    const client = await (hosts ?? createExecutionHosts({ db })).forAssignment({
      id: assignmentId,
    });

    await client.deleteSession(hostSessionId);
  } catch (err) {
    log.warn(
      {
        runId,
        assignmentId,
        err: err instanceof Error ? err.message : String(err),
      },
      "space discussion turn session close failed",
    );
  }
}

/**
 * Single transactional settlement boundary for a scoped Space Librarian turn.
 *
 * Lock order: `spaces` (if space-scoped) -> `space_discussions` -> `space_discussion_turns`.
 * Re-checks scope generation AND live actor/source grants before writing any
 * assistant message. Always revokes the turn's `space_librarian` token.
 */
export async function settleSpaceDiscussionTurnInTx(
  tx: SpaceDb,
  input: {
    turnId: string;
    outcome: SpaceTurnSettlementOutcome;
    fromStatuses?: readonly ("queued" | "running")[];
    assignmentId?: string | null;
    now?: Date;
  },
): Promise<SpaceTurnSettlementResult | null> {
  const now = input.now ?? new Date();
  const fromStatuses = input.fromStatuses ?? ["running"];

  const [turnPeek] = await tx
    .select({ discussionId: spaceDiscussionTurns.discussionId })
    .from(spaceDiscussionTurns)
    .where(eq(spaceDiscussionTurns.id, input.turnId))
    .limit(1);

  if (!turnPeek) return null;

  const locked = await lockSpaceAndDiscussion(tx, turnPeek.discussionId);

  if (!locked) return null;
  const { discussion } = locked;

  const [turn] = await tx
    .select()
    .from(spaceDiscussionTurns)
    .where(eq(spaceDiscussionTurns.id, input.turnId))
    .for("update");

  if (!turn || !fromStatuses.some((status) => status === turn.status)) {
    return null;
  }

  if (input.assignmentId !== undefined && turn.runId) {
    const [runRow] = await tx
      .select({ assignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, turn.runId))
      .limit(1);

    if ((runRow?.assignmentId ?? null) !== input.assignmentId) {
      return null;
    }
  }

  // Always revoke the turn's ephemeral `space_librarian` token on settlement.
  await revokeSpaceLibrarianTurnToken(tx, turn.id);

  let effectiveOutcome: SpaceTurnSettlementOutcome = input.outcome;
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

    const seenRefs = new Set<string>();
    const visibilityRefs: SpaceDiscussionVisibilityRef[] = [];

    for (const src of sources) {
      if (visibilityRefs.length >= SPACE_DISCUSSION_MAX_CITATIONS) break;
      const key = `${src.sourceKind}\0${src.projectId ?? ""}\0${src.sourceId}\0${src.sourceRevision ?? ""}`;

      if (seenRefs.has(key)) continue;
      seenRefs.add(key);
      visibilityRefs.push({
        sourceKind: src.sourceKind,
        projectId: src.projectId,
        sourceId: src.sourceId,
        sourceRevision: src.sourceRevision,
        restrictionClass: src.restrictionClass,
      });
    }

    const maxSeqResult = await tx.execute<{ max_seq: string }>(sql`
      SELECT COALESCE(MAX(seq), 0)::text AS max_seq
      FROM space_discussion_messages
      WHERE discussion_id = ${discussion.id}
    `);
    const nextSeq = BigInt(maxSeqResult.rows[0]?.max_seq ?? "0") + 1n;
    const msgId = randomUUID();
    const parsedReply = parseSpaceProposalReply(effectiveOutcome.reply);
    const boundedBody =
      parsedReply.text.slice(0, SPACE_DISCUSSION_ASSISTANT_BODY_MAX).trim() ||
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
      createdAt: now,
    });
    responseMessageId = msgId;
    if (parsedReply.envelope && verifiedActor) {
      const proposalRefs = sources.map((source) => ({
        sourceKind: source.sourceKind,
        projectId: source.projectId,
        sourceId: source.sourceId,
        sourceRevision: source.sourceRevision,
        restrictionClass: source.restrictionClass,
      }));
      await storeSpaceProposalInTx(tx, discussion, {
        actor: verifiedActor,
        turnId: turn.id,
        sourceMessageId: turn.triggerMessageId,
        projectIds: turn.selectedProjectIds,
        envelope: parsedReply.envelope,
        visibilityRefs: proposalRefs,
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

export async function prepareSpaceDiscussionPrompt(input: {
  db: ExecutionDb;
  ref: SpaceDiscussionRef;
  hostSessionId: string | null;
  outcome: PromptOwnerOutcome;
  hosts?: ExecutionHosts;
}): Promise<PreparedPromptOwner> {
  const { db, ref, outcome } = input;

  if (outcome.state === "fenced") {
    return { apply: async () => "superseded" as const };
  }

  const settledOutcome = await readSpaceTurnOutcome(outcome);

  await closeSpaceTurnSession(
    db,
    ref.runId,
    ref.assignmentId,
    input.hostSessionId,
    input.hosts,
  );

  return {
    apply: async (tx) => {
      const result = await settleSpaceDiscussionTurnInTx(
        tx as unknown as SpaceDb,
        {
          turnId: ref.turnId,
          outcome: settledOutcome,
          assignmentId: ref.assignmentId,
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
        hostSessionId: context.command.targetSessionId,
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

  let hostSessionId: string | null = null;
  let boundClient: BoundClient | null = null;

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
      visibleProposal.revision.visibilityRefs.every(
        (ref) => !ref.projectId || selected.has(ref.projectId),
      );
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
    const prompt = [draftInstructions, context.prompt]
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

    boundClient = execution.client;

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

    hostSessionId = session.hostSessionId;

    const handle = await boundClient.prompt(
      hostSessionId,
      { stepId: SPACE_DISCUSSION_STEP_ID, prompt },
      {
        admitOwner: (tx) =>
          admitSpaceDiscussionPrompt(tx, boundClient!, hostSessionId!, {
            discussionId: prepared.discussionId,
            turnId: prepared.turnId,
            scopeGeneration: prepared.scopeGeneration,
            promptOrdinal: 0,
          }),
      },
    );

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

    if (boundClient && hostSessionId) {
      await boundClient.cancelPrompt(hostSessionId).catch(() => null);
      await boundClient.deleteSession(hostSessionId).catch(() => null);
    }

    const reason =
      isMaisterError(err) && typeof err.details?.reason === "string"
        ? err.details.reason
        : "execution_failed";
    const outcome: SpaceTurnSettlementOutcome =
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
      "space discussion turn dispatch failed; settling turn",
    );

    return db.transaction((tx) =>
      settleSpaceDiscussionTurnInTx(tx, {
        turnId: prepared.turnId,
        outcome,
        fromStatuses: ["queued", "running"],
        assignmentId: prepared.assignmentId,
      }),
    );
  }
}

async function promptCommandOfSpaceTurn(
  db: SpaceDb,
  turnId: string,
): Promise<{
  id: string;
  targetSessionId: string | null;
  assignmentId: string;
} | null> {
  const [row] = await db
    .select({
      id: executionCommands.id,
      targetSessionId: executionCommands.targetSessionId,
      assignmentId: executionCommands.executionAssignmentId,
    })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.ownerKind, "space_discussion_turn"),
        sql`${executionCommands.ownerRef}->>'turnId' = ${turnId}`,
      ),
    )
    .orderBy(sql`${executionCommands.createdAt} DESC`)
    .limit(1);

  return row ?? null;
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
          postCommit: null as
            | { kind: "cancel"; turnId: string; runId: string | null }
            | { kind: "retry"; newTurnId: string }
            | null,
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

      await settleSpaceDiscussionTurnInTx(tx, {
        turnId: turn.id,
        outcome: {
          status: "cancelled",
          errorCode: "CANCELLED",
          errorReason: "cancelled",
        },
        fromStatuses: ["queued", "running"],
        now,
      });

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
        postCommit: {
          kind: "cancel" as const,
          turnId: turn.id,
          runId: turn.runId,
        },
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

    // Concurrent user turns cap (`maxConcurrentTurnsPerUser = 3`).
    const [concurrentRow] = await tx
      .select({ total: count() })
      .from(spaceDiscussionTurns)
      .where(
        and(
          eq(spaceDiscussionTurns.requestedByUserId, actor.id),
          inArray(spaceDiscussionTurns.status, ["queued", "running"]),
        ),
      );

    if (
      Number(concurrentRow?.total ?? 0) >=
      SPACE_LIBRARIAN_MAX_CONCURRENT_TURNS_PER_USER
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Too many concurrent Space Librarian turns in progress",
        { details: { reason: "turn_in_progress" } },
      );
    }

    // Daily turn budget cap (`dailyTurnsPerUser = 200`).
    const startOfUtcDay = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const [dailyRow] = await tx
      .select({ total: count() })
      .from(spaceDiscussionTurns)
      .where(
        and(
          eq(spaceDiscussionTurns.requestedByUserId, actor.id),
          gte(spaceDiscussionTurns.createdAt, startOfUtcDay),
        ),
      );

    if (Number(dailyRow?.total ?? 0) >= SPACE_LIBRARIAN_DAILY_TURNS_PER_USER) {
      throw new MaisterError(
        "BUDGET_EXCEEDED",
        "Daily Space Librarian turn cap reached",
        { details: { reason: "space_librarian_daily_cap" } },
      );
    }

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

  if (txResult.postCommit?.kind === "cancel" && txResult.postCommit.runId) {
    const command = await promptCommandOfSpaceTurn(
      db,
      txResult.postCommit.turnId,
    );

    if (command?.targetSessionId) {
      try {
        const hosts =
          opts.hosts ??
          createExecutionHosts({ db: db as unknown as ExecutionDb });
        const client = await hosts.forAssignment({ id: command.assignmentId });

        await client.cancelPrompt(command.targetSessionId).catch(() => null);
        await client.deleteSession(command.targetSessionId).catch(() => null);
      } catch (err) {
        log.warn(
          {
            turnId: txResult.postCommit.turnId,
            err: err instanceof Error ? err.message : String(err),
          },
          "space turn cancel: best-effort session teardown failed",
        );
      }
    }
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
    const settled = await db.transaction((tx) =>
      settleSpaceDiscussionTurnInTx(tx, {
        turnId: turn.id,
        outcome: {
          status: "failed",
          errorCode: "EXECUTOR_UNAVAILABLE",
          errorReason: "host_lost",
        },
        fromStatuses: ["queued", "running"],
      }),
    );

    return settled ? "failed" : "none";
  }

  // Orphaned Running space_librarian run without an active turn.
  const closed = await db.transaction(async (tx) => {
    const updated = await tx
      .update(runs)
      .set({ status: "Failed", endedAt: new Date() })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.runKind, "space_librarian"),
          eq(runs.status, "Running"),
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

/**
 * Periodic backstop sweep for Space discussion turns:
 * 1. Marks overdue `running` turns (`deadline_at < now`) as `timed_out`.
 * 2. Marks active turns whose `scope_generation` drifted behind their
 *    discussion as `stale_scope`.
 */
export async function reconcileSpaceDiscussionTurns(
  db: SpaceDb = getDb() as unknown as SpaceDb,
  now: Date = new Date(),
): Promise<SpaceDiscussionTurnSweepSummary> {
  const summary: SpaceDiscussionTurnSweepSummary = {
    timedOut: 0,
    staleScoped: 0,
  };

  const overdue = await db
    .select({ id: spaceDiscussionTurns.id })
    .from(spaceDiscussionTurns)
    .where(
      and(
        eq(spaceDiscussionTurns.status, "running"),
        lt(spaceDiscussionTurns.deadlineAt, now),
      ),
    )
    .limit(100);

  for (const row of overdue) {
    try {
      const command = await promptCommandOfSpaceTurn(db, row.id);

      if (command?.targetSessionId) {
        const client = await createExecutionHosts({
          db: db as unknown as ExecutionDb,
        }).forAssignment({ id: command.assignmentId });

        await client.cancelPrompt(command.targetSessionId).catch(() => null);
        await client.deleteSession(command.targetSessionId).catch(() => null);
      }

      const settled = await db.transaction((tx) =>
        settleSpaceDiscussionTurnInTx(tx, {
          turnId: row.id,
          outcome: {
            status: "timed_out",
            errorCode: "TIMEOUT",
            errorReason: "deadline",
          },
          fromStatuses: ["running"],
          now,
        }),
      );

      if (settled) summary.timedOut += 1;
    } catch (err) {
      log.error(
        {
          turnId: row.id,
          err: err instanceof Error ? err.message : String(err),
        },
        "space discussion turn deadline sweep failed",
      );
    }
  }

  const drifted = await db
    .select({ id: spaceDiscussionTurns.id })
    .from(spaceDiscussionTurns)
    .innerJoin(
      spaceDiscussions,
      eq(spaceDiscussions.id, spaceDiscussionTurns.discussionId),
    )
    .where(
      and(
        inArray(spaceDiscussionTurns.status, ["queued", "running"]),
        sql`${spaceDiscussionTurns.scopeGeneration} <> ${spaceDiscussions.scopeGeneration}`,
      ),
    )
    .limit(100);

  for (const row of drifted) {
    try {
      const settled = await db.transaction((tx) =>
        settleSpaceDiscussionTurnInTx(tx, {
          turnId: row.id,
          outcome: {
            status: "stale_scope",
            errorCode: "CONFLICT",
            errorReason: "stale_scope",
          },
          fromStatuses: ["queued", "running"],
          now,
        }),
      );

      if (settled) summary.staleScoped += 1;
    } catch (err) {
      log.error(
        {
          turnId: row.id,
          err: err instanceof Error ? err.message : String(err),
        },
        "space discussion turn stale-scope sweep failed",
      );
    }
  }

  return summary;
}
