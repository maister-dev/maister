import "server-only";

import type { DialogueAttachmentSummary } from "@/lib/attachments/dialogue-attachments";
import type { InjectedMemoryBlock } from "@/lib/brain/injected-memory-read";
import type { Db } from "@/lib/execution-host/db";
import type { LibrarianMessageRow, LibrarianTurnRow } from "@/lib/db/schema";
import type { LibrarianSubject } from "./types";

import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, gt, inArray, or, sql } from "drizzle-orm";

import { runIdVisibleToViewerSql } from "@/lib/scratch-runs/visibility-sql";
import { privateQuestionView, resolvedPrivateQuestionView } from "./questions";
import { librarianTurnRef } from "./turn-ref";
import {
  readCurrentWork,
  readHistoryOwner,
  type HistoryItem,
  type WorkAttention,
} from "./action-history";
import {
  readEligibleConfirmationIds,
  readEligibleConfirmations,
  type ConfirmationOwner,
} from "./confirmation-availability";
import { lockOwnerConversation } from "./conversation";
import {
  readLibrarianSettings,
  type LibrarianAvailabilityState,
} from "./settings";
import {
  getLinkedWork,
  type LibrarianCardView,
  type LibrarianOperationView,
  type LibrarianRelatedTaskView,
} from "./read-models";
import { visibleLibrarianTurnSources } from "./disclosed-context";

import {
  listDialogueAttachmentsByOwners,
  toDialogueAttachmentSummaries,
} from "@/lib/attachments/dialogue-attachments";
import { loadInjectedMemoryForViewer } from "@/lib/brain/injected-memory-read";
import { personalMemoryDependenciesReadable } from "@/lib/personal-memory/dependencies";
import {
  librarianCards,
  librarianConversations,
  librarianSegments,
  librarianContextSnapshots,
  librarianMemoryItems,
  librarianMessages,
  librarianUpdates,
  librarianTurns,
  domainEvents,
  projects,
  platformRuntimeSettings,
  runs,
  tasks,
  users,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { isNonCodeWorkRun, workRunEvidenceColumns } from "@/lib/queries/latest-work-run-order";
import { getVisibleProjects } from "@/lib/queries/visible-projects";
import { primaryAttemptOrder } from "@/lib/tasks/primary-execution";
import {
  deriveWorkStage,
  type WorkStage,
  type PromotedKind,
} from "@/lib/work/stage";

// ADR-185 / web.openapi.yaml: explicit DTO projections — never a row.

export type LibrarianIndicatorState =
  "none" | "running" | "unread" | "action_required";

export type LibrarianMessageDto = {
  id: string;
  seq: string;
  segmentId: string;
  authorKind: LibrarianMessageRow["authorKind"];
  body: string | null;
  masked: boolean;
  deliveryState: LibrarianMessageRow["deliveryState"];
  subject: LibrarianSubject | null;
  turnId: string | null;
  turnVariant?: "explain";
  card: ReturnType<typeof privateQuestionView> | null;
  update: LibrarianUpdateDto | null;
  taskChips: never[];
  attachments: DialogueAttachmentSummary[];
  usedMemoryItemIds: string[];
  injectedMemory: InjectedMemoryBlock | null;
  createdAt: string;
};

export type LibrarianUpdateDto = {
  updateId: string;
  eventKind: string;
  task: {
    taskId: string;
    available: boolean;
    taskKey: string | null;
    title: string | null;
    projectSlug: string | null;
    status: string | null;
    workStage: WorkStage | null;
  } | null;
  runId: string | null;
  runStatus: string | null;
  workStage: WorkStage | null;
  promotedKind: PromotedKind | null;
  occurredAt: string;
};

export type LibrarianTurnDto = {
  id: string;
  variant: LibrarianTurnRow["variant"];
  status: LibrarianTurnRow["status"];
  failureReason: string | null;
  queuePosition: number | null;
  messageId: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  deadlineAt: string | null;
};

export function librarianMessageDto(
  row: LibrarianMessageRow,
  options: {
    masked?: boolean;
    update?: LibrarianUpdateDto | null;
    card?: ReturnType<typeof privateQuestionView> | null;
    usedMemoryItemIds?: string[];
    injectedMemory?: InjectedMemoryBlock | null;
    turnVariant?: LibrarianTurnRow["variant"];
    attachments?: DialogueAttachmentSummary[];
  } = {},
): LibrarianMessageDto {
  return {
    id: row.id,
    seq: row.seq.toString(),
    segmentId: row.segmentId,
    authorKind: row.authorKind,
    body:
      options.masked ||
      (row.authorKind === "owner" && options.turnVariant === "explain")
        ? null
        : row.body,
    masked: options.masked ?? false,
    deliveryState: row.deliveryState,
    subject: options.masked ? null : (row.subject ?? null),
    turnId: row.turnId ?? null,
    ...(row.authorKind === "owner" && options.turnVariant === "explain"
      ? { turnVariant: "explain" as const }
      : {}),
    card: options.masked ? null : (options.card ?? null),
    update: options.masked ? null : (options.update ?? null),
    taskChips: [],
    attachments: options.masked ? [] : (options.attachments ?? []),
    usedMemoryItemIds: options.masked ? [] : (options.usedMemoryItemIds ?? []),
    injectedMemory:
      options.masked || row.authorKind !== "librarian"
        ? null
        : (options.injectedMemory ?? null),
    createdAt: row.createdAt.toISOString(),
  };
}

/** Re-checks project visibility on every page read, including old updates. */
export async function librarianMessageDtos(
  rows: LibrarianMessageRow[],
  ownerId: string,
  db: Db,
): Promise<LibrarianMessageDto[]> {
  const [owner] = await db
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, ownerId));
  const visible = owner
    ? await getVisibleProjects(ownerId, owner.role, db)
    : [];
  const visibleIds = new Set(visible.map((project) => project.id));
  const visibleSlugs = new Map(
    visible.map((project) => [project.id, project.slug]),
  );
  const ownerTurnIds = rows
    .filter((row) => row.authorKind === "owner" && row.turnId)
    .map((row) => row.turnId!);
  const ownerTurnRows =
    ownerTurnIds.length > 0
      ? await db
          .select({ id: librarianTurns.id, variant: librarianTurns.variant })
          .from(librarianTurns)
          .where(inArray(librarianTurns.id, ownerTurnIds))
      : [];
  const ownerTurnVariantById = new Map(
    ownerTurnRows.map((turn) => [turn.id, turn.variant]),
  );
  const replyTurnIds = rows
    .filter((row) => row.authorKind === "librarian" && row.turnId)
    .map((row) => row.turnId!);
  const snapshots =
    replyTurnIds.length > 0
      ? await db
          .select({
            turnId: librarianContextSnapshots.turnId,
            memoryItemRevisions: librarianContextSnapshots.memoryItemRevisions,
          })
          .from(librarianContextSnapshots)
          .where(inArray(librarianContextSnapshots.turnId, replyTurnIds))
      : [];
  const snapshotByTurnId = new Map(
    snapshots.map((snapshot) => [snapshot.turnId, snapshot]),
  );
  const referencedMemoryIds = [
    ...new Set(
      snapshots.flatMap((snapshot) =>
        Object.keys(snapshot.memoryItemRevisions),
      ),
    ),
  ];
  const memoryRows =
    referencedMemoryIds.length > 0
      ? await db
          .select({
            id: librarianMemoryItems.id,
            forgottenAt: librarianMemoryItems.forgottenAt,
            sourceProjectIds: librarianMemoryItems.sourceProjectIds,
          })
          .from(librarianMemoryItems)
          .where(
            and(
              inArray(librarianMemoryItems.id, referencedMemoryIds),
              personalMemoryDependenciesReadable(
                librarianMemoryItems.sourceRefs,
                librarianMemoryItems.userId,
              ),
            ),
          )
      : [];
  const visibleMemoryIds = new Set(
    memoryRows
      .filter(
        (item) =>
          item.forgottenAt === null &&
          item.sourceProjectIds.every((id) => visibleIds.has(id)),
      )
      .map((item) => item.id),
  );
  const updateIds = rows
    .map((row) => row.updateId)
    .filter((id): id is string => !!id);
  const updates =
    updateIds.length > 0
      ? await db
          .select()
          .from(librarianUpdates)
          .where(inArray(librarianUpdates.id, updateIds))
      : [];
  const updateById = new Map(updates.map((update) => [update.id, update]));
  const taskIds = updates
    .map((update) => update.taskId)
    .filter((id): id is string => !!id);
  const runIds = [
    ...updates.map((update) => update.runId),
    ...rows.map((row) => row.subject?.runId),
  ].filter((id): id is string => !!id);
  const [taskRows, runRows, projectRows, eventRows] = await Promise.all([
    taskIds.length > 0
      ? db
          .select({
            id: tasks.id,
            projectId: tasks.projectId,
            number: tasks.number,
            title: tasks.title,
            status: tasks.status,
            stage: tasks.stage,
            triageStatus: tasks.triageStatus,
          })
          .from(tasks)
          .where(inArray(tasks.id, taskIds))
      : Promise.resolve([]),
    runIds.length > 0 || taskIds.length > 0
      ? db
          .select({
            id: runs.id,
            taskId: runs.taskId,
            status: runs.status,
            runKind: runs.runKind,
            ...workRunEvidenceColumns,
            executionRole: runs.executionRole,
            primaryAttemptNumber: runs.primaryAttemptNumber,
            startedAt: runs.startedAt,
          })
          .from(runs)
          .where(and(
            or(inArray(runs.taskId, taskIds), inArray(runs.id, runIds)),
            inArray(runs.projectId, [...visibleIds]),
            runIdVisibleToViewerSql(runs.id, ownerId),
          ))
          .orderBy(...primaryAttemptOrder)
      : Promise.resolve([]),
    visible.length > 0
      ? db
          .select({ id: projects.id, taskKey: projects.taskKey })
          .from(projects)
          .where(
            inArray(
              projects.id,
              visible.map((project) => project.id),
            ),
          )
      : Promise.resolve([]),
    updates.length > 0
      ? db
          .select({ id: domainEvents.id, occurredAt: domainEvents.occurredAt })
          .from(domainEvents)
          .where(
            inArray(
              domainEvents.id,
              updates.map((update) => update.domainEventId),
            ),
          )
      : Promise.resolve([]),
  ]);
  const taskById = new Map(taskRows.map((task) => [task.id, task]));
  const runById = new Map(runRows.map((run) => [run.id, run]));
  const latestRunByTaskId = new Map<string, (typeof runRows)[number]>();

  // Task fallback selects the latest primary execution attempt; a newer
  // auxiliary helper never replaces primary evidence while explicit `runById`
  // references stay intact.
  for (const run of runRows) {
    if (!run.taskId || latestRunByTaskId.has(run.taskId)) continue;
    const isPrimary =
      run.executionRole === "primary" ||
      (run.executionRole === null && run.runKind === "flow");

    if (isPrimary) {
      latestRunByTaskId.set(run.taskId, run);
    }
  }
  const runIdsForWorkspace = runRows.map((run) => run.id);
  const workspaceRows =
    runIdsForWorkspace.length > 0
      ? await db
          .select({
            runId: workspaces.runId,
            promotionState: workspaces.promotionState,
            removedAt: workspaces.removedAt,
          })
          .from(workspaces)
          .where(inArray(workspaces.runId, runIdsForWorkspace))
      : [];
  const workspaceByRunId = new Map(
    workspaceRows.map((workspace) => [workspace.runId, workspace]),
  );
  const keyByProjectId = new Map(
    projectRows.map((project) => [project.id, project.taskKey]),
  );
  const occurredAtByEventId = new Map(
    eventRows.map((event) => [event.id, event.occurredAt]),
  );

  const ids = rows.flatMap((row) => (row.cardId ? [row.cardId] : []));
  const questions = ids.length
    ? await db
        .select({ card: librarianCards })
        .from(librarianCards)
        .innerJoin(
          librarianConversations,
          eq(librarianConversations.id, librarianCards.conversationId),
        )
        .where(
          and(
            eq(librarianConversations.userId, ownerId),
            eq(librarianCards.kind, "question"),
            inArray(librarianCards.id, ids),
          ),
        )
    : [];
  const byCardId = new Map(questions.map(({ card }) => [card.id, card]));

  const disclosures = await visibleLibrarianTurnSources(
    db,
    ownerId,
    rows.flatMap(({ turnId }) => (turnId ? [turnId] : [])),
  );

  const rowMasked = new Map<string, boolean>();
  const unmaskedLibrarianTurnIds = new Set<string>();

  for (const row of rows) {
    const updateRunId = row.updateId ? updateById.get(row.updateId)?.runId : null;
    const masked =
      Boolean(updateRunId && !runById.has(updateRunId)) ||
      Boolean(row.subject?.runId && !runById.has(row.subject.runId)) ||
      (row.authorKind !== "owner" &&
        (row.sourceProjectIds.some((projectId) => !visibleIds.has(projectId)) ||
          Boolean(row.turnId && disclosures.get(row.turnId) === null)));

    rowMasked.set(row.id, masked);
    if (!masked && row.authorKind === "librarian" && row.turnId) {
      unmaskedLibrarianTurnIds.add(row.turnId);
    }
  }

  const injectedMemoryByTurnId = new Map<string, InjectedMemoryBlock>();

  if (unmaskedLibrarianTurnIds.size > 0) {
    const readDb = db as unknown as Parameters<
      typeof loadInjectedMemoryForViewer
    >[0];
    const blocks = await loadInjectedMemoryForViewer(readDb, ownerId, {
      kind: "librarian_turns",
      turnIds: [...unmaskedLibrarianTurnIds],
    });

    if (blocks.length > 0) {
      const snapRows = (
        await readDb.execute(sql`
          SELECT id, librarian_turn_id
          FROM brain_snapshots
          WHERE id IN (${sql.join(
            blocks.map((block) => sql`${block.snapshotId}`),
            sql`, `,
          )})
            AND librarian_turn_id IS NOT NULL
        `)
      ).rows;
      const blockBySnapId = new Map(blocks.map((b) => [b.snapshotId, b]));

      for (const snapRow of snapRows) {
        const snapId = String(snapRow.id);
        const turnId =
          typeof snapRow.librarian_turn_id === "string"
            ? snapRow.librarian_turn_id
            : null;
        const block = blockBySnapId.get(snapId);

        if (turnId && block) injectedMemoryByTurnId.set(turnId, block);
      }
    }
  }

  const ownerMessageIds = rows
    .filter((row) => row.authorKind === "owner")
    .map((row) => row.id);
  const attachmentsByMessageId =
    ownerMessageIds.length > 0
      ? await listDialogueAttachmentsByOwners(db, {
          ownerKind: "librarian_message",
          librarianMessageIds: ownerMessageIds,
        })
      : new Map();

  return Promise.all(
    rows.map(async (row) => {
      const masked = rowMasked.get(row.id) ?? false;
      const update = row.updateId ? updateById.get(row.updateId) : null;
      const task = update?.taskId ? taskById.get(update.taskId) : null;
      const slug = task ? visibleSlugs.get(task.projectId) : null;
      const latest = task ? latestRunByTaskId.get(task.id) : null;
      const active = latest?.supersededByCorrection ? null : latest;
      const run = update?.runId ? runById.get(update.runId) : active;
      const stageRun = run?.supersededByCorrection ? active : run;
      const workspace = stageRun ? workspaceByRunId.get(stageRun.id) : null;
      const stage = task
        ? deriveWorkStage({
            taskStatus: task.status,
            taskStage: task.stage,
            triageStatus: task.triageStatus,
            runStatus: stageRun?.status ?? null,
            runKind: stageRun?.runKind ?? null,
            nonCodeReport: isNonCodeWorkRun(stageRun),
            promotionState: workspace?.promotionState ?? null,
            workspaceRemoved: !!workspace?.removedAt,
            blockingRelationCount: 0,
            openBlockingClarificationCount: 0,
            progress: null,
          })
        : null;
      const projectKey = task ? keyByProjectId.get(task.projectId) : null;

      const card = row.cardId ? byCardId.get(row.cardId) : null;

      return librarianMessageDto(row, {
        masked,
        card:
          row.authorKind === "librarian" &&
          !masked &&
          card &&
          card.questionTurnId === row.turnId &&
          card.segmentId === row.segmentId
            ? await resolvedPrivateQuestionView(
                db,
                card,
                ownerId,
                row.sourceProjectIds,
              )
            : null,
        turnVariant: row.turnId
          ? ownerTurnVariantById.get(row.turnId)
          : undefined,
        attachments:
          row.authorKind === "owner" && !masked
            ? toDialogueAttachmentSummaries(
                attachmentsByMessageId.get(row.id),
                (id) => ({
                  previewUrl: `/api/librarian/attachments/${id}`,
                  downloadUrl: `/api/librarian/attachments/${id}?view=original`,
                }),
              )
            : [],
        usedMemoryItemIds: row.turnId
          ? Object.keys(
              snapshotByTurnId.get(row.turnId)?.memoryItemRevisions ?? {},
            ).filter((id) => visibleMemoryIds.has(id))
          : [],
        injectedMemory:
          row.authorKind === "librarian" && !masked && row.turnId
            ? (injectedMemoryByTurnId.get(row.turnId) ?? null)
            : null,
        update:
          update && !masked
            ? {
                updateId: update.id,
                eventKind: update.kind,
                task: task
                  ? {
                      taskId: task.id,
                      available: !!slug,
                      taskKey: projectKey
                        ? `${projectKey}-${task.number}`
                        : null,
                      title: slug ? task.title : null,
                      projectSlug: slug ?? null,
                      status: slug ? task.status : null,
                      workStage: slug ? (stage?.stage ?? null) : null,
                    }
                  : null,
                runId: run?.id ?? null,
                runStatus: run?.status ?? null,
                workStage: stage?.stage ?? null,
                promotedKind: stage?.promotedKind ?? null,
                occurredAt:
                  occurredAtByEventId
                    .get(update.domainEventId)
                    ?.toISOString() ?? update.createdAt.toISOString(),
              }
            : null,
      });
    }),
  );
}

export function librarianTurnDto(
  row: LibrarianTurnRow,
  queuePosition: number | null,
): LibrarianTurnDto {
  return {
    id: row.id,
    variant: row.variant,
    status: row.status,
    failureReason: row.failureReason ?? null,
    queuePosition,
    messageId: row.messageId ?? null,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
    deadlineAt: row.deadlineAt?.toISOString() ?? null,
  };
}

/** ADR-191 D2: pending owner confirmations precede running and unread state. */
export async function librarianIndicator(
  db: Db,
  conversation: ConfirmationOwner & { readThroughSeq: bigint },
): Promise<LibrarianIndicatorState> {
  const eligible = await readEligibleConfirmationIds(db, conversation);

  return eligible.length
    ? "action_required"
    : librarianActivityIndicator(db, conversation);
}

export async function librarianActivityIndicator(
  db: Db,
  conversation: { id: string; readThroughSeq: bigint },
): Promise<LibrarianIndicatorState> {
  const [active] = await db
    .select({ id: librarianTurns.id, status: librarianTurns.status })
    .from(librarianTurns)
    .where(
      and(
        eq(librarianTurns.conversationId, conversation.id),
        inArray(librarianTurns.status, [
          "admitted",
          "running",
          "awaiting_answer",
        ]),
      ),
    )
    .limit(1);

  if (active?.status === "awaiting_answer") return "action_required";
  if (active) return "running";
  const [unread] = await db
    .select({ id: librarianMessages.id })
    .from(librarianMessages)
    .where(
      and(
        eq(librarianMessages.conversationId, conversation.id),
        gt(librarianMessages.seq, conversation.readThroughSeq),
        inArray(librarianMessages.authorKind, [
          "librarian",
          "update",
          "system",
        ]),
      ),
    )
    .limit(1);

  return unread ? "unread" : "none";
}

/** ADR-191 D2: the layout's read. It never creates a conversation — a user
 * who has not opened the librarian simply has no indicator. */
export async function readLibrarianIndicator(
  ownerId: string,
  db: Db,
): Promise<LibrarianIndicatorState> {
  return db.transaction(
    async (tx) => {
      const conversation = await readHistoryOwner(tx, ownerId);

      return conversation ? librarianIndicator(tx, conversation) : "none";
    },
    { isolationLevel: "repeatable read" },
  );
}

export type LibrarianConversationView = {
  conversation: {
    id: string;
    runId: string | null;
    resetState: string;
    readThroughSeq: string;
    lastSeq: string;
    historyGeneration?: number;
    memoryEnabledNextSegment: boolean;
    personalMemoryLanguage?: "en" | "ru" | null;
    effectivePersonalMemoryLanguage?: "en" | "ru";
    suggestPersonalLessonsAfterScratch?: boolean;
    createdAt: string;
  };
  segment: { id: string; ordinal: number; startedAt: string };
  indicator: { state: LibrarianIndicatorState };
  availability: { state: LibrarianAvailabilityState };
  pendingCards: LibrarianCardView[];
  cards: LibrarianCardView[];
  operationReceipts: LibrarianOperationView[];
  relatedWork: LibrarianRelatedTaskView[];
  queuedMessages: LibrarianMessageDto[];
  activeTurn: LibrarianTurnDto | null;
  pendingOperations: LibrarianOperationView[];
};

type ConversationCommon = Pick<
  LibrarianConversationView,
  | "conversation"
  | "segment"
  | "indicator"
  | "availability"
  | "queuedMessages"
  | "activeTurn"
>;
export type LibrarianWorkView = ConversationCommon & {
  currentWork: HistoryItem[];
  attention: WorkAttention;
};

export async function getLibrarianWorkView(
  ownerId: string,
  db: Db,
): Promise<LibrarianWorkView> {
  const existing = await readHistoryOwner(db, ownerId);

  if (!existing?.currentSegmentId)
    await db.transaction((tx) => lockOwnerConversation(tx, ownerId));

  return db.transaction(
    async (tx) => {
      const conversation = await readHistoryOwner(tx, ownerId);
      const [segment] = conversation?.currentSegmentId
        ? await tx
            .select()
            .from(librarianSegments)
            .where(
              and(
                eq(librarianSegments.id, conversation.currentSegmentId),
                eq(librarianSegments.conversationId, conversation.id),
              ),
            )
        : [];

      if (!conversation || !segment)
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "Librarian conversation is unavailable.",
        );

      const { hasConfirmation, ...work } = await readCurrentWork(
        tx,
        ownerId,
        conversation,
      );
      const common = await librarianConversationCommon(
        tx,
        conversation,
        segment,
        hasConfirmation,
      );

      return { ...common, ...work };
    },
    { isolationLevel: "repeatable read" },
  );
}

/** One read that lets the panel resume after navigation or a reload. The
 * conversation is created by the first call; the owner is the caller. */
export async function getLibrarianConversationView(
  ownerId: string,
  db: Db,
): Promise<LibrarianConversationView> {
  const { conversation, segment } = await db.transaction((tx) =>
    lockOwnerConversation(tx, ownerId),
  );
  const { eligibleIds, evaluatedGovernedPendingIds } =
    await readEligibleConfirmations(db, conversation);
  const eligible = new Set(eligibleIds);
  const linkedWork = await getLinkedWork(
    ownerId,
    db as unknown as ReturnType<typeof import("@/lib/db/client").getDb>,
    {
      eligiblePendingCardIds: eligible,
      evaluatedPendingCardIds: evaluatedGovernedPendingIds,
    },
  );
  const common = await librarianConversationCommon(
    db,
    conversation,
    segment,
    eligible.size > 0,
  );

  return {
    ...common,
    pendingCards: linkedWork.cards.filter((card) => eligible.has(card.id)),
    cards: linkedWork.cards.map((card) => {
      if (card.status !== "pending" || eligible.has(card.id)) return card;
      const { effectPreview: _effectPreview, ...unavailable } = card;

      return {
        ...unavailable,
        available: false,
        payload: {},
        target: {},
        targetRevision: null,
        currentPrompt: null,
        proposedPrompt: null,
        hitlPrompt: null,
        runBranch: null,
      };
    }),
    operationReceipts: linkedWork.operations,
    relatedWork: linkedWork.tasks,
    pendingOperations: linkedWork.operations.filter(
      (operation) =>
        operation.status === "admitted" || operation.status === "unknown",
    ),
  };
}
async function librarianConversationCommon(
  db: Db,
  conversation: typeof librarianConversations.$inferSelect,
  segment: typeof librarianSegments.$inferSelect,
  hasConfirmation: boolean,
): Promise<ConversationCommon> {
  const settings = await readLibrarianSettings(db);
  const queued = await db
    .select()
    .from(librarianMessages)
    .where(
      and(
        eq(librarianMessages.conversationId, conversation.id),
        eq(librarianMessages.deliveryState, "queued"),
      ),
    )
    .orderBy(asc(librarianMessages.seq));
  const [active] = await db
    .select()
    .from(librarianTurns)
    .where(
      and(
        eq(librarianTurns.conversationId, conversation.id),
        inArray(librarianTurns.status, [
          "admitted",
          "running",
          "awaiting_answer",
        ]),
      ),
    )
    .limit(1);
  const activeRef = active ? await librarianTurnRef(db, active) : null;

  const queuedAttachmentMap =
    queued.length > 0
      ? await listDialogueAttachmentsByOwners(db, {
          ownerKind: "librarian_message",
          librarianMessageIds: queued.map((row) => row.id),
        })
      : new Map();
  const [installation] = await db
    .select({ language: platformRuntimeSettings.knowledgeLanguage })
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));

  return {
    conversation: {
      id: conversation.id,
      runId: conversation.runId ?? null,
      resetState: conversation.resetState,
      readThroughSeq: conversation.readThroughSeq.toString(),
      lastSeq: conversation.lastSeq.toString(),
      historyGeneration: conversation.historyGeneration,
      memoryEnabledNextSegment: conversation.memoryEnabledNextSegment,
      personalMemoryLanguage: conversation.personalMemoryLanguage,
      effectivePersonalMemoryLanguage:
        conversation.personalMemoryLanguage ?? installation?.language ?? "en",
      suggestPersonalLessonsAfterScratch:
        conversation.personalLessonGeneration !== null,
      createdAt: conversation.createdAt.toISOString(),
    },
    segment: {
      id: segment.id,
      ordinal: segment.ordinal,
      startedAt: segment.startedAt.toISOString(),
    },
    indicator: {
      state: hasConfirmation
        ? "action_required"
        : await librarianActivityIndicator(db, conversation),
    },
    availability: { state: settings.availability },
    queuedMessages: queued.map((row) =>
      librarianMessageDto(row, {
        attachments: toDialogueAttachmentSummaries(
          queuedAttachmentMap.get(row.id),
          (id) => ({
            previewUrl: `/api/librarian/attachments/${id}`,
            downloadUrl: `/api/librarian/attachments/${id}?view=original`,
          }),
        ),
      }),
    ),
    activeTurn: active
      ? librarianTurnDto(active, activeRef?.queuePosition ?? null)
      : null,
  };
}

export async function setMemoryEnabledNextSegment(
  ownerId: string,
  enabled: boolean,
  db: Db,
): Promise<void> {
  await updateLibrarianMemoryPreferences(
    ownerId,
    { memoryEnabledNextSegment: enabled },
    db,
  );
}

export async function updateLibrarianMemoryPreferences(
  ownerId: string,
  input: {
    memoryEnabledNextSegment?: boolean;
    personalMemoryLanguage?: "en" | "ru" | null;
    suggestPersonalLessonsAfterScratch?: boolean;
  },
  db: Db,
): Promise<void> {
  await db.transaction(async (tx) => {
    const { conversation } = await lockOwnerConversation(tx, ownerId);
    const enabled = input.suggestPersonalLessonsAfterScratch;

    await tx
      .update(librarianConversations)
      .set({
        memoryEnabledNextSegment: input.memoryEnabledNextSegment,
        personalMemoryLanguage: input.personalMemoryLanguage,
        ...(enabled !== undefined && {
          personalLessonGeneration: enabled
            ? (conversation.personalLessonGeneration ?? randomUUID())
            : null,
          personalLessonEnabledAt: enabled
            ? (conversation.personalLessonEnabledAt ?? new Date())
            : null,
        }),
        updatedAt: new Date(),
      })
      .where(eq(librarianConversations.id, conversation.id));
  });
}

/** D16: every id in a subject is visibility-checked against the owner; a
 * foreign or unknown one is refused as not found. */
export async function assertSubjectVisible(
  ownerId: string,
  subject: LibrarianSubject | null,
  db: Db,
): Promise<void> {
  if (!subject) return;
  const [owner] = await db
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, ownerId));
  const visible = owner
    ? await getVisibleProjects(ownerId, owner.role, db as never)
    : [];
  const visibleIds = new Set(visible.map((project) => project.id));
  const notFound = () =>
    new MaisterError("PRECONDITION", "Subject not found", {
      details: { reason: "not_found" },
    });

  if (
    subject.projectSlug &&
    !visible.some((project) => project.slug === subject.projectSlug)
  )
    throw notFound();
  if (subject.taskIds?.length) {
    const found = await db
      .select({ id: tasks.id, projectId: tasks.projectId })
      .from(tasks)
      .where(inArray(tasks.id, subject.taskIds));

    if (
      found.length !== new Set(subject.taskIds).size ||
      found.some((task) => !visibleIds.has(task.projectId))
    )
      throw notFound();
  }
  if (subject.runId) {
    const [run] = await db
      .select({ projectId: runs.projectId })
      .from(runs)
      .where(and(
        eq(runs.id, subject.runId),
        runIdVisibleToViewerSql(runs.id, ownerId),
      ));

    if (!run?.projectId || !visibleIds.has(run.projectId)) throw notFound();
  }
}

export async function loadLatestTurn(
  db: Db,
  conversationId: string,
): Promise<LibrarianTurnRow | null> {
  const [row] = await db
    .select()
    .from(librarianTurns)
    .where(eq(librarianTurns.conversationId, conversationId))
    .orderBy(desc(librarianTurns.createdAt))
    .limit(1);

  return row ?? null;
}
