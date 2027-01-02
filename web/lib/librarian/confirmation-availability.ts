import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { librarianConversations } from "@/lib/db/schema";
import type { CardTarget, LibrarianCardProposal } from "./cards";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import { and, eq, gt, inArray, notExists, sql } from "drizzle-orm";

import { runIdVisibleToViewerSql } from "@/lib/scratch-runs/visibility-sql";
import {
  hitlQuestionRevision,
  librarianCardProposalSchema,
  matchesFrozenCardTarget,
  runCardTarget,
} from "./cards";
import {
  isKnowledgeCardProposal,
  effectContextSchema,
} from "./knowledge-card-types";
import {
  matchesGovernedCardEffect,
  prepareKnowledgeCard,
} from "./knowledge-card-effects";
import { taskFilePreview, type TaskFilePreview } from "./task-selection";
import { memoryContentDigest } from "./memory";

import {
  hitlRequests,
  librarianCards,
  librarianMemoryTombstones,
  librarianOperations,
  runs,
  tasks,
  users,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  getActionableProjectIds,
  getVisibleProjects,
} from "@/lib/queries/visible-projects";

export type ConfirmationOwner = Pick<
  typeof librarianConversations.$inferSelect,
  "id" | "userId" | "currentSegmentId" | "contextEpoch" | "resetState"
>;

export async function readLibrarianProjectAccess(db: Db, ownerId: string) {
  const [owner] = await db
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, ownerId));

  if (!owner)
    throw new MaisterError(
      "UNAUTHENTICATED",
      "Librarian owner is unavailable.",
    );
  const [visible, actionable] = await Promise.all([
    getVisibleProjects(ownerId, owner.role, db),
    getActionableProjectIds(ownerId, owner.role, db),
  ]);

  return {
    visible: new Map(visible.map((project) => [project.id, project.slug])),
    actionable: new Set(actionable),
  };
}

type Access = Awaited<ReturnType<typeof readLibrarianProjectAccess>>;

async function pendingCandidates(db: Db, conversationId: string, ownerId: string) {
  const cards = librarianCards;

  return db
    .select({
      id: cards.id,
      segmentId: cards.segmentId,
      target: cards.target,
      targetRevision: cards.targetRevision,
      payload: cards.payload,
      effectContext: cards.effectContext,
      task: {
        id: tasks.id,
        projectId: tasks.projectId,
        revision: tasks.revision,
      },
      run: { id: runs.id, projectId: runs.projectId, status: runs.status },
      question: {
        id: hitlRequests.id,
        kind: hitlRequests.kind,
        prompt: hitlRequests.prompt,
        schema: hitlRequests.schema,
        createdAt: hitlRequests.createdAt,
        respondedAt: hitlRequests.respondedAt,
      },
    })
    .from(cards)
    .leftJoin(tasks, eq(tasks.id, sql`${cards.target}->>'taskId'`))
    .leftJoin(
      runs,
      and(
        eq(runs.id, sql`${cards.target}->>'runId'`),
        runIdVisibleToViewerSql(runs.id, ownerId),
      ),
    )
    .leftJoin(
      hitlRequests,
      and(
        eq(hitlRequests.id, sql`${cards.target}->>'hitlRequestId'`),
        eq(hitlRequests.runId, runs.id),
      ),
    )
    .where(
      and(
        eq(cards.conversationId, conversationId),
        sql`${cards.status} = 'pending'`,
        gt(cards.expiresAt, sql`now()`),
        notExists(
          db
            .select({ id: librarianOperations.id })
            .from(librarianOperations)
            .where(
              and(
                eq(librarianOperations.conversationId, cards.conversationId),
                eq(librarianOperations.segmentId, cards.segmentId),
                eq(librarianOperations.cardId, cards.id),
              ),
            ),
        ),
        notExists(
          db
            .select({ id: librarianOperations.id })
            .from(librarianOperations)
            .where(
              and(
                eq(librarianOperations.conversationId, cards.conversationId),
                eq(librarianOperations.segmentId, cards.segmentId),
                eq(
                  librarianOperations.idempotencyKey,
                  sql`'card:' || ${cards.id}`,
                ),
              ),
            ),
        ),
      ),
    );
}

type Candidate = Awaited<ReturnType<typeof pendingCandidates>>[number];

function currentTarget(
  card: Candidate,
  proposal: LibrarianCardProposal,
  owner: ConfirmationOwner,
  access: Access,
  forgotten: ReadonlySet<string>,
): CardTarget | null {
  if (isKnowledgeCardProposal(proposal)) return null;
  if (proposal.action === "task_files") return null;
  if (proposal.action === "memory_suggest") {
    if (
      owner.currentSegmentId !== card.segmentId ||
      owner.resetState !== "none" ||
      forgotten.has(memoryContentDigest(proposal.memory.content))
    )
      return null;
    const projectId = card.target.projectId;

    if (proposal.memory.scope === "project") {
      if (
        !projectId ||
        access.visible.get(projectId) !== proposal.memory.projectSlug
      )
        return null;
    }

    return {
      target: proposal.memory.scope === "project" ? { projectId } : {},
      revision: String(owner.contextEpoch),
    };
  }
  if (proposal.action === "statement_accept") {
    const task = card.task;

    if (
      task?.id !== proposal.taskId ||
      task.revision !== proposal.expectedRevision ||
      !access.actionable.has(task.projectId)
    )
      return null;

    return {
      target: { projectId: task.projectId, taskId: task.id },
      revision: String(task.revision),
    };
  }
  const run = card.run;

  if (
    run?.id !== proposal.runId ||
    !run.projectId ||
    !access.actionable.has(run.projectId)
  )
    return null;
  if (proposal.action === "hitl_respond") {
    const question = card.question;

    if (question?.id !== proposal.hitlRequestId || question.respondedAt)
      return null;

    return {
      target: {
        projectId: run.projectId,
        runId: run.id,
        hitlRequestId: question.id,
      },
      revision: hitlQuestionRevision(question),
    };
  }

  return runCardTarget(proposal, { ...run, projectId: run.projectId });
}

export async function withCardSavepoint<T>(
  tx: Db,
  fn: (sp: Db) => Promise<T>,
  onMaisterError: (error: MaisterError) => T,
): Promise<T> {
  try {
    return await tx.transaction((sp) => fn(sp as unknown as Db));
  } catch (error) {
    if (isMaisterError(error)) return onMaisterError(error);
    throw error;
  }
}

export type EligibleConfirmationsResult = {
  eligibleIds: string[];
  filePreviews: ReadonlyMap<string, TaskFilePreview>;
  evaluatedGovernedPendingIds: ReadonlySet<string>;
};

/** Uses the same scoped observation as the history page and its attention count. */
export async function readEligibleConfirmations(
  db: Db,
  owner: ConfirmationOwner,
  access?: Access,
): Promise<EligibleConfirmationsResult> {
  const candidates = (await pendingCandidates(db, owner.id, owner.userId)).flatMap((card) => {
    const proposal = librarianCardProposalSchema.safeParse(card.payload);

    return proposal.success ? [{ card, proposal: proposal.data }] : [];
  });

  if (!candidates.length) {
    return {
      eligibleIds: [],
      evaluatedGovernedPendingIds: new Set(),
      filePreviews: new Map(),
    };
  }
  const digests = [
    ...new Set(
      candidates.flatMap(({ proposal }) =>
        proposal.action === "memory_suggest"
          ? [memoryContentDigest(proposal.memory.content)]
          : [],
      ),
    ),
  ];
  const [currentAccess, tombstones] = await Promise.all([
    access ?? readLibrarianProjectAccess(db, owner.userId),
    digests.length
      ? db
          .select({ digest: librarianMemoryTombstones.contentDigest })
          .from(librarianMemoryTombstones)
          .where(
            and(
              eq(librarianMemoryTombstones.userId, owner.userId),
              inArray(librarianMemoryTombstones.contentDigest, digests),
            ),
          )
      : [],
  ]);
  const forgotten = new Set(tombstones.map(({ digest }) => digest));

  const eligible: string[] = [];
  const evaluatedGovernedPendingIds = new Set<string>();
  const governedCandidates: Array<{
    card: Candidate;
    proposal: Extract<
      LibrarianCardProposal,
      { action: "knowledge_proposal" | "brain_proposal" | "vault_edit" }
    >;
    context: ReturnType<typeof effectContextSchema.parse>;
  }> = [];

  const filePreviews = new Map<string, TaskFilePreview>();

  for (const { card, proposal } of candidates) {
    if (proposal.action === "task_files") {
      if (!currentAccess.visible.has(proposal.destination.projectId)) continue;
      const preview = await taskFilePreview(
        db as unknown as Parameters<typeof taskFilePreview>[0],
        owner.userId,
        card.id,
      );

      if (preview) {
        filePreviews.set(card.id, preview);
        eligible.push(card.id);
      }
      continue;
    }
    if (isKnowledgeCardProposal(proposal)) {
      const context = effectContextSchema.safeParse(card.effectContext);

      if (
        !context.success ||
        owner.contextEpoch !== context.data.contextEpoch ||
        owner.currentSegmentId !== card.segmentId ||
        owner.resetState !== "none"
      )
        continue;
      evaluatedGovernedPendingIds.add(card.id);
      governedCandidates.push({ card, proposal, context: context.data });
      continue;
    }
    const target = currentTarget(
      card,
      proposal,
      owner,
      currentAccess,
      forgotten,
    );

    if (target && matchesFrozenCardTarget(card, target)) eligible.push(card.id);
  }

  if (governedCandidates.length > 0) {
    await db.transaction(async (tx) => {
      for (const { card, proposal, context } of governedCandidates) {
        const matched = await withCardSavepoint(
          tx as unknown as Db,
          async (sp) => {
            const prepared = await prepareKnowledgeCard(
              sp as unknown as ExecutionDb,
              owner.userId,
              proposal,
              context.restrictions,
            );

            return matchesGovernedCardEffect(card, context.preview, prepared);
          },
          () => false,
        );

        if (matched) eligible.push(card.id);
      }
    });
  }

  return { eligibleIds: eligible, evaluatedGovernedPendingIds, filePreviews };
}

/** Uses the same scoped observation as the history page and its attention count. */
export async function readEligibleConfirmationIds(
  db: Db,
  owner: ConfirmationOwner,
  access?: Access,
): Promise<string[]> {
  const { eligibleIds } = await readEligibleConfirmations(db, owner, access);

  return eligibleIds;
}
