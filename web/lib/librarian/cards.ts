import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import { createHash } from "node:crypto";

import { and, eq } from "drizzle-orm";
import pino from "pino";
import { runIdVisibleToViewerSql } from "@/lib/scratch-runs/visibility-sql";
import { z } from "zod";

import { proposeTaskSelection, taskFileProposalSchema } from "./task-selection";
import { lockLibrarianKnowledgeContext } from "./knowledge-authority";
import {
  isKnowledgeCardProposal,
  knowledgeCardProposalSchemas,
  effectContextSchema,
} from "./knowledge-card-types";
import { prepareKnowledgeCard } from "./knowledge-card-effects";

import { requireProjectActionForUser, type ProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  hitlRequests,
  librarianCards,
  librarianConversations,
  runs,
  tasks,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { librarianConfig } from "@/lib/librarian/config";
import {
  assertMemorySuggestionNotForgotten,
  assertMemoryTurnFence,
  memoryDraftSchema,
  projectForDraft,
} from "@/lib/librarian/memory";
import { taskStatementSchema } from "@/lib/tasks/statement";
import { contentDigest } from "@/lib/evaluations/digest";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";

type Db = ReturnType<typeof getDb>;

export const librarianCardProposalSchema = z.discriminatedUnion("action", [
  ...knowledgeCardProposalSchemas,
  taskFileProposalSchema,
  z
    .object({
      action: z.literal("memory_suggest"),
      memory: memoryDraftSchema,
      rationale: z.string().max(1000).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("statement_accept"),
      taskId: z.string().guid(),
      expectedRevision: z.number().int().nonnegative(),
      statement: taskStatementSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("hitl_respond"),
      runId: z.string().guid(),
      hitlRequestId: z.string().guid(),
      response: z.record(z.string(), z.unknown()),
    })
    .strict(),
  z
    .object({
      action: z.literal("run_promote"),
      runId: z.string().guid(),
      mode: z.enum(["local_merge", "rebase_merge", "pull_request"]),
      reviewedTargetCommit: z.string().regex(/^[0-9a-f]{40,64}$/),
    })
    .strict(),
  z
    .object({
      action: z.literal("run_discard"),
      runId: z.string().guid(),
    })
    .strict(),
]);

export type LibrarianCardProposal = z.infer<typeof librarianCardProposalSchema>;

const log = pino({
  name: "librarian.cards",
  level: process.env.LOG_LEVEL ?? "info",
});

function cardTtlMinutes(): number {
  return librarianConfig().confirmationTtlMinutes;
}

async function assertOwnerAction(
  userId: string,
  projectId: string,
  action: ProjectAction,
): Promise<void> {
  try {
    await requireProjectActionForUser(userId, projectId, action);
  } catch (err) {
    if (!isMaisterError(err)) throw err;
    try {
      await requireProjectActionForUser(userId, projectId, "readBoard");
    } catch (visibilityErr) {
      if (!isMaisterError(visibilityErr)) throw visibilityErr;
      throw new MaisterError("PRECONDITION", "card target is unavailable", {
        details: { reason: "target_changed" },
      });
    }
    throw err;
  }
}

export function hitlQuestionRevision(question: {
  id: string;
  kind: string;
  prompt: string;
  schema: unknown;
  createdAt: Date;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        id: question.id,
        kind: question.kind,
        prompt: question.prompt,
        schema: question.schema,
        createdAt: question.createdAt.toISOString(),
      }),
    )
    .digest("hex");
}

export type CardTarget = { target: Record<string, string>; revision: string };

export function matchesFrozenCardTarget(
  frozen: { target: Record<string, string>; targetRevision: string | null },
  current: CardTarget,
): boolean {
  return (
    frozen.targetRevision === current.revision &&
    Object.keys(frozen.target).length === Object.keys(current.target).length &&
    Object.entries(current.target).every(
      ([key, value]) => frozen.target[key] === value,
    )
  );
}

export function runCardTarget(
  proposal: Extract<
    LibrarianCardProposal,
    { action: "run_promote" | "run_discard" }
  >,
  run: { id: string; projectId: string; status: string },
): CardTarget | null {
  if (proposal.action === "run_promote" && run.status !== "Review") return null;

  return {
    target: { projectId: run.projectId, runId: run.id },
    revision:
      proposal.action === "run_promote"
        ? `${run.status}:${proposal.reviewedTargetCommit}`
        : run.status,
  };
}

export async function cardTarget(
  proposal: LibrarianCardProposal,
  ownerUserId: string,
  db: Db,
): Promise<CardTarget> {
  if (proposal.action === "task_files")
    throw new MaisterError("CONFLICT", "A private selection is required");
  if (isKnowledgeCardProposal(proposal))
    return db.transaction(async (tx) => {
      const { target, revision } = await prepareKnowledgeCard(
        tx as unknown as ExecutionDb,
        ownerUserId,
        proposal,
      );

      return { target, revision };
    });
  if (proposal.action === "memory_suggest") {
    const [conversation] = await db
      .select({ contextEpoch: librarianConversations.contextEpoch })
      .from(librarianConversations)
      .where(eq(librarianConversations.userId, ownerUserId));

    if (!conversation)
      throw new MaisterError("PRECONDITION", "conversation is unavailable");
    const projectId = await projectForDraft(db, ownerUserId, proposal.memory);

    await assertMemorySuggestionNotForgotten(
      db,
      ownerUserId,
      proposal.memory.content,
    );

    return {
      target: projectId ? { projectId } : {},
      revision: String(conversation.contextEpoch),
    };
  }
  if (proposal.action === "statement_accept") {
    const [task] = await db
      .select({
        id: tasks.id,
        projectId: tasks.projectId,
        revision: tasks.revision,
      })
      .from(tasks)
      .where(eq(tasks.id, proposal.taskId));

    if (!task)
      throw new MaisterError("PRECONDITION", "card target is unavailable", {
        details: { reason: "target_changed" },
      });
    await assertOwnerAction(ownerUserId, task.projectId, "editTask");

    if (task.revision !== proposal.expectedRevision) {
      throw new MaisterError(
        "CONFLICT",
        "task revision changed before the card was proposed",
        {
          details: { reason: "target_changed" },
        },
      );
    }

    return {
      target: { projectId: task.projectId, taskId: task.id },
      revision: String(task.revision),
    };
  }

  const [run] = await db
    .select({
      id: runs.id,
      projectId: runs.projectId,
      runKind: runs.runKind,
      status: runs.status,
    })
    .from(runs)
    .where(and(
      eq(runs.id, proposal.runId),
      runIdVisibleToViewerSql(runs.id, ownerUserId),
    ));

  if (!run?.projectId)
    throw new MaisterError("PRECONDITION", "card target is unavailable", {
      details: { reason: "target_changed" },
    });
  const action: ProjectAction =
    proposal.action === "hitl_respond"
      ? "answerHitl"
      : proposal.action === "run_promote"
        ? "promoteRun"
        : "recoverRun";

  if (run.runKind === "scratch") {
    await authorizeProjectScratchRun(
      db as unknown as ExecutionDb,
      run.id,
      ownerUserId,
      action,
    );
  } else {
    await assertOwnerAction(ownerUserId, run.projectId, action);
  }

  if (proposal.action === "hitl_respond") {
    const [question] = await db
      .select({
        id: hitlRequests.id,
        runId: hitlRequests.runId,
        kind: hitlRequests.kind,
        prompt: hitlRequests.prompt,
        schema: hitlRequests.schema,
        createdAt: hitlRequests.createdAt,
        respondedAt: hitlRequests.respondedAt,
      })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.id, proposal.hitlRequestId),
          eq(hitlRequests.runId, run.id),
        ),
      );

    if (!question || question.respondedAt) {
      throw new MaisterError(
        "CONFLICT",
        "HITL question changed before the card was proposed",
        {
          details: { reason: "target_changed" },
        },
      );
    }

    return {
      target: {
        projectId: run.projectId,
        runId: run.id,
        hitlRequestId: question.id,
      },
      revision: hitlQuestionRevision(question),
    };
  }

  const target = runCardTarget(proposal, { ...run, projectId: run.projectId });

  if (!target) {
    throw new MaisterError(
      "CONFLICT",
      "run left Review before the card was proposed",
      {
        details: { reason: "target_changed" },
      },
    );
  }

  return target;
}

export async function proposeLibrarianCard(
  input: {
    conversationId: string;
    segmentId: string;
    ownerUserId: string;
    proposal: LibrarianCardProposal;
    turnId?: string;
    tokenId?: string;
    operationId?: string;
    recordCreated: (
      db: Db,
      cardId: string,
      selection?: Record<string, unknown>,
    ) => Promise<void>;
  },
  db: Db = getDb(),
): Promise<{
  cardId: string;
  expiresAt: Date;
  selection?: Record<string, unknown>;
}> {
  const proposal = librarianCardProposalSchema.parse(input.proposal);

  if (proposal.action === "task_files")
    return proposeTaskSelection(
      db,
      input,
      proposal,
      new Date(Date.now() + cardTtlMinutes() * 60_000),
    );

  if (isKnowledgeCardProposal(proposal)) {
    if (!input.tokenId)
      throw new MaisterError(
        "UNAUTHORIZED",
        "A current librarian confirmation token is required",
      );
    const tokenId = input.tokenId;
    const expiresAt = new Date(Date.now() + cardTtlMinutes() * 60_000);

    return db.transaction(async (tx) => {
      const context = await lockLibrarianKnowledgeContext(
        tx,
        tokenId,
        "librarian:cards",
      );

      if (
        context.ownerId !== input.ownerUserId ||
        context.turnId !== input.turnId ||
        context.conversationId !== input.conversationId ||
        context.segmentId !== input.segmentId
      )
        throw new MaisterError(
          "UNAUTHORIZED",
          "The confirmation does not belong to this turn",
        );
      const prepared = await prepareKnowledgeCard(
        tx as unknown as ExecutionDb,
        context.ownerId,
        proposal,
        context.capture.restrictions,
      );
      const effect = effectContextSchema.parse({
        schemaVersion: 1,
        turnId: context.turnId,
        contextEpoch: context.contextEpoch,
        restrictions: prepared.restrictions,
        preview: prepared.preview,
      });

      if (Buffer.byteLength(JSON.stringify(effect.restrictions)) > 65536)
        throw new MaisterError(
          "PRECONDITION",
          "Confirmation source capture exceeds its bound",
        );
      const [created] = await tx
        .insert(librarianCards)
        .values({
          conversationId: context.conversationId,
          segmentId: context.segmentId,
          kind: prepared.kind,
          status: "pending",
          target: prepared.target,
          targetRevision: prepared.revision,
          payload: proposal,
          payloadDigest: contentDigest(proposal),
          effectContext: effect,
          requiresOwner: true,
          expiresAt,
        })
        .returning({ id: librarianCards.id });

      if (!created)
        throw new MaisterError("CRASH", "The confirmation was not retained");
      await input.recordCreated(tx as unknown as Db, created.id);
      log.info(
        { cardId: created.id, turnId: context.turnId, kind: prepared.kind },
        "librarian confirmation retained",
      );

      return { cardId: created.id, expiresAt };
    });
  }

  const { target, revision } = await cardTarget(
    proposal,
    input.ownerUserId,
    db,
  );
  const digest = createHash("sha256")
    .update(JSON.stringify(proposal))
    .digest("hex");
  const expiresAt = new Date(Date.now() + cardTtlMinutes() * 60_000);
  const card = await db.transaction(async (tx) => {
    if (proposal.action === "memory_suggest") {
      if (!input.turnId)
        throw new MaisterError(
          "UNAUTHORIZED",
          "memory suggestion needs an owner-message turn",
        );
      await assertMemoryTurnFence(
        tx as unknown as Db,
        input.ownerUserId,
        input.turnId,
      );
      const current = await cardTarget(
        proposal,
        input.ownerUserId,
        tx as unknown as Db,
      );

      if (
        current.revision !== revision ||
        current.target.projectId !== target.projectId
      )
        throw new MaisterError("CONFLICT", "memory suggestion target changed", {
          details: { reason: "target_changed" },
        });
    }
    const [created] = await tx
      .insert(librarianCards)
      .values({
        conversationId: input.conversationId,
        segmentId: input.segmentId,
        kind:
          proposal.action === "statement_accept"
            ? "statement_proposal"
            : proposal.action === "memory_suggest"
              ? "memory_suggestion"
              : "confirmation",
        status: "pending",
        target,
        targetRevision: revision,
        payload: proposal,
        payloadDigest: digest,
        requiresOwner: true,
        expiresAt,
      })
      .returning({ id: librarianCards.id });

    await input.recordCreated(tx as unknown as Db, created.id);

    return created;
  });

  log.info(
    { cardId: card.id, kind: proposal.action, decision: "proposed" },
    "librarian card proposed",
  );

  return { cardId: card.id, expiresAt };
}
