import "server-only";

import type { InjectedMemoryBlock } from "@/lib/brain/injected-memory-read";
import type { SessionUser } from "@/lib/authz";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { QuestionUploadOwner } from "@/lib/services/structured-ask-uploads";
import type { SpaceQuestionAnswerInput } from "./structured-ask-contract";
import type {
  SpaceDiscussionBindConfirmBody,
  SpaceDiscussionBindPreviewBody,
  SpaceDiscussionCreateBody,
  SpaceDiscussionMessageCreateBody,
  SpaceDiscussionViewerStateBody,
} from "./schemas";
import type {
  SpaceDiscussionBindPreviewDTO,
  SpaceDiscussionBindReceiptDTO,
  SpaceDiscussionChangeKind,
  SpaceDiscussionCitation,
  SpaceDiscussionCreateResult,
  SpaceDiscussionDetail,
  SpaceDiscussionEventType,
  SpaceDiscussionMessageDTO,
  SpaceDiscussionMessagePage,
  SpaceDiscussionPage,
  SpaceDiscussionScopeKind,
  SpaceDiscussionSummary,
  SpaceDiscussionTargetScopeKind,
  SpaceDiscussionTurnDTO,
  SpaceDiscussionTurnResult,
  SpaceDiscussionViewerStateDTO,
  SpaceDiscussionVisibilityRef,
  SpaceRole,
} from "./types";

import { randomBytes } from "node:crypto";

import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import pino from "pino";

import { findVisibleProposalHead } from "./proposals";
import {
  assertActiveSpaceActorInTx,
  assertSpaceWritable,
  hasProjectActionInTx,
  isProjectVisibleToActorInTx,
  lockSpaceUsersShareInOrder,
  requireSpaceRole,
  type SpaceDb,
  type SpaceRow,
} from "./access";
import { decodeSpaceCursor, encodeSpaceCursor } from "./http";
import { SPACE_SEQ_REGEX, spaceUuidSchema } from "./schemas";
import {
  SPACE_DISCUSSION_MAX_CITATIONS,
  SPACE_MAX_ACTIVE_DISCUSSIONS,
} from "./types";
import { checkTurnCapsInTx } from "./turn-grants";
import { evaluateVisibilityRefForViewer } from "./visibility-refs";
import { spaceQuestionEnvelope } from "./structured-ask-contract";

import type {
  DialogueAttachmentMetadata,
  ValidatedDialogueImage,
} from "@/lib/attachments/dialogue-attachments";
import {
  insertDialogueAttachments,
  listDialogueAttachmentsByOwners,
  toDialogueAttachmentSummaries,
} from "@/lib/attachments/dialogue-attachments";
import { loadInjectedMemoryForViewer } from "@/lib/brain/injected-memory-read";
import { contentDigest, sha256 } from "@/lib/evaluations/digest";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  authorizeRunStructuredAskSelections,
  readStructuredAskOptionPage,
  projectStructuredAskAnswer,
  projectStructuredAskDefaults,
} from "@/lib/services/structured-ask-options";
import { canOpenConversationWorktree, projectStructuredAskReferences } from "@/lib/services/structured-ask-references";
import { claimStructuredAskMedia } from "@/lib/services/hitl-media-claim";
import { projectConversationAttachmentIds, projectConversationAuthorMaterial } from "@/lib/services/conversation-question-media";
import {
  canonicalStructuredAskResponse,
  structuredAskResponseSchema,
  validateStructuredAskResponse,
} from "@/lib/structured-ask";
import * as schema from "@/lib/db/schema";
import { isUniqueViolation, redactQueryError } from "@/lib/db/pg-error";
import { hasActiveGlobalRole } from "@/lib/authz";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";

const log = pino({
  name: "spaces:conversations",
  level: process.env.LOG_LEVEL ?? "info",
});

const {
  projectMembers,
  projects,
  spaceDiscussionBindPreviews,
  spaceDiscussionBindReceipts,
  spaceDiscussionEvents,
  spaceDiscussionMessages,
  spaceDiscussions,
  spaceDiscussionTurns,
  spaceDiscussionTurnSources,
  spaceDiscussionViewerStates,
  spaceIdempotencyRecords,
  spaceMembers,
  spaceProjects,
  spaces,
  tasks,
  users,
} = schema;

const BIND_PREVIEW_TTL_MS = 10 * 60 * 1000;
const IDEMPOTENCY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ACTIVE_TURN_STATUSES = ["queued", "running"] as const;

type DiscussionRow = typeof spaceDiscussions.$inferSelect;
type MessageRow = typeof spaceDiscussionMessages.$inferSelect;
type TurnRow = typeof spaceDiscussionTurns.$inferSelect;
type ViewerStateRow = typeof spaceDiscussionViewerStates.$inferSelect;

export function discussionNotFound(): MaisterError {
  return new MaisterError("PRECONDITION", "Discussion not found", { details: { reason: "not_found" } });
}

async function runDiscussionTx<T>(
  db: SpaceDb,
  fn: (tx: SpaceDb) => Promise<T>,
): Promise<T> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);

      return await fn(tx);
    });
  } catch (error) {
    throw redactQueryError(error);
  }
}

function toDiscussionSummary(
  row: DiscussionRow,
  viewerState?: Pick<ViewerStateRow, "archivedAt" | "readThroughSeq"> | null,
): SpaceDiscussionSummary {
  return {
    id: row.id,
    scopeKind: row.scopeKind,
    spaceId: row.spaceId ?? null,
    projectId: row.projectId ?? null,
    title: row.title,
    status: row.status,
    scopeGeneration: row.scopeGeneration,
    contextEpoch: row.contextEpoch,
    lastEventSeq: row.lastEventSeq.toString(),
    archived:
      viewerState?.archivedAt !== null && viewerState?.archivedAt !== undefined,
    readThroughSeq: (viewerState?.readThroughSeq ?? 0n).toString(),
  };
}

function toTurnDTO(row: TurnRow): SpaceDiscussionTurnDTO {
  return {
    turnId: row.id,
    discussionId: row.discussionId,
    attemptSeq: row.attemptSeq,
    retriedFromTurnId: row.retriedFromTurnId ?? null,
    status: row.status,
    scopeGeneration: row.scopeGeneration,
    contextEpoch: row.contextEpoch,
    errorReason: row.errorReason ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function deriveDiscussionTitle(
  title: string | undefined,
  initialMessage: string | undefined,
): string {
  const trimmedTitle = title?.trim();

  if (trimmedTitle && trimmedTitle.length > 0) {
    return trimmedTitle;
  }

  const trimmedMessage = initialMessage?.trim().replace(/\s+/g, " ");

  if (trimmedMessage && trimmedMessage.length > 0) {
    return trimmedMessage.slice(0, 80);
  }

  return "New discussion";
}

function parseSeqParam(raw: string, label: string): bigint {
  if (!SPACE_SEQ_REGEX.test(raw)) {
    throw new MaisterError("CONFIG", `Invalid ${label}`, {
      details: { reason: "invalid_cursor" },
    });
  }

  return BigInt(raw);
}

async function lockDiscussionProjectsInOrder(
  tx: SpaceDb,
  projectIds: readonly string[],
): Promise<string[]> {
  const sorted = [...new Set(projectIds.filter((id) => id.length > 0))].sort();

  if (sorted.length === 0) return [];

  const rows = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(inArray(projects.id, sorted), isNull(projects.archivedAt)))
    .orderBy(asc(projects.id))
    .for("share");

  return rows.map((row) => row.id);
}

async function listReadableActiveSpaceProjectIdsInTx(
  tx: SpaceDb,
  spaceId: string,
  viewer: Pick<SessionUser, "id" | "role">,
  lock: "share" | false,
): Promise<string[]> {
  const enrolled = await tx
    .select({ projectId: spaceProjects.projectId })
    .from(spaceProjects)
    .where(
      and(
        eq(spaceProjects.spaceId, spaceId),
        eq(spaceProjects.status, "active"),
      ),
    )
    .orderBy(asc(spaceProjects.projectId));

  const candidateIds = enrolled.map((row) => row.projectId);

  if (candidateIds.length === 0) return [];

  const activeProjectIds = lock
    ? await lockDiscussionProjectsInOrder(tx, candidateIds)
    : (
        await tx
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              inArray(projects.id, candidateIds),
              isNull(projects.archivedAt),
            ),
          )
          .orderBy(asc(projects.id))
      ).map((row) => row.id);

  if (activeProjectIds.length === 0) return [];
  if (viewer.role === "admin") return activeProjectIds;

  const memberships = await tx
    .select({ projectId: projectMembers.projectId })
    .from(projectMembers)
    .where(
      and(
        eq(projectMembers.userId, viewer.id),
        inArray(projectMembers.projectId, activeProjectIds),
      ),
    )
    .orderBy(asc(projectMembers.projectId));

  const memberSet = new Set(memberships.map((row) => row.projectId));

  return activeProjectIds.filter((id) => memberSet.has(id));
}

export async function authorizeDiscussionAccessInTx(
  tx: SpaceDb,
  viewer: SessionUser,
  discussionId: string,
  opts: {
    forUpdate?: boolean;
    requireWrite?: boolean;
    requireBind?: boolean;
    projectLock?: "deferred";
  } = {},
): Promise<{
  discussion: DiscussionRow;
  space: SpaceRow | null;
  spaceRole: SpaceRole | null;
  canSend: boolean;
  canBind: boolean;
  authorizedProjectIds: string[];
}> {
  if (!spaceUuidSchema.safeParse(discussionId).success) {
    throw discussionNotFound();
  }

  let space: SpaceRow | null = null;
  let discussion: DiscussionRow | undefined;

  if (opts.forUpdate) {
    const [probe] = await tx
      .select({
        id: spaceDiscussions.id,
        spaceId: spaceDiscussions.spaceId,
      })
      .from(spaceDiscussions)
      .where(eq(spaceDiscussions.id, discussionId));

    if (!probe) {
      throw discussionNotFound();
    }

    // Global lock order: users FOR SHARE -> spaces FOR UPDATE -> space_discussions FOR UPDATE -> projects FOR SHARE.
    const lockedUsers = await lockSpaceUsersShareInOrder(tx, [viewer.id]);
    const liveViewer = lockedUsers.get(viewer.id);

    if (
      !liveViewer ||
      liveViewer.accountStatus !== "active" ||
      liveViewer.mustChangePassword
    ) {
      await assertActiveSpaceActorInTx(tx, viewer.id);
    }

    if (probe.spaceId) {
      const [lockedSpace] = await tx
        .select()
        .from(spaces)
        .where(eq(spaces.id, probe.spaceId))
        .for("update");

      space = lockedSpace ?? null;
    }

    const [lockedDiscussion] = await tx
      .select()
      .from(spaceDiscussions)
      .where(eq(spaceDiscussions.id, discussionId))
      .for("update");

    discussion = lockedDiscussion;

    if (!discussion) {
      throw discussionNotFound();
    }

    if (discussion.spaceId !== probe.spaceId) {
      throw new MaisterError(
        "CONFLICT",
        "Discussion scope changed concurrently",
        { details: { reason: "scope_generation_mismatch" } },
      );
    }
  } else {
    const [row] = await tx
      .select()
      .from(spaceDiscussions)
      .where(eq(spaceDiscussions.id, discussionId));

    discussion = row;

    if (!discussion) {
      throw discussionNotFound();
    }

    if (discussion.spaceId) {
      const [spaceRow] = await tx
        .select()
        .from(spaces)
        .where(eq(spaces.id, discussion.spaceId));

      space = spaceRow ?? null;
    }
  }

  let spaceRole: SpaceRole | null = null;
  let canSend = false;
  let canBind = false;
  let authorizedProjectIds: string[] = [];

  if (discussion.scopeKind === "unbound") {
    // Global admin does NOT implicitly see another user's unbound discussion.
    if (discussion.ownerUserId !== viewer.id) {
      throw discussionNotFound();
    }

    const isActiveMember = hasActiveGlobalRole(viewer, "member");

    canSend = discussion.status === "open" && isActiveMember;
    canBind = discussion.status === "open" && isActiveMember;
  } else if (discussion.scopeKind === "project") {
    if (!discussion.projectId) {
      throw discussionNotFound();
    }

    if (opts.forUpdate) {
      const lockedProjects = await lockDiscussionProjectsInOrder(tx, [
        discussion.projectId,
      ]);

      if (lockedProjects.length === 0) {
        throw discussionNotFound();
      }
    }

    const visible = await isProjectVisibleToActorInTx(
      tx,
      discussion.projectId,
      viewer,
    );

    if (!visible) {
      throw discussionNotFound();
    }

    const canWrite = await hasProjectActionInTx(
      tx,
      discussion.projectId,
      viewer,
      ["createTask"],
    );

    canSend =
      discussion.status === "open" &&
      canWrite &&
      viewer.accountStatus === "active" &&
      !viewer.mustChangePassword;
    canBind = false;
    authorizedProjectIds = [discussion.projectId];
  } else {
    // scopeKind === "space"
    if (!discussion.spaceId || !space) {
      throw discussionNotFound();
    }

    const [member] = await tx
      .select({ role: spaceMembers.role })
      .from(spaceMembers)
      .where(
        and(
          eq(spaceMembers.spaceId, discussion.spaceId),
          eq(spaceMembers.userId, viewer.id),
        ),
      );

    // Global admin without explicit space_members row gets existence-safe 404.
    if (!member) {
      throw discussionNotFound();
    }

    spaceRole = member.role;
    const isSpaceActive = space.status === "active" && space.retiredAt === null;

    canSend =
      discussion.status === "open" &&
      isSpaceActive &&
      (member.role === "owner" || member.role === "contributor");
    canBind = false;
    authorizedProjectIds = await listReadableActiveSpaceProjectIdsInTx(
      tx,
      space.id,
      viewer,
      opts.forUpdate && opts.projectLock !== "deferred" ? "share" : false,
    );
  }

  if (opts.requireBind) {
    if (discussion.scopeKind !== "unbound") {
      throw new MaisterError("CONFLICT", "Discussion is already bound", {
        details: { reason: "scope_generation_mismatch" },
      });
    }

    if (!canBind) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Insufficient authority to bind this discussion",
      );
    }
  }

  if (opts.requireWrite) {
    if (space && (space.status === "retired" || space.retiredAt !== null)) {
      throw new MaisterError("CONFLICT", "Space is retired", {
        details: { reason: "space_retired" },
      });
    }

    if (discussion.status !== "open") {
      throw new MaisterError("CONFLICT", "Discussion is closed", {
        details: { reason: "stale_scope" },
      });
    }

    if (!canSend) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Insufficient permission to send messages in this discussion",
      );
    }
  }

  return {
    discussion,
    space,
    spaceRole,
    canSend,
    canBind,
    authorizedProjectIds,
  };
}

export async function emitSpaceDiscussionEventInTx(
  tx: SpaceDb,
  discussion: {
    id: string;
    scopeGeneration: number;
    contextEpoch: number;
    lastEventSeq: bigint;
  },
  event: {
    eventType: SpaceDiscussionEventType;
    changeKind?: SpaceDiscussionChangeKind | null;
    entityId?: string | null;
  },
): Promise<bigint> {
  const now = new Date();
  const [updated] = await tx
    .update(spaceDiscussions)
    .set({
      lastEventSeq: sql`${spaceDiscussions.lastEventSeq} + 1`,
      updatedAt: now,
    })
    .where(eq(spaceDiscussions.id, discussion.id))
    .returning({ lastEventSeq: spaceDiscussions.lastEventSeq });

  const nextSeq = updated ? updated.lastEventSeq : discussion.lastEventSeq + 1n;

  await tx.insert(spaceDiscussionEvents).values({
    discussionId: discussion.id,
    seq: nextSeq,
    eventType: event.eventType,
    changeKind: event.changeKind ?? null,
    entityId: event.entityId ?? null,
    scopeGeneration: discussion.scopeGeneration,
    contextEpoch: discussion.contextEpoch,
    occurredAt: now,
  });

  return nextSeq;
}

async function validateScopedReferencesInTx(
  tx: SpaceDb,
  actor: SessionUser,
  scope: {
    scopeKind: SpaceDiscussionScopeKind;
    spaceId: string | null;
    projectId: string | null;
  },
  authorizedProjectIds: readonly string[],
  input: {
    selectedProjectIds?: readonly string[];
    refProjectIds?: readonly string[];
    refTaskIds?: readonly string[];
  },
): Promise<{
  effectiveSelectedProjectIds: string[];
  visibilityRefs: SpaceDiscussionVisibilityRef[];
}> {
  const dedupSelected = input.selectedProjectIds
    ? [...new Set(input.selectedProjectIds)].sort()
    : undefined;
  const dedupRefProjects = input.refProjectIds
    ? [...new Set(input.refProjectIds)].sort()
    : [];
  const dedupRefTasks = input.refTaskIds
    ? [...new Set(input.refTaskIds)].sort()
    : [];

  const authorizedSet = new Set(authorizedProjectIds);
  const projectIdsToValidate = new Set<string>([
    ...(dedupSelected ?? []),
    ...dedupRefProjects,
  ]);

  let foundTasks: { id: string; projectId: string }[] = [];

  if (dedupRefTasks.length > 0) {
    foundTasks = await tx
      .select({ id: tasks.id, projectId: tasks.projectId })
      .from(tasks)
      .where(inArray(tasks.id, dedupRefTasks));

    if (foundTasks.length !== dedupRefTasks.length) {
      throw discussionNotFound();
    }

    for (const taskRow of foundTasks) {
      projectIdsToValidate.add(taskRow.projectId);
    }
  }

  if (scope.scopeKind === "space") {
    for (const pid of projectIdsToValidate) {
      if (!authorizedSet.has(pid)) {
        throw discussionNotFound();
      }
    }
  } else if (scope.scopeKind === "project") {
    for (const pid of projectIdsToValidate) {
      if (pid !== scope.projectId || !authorizedSet.has(pid)) {
        throw discussionNotFound();
      }
    }
  } else {
    // scopeKind === "unbound": every referenced/selected project must exist, be non-archived, and be readable by actor.
    for (const pid of projectIdsToValidate) {
      const visible = await isProjectVisibleToActorInTx(tx, pid, actor);

      if (!visible) {
        throw discussionNotFound();
      }
    }
  }

  const visibilityRefs: SpaceDiscussionVisibilityRef[] = [];

  for (const pid of dedupRefProjects) {
    visibilityRefs.push({
      sourceKind: "board",
      projectId: pid,
      sourceId: pid,
      sourceRevision: null,
    });
  }

  const taskById = new Map(foundTasks.map((t) => [t.id, t]));

  for (const taskId of dedupRefTasks) {
    const taskRow = taskById.get(taskId);

    if (taskRow) {
      visibilityRefs.push({
        sourceKind: "board",
        projectId: taskRow.projectId,
        sourceId: taskRow.id,
        sourceRevision: null,
      });
    }
  }

  if (visibilityRefs.length > SPACE_DISCUSSION_MAX_CITATIONS) {
    throw new MaisterError(
      "CONFIG",
      `Too many message references (maximum ${SPACE_DISCUSSION_MAX_CITATIONS})`,
    );
  }

  const effectiveSelectedProjectIds =
    dedupSelected !== undefined
      ? dedupSelected
      : scope.scopeKind === "project" && scope.projectId
        ? [scope.projectId]
        : [];

  return { effectiveSelectedProjectIds, visibilityRefs };
}

function buildSpaceAttachmentUrls(discussionId: string, attachmentId: string) {
  const base = `/api/space-discussions/${encodeURIComponent(discussionId)}/attachments/${encodeURIComponent(attachmentId)}`;
  return {
    previewUrl: base,
    downloadUrl: `${base}?view=original`,
  };
}

async function projectMessageForViewerInTx(
  tx: SpaceDb,
  viewer: Pick<SessionUser, "id" | "role">,
  discussion: Pick<
    DiscussionRow,
    | "ownerUserId"
    | "createdByUserId"
    | "scopeGeneration"
    | "contextEpoch"
    | "status"
  >,
  msg: MessageRow,
  preloadedAttachments?: readonly DialogueAttachmentMetadata[],
): Promise<SpaceDiscussionMessageDTO> {
  const base = {
    id: msg.id,
    discussionId: msg.discussionId,
    seq: msg.seq.toString(),
    role: msg.role,
    authorUserId: msg.authorUserId ?? null,
    turnId: msg.turnId ?? null,
    scopeGeneration: msg.scopeGeneration,
    contextEpoch: msg.contextEpoch,
    createdAt: msg.createdAt.toISOString(),
  };

  const isBindRestrictedOwner =
    msg.authorUserId !== null
      ? msg.authorUserId === viewer.id
      : discussion.ownerUserId === viewer.id ||
        discussion.createdByUserId === viewer.id;

  if (msg.restrictedOnBind && !isBindRestrictedOwner) {
    return {
      ...base,
      body: "",
      restricted: true,
      citations: [],
      injectedMemory: null,
    };
  }

  const refs = Array.isArray(msg.visibilityRefs) ? msg.visibilityRefs : [];
  const projectAsk = async () => {
    const form = spaceQuestionEnvelope.safeParse(msg.structuredAsk);
    if (!form.success) return {};
    const { schema, question } = form.data;
    const [origin] = msg.turnId
      ? await tx.select({ ids: spaceDiscussionTurns.selectedProjectIds, runId: spaceDiscussionTurns.runId })
          .from(spaceDiscussionTurns).where(eq(spaceDiscussionTurns.id, msg.turnId))
      : [];
    const sourceProjectIds = origin?.ids ?? [];
    const reader = { version: 1 as const, answeredVia: "session" as const, ownerUserId: viewer.id };
    const scope = { projectId: sourceProjectIds.length === 1 ? sourceProjectIds[0] : null, sourceProjectIds };
    const definition = await projectStructuredAskReferences(tx, schema, {
      userId: viewer.id, principal: { kind: "user", userId: viewer.id },
      projectIds: sourceProjectIds, allowTasks: true, allowBrain: true,
      allowWorktree: async () => canOpenConversationWorktree(tx, msg.id, viewer.id, sourceProjectIds),
    });
    const currentAnswer = msg.structuredAskAnswer;
    const display = currentAnswer
      ? await projectStructuredAskAnswer(tx, reader, scope, schema, currentAnswer.response)
      : null;
    if (display && schema.version === 2 && origin?.runId)
      Object.assign(display.response.answers, await projectConversationAttachmentIds(
        tx as unknown as ExecutionDb, msg.id, origin.runId,
      ));

    const displaySchema = await projectStructuredAskDefaults(tx, reader, scope, schema, definition);
    return {
      structuredAsk: {
        question,
        schema: schema.version === 2 && displaySchema.version === 2
          ? await projectConversationAuthorMaterial(tx as unknown as ExecutionDb,
            msg.id, viewer.id, sourceProjectIds, schema, displaySchema)
          : displaySchema,
        canAnswer:
          msg.structuredAskRecipientId === viewer.id &&
          currentAnswer === null &&
          !msg.restrictedOnBind &&
          discussion.status === "open" &&
          discussion.scopeGeneration === msg.scopeGeneration &&
          discussion.contextEpoch === msg.contextEpoch,
        answer: currentAnswer
          ? { ...currentAnswer, ...(display ?? { response: { answers: {} } }) }
          : null,
      },
    };
  };
  const answerLink = msg.askResponseToId
    ? { askResponseToId: msg.askResponseToId }
    : {};

  const resolveAttachments = async () => {
    if (!msg.hasAttachments && !preloadedAttachments?.length) return {};
    const rows =
      preloadedAttachments !== undefined
        ? preloadedAttachments
        : (
            await listDialogueAttachmentsByOwners(tx as unknown as ExecutionDb, {
              ownerKind: "space_message",
              spaceDiscussionId: msg.discussionId,
              spaceMessageIds: [msg.id],
            })
          ).get(msg.id);
    const summaries = toDialogueAttachmentSummaries(rows, (id) =>
      buildSpaceAttachmentUrls(msg.discussionId, id),
    );
    return summaries.length > 0 ? { attachments: summaries } : {};
  };

  if (refs.length === 0) {
    return {
      ...base,
      body: msg.askResponseToId ? "" : msg.body,
      restricted: false,
      citations: [],
      ...(await resolveAttachments()),
      injectedMemory: null,
      ...(await projectAsk()),
      ...answerLink,
    };
  }

  const citations: SpaceDiscussionCitation[] = [];
  let anyInaccessible = false;

  for (const ref of refs) {
    const available = await evaluateVisibilityRefForViewer(tx, viewer, ref);

    if (!available) anyInaccessible = true;
    if (citations.length >= SPACE_DISCUSSION_MAX_CITATIONS) continue;

    if (available) {
      citations.push({
        sourceKind: ref.sourceKind,
        projectId: ref.projectId ?? null,
        sourceId: ref.sourceId,
        sourceRevision: ref.sourceRevision ?? null,
        available: true,
      });
    } else {
      citations.push({
        sourceKind: ref.sourceKind,
        projectId: null,
        sourceId: "restricted",
        sourceRevision: null,
        available: false,
      });
    }
  }

  if (anyInaccessible) {
    return {
      ...base,
      body: "",
      restricted: true,
      citations,
      injectedMemory: null,
    };
  }

  return {
    ...base,
    body: msg.askResponseToId ? "" : msg.body,
    restricted: false,
    citations,
    ...(await resolveAttachments()),
    injectedMemory: null,
    ...(await projectAsk()),
    ...answerLink,
  };
}

async function isSpaceMessageRestrictedForViewerInTx(
  tx: SpaceDb,
  viewer: Pick<SessionUser, "id" | "role">,
  discussion: Pick<DiscussionRow, "ownerUserId" | "createdByUserId">,
  msg: Pick<MessageRow, "authorUserId" | "restrictedOnBind" | "visibilityRefs">,
): Promise<boolean> {
  const isBindRestrictedOwner =
    msg.authorUserId !== null
      ? msg.authorUserId === viewer.id
      : discussion.ownerUserId === viewer.id ||
        discussion.createdByUserId === viewer.id;

  if (msg.restrictedOnBind && !isBindRestrictedOwner) {
    return true;
  }

  const refs = Array.isArray(msg.visibilityRefs) ? msg.visibilityRefs : [];
  for (const ref of refs) {
    const available = await evaluateVisibilityRefForViewer(tx, viewer, ref);
    if (!available) return true;
  }

  return false;
}

/** Authorizes a Space Discussion attachment preview inside an existing transaction. */
export async function authorizeSpaceDiscussionAttachmentInTx(
  tx: SpaceDb,
  viewer: SessionUser,
  discussionId: string,
  messageId: string,
): Promise<{ allowed: boolean; reason?: string }> {
  if (
    !spaceUuidSchema.safeParse(discussionId).success ||
    !spaceUuidSchema.safeParse(messageId).success
  ) {
    return { allowed: false, reason: "invalid_id" };
  }
  let discussion: DiscussionRow;
  try {
    ({ discussion } = await authorizeDiscussionAccessInTx(
      tx,
      viewer,
      discussionId,
    ));
  } catch (err) {
    if (
      isMaisterError(err) &&
      (err.code === "UNAUTHORIZED" || err.code === "PRECONDITION")
    ) {
      return { allowed: false, reason: "access_denied" };
    }
    throw err;
  }

  const [msg] = await tx
    .select({
      authorUserId: spaceDiscussionMessages.authorUserId,
      restrictedOnBind: spaceDiscussionMessages.restrictedOnBind,
      visibilityRefs: spaceDiscussionMessages.visibilityRefs,
    })
    .from(spaceDiscussionMessages)
    .where(
      and(
        eq(spaceDiscussionMessages.discussionId, discussion.id),
        eq(spaceDiscussionMessages.id, messageId),
      ),
    )
    .limit(1);
  if (!msg) return { allowed: false, reason: "message_missing" };
  const restricted = await isSpaceMessageRestrictedForViewerInTx(
    tx,
    viewer,
    discussion,
    msg,
  );
  if (restricted) {
    return { allowed: false, reason: "message_restricted" };
  }
  return { allowed: true };
}

/** Authorizes a Space Discussion attachment preview against both discussion membership and message dual-restriction rules. */
export async function authorizeSpaceDiscussionAttachment(
  db: SpaceDb,
  viewer: SessionUser,
  discussionId: string,
  messageId: string,
): Promise<{ allowed: boolean; reason?: string }> {
  return runDiscussionTx(db, (tx) =>
    authorizeSpaceDiscussionAttachmentInTx(tx, viewer, discussionId, messageId),
  );
}

/**
 * Lightweight pre-upload authority check so unauthorized callers cannot stream
 * 24.5 MiB or occupy the process-wide sharp decode queue on Space discussion posts.
 */
export async function assertSpaceDiscussionWritePrecheck(
  db: SpaceDb,
  actor: SessionUser,
  discussionId: string,
): Promise<void> {
  if (!spaceUuidSchema.safeParse(discussionId).success) {
    throw discussionNotFound();
  }
  await runDiscussionTx(db, async (tx) => {
    await assertActiveSpaceActorInTx(tx, actor.id);
    await authorizeDiscussionAccessInTx(tx, actor, discussionId, {
      requireWrite: true,
    });
  });
}

/**
 * Lightweight pre-decode authority check for discussion creation with uploaded images.
 */
export async function assertSpaceDiscussionCreatePrecheck(
  db: SpaceDb,
  actor: SessionUser,
  input: Pick<SpaceDiscussionCreateBody, "scopeKind" | "spaceId" | "projectId">,
): Promise<void> {
  if (input.scopeKind === "unbound") {
    if (input.spaceId || input.projectId) {
      throw new MaisterError(
        "CONFIG",
        "Unbound discussion must not specify spaceId or projectId",
      );
    }
    if (!hasActiveGlobalRole(actor, "member")) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Creating a discussion requires an active member or admin account",
      );
    }
    return;
  }
  if (input.scopeKind === "project") {
    if (!input.projectId || input.spaceId) {
      throw new MaisterError(
        "CONFIG",
        "Project discussion requires projectId and must not specify spaceId",
      );
    }
  } else if (!input.spaceId || input.projectId) {
    throw new MaisterError(
      "CONFIG",
      "Space discussion requires spaceId and must not specify projectId",
    );
  }
  await runDiscussionTx(db, async (tx) => {
    await assertActiveSpaceActorInTx(tx, actor.id);
    if (input.scopeKind === "space") {
      const { space } = await requireSpaceRole(
        tx,
        input.spaceId!,
        actor.id,
        "contributor",
      );
      assertSpaceWritable(space);
    } else {
      const granted = await lockProjectWriteGrant(
        tx,
        input.projectId!,
        actor.id,
        ["createTask"],
      );
      if (!granted) {
        const visible = await isProjectVisibleToActorInTx(
          tx,
          input.projectId!,
          actor,
        );
        if (!visible) throw discussionNotFound();
        throw new MaisterError(
          "UNAUTHORIZED",
          "Project write permission is required to create a discussion",
        );
      }
    }
  });
}

export async function listSpaceDiscussions(
  db: SpaceDb,
  viewer: SessionUser,
  query: {
    scopeKind?: SpaceDiscussionScopeKind;
    scopeId?: string;
    archived?: boolean;
    limit?: number;
    cursor?: string;
  } = {},
): Promise<SpaceDiscussionPage> {
  const limit = query.limit ?? 50;

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new MaisterError("CONFIG", "Invalid discussion page limit");
  }

  if (query.scopeId !== undefined && !query.scopeKind) {
    throw new MaisterError(
      "CONFIG",
      "scopeKind is required when scopeId is provided",
    );
  }

  if (
    query.scopeId !== undefined &&
    !spaceUuidSchema.safeParse(query.scopeId).success
  ) {
    throw discussionNotFound();
  }

  const archived = query.archived ?? false;
  const cursorScope = `space-discussions:${query.scopeKind ?? "all"}:${query.scopeId ?? "all"}:${archived ? "archived" : "active"}`;
  const decoded =
    query.cursor !== undefined
      ? decodeSpaceCursor(query.cursor, viewer.id, cursorScope)
      : null;

  return runDiscussionTx(db, async (tx) => {
    if (query.scopeId !== undefined) {
      if (query.scopeKind === "unbound") {
        if (query.scopeId !== viewer.id) {
          throw discussionNotFound();
        }
      } else if (query.scopeKind === "project") {
        const visible = await isProjectVisibleToActorInTx(
          tx,
          query.scopeId,
          viewer,
        );

        if (!visible) {
          throw discussionNotFound();
        }
      } else if (query.scopeKind === "space") {
        const [spaceRow] = await tx
          .select({ id: spaces.id })
          .from(spaces)
          .where(eq(spaces.id, query.scopeId));
        const [member] = await tx
          .select({ role: spaceMembers.role })
          .from(spaceMembers)
          .where(
            and(
              eq(spaceMembers.spaceId, query.scopeId),
              eq(spaceMembers.userId, viewer.id),
            ),
          );

        if (!spaceRow || !member) {
          throw discussionNotFound();
        }
      }
    }

    const unboundPredicate = and(
      eq(spaceDiscussions.scopeKind, "unbound"),
      eq(spaceDiscussions.ownerUserId, viewer.id),
    );

    const projectVisibleSql =
      viewer.role === "admin"
        ? sql`EXISTS (
            SELECT 1 FROM projects p
            WHERE p.id = ${spaceDiscussions.projectId}
              AND p.archived_at IS NULL
          )`
        : sql`EXISTS (
            SELECT 1 FROM projects p
            INNER JOIN project_members pm ON pm.project_id = p.id
            WHERE p.id = ${spaceDiscussions.projectId}
              AND p.archived_at IS NULL
              AND pm.user_id = ${viewer.id}
          )`;

    const projectPredicate = and(
      eq(spaceDiscussions.scopeKind, "project"),
      query.scopeId
        ? eq(spaceDiscussions.projectId, query.scopeId)
        : projectVisibleSql,
    );

    const spacePredicate = and(
      eq(spaceDiscussions.scopeKind, "space"),
      query.scopeId
        ? eq(spaceDiscussions.spaceId, query.scopeId)
        : sql`EXISTS (
            SELECT 1 FROM space_members sm
            WHERE sm.space_id = ${spaceDiscussions.spaceId}
              AND sm.user_id = ${viewer.id}
          )`,
    );

    const scopePredicate =
      query.scopeKind === "unbound"
        ? unboundPredicate
        : query.scopeKind === "project"
          ? projectPredicate
          : query.scopeKind === "space"
            ? spacePredicate
            : or(unboundPredicate, projectPredicate, spacePredicate);

    const archivedPredicate = archived
      ? isNotNull(spaceDiscussionViewerStates.archivedAt)
      : isNull(spaceDiscussionViewerStates.archivedAt);

    const rows = await tx
      .select({
        discussion: spaceDiscussions,
        archivedAt: spaceDiscussionViewerStates.archivedAt,
        readThroughSeq: spaceDiscussionViewerStates.readThroughSeq,
        sortAt: sql<string>`to_char(${spaceDiscussions.updatedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(spaceDiscussions)
      .leftJoin(
        spaceDiscussionViewerStates,
        and(
          eq(spaceDiscussionViewerStates.discussionId, spaceDiscussions.id),
          eq(spaceDiscussionViewerStates.userId, viewer.id),
        ),
      )
      .where(
        and(
          scopePredicate,
          archivedPredicate,
          decoded
            ? sql`(${spaceDiscussions.updatedAt}, ${spaceDiscussions.id}) < (${decoded.at}::timestamptz, ${decoded.id})`
            : undefined,
        ),
      )
      .orderBy(desc(spaceDiscussions.updatedAt), desc(spaceDiscussions.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const items = pageRows.map((row) =>
      toDiscussionSummary(row.discussion, {
        archivedAt: row.archivedAt,
        readThroughSeq: row.readThroughSeq ?? 0n,
      }),
    );
    const last = pageRows.at(-1);
    const nextCursor =
      hasMore && last
        ? encodeSpaceCursor(
            viewer.id,
            cursorScope,
            last.sortAt,
            last.discussion.id,
          )
        : null;

    return { items, nextCursor };
  });
}

export async function createSpaceDiscussion(
  db: SpaceDb,
  actor: SessionUser,
  idempotencyKey: string,
  input: SpaceDiscussionCreateBody,
  opts: {
    onTurnQueued?: (turnId: string) => void;
    attachments?: readonly ValidatedDialogueImage[];
    attachmentDigest?: string | null;
  } = {},
): Promise<SpaceDiscussionCreateResult> {
  if (input.scopeKind === "unbound") {
    if (input.spaceId || input.projectId) {
      throw new MaisterError(
        "CONFIG",
        "Unbound discussion must not specify spaceId or projectId",
      );
    }

    if (!hasActiveGlobalRole(actor, "member")) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Creating a discussion requires an active member or admin account",
      );
    }
  } else if (input.scopeKind === "project") {
    if (!input.projectId || input.spaceId) {
      throw new MaisterError(
        "CONFIG",
        "Project discussion requires projectId and must not specify spaceId",
      );
    }
  } else {
    if (!input.spaceId || input.projectId) {
      throw new MaisterError(
        "CONFIG",
        "Space discussion requires spaceId and must not specify projectId",
      );
    }
  }

  const normalizedSelectedProjects = input.selectedProjectIds
    ? [...new Set(input.selectedProjectIds)].sort()
    : undefined;
  const hasAttachments = (opts.attachments?.length ?? 0) > 0;
  const requestDigest = contentDigest({
    scopeKind: input.scopeKind,
    spaceId: input.spaceId ?? null,
    projectId: input.projectId ?? null,
    title: input.title ?? null,
    initialMessage: input.initialMessage ?? null,
    selectedProjectIds: normalizedSelectedProjects ?? null,
    ...(opts.attachmentDigest ? { attachmentDigest: opts.attachmentDigest } : {}),
  });

  const outcome = await runDiscussionTx(db, async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`space-discussion-create:${actor.id}:${idempotencyKey}`}, 0))`,
    );

    const now = new Date();
    const [existingIdem] = await tx
      .select()
      .from(spaceIdempotencyRecords)
      .where(
        and(
          eq(spaceIdempotencyRecords.principalUserId, actor.id),
          eq(spaceIdempotencyRecords.scopeKind, "discussion"),
          eq(spaceIdempotencyRecords.resourceId, "create"),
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

        const saved =
          existingIdem.responseJson as unknown as SpaceDiscussionCreateResult;

        await authorizeDiscussionAccessInTx(tx, actor, saved.discussion.id);

        return { result: saved, queuedTurnId: null as string | null };
      }

      await tx
        .delete(spaceIdempotencyRecords)
        .where(eq(spaceIdempotencyRecords.id, existingIdem.id));
    }

    const liveActor = await assertActiveSpaceActorInTx(tx, actor.id);
    let authorizedProjectIds: string[] = [];

    if (input.scopeKind === "unbound") {
      if (liveActor.role !== "member" && liveActor.role !== "admin") {
        throw new MaisterError(
          "UNAUTHORIZED",
          "Creating a discussion requires an active member or admin account",
        );
      }
    } else if (input.scopeKind === "space") {
      const { space } = await requireSpaceRole(
        tx,
        input.spaceId!,
        actor.id,
        "contributor",
        { forUpdate: true },
      );

      assertSpaceWritable(space);

      const [countRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(spaceDiscussions)
        .where(
          and(
            eq(spaceDiscussions.spaceId, space.id),
            eq(spaceDiscussions.status, "open"),
          ),
        );

      if ((countRow?.count ?? 0) >= SPACE_MAX_ACTIVE_DISCUSSIONS) {
        throw new MaisterError(
          "CONFLICT",
          `A Space supports at most ${SPACE_MAX_ACTIVE_DISCUSSIONS} active discussions`,
        );
      }

      authorizedProjectIds = await listReadableActiveSpaceProjectIdsInTx(
        tx,
        space.id,
        actor,
        "share",
      );
    } else {
      // scopeKind === "project"
      const granted = await lockProjectWriteGrant(
        tx,
        input.projectId!,
        actor.id,
        ["createTask"],
      );

      if (!granted) {
        const visible = await isProjectVisibleToActorInTx(
          tx,
          input.projectId!,
          actor,
        );

        if (!visible) {
          throw discussionNotFound();
        }

        throw new MaisterError(
          "UNAUTHORIZED",
          "Project write permission is required to create a discussion",
        );
      }

      authorizedProjectIds = [input.projectId!];
    }

    let effectiveSelectedProjectIds: string[] = [];
    const hasInitialMessage =
      input.initialMessage !== undefined || hasAttachments;

    if (hasInitialMessage) {
      const validated = await validateScopedReferencesInTx(
        tx,
        actor,
        {
          scopeKind: input.scopeKind,
          spaceId: input.spaceId ?? null,
          projectId: input.projectId ?? null,
        },
        authorizedProjectIds,
        { selectedProjectIds: normalizedSelectedProjects },
      );

      effectiveSelectedProjectIds = validated.effectiveSelectedProjectIds;
      await checkTurnCapsInTx(tx, actor.id, now);
    }

    const derivedTitle = deriveDiscussionTitle(
      input.title,
      input.initialMessage,
    );

    const [inserted] = await tx
      .insert(spaceDiscussions)
      .values({
        scopeKind: input.scopeKind,
        spaceId: input.scopeKind === "space" ? input.spaceId! : null,
        projectId: input.scopeKind === "project" ? input.projectId! : null,
        ownerUserId: input.scopeKind === "unbound" ? actor.id : null,
        title: derivedTitle,
        status: "open",
        scopeGeneration: 1,
        contextEpoch: 1,
        lastEventSeq: 0n,
        revision: 1,
        createdByUserId: actor.id,
      })
      .returning();

    let messageDto: SpaceDiscussionMessageDTO | null = null;
    let turnDto: SpaceDiscussionTurnDTO | null = null;
    let queuedTurnId: string | null = null;
    let latestEventSeq = inserted.lastEventSeq;

    if (hasInitialMessage) {
      const [insertedMsg] = await tx
        .insert(spaceDiscussionMessages)
        .values({
          discussionId: inserted.id,
          seq: 1n,
          role: "user",
          authorUserId: actor.id,
          scopeGeneration: inserted.scopeGeneration,
          contextEpoch: inserted.contextEpoch,
          body: input.initialMessage ?? "",
          visibilityRefs: [],
          restrictedOnBind: false,
          hasAttachments,
          attachmentDigest: opts.attachmentDigest ?? null,
        })
        .returning();

      const insertedAttachments =
        opts.attachments && opts.attachments.length > 0
          ? await insertDialogueAttachments(tx as unknown as ExecutionDb, {
              owner: {
                ownerKind: "space_message",
                spaceDiscussionId: inserted.id,
                spaceMessageId: insertedMsg.id,
              },
              images: opts.attachments,
              createdByUserId: actor.id,
            })
          : [];
      const attachmentSummaries = toDialogueAttachmentSummaries(
        insertedAttachments,
        (id) => buildSpaceAttachmentUrls(inserted.id, id),
      );
      log.debug(
        {
          discussionId: inserted.id,
          messageId: insertedMsg.id,
          scopeKind: input.scopeKind,
          attachmentCount: insertedAttachments.length,
          invokeLibrarian: true,
        },
        "space discussion initial message created",
      );

      const [insertedTurn] = await tx
        .insert(spaceDiscussionTurns)
        .values({
          discussionId: inserted.id,
          triggerMessageId: insertedMsg.id,
          attemptSeq: 1,
          requestedByUserId: actor.id,
          status: "queued",
          scopeGeneration: inserted.scopeGeneration,
          contextEpoch: inserted.contextEpoch,
          selectedProjectIds: effectiveSelectedProjectIds,
        })
        .returning();

      latestEventSeq = await emitSpaceDiscussionEventInTx(
        tx,
        {
          id: inserted.id,
          scopeGeneration: inserted.scopeGeneration,
          contextEpoch: inserted.contextEpoch,
          lastEventSeq: latestEventSeq,
        },
        {
          eventType: "discussion.changed",
          changeKind: "message_created",
          entityId: insertedMsg.id,
        },
      );

      latestEventSeq = await emitSpaceDiscussionEventInTx(
        tx,
        {
          id: inserted.id,
          scopeGeneration: inserted.scopeGeneration,
          contextEpoch: inserted.contextEpoch,
          lastEventSeq: latestEventSeq,
        },
        {
          eventType: "discussion.changed",
          changeKind: "turn_started",
          entityId: insertedTurn.id,
        },
      );

      messageDto = {
        id: insertedMsg.id,
        discussionId: insertedMsg.discussionId,
        seq: insertedMsg.seq.toString(),
        role: insertedMsg.role,
        authorUserId: insertedMsg.authorUserId ?? null,
        turnId: insertedMsg.turnId ?? null,
        scopeGeneration: insertedMsg.scopeGeneration,
        contextEpoch: insertedMsg.contextEpoch,
        body: insertedMsg.body,
        restricted: false,
        citations: [],
        ...(attachmentSummaries.length > 0
          ? { attachments: attachmentSummaries }
          : {}),
        injectedMemory: null,
        createdAt: insertedMsg.createdAt.toISOString(),
      };
      turnDto = toTurnDTO(insertedTurn);
      queuedTurnId = insertedTurn.id;
    }

    const summary = toDiscussionSummary({
      ...inserted,
      lastEventSeq: latestEventSeq,
    });
    const result: SpaceDiscussionCreateResult = {
      discussion: summary,
      activeTurn: turnDto,
      currentProposalId: null,
      currentProposalRevision: null,
      canSend: true,
      canBind: input.scopeKind === "unbound",
      message: messageDto,
      turn: turnDto,
    };

    await tx.insert(spaceIdempotencyRecords).values({
      principalUserId: actor.id,
      spaceId: inserted.spaceId ?? null,
      scopeKind: "discussion",
      resourceId: "create",
      idempotencyKey,
      requestDigest,
      responseStatus: 201,
      responseJson: result as unknown as Record<string, unknown>,
      expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
    });

    log.info(
      {
        discussionId: inserted.id,
        scopeKind: inserted.scopeKind,
        actorId: actor.id,
        hasInitialTurn: queuedTurnId !== null,
      },
      "space discussion created",
    );

    return { result, queuedTurnId };
  });

  if (outcome.queuedTurnId) {
    opts.onTurnQueued?.(outcome.queuedTurnId);
  }

  return outcome.result;
}

export async function getSpaceDiscussion(
  db: SpaceDb,
  viewer: SessionUser,
  discussionId: string,
): Promise<SpaceDiscussionDetail> {
  return runDiscussionTx(db, async (tx) => {
    const { discussion, canSend, canBind } =
      await authorizeDiscussionAccessInTx(tx, viewer, discussionId);

    const [viewerState] = await tx
      .select()
      .from(spaceDiscussionViewerStates)
      .where(
        and(
          eq(spaceDiscussionViewerStates.discussionId, discussion.id),
          eq(spaceDiscussionViewerStates.userId, viewer.id),
        ),
      );

    const [activeTurn] = await tx
      .select()
      .from(spaceDiscussionTurns)
      .where(
        and(
          eq(spaceDiscussionTurns.discussionId, discussion.id),
          inArray(spaceDiscussionTurns.status, [...ACTIVE_TURN_STATUSES]),
        ),
      )
      .limit(1);

    const proposal = await findVisibleProposalHead(tx, discussion.id, viewer);

    return {
      discussion: toDiscussionSummary(discussion, viewerState),
      activeTurn: activeTurn ? toTurnDTO(activeTurn) : null,
      currentProposalId: proposal?.head.id ?? null,
      currentProposalRevision: proposal?.head.currentRevision ?? null,
      canSend,
      canBind,
    };
  });
}

export async function listSpaceDiscussionMessages(
  db: SpaceDb,
  viewer: SessionUser,
  discussionId: string,
  query: {
    afterSeq?: string;
    beforeSeq?: string;
    anchorMessageId?: string;
    limit?: number;
  } = {},
): Promise<SpaceDiscussionMessagePage> {
  const limit = query.limit ?? 50;

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new MaisterError("CONFIG", "Invalid messages page limit");
  }

  if (
    query.anchorMessageId !== undefined &&
    !spaceUuidSchema.safeParse(query.anchorMessageId).success
  ) {
    throw new MaisterError("CONFIG", "Invalid anchorMessageId", {
      details: { reason: "invalid_cursor" },
    });
  }

  const afterSeq =
    query.afterSeq !== undefined
      ? parseSeqParam(query.afterSeq, "afterSeq")
      : undefined;
  const beforeSeq =
    query.beforeSeq !== undefined
      ? parseSeqParam(query.beforeSeq, "beforeSeq")
      : undefined;

  return runDiscussionTx(db, async (tx) => {
    const { discussion } = await authorizeDiscussionAccessInTx(
      tx,
      viewer,
      discussionId,
    );

    let orderedRows: MessageRow[] = [];
    let hasMoreBefore = false;
    let hasMoreAfter = false;

    if (query.anchorMessageId !== undefined) {
      const [anchorRow] = await tx
        .select()
        .from(spaceDiscussionMessages)
        .where(
          and(
            eq(spaceDiscussionMessages.discussionId, discussion.id),
            eq(spaceDiscussionMessages.id, query.anchorMessageId),
          ),
        );

      if (!anchorRow) {
        throw discussionNotFound();
      }

      const beforeRows = await tx
        .select()
        .from(spaceDiscussionMessages)
        .where(
          and(
            eq(spaceDiscussionMessages.discussionId, discussion.id),
            lt(spaceDiscussionMessages.seq, anchorRow.seq),
          ),
        )
        .orderBy(desc(spaceDiscussionMessages.seq))
        .limit(limit);

      const afterRows = await tx
        .select()
        .from(spaceDiscussionMessages)
        .where(
          and(
            eq(spaceDiscussionMessages.discussionId, discussion.id),
            gt(spaceDiscussionMessages.seq, anchorRow.seq),
          ),
        )
        .orderBy(asc(spaceDiscussionMessages.seq))
        .limit(limit);

      const beforeQuota = Math.floor((limit - 1) / 2);
      const afterQuota = limit - 1 - beforeQuota;
      let takeBefore = Math.min(beforeRows.length, beforeQuota);
      let takeAfter = Math.min(afterRows.length, afterQuota);
      let remaining = limit - 1 - takeBefore - takeAfter;

      if (remaining > 0) {
        const extraAfter = Math.min(remaining, afterRows.length - takeAfter);

        takeAfter += extraAfter;
        remaining -= extraAfter;
      }

      if (remaining > 0) {
        const extraBefore = Math.min(remaining, beforeRows.length - takeBefore);

        takeBefore += extraBefore;
      }

      hasMoreBefore = beforeRows.length > takeBefore;
      hasMoreAfter = afterRows.length > takeAfter;
      orderedRows = [
        ...beforeRows.slice(0, takeBefore).reverse(),
        anchorRow,
        ...afterRows.slice(0, takeAfter),
      ];
    } else if (afterSeq !== undefined && beforeSeq !== undefined) {
      const rows = await tx
        .select()
        .from(spaceDiscussionMessages)
        .where(
          and(
            eq(spaceDiscussionMessages.discussionId, discussion.id),
            gt(spaceDiscussionMessages.seq, afterSeq),
            lt(spaceDiscussionMessages.seq, beforeSeq),
          ),
        )
        .orderBy(asc(spaceDiscussionMessages.seq))
        .limit(limit + 1);

      orderedRows = rows.slice(0, limit);
      const [earlier] = await tx
        .select({ id: spaceDiscussionMessages.id })
        .from(spaceDiscussionMessages)
        .where(
          and(
            eq(spaceDiscussionMessages.discussionId, discussion.id),
            lte(spaceDiscussionMessages.seq, afterSeq),
          ),
        )
        .limit(1);

      hasMoreBefore = earlier !== undefined;

      if (rows.length > limit) {
        hasMoreAfter = true;
      } else {
        const [later] = await tx
          .select({ id: spaceDiscussionMessages.id })
          .from(spaceDiscussionMessages)
          .where(
            and(
              eq(spaceDiscussionMessages.discussionId, discussion.id),
              gte(spaceDiscussionMessages.seq, beforeSeq),
            ),
          )
          .limit(1);

        hasMoreAfter = later !== undefined;
      }
    } else if (afterSeq !== undefined) {
      const rows = await tx
        .select()
        .from(spaceDiscussionMessages)
        .where(
          and(
            eq(spaceDiscussionMessages.discussionId, discussion.id),
            gt(spaceDiscussionMessages.seq, afterSeq),
          ),
        )
        .orderBy(asc(spaceDiscussionMessages.seq))
        .limit(limit + 1);

      hasMoreAfter = rows.length > limit;
      orderedRows = rows.slice(0, limit);

      const [earlier] = await tx
        .select({ id: spaceDiscussionMessages.id })
        .from(spaceDiscussionMessages)
        .where(
          and(
            eq(spaceDiscussionMessages.discussionId, discussion.id),
            lte(spaceDiscussionMessages.seq, afterSeq),
          ),
        )
        .limit(1);

      hasMoreBefore = earlier !== undefined;
    } else if (beforeSeq !== undefined) {
      const rows = await tx
        .select()
        .from(spaceDiscussionMessages)
        .where(
          and(
            eq(spaceDiscussionMessages.discussionId, discussion.id),
            lt(spaceDiscussionMessages.seq, beforeSeq),
          ),
        )
        .orderBy(desc(spaceDiscussionMessages.seq))
        .limit(limit + 1);

      hasMoreBefore = rows.length > limit;
      orderedRows = rows.slice(0, limit).reverse();

      const [later] = await tx
        .select({ id: spaceDiscussionMessages.id })
        .from(spaceDiscussionMessages)
        .where(
          and(
            eq(spaceDiscussionMessages.discussionId, discussion.id),
            gte(spaceDiscussionMessages.seq, beforeSeq),
          ),
        )
        .limit(1);

      hasMoreAfter = later !== undefined;
    } else {
      const rows = await tx
        .select()
        .from(spaceDiscussionMessages)
        .where(eq(spaceDiscussionMessages.discussionId, discussion.id))
        .orderBy(desc(spaceDiscussionMessages.seq))
        .limit(limit + 1);

      hasMoreBefore = rows.length > limit;
      hasMoreAfter = false;
      orderedRows = rows.slice(0, limit).reverse();
    }

    const attachmentMessageIds = orderedRows
      .filter((msg) => msg.hasAttachments)
      .map((msg) => msg.id);
    const attachmentsByMessageId =
      attachmentMessageIds.length > 0
        ? await listDialogueAttachmentsByOwners(tx as unknown as ExecutionDb, {
            ownerKind: "space_message",
            spaceDiscussionId: discussion.id,
            spaceMessageIds: attachmentMessageIds,
          })
        : new Map<string, DialogueAttachmentMetadata[]>();

    const items: SpaceDiscussionMessageDTO[] = [];

    for (const msg of orderedRows) {
      items.push(
        await projectMessageForViewerInTx(
          tx,
          viewer,
          discussion,
          msg,
          attachmentsByMessageId.get(msg.id) ?? [],
        ),
      );
    }

    const assistantTurnIds = [
      ...new Set(
        items
          .filter(
            (item) =>
              item.role === "assistant" &&
              !item.restricted &&
              item.turnId !== null,
          )
          .map((item) => item.turnId!),
      ),
    ];

    if (assistantTurnIds.length > 0) {
      const readDb = tx as unknown as Parameters<
        typeof loadInjectedMemoryForViewer
      >[0];
      const blocks = await loadInjectedMemoryForViewer(readDb, viewer.id, {
        kind: "space_turns",
        turnIds: assistantTurnIds,
      });

      if (blocks.length > 0) {
        const snapRows = (
          await readDb.execute(sql`
            SELECT id, space_discussion_turn_id
            FROM brain_snapshots
            WHERE id IN (${sql.join(
              blocks.map((block) => sql`${block.snapshotId}`),
              sql`, `,
            )})
              AND space_discussion_turn_id IS NOT NULL
          `)
        ).rows;
        const blockBySnapId = new Map(blocks.map((b) => [b.snapshotId, b]));
        const blockByTurnId = new Map<string, InjectedMemoryBlock>();

        for (const snapRow of snapRows) {
          const turnId =
            typeof snapRow.space_discussion_turn_id === "string"
              ? snapRow.space_discussion_turn_id
              : null;
          const block = blockBySnapId.get(String(snapRow.id));

          if (turnId && block) blockByTurnId.set(turnId, block);
        }

        for (const item of items) {
          if (item.role === "assistant" && !item.restricted && item.turnId) {
            item.injectedMemory = blockByTurnId.get(item.turnId) ?? null;
          }
        }
      }
    }

    return {
      items,
      streamWatermarkSeq: discussion.lastEventSeq.toString(),
      hasMoreBefore,
      hasMoreAfter,
    };
  });
}

export async function updateSpaceDiscussionViewerState(
  db: SpaceDb,
  viewer: SessionUser,
  discussionId: string,
  input: SpaceDiscussionViewerStateBody,
): Promise<SpaceDiscussionViewerStateDTO> {
  const parsedReadThrough =
    input.readThroughSeq !== undefined
      ? parseSeqParam(input.readThroughSeq, "readThroughSeq")
      : undefined;

  return runDiscussionTx(db, async (tx) => {
    await assertActiveSpaceActorInTx(tx, viewer.id);
    const { discussion } = await authorizeDiscussionAccessInTx(
      tx,
      viewer,
      discussionId,
    );

    const now = new Date();
    const [existing] = await tx
      .select()
      .from(spaceDiscussionViewerStates)
      .where(
        and(
          eq(spaceDiscussionViewerStates.discussionId, discussion.id),
          eq(spaceDiscussionViewerStates.userId, viewer.id),
        ),
      )
      .for("update");

    if (!existing) {
      if (input.expectedRevision !== 1) {
        throw new MaisterError("CONFLICT", "Viewer state revision conflict", {
          details: { reason: "stale_revision", currentRevision: 1 },
        });
      }

      const archivedAt = input.archived === true ? now : null;
      const readThroughSeq = parsedReadThrough ?? 0n;

      try {
        const [inserted] = await tx
          .insert(spaceDiscussionViewerStates)
          .values({
            discussionId: discussion.id,
            userId: viewer.id,
            archivedAt,
            readThroughSeq,
            revision: 2,
            updatedAt: now,
          })
          .returning();

        return {
          discussionId: inserted.discussionId,
          archived: inserted.archivedAt !== null,
          readThroughSeq: inserted.readThroughSeq.toString(),
          revision: inserted.revision,
        };
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new MaisterError("CONFLICT", "Viewer state revision conflict", {
            details: { reason: "stale_revision", currentRevision: 2 },
          });
        }

        throw err;
      }
    }

    if (existing.revision !== input.expectedRevision) {
      throw new MaisterError("CONFLICT", "Viewer state revision conflict", {
        details: {
          reason: "stale_revision",
          currentRevision: existing.revision,
        },
      });
    }

    const nextArchivedAt =
      input.archived === undefined
        ? existing.archivedAt
        : input.archived
          ? (existing.archivedAt ?? now)
          : null;

    // Monotonic readThroughSeq: never moves backward.
    const nextReadThroughSeq =
      parsedReadThrough === undefined
        ? existing.readThroughSeq
        : parsedReadThrough > existing.readThroughSeq
          ? parsedReadThrough
          : existing.readThroughSeq;

    const [updated] = await tx
      .update(spaceDiscussionViewerStates)
      .set({
        archivedAt: nextArchivedAt,
        readThroughSeq: nextReadThroughSeq,
        revision: existing.revision + 1,
        updatedAt: now,
      })
      .where(
        and(
          eq(spaceDiscussionViewerStates.discussionId, discussion.id),
          eq(spaceDiscussionViewerStates.userId, viewer.id),
        ),
      )
      .returning();

    return {
      discussionId: updated.discussionId,
      archived: updated.archivedAt !== null,
      readThroughSeq: updated.readThroughSeq.toString(),
      revision: updated.revision,
    };
  });
}

interface TargetAudienceEvaluation {
  targetAudienceGeneration: number;
  newlyAdmittedUserCount: number;
  targetProjectIds: Set<string>;
  audienceMembers: Array<{ userId: string; globalRole: string }>;
}

async function evaluateBindTargetInTx(
  tx: SpaceDb,
  actor: SessionUser,
  targetScopeKind: SpaceDiscussionTargetScopeKind,
  targetScopeId: string,
  options: {
    alreadyLockedSpace?: SpaceRow | null;
    freezeProjectAudience?: true;
  } = {},
): Promise<TargetAudienceEvaluation> {
  if (!spaceUuidSchema.safeParse(targetScopeId).success) {
    throw discussionNotFound();
  }

  if (targetScopeKind === "space") {
    let space = options.alreadyLockedSpace ?? null;

    if (!space) {
      const [row] = await tx
        .select()
        .from(spaces)
        .where(eq(spaces.id, targetScopeId));

      space = row ?? null;
    }

    const [actorMember] = await tx
      .select({ role: spaceMembers.role })
      .from(spaceMembers)
      .where(
        and(
          eq(spaceMembers.spaceId, targetScopeId),
          eq(spaceMembers.userId, actor.id),
        ),
      );

    if (!space || !actorMember) {
      throw discussionNotFound();
    }

    if (actorMember.role !== "owner" && actorMember.role !== "contributor") {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Binding to a Space requires contributor or owner role",
      );
    }

    assertSpaceWritable(space);

    const [activeDiscussionsRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(spaceDiscussions)
      .where(
        and(
          eq(spaceDiscussions.spaceId, space.id),
          eq(spaceDiscussions.status, "open"),
        ),
      );

    if ((activeDiscussionsRow?.count ?? 0) >= SPACE_MAX_ACTIVE_DISCUSSIONS) {
      throw new MaisterError(
        "CONFLICT",
        `A Space supports at most ${SPACE_MAX_ACTIVE_DISCUSSIONS} active discussions`,
      );
    }

    const members = await tx
      .select({
        userId: spaceMembers.userId,
        spaceRole: spaceMembers.role,
        globalRole: users.role,
      })
      .from(spaceMembers)
      .innerJoin(users, eq(users.id, spaceMembers.userId))
      .where(
        and(
          eq(spaceMembers.spaceId, space.id),
          eq(users.accountStatus, "active"),
          eq(users.mustChangePassword, false),
        ),
      )
      .orderBy(asc(spaceMembers.userId));

    const fingerprint = `space:${space.id}:${space.scopeGeneration}:${members
      .map((m) => `${m.userId}:${m.spaceRole}`)
      .join(",")}`;
    const targetAudienceGeneration =
      1 + Number.parseInt(sha256(fingerprint).slice(0, 7), 16);

    const enrolledProjects = await tx
      .select({ projectId: spaceProjects.projectId })
      .from(spaceProjects)
      .innerJoin(
        projects,
        and(
          eq(projects.id, spaceProjects.projectId),
          isNull(projects.archivedAt),
        ),
      )
      .where(
        and(
          eq(spaceProjects.spaceId, space.id),
          eq(spaceProjects.status, "active"),
        ),
      );

    return {
      targetAudienceGeneration,
      newlyAdmittedUserCount: members.filter((m) => m.userId !== actor.id)
        .length,
      targetProjectIds: new Set(enrolledProjects.map((p) => p.projectId)),
      audienceMembers: members.map((m) => ({
        userId: m.userId,
        globalRole: m.globalRole,
      })),
    };
  }

  // targetScopeKind === "project"
  const projectQuery = tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, targetScopeId), isNull(projects.archivedAt)));
  const [project] = options.freezeProjectAudience
    ? await projectQuery.for("update")
    : await projectQuery;

  if (!project) {
    throw discussionNotFound();
  }

  const canWrite = await hasProjectActionInTx(tx, targetScopeId, actor, [
    "createTask",
  ]);

  if (!canWrite) {
    const visible = await isProjectVisibleToActorInTx(tx, targetScopeId, actor);

    if (!visible) {
      throw discussionNotFound();
    }

    throw new MaisterError(
      "UNAUTHORIZED",
      "Binding to a project requires write permission",
    );
  }

  const rosterQuery = tx
    .select({
      userId: projectMembers.userId,
      projectRole: projectMembers.role,
      globalRole: users.role,
    })
    .from(projectMembers)
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .where(
      and(
        eq(projectMembers.projectId, targetScopeId),
        eq(users.accountStatus, "active"),
        eq(users.mustChangePassword, false),
      ),
    )
    .orderBy(asc(projectMembers.userId));
  const directMembers = options.freezeProjectAudience
    ? await rosterQuery.for("share", { of: projectMembers })
    : await rosterQuery;

  const globalAdmins = await tx
    .select({
      userId: users.id,
      globalRole: users.role,
    })
    .from(users)
    .where(
      and(
        eq(users.role, "admin"),
        eq(users.accountStatus, "active"),
        eq(users.mustChangePassword, false),
      ),
    );

  const audienceMap = new Map<
    string,
    { userId: string; roleTag: string; globalRole: string }
  >();

  for (const row of directMembers) {
    audienceMap.set(row.userId, {
      userId: row.userId,
      roleTag: row.projectRole,
      globalRole: row.globalRole,
    });
  }

  for (const admin of globalAdmins) {
    if (!audienceMap.has(admin.userId)) {
      audienceMap.set(admin.userId, {
        userId: admin.userId,
        roleTag: "global_admin",
        globalRole: admin.globalRole,
      });
    }
  }

  const sortedAudience = [...audienceMap.values()].sort((a, b) =>
    a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0,
  );
  const fingerprint = `project:${targetScopeId}:${sortedAudience
    .map((m) => `${m.userId}:${m.roleTag}`)
    .join(",")}`;
  const targetAudienceGeneration =
    1 + Number.parseInt(sha256(fingerprint).slice(0, 7), 16);

  return {
    targetAudienceGeneration,
    newlyAdmittedUserCount: sortedAudience.filter((m) => m.userId !== actor.id)
      .length,
    targetProjectIds: new Set([targetScopeId]),
    audienceMembers: sortedAudience.map((m) => ({
      userId: m.userId,
      globalRole: m.globalRole,
    })),
  };
}

async function analyzeBindTranscriptInTx(
  tx: SpaceDb,
  discussionId: string,
  target: TargetAudienceEvaluation,
): Promise<{
  watermarkSeq: bigint;
  restrictedMessageIds: string[];
  eligibleMessageIdsDigest: string;
}> {
  const messages = await tx
    .select()
    .from(spaceDiscussionMessages)
    .where(eq(spaceDiscussionMessages.discussionId, discussionId))
    .orderBy(asc(spaceDiscussionMessages.seq));

  const watermarkSeq =
    messages.length > 0 ? messages[messages.length - 1].seq : 0n;

  const turnIds = [
    ...new Set(
      messages
        .map((m) => m.turnId)
        .filter((id): id is string => id !== null && id.length > 0),
    ),
  ];

  const turnsWithPrivateContext = new Set<string>();

  if (turnIds.length > 0) {
    const turnRows = await tx
      .select({
        id: spaceDiscussionTurns.id,
        selectedProjectIds: spaceDiscussionTurns.selectedProjectIds,
      })
      .from(spaceDiscussionTurns)
      .where(inArray(spaceDiscussionTurns.id, turnIds));

    const sourceRows = await tx
      .select({ turnId: spaceDiscussionTurnSources.turnId })
      .from(spaceDiscussionTurnSources)
      .where(inArray(spaceDiscussionTurnSources.turnId, turnIds));

    for (const row of sourceRows) {
      turnsWithPrivateContext.add(row.turnId);
    }

    for (const turn of turnRows) {
      const selected = Array.isArray(turn.selectedProjectIds)
        ? turn.selectedProjectIds
        : [];

      if (selected.some((pid) => !target.targetProjectIds.has(pid))) {
        turnsWithPrivateContext.add(turn.id);
      }
    }
  }

  // Preload project membership for non-admin target audience members on target projects
  // so board refs inside a Space that aren't universally readable by every Space member are restricted on bind.
  const nonAdminAudienceIds = target.audienceMembers
    .filter((m) => m.globalRole !== "admin")
    .map((m) => m.userId);
  const projectMemberSetByProject = new Map<string, Set<string>>();

  if (nonAdminAudienceIds.length > 0 && target.targetProjectIds.size > 0) {
    const memberships = await tx
      .select({
        projectId: projectMembers.projectId,
        userId: projectMembers.userId,
      })
      .from(projectMembers)
      .where(
        and(
          inArray(projectMembers.projectId, [...target.targetProjectIds]),
          inArray(projectMembers.userId, nonAdminAudienceIds),
        ),
      );

    for (const row of memberships) {
      const set = projectMemberSetByProject.get(row.projectId) ?? new Set();

      set.add(row.userId);
      projectMemberSetByProject.set(row.projectId, set);
    }
  }

  const restrictedMessageIds: string[] = [];
  const restrictedSet = new Set<string>();

  for (const msg of messages) {
    let restrict = msg.restrictedOnBind;

    if (!restrict && msg.role === "assistant") {
      if (msg.turnId && turnsWithPrivateContext.has(msg.turnId)) {
        restrict = true;
      }
    }

    const refs = Array.isArray(msg.visibilityRefs) ? msg.visibilityRefs : [];

    if (!restrict && refs.length > 0) {
      for (const ref of refs) {
        if (
          !ref.projectId ||
          !target.targetProjectIds.has(ref.projectId) ||
          ref.sourceKind !== "board"
        ) {
          restrict = true;
          break;
        }

        const membersOfProject = projectMemberSetByProject.get(ref.projectId);

        if (
          nonAdminAudienceIds.some(
            (uid) => !(membersOfProject?.has(uid) ?? false),
          )
        ) {
          restrict = true;
          break;
        }
      }
    }

    if (restrict) {
      restrictedMessageIds.push(msg.id);
      restrictedSet.add(msg.id);
    }
  }

  const eligibleMessageIdsDigest = contentDigest(
    messages.map((m) => ({
      id: m.id,
      seq: m.seq.toString(),
      restricted: restrictedSet.has(m.id),
    })),
  );

  return { watermarkSeq, restrictedMessageIds, eligibleMessageIdsDigest };
}

export async function previewSpaceDiscussionBind(
  db: SpaceDb,
  actor: SessionUser,
  discussionId: string,
  input: SpaceDiscussionBindPreviewBody,
  tokenId?: string,
): Promise<SpaceDiscussionBindPreviewDTO> {
  return runDiscussionTx(db, async (tx) => {
    await assertActiveSpaceActorInTx(tx, actor.id);
    const { discussion } = await authorizeDiscussionAccessInTx(
      tx,
      actor,
      discussionId,
      { requireBind: true },
    );

    const [activeTurn] = await tx
      .select({ id: spaceDiscussionTurns.id })
      .from(spaceDiscussionTurns)
      .where(
        and(
          eq(spaceDiscussionTurns.discussionId, discussion.id),
          inArray(spaceDiscussionTurns.status, [...ACTIVE_TURN_STATUSES]),
        ),
      )
      .limit(1);

    if (activeTurn) {
      throw new MaisterError(
        "CONFLICT",
        "Cannot preview binding while a turn is active",
        { details: { reason: "turn_active" } },
      );
    }

    const target = await evaluateBindTargetInTx(
      tx,
      actor,
      input.targetScopeKind,
      input.targetScopeId,
    );
    const analysis = await analyzeBindTranscriptInTx(tx, discussion.id, target);

    const now = new Date();
    const expiresAt = new Date(now.getTime() + BIND_PREVIEW_TTL_MS);
    const previewToken = randomBytes(32).toString("base64url");
    const tokenDigest = tokenId
      ? contentDigest([
          "external-bind/v1",
          tokenId,
          discussion.contextEpoch,
          previewToken,
        ])
      : sha256(previewToken);

    await tx.insert(spaceDiscussionBindPreviews).values({
      discussionId: discussion.id,
      actorUserId: actor.id,
      oldScopeGeneration: discussion.scopeGeneration,
      targetScopeKind: input.targetScopeKind,
      targetScopeId: input.targetScopeId,
      targetAudienceGeneration: target.targetAudienceGeneration,
      watermarkSeq: analysis.watermarkSeq,
      eligibleMessageIdsDigest: analysis.eligibleMessageIdsDigest,
      tokenDigest,
      expiresAt,
    });

    return {
      previewToken,
      oldScopeGeneration: discussion.scopeGeneration,
      targetScopeKind: input.targetScopeKind,
      targetScopeId: input.targetScopeId,
      targetAudienceGeneration: target.targetAudienceGeneration,
      watermarkSeq: analysis.watermarkSeq.toString(),
      newlyAdmittedUserCount: target.newlyAdmittedUserCount,
      restrictedMessageCount: analysis.restrictedMessageIds.length,
      expiresAt: expiresAt.toISOString(),
    };
  });
}

export async function confirmSpaceDiscussionBind(
  db: SpaceDb,
  actor: SessionUser,
  discussionId: string,
  idempotencyKey: string,
  input: SpaceDiscussionBindConfirmBody,
  tokenId?: string,
): Promise<SpaceDiscussionBindReceiptDTO> {
  if (!spaceUuidSchema.safeParse(discussionId).success) {
    throw discussionNotFound();
  }

  const [basis] = tokenId
    ? await db
        .select({ epoch: spaceDiscussions.contextEpoch })
        .from(spaceDiscussions)
        .where(eq(spaceDiscussions.id, discussionId))
    : [];
  const tokenDigest = tokenId
    ? contentDigest([
        "external-bind/v1",
        tokenId,
        basis?.epoch,
        input.previewToken,
      ])
    : sha256(input.previewToken);
  const requestDigest = contentDigest({
    discussionId,
    tokenDigest,
    expectedScopeGeneration: input.expectedScopeGeneration,
  });

  return runDiscussionTx(db, async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`space-discussion-bind:${actor.id}:${discussionId}:${idempotencyKey}`}, 0))`,
    );

    const now = new Date();
    const resourceId = `bind:${discussionId}`;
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

        await authorizeDiscussionAccessInTx(tx, actor, discussionId);

        return existingIdem.responseJson as unknown as SpaceDiscussionBindReceiptDTO;
      }

      await tx
        .delete(spaceIdempotencyRecords)
        .where(eq(spaceIdempotencyRecords.id, existingIdem.id));
    }

    // Probe preview to acquire locks in strict global order:
    // users FOR SHARE -> target spaces FOR UPDATE -> space_discussions FOR UPDATE.
    const [probePreview] = await tx
      .select({
        id: spaceDiscussionBindPreviews.id,
        targetScopeKind: spaceDiscussionBindPreviews.targetScopeKind,
        targetScopeId: spaceDiscussionBindPreviews.targetScopeId,
      })
      .from(spaceDiscussionBindPreviews)
      .where(eq(spaceDiscussionBindPreviews.tokenDigest, tokenDigest));

    await assertActiveSpaceActorInTx(tx, actor.id);

    let lockedTargetSpace: SpaceRow | null = null;

    if (probePreview?.targetScopeKind === "space") {
      const [spaceRow] = await tx
        .select()
        .from(spaces)
        .where(eq(spaces.id, probePreview.targetScopeId))
        .for("update");

      lockedTargetSpace = spaceRow ?? null;
    }

    const { discussion } = await authorizeDiscussionAccessInTx(
      tx,
      actor,
      discussionId,
      { forUpdate: true },
    );

    if (discussion.scopeKind !== "unbound") {
      throw new MaisterError("CONFLICT", "Discussion is already bound", {
        details: { reason: "scope_generation_mismatch" },
      });
    }

    if (discussion.scopeGeneration !== input.expectedScopeGeneration) {
      throw new MaisterError(
        "CONFLICT",
        "Discussion scope generation mismatch",
        { details: { reason: "scope_generation_mismatch" } },
      );
    }

    const [activeTurn] = await tx
      .select({ id: spaceDiscussionTurns.id })
      .from(spaceDiscussionTurns)
      .where(
        and(
          eq(spaceDiscussionTurns.discussionId, discussion.id),
          inArray(spaceDiscussionTurns.status, [...ACTIVE_TURN_STATUSES]),
        ),
      )
      .limit(1);

    if (activeTurn) {
      throw new MaisterError(
        "CONFLICT",
        "Cannot confirm binding while a turn is active",
        { details: { reason: "turn_active" } },
      );
    }

    const [preview] = await tx
      .select()
      .from(spaceDiscussionBindPreviews)
      .where(eq(spaceDiscussionBindPreviews.tokenDigest, tokenDigest))
      .for("update");

    if (
      !preview ||
      (tokenId && basis?.epoch !== discussion.contextEpoch) ||
      preview.discussionId !== discussion.id ||
      preview.actorUserId !== actor.id ||
      preview.consumedAt !== null ||
      preview.expiresAt <= now ||
      preview.oldScopeGeneration !== discussion.scopeGeneration
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Bind preview token is invalid, expired, or already consumed",
        { details: { reason: "stale_revision" } },
      );
    }

    const liveTarget = await evaluateBindTargetInTx(
      tx,
      actor,
      preview.targetScopeKind,
      preview.targetScopeId,
      { alreadyLockedSpace: lockedTargetSpace, freezeProjectAudience: true },
    );

    if (
      liveTarget.targetAudienceGeneration !== preview.targetAudienceGeneration
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Target audience changed since bind preview",
        { details: { reason: "audience_changed" } },
      );
    }

    const liveAnalysis = await analyzeBindTranscriptInTx(
      tx,
      discussion.id,
      liveTarget,
    );

    if (
      liveAnalysis.watermarkSeq !== preview.watermarkSeq ||
      liveAnalysis.eligibleMessageIdsDigest !== preview.eligibleMessageIdsDigest
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Discussion transcript changed since bind preview",
        { details: { reason: "stale_revision" } },
      );
    }

    const newScopeGeneration = discussion.scopeGeneration + 1;
    const newContextEpoch = discussion.contextEpoch + 1;

    await tx
      .update(spaceDiscussions)
      .set({
        scopeKind: preview.targetScopeKind,
        spaceId:
          preview.targetScopeKind === "space" ? preview.targetScopeId : null,
        projectId:
          preview.targetScopeKind === "project" ? preview.targetScopeId : null,
        scopeGeneration: newScopeGeneration,
        contextEpoch: newContextEpoch,
        revision: discussion.revision + 1,
        updatedAt: now,
      })
      .where(eq(spaceDiscussions.id, discussion.id));

    if (liveAnalysis.restrictedMessageIds.length > 0) {
      await tx
        .update(spaceDiscussionMessages)
        .set({ restrictedOnBind: true })
        .where(
          and(
            eq(spaceDiscussionMessages.discussionId, discussion.id),
            inArray(
              spaceDiscussionMessages.id,
              liveAnalysis.restrictedMessageIds,
            ),
          ),
        );
    }

    const [receiptRow] = await tx
      .insert(spaceDiscussionBindReceipts)
      .values({
        discussionId: discussion.id,
        previewId: preview.id,
        actorUserId: actor.id,
        oldScopeKind: "unbound",
        oldScopeGeneration: discussion.scopeGeneration,
        newScopeKind: preview.targetScopeKind,
        newScopeId: preview.targetScopeId,
        newScopeGeneration,
        watermarkSeq: liveAnalysis.watermarkSeq,
        restrictedCount: liveAnalysis.restrictedMessageIds.length,
      })
      .returning();

    await tx
      .update(spaceDiscussionBindPreviews)
      .set({ consumedAt: now })
      .where(eq(spaceDiscussionBindPreviews.id, preview.id));

    await emitSpaceDiscussionEventInTx(
      tx,
      {
        id: discussion.id,
        scopeGeneration: newScopeGeneration,
        contextEpoch: newContextEpoch,
        lastEventSeq: discussion.lastEventSeq,
      },
      {
        eventType: "discussion.changed",
        changeKind: "scope_updated",
        entityId: receiptRow.id,
      },
    );

    const receipt: SpaceDiscussionBindReceiptDTO = {
      discussionId: discussion.id,
      newScopeKind: preview.targetScopeKind,
      newScopeId: preview.targetScopeId,
      newScopeGeneration,
      restrictedMessageCount: liveAnalysis.restrictedMessageIds.length,
    };

    await tx.insert(spaceIdempotencyRecords).values({
      principalUserId: actor.id,
      spaceId:
        preview.targetScopeKind === "space" ? preview.targetScopeId : null,
      scopeKind: "discussion",
      resourceId,
      idempotencyKey,
      requestDigest,
      responseStatus: 200,
      responseJson: receipt as unknown as Record<string, unknown>,
      expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
    });

    log.info(
      {
        discussionId: discussion.id,
        actorId: actor.id,
        newScopeKind: preview.targetScopeKind,
        newScopeId: preview.targetScopeId,
        newScopeGeneration,
        restrictedMessageCount: liveAnalysis.restrictedMessageIds.length,
      },
      "space discussion bound",
    );

    return receipt;
  });
}

type SpaceAskSubmission = {
  messageId: string;
  answer: SpaceQuestionAnswerInput;
};

async function lockSpaceAsk(
  tx: SpaceDb,
  actor: SessionUser,
  discussion: DiscussionRow,
  messageId: string,
) {
  const [source] = await tx
    .select()
    .from(spaceDiscussionMessages)
    .where(
      and(
        eq(spaceDiscussionMessages.id, messageId),
        eq(spaceDiscussionMessages.discussionId, discussion.id),
      ),
    )
    .for("update");

  if (!source?.turnId || source.structuredAskRecipientId !== actor.id)
    throw discussionNotFound();
  const visible = await projectMessageForViewerInTx(
    tx,
    actor,
    discussion,
    source,
  );

  if (visible.restricted || !visible.structuredAsk || source.restrictedOnBind)
    throw discussionNotFound();
  const [origin] = await tx
    .select()
    .from(spaceDiscussionTurns)
    .where(
      and(
        eq(spaceDiscussionTurns.id, source.turnId),
        eq(spaceDiscussionTurns.discussionId, discussion.id),
      ),
    )
    .for("share");

  if (
    discussion.status !== "open" ||
    origin?.status !== "completed" ||
    origin.responseMessageId !== source.id ||
    origin.requestedByUserId !== actor.id ||
    discussion.scopeGeneration !== source.scopeGeneration ||
    discussion.contextEpoch !== source.contextEpoch
  )
    throw new MaisterError(
      "CONFLICT",
      "The Space question no longer matches its discussion context",
      { details: { reason: "stale_scope" } },
    );
  const schema = spaceQuestionEnvelope.parse(source.structuredAsk).schema;

  return { source, schema, origin, selectedProjectIds: origin.selectedProjectIds };
}

export async function spaceQuestionUploadOwner(
  db: SpaceDb, actor: SessionUser, discussionId: string, requestId: string, fieldId: string,
): Promise<QuestionUploadOwner> {
  const lockConversation: NonNullable<QuestionUploadOwner["lockConversation"]> = async (tx) => {
    const { discussion, canSend, authorizedProjectIds } =
      await authorizeDiscussionAccessInTx(tx, actor, discussionId, { forUpdate: true });
    if (!canSend) throw discussionNotFound();
    const question = await lockSpaceAsk(tx, actor, discussion, requestId);
    if (question.selectedProjectIds.some((id) => !authorizedProjectIds.includes(id)))
      throw discussionNotFound();
    const [run] = question.origin.runId ? await tx.select().from(schema.runs)
      .where(eq(schema.runs.id, question.origin.runId)).for("no key update") : [];
    if (run?.runKind !== "space_librarian" || !run.executionAssignmentId)
      throw discussionNotFound();
    return {
      run,
      question: { schema: question.schema, response: question.source.structuredAskAnswer?.response ?? null },
      source: {
        assignmentId: run.executionAssignmentId, assignmentEpoch: null, releasedReason: "completed",
        open: !question.source.structuredAskAnswer && run.status === "Done",
      },
    };
  };
  const { run } = await (db as unknown as ExecutionDb).transaction(lockConversation);
  return { runId: run.id, fieldId, requestId, userId: actor.id, lockConversation };
}

export async function spaceQuestionFilesForTurn(
  tx: ExecutionDb, userId: string, discussionId: string, turnId: string, runId: string,
) {
  const [turn] = await tx.select({ turn: spaceDiscussionTurns, message: spaceDiscussionMessages })
    .from(spaceDiscussionTurns)
    .innerJoin(spaceDiscussionMessages, and(
      eq(spaceDiscussionMessages.id, spaceDiscussionTurns.triggerMessageId),
      eq(spaceDiscussionMessages.discussionId, spaceDiscussionTurns.discussionId),
    ))
    .where(and(eq(spaceDiscussionTurns.id, turnId), eq(spaceDiscussionTurns.discussionId, discussionId)));
  if (!turn?.message.askResponseToId) return [];
  const actor = await assertActiveSpaceActorInTx(tx, userId);
  const { discussion, canSend, authorizedProjectIds } = await authorizeDiscussionAccessInTx(
    tx, actor, discussionId, { forUpdate: true },
  );
  if (!canSend || turn.turn.runId !== runId || turn.turn.status !== "running" ||
      turn.turn.stopOutcome || turn.turn.requestedByUserId !== actor.id ||
      turn.message.authorUserId !== actor.id || turn.message.restrictedOnBind ||
      turn.turn.scopeGeneration !== discussion.scopeGeneration ||
      turn.turn.contextEpoch !== discussion.contextEpoch)
    throw discussionNotFound();
  const question = await lockSpaceAsk(tx, actor, discussion, turn.message.askResponseToId);
  if (question.schema.version !== 2) return [];
  if (!question.origin.runId || question.source.structuredAskAnswer?.userId !== actor.id ||
      question.selectedProjectIds.some((id) => !authorizedProjectIds.includes(id) ||
        !turn.turn.selectedProjectIds.includes(id)) ||
      question.selectedProjectIds.length !== turn.turn.selectedProjectIds.length)
    throw discussionNotFound();
  if (turn.turn.attemptSeq > 1) {
    const [previous] = turn.turn.retriedFromTurnId ? await tx.select({ id: spaceDiscussionTurns.id })
      .from(spaceDiscussionTurns).where(and(
        eq(spaceDiscussionTurns.id, turn.turn.retriedFromTurnId),
        eq(spaceDiscussionTurns.discussionId, discussionId),
        eq(spaceDiscussionTurns.triggerMessageId, turn.message.id),
        eq(spaceDiscussionTurns.requestedByUserId, actor.id),
        eq(spaceDiscussionTurns.scopeGeneration, turn.turn.scopeGeneration),
        eq(spaceDiscussionTurns.contextEpoch, turn.turn.contextEpoch),
        lt(spaceDiscussionTurns.attemptSeq, turn.turn.attemptSeq),
        inArray(spaceDiscussionTurns.status, ["cancelled", "failed", "timed_out", "stale_scope"]),
      )).for("share") : [];
    if (!previous) throw discussionNotFound();
  }
  return [{ runId: question.origin.runId, requestId: question.source.id, userId: actor.id }];
}

export async function authorizeSpaceQuestionAttachment(
  tx: ExecutionDb, actor: SessionUser, discussionId: string, messageId: string,
) {
  const { discussion, authorizedProjectIds } =
    await authorizeDiscussionAccessInTx(tx, actor, discussionId, { forUpdate: true });
  const [message] = await tx.select({ source: spaceDiscussionMessages, turn: spaceDiscussionTurns })
    .from(spaceDiscussionMessages)
    .innerJoin(spaceDiscussionTurns, and(
      eq(spaceDiscussionTurns.id, spaceDiscussionMessages.turnId),
      eq(spaceDiscussionTurns.discussionId, spaceDiscussionMessages.discussionId),
    ))
    .where(and(eq(spaceDiscussionMessages.id, messageId),
      eq(spaceDiscussionMessages.discussionId, discussionId)));
  if (!message?.turn.runId ||
      message.source.restrictedOnBind || message.turn.responseMessageId !== message.source.id ||
      message.turn.selectedProjectIds.some((id) => !authorizedProjectIds.includes(id)))
    throw discussionNotFound();
  const view = await projectMessageForViewerInTx(tx, actor, discussion, message.source);
  if (view.restricted || view.structuredAsk?.schema.version !== 2) throw discussionNotFound();
  return { requestId: message.source.id, runId: message.turn.runId,
    userId: actor.id, projectIds: message.turn.selectedProjectIds, schema: view.structuredAsk.schema };
}

async function authorizeSpaceAskAnswer(
  tx: SpaceDb,
  actor: SessionUser,
  discussion: DiscussionRow,
  submission: SpaceAskSubmission,
) {
  const { messageId, answer } = submission;
  const question = await lockSpaceAsk(tx, actor, discussion, messageId);

  if (
    answer.expectedScopeGeneration !== question.source.scopeGeneration ||
    answer.expectedContextEpoch !== question.source.contextEpoch
  )
    throw new MaisterError(
      "CONFLICT",
      "The Space question context has changed",
      { details: { reason: "stale_scope" } },
    );
  const validation = validateStructuredAskResponse(
    question.schema,
    answer.response,
  );

  if (!validation.ok) throw new MaisterError("NEEDS_INPUT", validation.message);
  const response = structuredAskResponseSchema.parse(
    canonicalStructuredAskResponse(question.schema, answer.response),
  );

  return { ...question, response };
}

export function readSpaceQuestionOptions(
  db: SpaceDb,
  actor: SessionUser,
  discussionId: string,
  messageId: string,
  questionId: string,
  query: URLSearchParams,
) {
  return runDiscussionTx(db, async (tx) => {
    const { discussion, canSend, authorizedProjectIds } =
      await authorizeDiscussionAccessInTx(tx, actor, discussionId, {
        forUpdate: true,
      });

    if (!canSend) throw discussionNotFound();
    const question = await lockSpaceAsk(tx, actor, discussion, messageId);

    if (
      question.source.structuredAskAnswer ||
      question.selectedProjectIds.some(
        (id) => !authorizedProjectIds.includes(id),
      )
    )
      throw discussionNotFound();
    const sourceProjectIds = question.selectedProjectIds;

    return readStructuredAskOptionPage(tx, {
      reader: { kind: "session", id: actor.id },
      role: actor.role,
      schema: question.schema,
      query,
      key: "space:" + messageId,
      questionId,
      sourceProjectIds,
      projectId:
        sourceProjectIds.length === 1 ? (sourceProjectIds[0] ?? null) : null,
    });
  });
}

export function answerSpaceDiscussionQuestion(
  db: SpaceDb,
  actor: SessionUser,
  discussionId: string,
  messageId: string,
  answer: SpaceQuestionAnswerInput,
  onTurnQueued?: (turnId: string) => void,
): Promise<SpaceDiscussionTurnResult> {
  return appendSpaceDiscussionMessage(
    db,
    actor,
    discussionId,
    "structured-ask:" + messageId,
    {
      expectedScopeGeneration: answer.expectedScopeGeneration,
      body: JSON.stringify({
        kind: "structured_ask_answer",
        messageId,
        response: answer.response,
        additionalNote: answer.additionalNote,
      }),
      invokeLibrarian: true,
    },
    { onTurnQueued, spaceAsk: { messageId, answer } },
  );
}

export async function appendSpaceDiscussionMessage(
  db: SpaceDb,
  actor: SessionUser,
  discussionId: string,
  idempotencyKey: string,
  input: SpaceDiscussionMessageCreateBody,
  opts: {
    onTurnQueued?: (turnId: string) => void;
    expectedContextEpoch?: number;
    spaceAsk?: SpaceAskSubmission;
    attachments?: readonly ValidatedDialogueImage[];
    attachmentDigest?: string | null;
  } = {},
): Promise<SpaceDiscussionTurnResult> {
  if (!spaceUuidSchema.safeParse(discussionId).success) {
    throw discussionNotFound();
  }

  const normalizedSelectedProjects = input.selectedProjectIds
    ? [...new Set(input.selectedProjectIds)].sort()
    : undefined;
  const normalizedRefProjects = input.refProjectIds
    ? [...new Set(input.refProjectIds)].sort()
    : [];
  const normalizedRefTasks = input.refTaskIds
    ? [...new Set(input.refTaskIds)].sort()
    : [];
  const invokeLibrarian = input.invokeLibrarian ?? true;
  const hasAttachments = (opts.attachments?.length ?? 0) > 0;

  const requestDigest = contentDigest({
    discussionId,
    expectedScopeGeneration: input.expectedScopeGeneration,
    body: input.body,
    clientMessageId: input.clientMessageId ?? null,
    selectedProjectIds: normalizedSelectedProjects ?? null,
    refProjectIds: normalizedRefProjects,
    refTaskIds: normalizedRefTasks,
    invokeLibrarian,
    ...(opts.attachmentDigest ? { attachmentDigest: opts.attachmentDigest } : {}),
  });

  const outcome = await runDiscussionTx(db, async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`space-discussion-msg:${actor.id}:${discussionId}:${idempotencyKey}`}, 0))`,
    );

    const now = new Date();
    const resourceId = `msg:${discussionId}`;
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

        const { discussion, canSend } = await authorizeDiscussionAccessInTx(
          tx,
          actor,
          discussionId,
          { forUpdate: Boolean(opts.spaceAsk) },
        );

        if (opts.spaceAsk) {
          if (!canSend) throw discussionNotFound();
          await authorizeSpaceAskAnswer(tx, actor, discussion, opts.spaceAsk);
        }
        const previous =
          existingIdem.responseJson as unknown as SpaceDiscussionTurnResult;
        const [message] = await tx
          .select()
          .from(spaceDiscussionMessages)
          .where(
            and(
              eq(spaceDiscussionMessages.id, previous.message.id),
              eq(spaceDiscussionMessages.discussionId, discussionId),
            ),
          );

        if (!message) throw discussionNotFound();

        return {
          result: {
            ...previous,
            message: await projectMessageForViewerInTx(
              tx,
              actor,
              discussion,
              message,
            ),
          },
          queuedTurnId: null as string | null,
        };
      }

      await tx
        .delete(spaceIdempotencyRecords)
        .where(eq(spaceIdempotencyRecords.id, existingIdem.id));
    }

    const { discussion, space, canSend, authorizedProjectIds } =
      await authorizeDiscussionAccessInTx(tx, actor, discussionId, {
        forUpdate: true,
      });

    if (
      opts.expectedContextEpoch !== undefined &&
      discussion.contextEpoch !== opts.expectedContextEpoch
    )
      throw new MaisterError("CONFLICT", "Discussion context changed", {
        details: { reason: "scope_generation_mismatch" },
      });
    if (
      opts.expectedContextEpoch !== undefined &&
      (!canSend || discussion.scopeGeneration !== input.expectedScopeGeneration)
    )
      throw discussionNotFound();
    if (input.clientMessageId) {
      const [existingMsg] = await tx
        .select()
        .from(spaceDiscussionMessages)
        .where(
          and(
            eq(spaceDiscussionMessages.discussionId, discussion.id),
            eq(spaceDiscussionMessages.authorUserId, actor.id),
            eq(spaceDiscussionMessages.clientMessageId, input.clientMessageId),
          ),
        );

      if (existingMsg) {
        const [original] = await tx
          .select({ requestDigest: spaceIdempotencyRecords.requestDigest })
          .from(spaceIdempotencyRecords)
          .where(
            and(
              eq(spaceIdempotencyRecords.principalUserId, actor.id),
              eq(spaceIdempotencyRecords.scopeKind, "discussion"),
              eq(spaceIdempotencyRecords.resourceId, resourceId),
              sql`${spaceIdempotencyRecords.responseJson}->'message'->>'id' = ${existingMsg.id}`,
            ),
          )
          .limit(1);

        if (
          original
            ? original.requestDigest !== requestDigest
            : existingMsg.body !== input.body ||
              (existingMsg.attachmentDigest ?? null) !==
                (opts.attachmentDigest ?? null)
        ) {
          log.warn(
            {
              discussionId: discussion.id,
              messageId: existingMsg.id,
              reason: "idempotency_payload_mismatch",
            },
            "space discussion clientMessageId reused with different payload",
          );
          throw new MaisterError(
            "CONFLICT",
            "clientMessageId already used with a different request",
            { details: { reason: "idempotency_payload_mismatch" } },
          );
        }

        const [existingTurn] = await tx
          .select()
          .from(spaceDiscussionTurns)
          .where(
            and(
              eq(spaceDiscussionTurns.discussionId, discussion.id),
              eq(spaceDiscussionTurns.triggerMessageId, existingMsg.id),
            ),
          )
          .orderBy(asc(spaceDiscussionTurns.attemptSeq))
          .limit(1);

        const existingMessageDto = await projectMessageForViewerInTx(
          tx,
          actor,
          discussion,
          existingMsg,
        );

        if (
          opts.expectedContextEpoch !== undefined &&
          existingMessageDto.restricted
        )
          throw discussionNotFound();
        const replayResult: SpaceDiscussionTurnResult = {
          message: existingMessageDto,
          turn: existingTurn ? toTurnDTO(existingTurn) : null,
        };

        await tx.insert(spaceIdempotencyRecords).values({
          principalUserId: actor.id,
          spaceId: discussion.spaceId ?? null,
          scopeKind: "discussion",
          resourceId,
          idempotencyKey,
          requestDigest,
          responseStatus: 202,
          responseJson: replayResult as unknown as Record<string, unknown>,
          expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
        });

        return { result: replayResult, queuedTurnId: null as string | null };
      }
    }

    if (space && (space.status === "retired" || space.retiredAt !== null)) {
      throw new MaisterError("CONFLICT", "Space is retired", {
        details: { reason: "space_retired" },
      });
    }

    if (discussion.scopeGeneration !== input.expectedScopeGeneration) {
      throw new MaisterError(
        "CONFLICT",
        "Discussion scope generation mismatch",
        { details: { reason: "scope_generation_mismatch" } },
      );
    }

    if (discussion.status !== "open") {
      throw new MaisterError("CONFLICT", "Discussion is closed", {
        details: { reason: "stale_scope" },
      });
    }

    if (!canSend) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Insufficient permission to send messages in this discussion",
      );
    }

    const question = opts.spaceAsk
      ? await authorizeSpaceAskAnswer(tx, actor, discussion, opts.spaceAsk)
      : null;

    if (question?.source.structuredAskAnswer)
      throw new MaisterError(
        "CONFLICT",
        "The Space question already has an answer",
      );
    const { effectiveSelectedProjectIds, visibilityRefs: selectedRefs } =
      await validateScopedReferencesInTx(
        tx,
        actor,
        {
          scopeKind: discussion.scopeKind,
          spaceId: discussion.spaceId ?? null,
          projectId: discussion.projectId ?? null,
        },
        authorizedProjectIds,
        {
          selectedProjectIds:
            question?.selectedProjectIds ?? normalizedSelectedProjects,
          refProjectIds: normalizedRefProjects,
          refTaskIds: normalizedRefTasks,
        },
      );

    if (question)
      await authorizeRunStructuredAskSelections(
        tx,
        {
          version: 1,
          answeredVia: "session",
          ownerUserId: actor.id,
        },
        {
          projectId:
            effectiveSelectedProjectIds.length === 1
              ? (effectiveSelectedProjectIds[0] ?? null)
              : null,
          sourceProjectIds: effectiveSelectedProjectIds,
        },
        question.schema,
        question.response,
      );
    const visibilityRefs = question
      ? [
          ...new Map(
            [...question.source.visibilityRefs, ...selectedRefs].map((ref) => [
              JSON.stringify(ref),
              ref,
            ]),
          ).values(),
        ]
      : selectedRefs;

    if (invokeLibrarian) {
      const [activeTurn] = await tx
        .select({ id: spaceDiscussionTurns.id })
        .from(spaceDiscussionTurns)
        .where(
          and(
            eq(spaceDiscussionTurns.discussionId, discussion.id),
            inArray(spaceDiscussionTurns.status, [...ACTIVE_TURN_STATUSES]),
          ),
        )
        .limit(1);

      if (activeTurn) {
        throw new MaisterError(
          "CONFLICT",
          "A Space Librarian turn is already in progress for this discussion",
          { details: { reason: "turn_in_progress" } },
        );
      }

      await checkTurnCapsInTx(tx, actor.id, now);
    }

    const [maxSeqRow] = await tx
      .select({
        maxSeq: sql<string>`COALESCE(MAX(${spaceDiscussionMessages.seq}), 0)::text`,
      })
      .from(spaceDiscussionMessages)
      .where(eq(spaceDiscussionMessages.discussionId, discussion.id));

    const nextSeq = BigInt(maxSeqRow?.maxSeq ?? "0") + 1n;

    const [insertedMsg] = await tx
      .insert(spaceDiscussionMessages)
      .values({
        discussionId: discussion.id,
        seq: nextSeq,
        role: "user",
        authorUserId: actor.id,
        scopeGeneration: discussion.scopeGeneration,
        contextEpoch: discussion.contextEpoch,
        body:
          question && opts.spaceAsk
            ? JSON.stringify({
                kind: "structured_ask_answer",
                messageId: question.source.id,
                response: question.response,
                additionalNote: opts.spaceAsk.answer.additionalNote,
              })
            : input.body,
        visibilityRefs,
        restrictedOnBind: false,
        clientMessageId: input.clientMessageId ?? null,
        askResponseToId: question?.source.id ?? null,
        hasAttachments,
        attachmentDigest: opts.attachmentDigest ?? null,
      })
      .returning();

    const insertedAttachments =
      opts.attachments && opts.attachments.length > 0
        ? await insertDialogueAttachments(tx as unknown as ExecutionDb, {
            owner: {
              ownerKind: "space_message",
              spaceDiscussionId: discussion.id,
              spaceMessageId: insertedMsg.id,
            },
            images: opts.attachments,
            createdByUserId: actor.id,
          })
        : [];
    const attachmentSummaries = toDialogueAttachmentSummaries(
      insertedAttachments,
      (id) => buildSpaceAttachmentUrls(discussion.id, id),
    );
    log.debug(
      {
        discussionId: discussion.id,
        messageId: insertedMsg.id,
        scopeKind: discussion.scopeKind,
        attachmentCount: insertedAttachments.length,
        invokeLibrarian,
      },
      "space discussion message persisted",
    );

    if (question && opts.spaceAsk) {
      const { additionalNote } = opts.spaceAsk.answer;

      if (question.schema.version === 2 && question.origin.runId)
        await claimStructuredAskMedia(tx as unknown as ExecutionDb, {
          id: question.source.id, runId: question.origin.runId, schema: question.schema,
        }, { version: 1, ownerUserId: actor.id, answeredVia: "session" }, question.response);
      await tx
        .update(spaceDiscussionMessages)
        .set({
          structuredAskAnswer: {
            response: question.response,
            additionalNote: additionalNote ?? null,
            userId: actor.id,
          },
        })
        .where(eq(spaceDiscussionMessages.id, question.source.id));
      await emitSpaceDiscussionEventInTx(tx, discussion, {
        eventType: "discussion.changed",
        changeKind: "message_created",
        entityId: question.source.id,
      });
    }

    let latestEventSeq = await emitSpaceDiscussionEventInTx(
      tx,
      {
        id: discussion.id,
        scopeGeneration: discussion.scopeGeneration,
        contextEpoch: discussion.contextEpoch,
        lastEventSeq: discussion.lastEventSeq,
      },
      {
        eventType: "discussion.changed",
        changeKind: "message_created",
        entityId: insertedMsg.id,
      },
    );

    let turnDto: SpaceDiscussionTurnDTO | null = null;
    let queuedTurnId: string | null = null;

    if (invokeLibrarian) {
      let insertedTurn: TurnRow;

      try {
        const [row] = await tx
          .insert(spaceDiscussionTurns)
          .values({
            discussionId: discussion.id,
            triggerMessageId: insertedMsg.id,
            attemptSeq: 1,
            requestedByUserId: actor.id,
            status: "queued",
            scopeGeneration: discussion.scopeGeneration,
            contextEpoch: discussion.contextEpoch,
            selectedProjectIds: effectiveSelectedProjectIds,
          })
          .returning();

        insertedTurn = row;
      } catch (err) {
        if (isUniqueViolation(err, "space_discussion_turns_one_active_uq")) {
          throw new MaisterError(
            "CONFLICT",
            "A Space Librarian turn is already in progress for this discussion",
            { details: { reason: "turn_in_progress" } },
          );
        }

        throw err;
      }

      await emitSpaceDiscussionEventInTx(
        tx,
        {
          id: discussion.id,
          scopeGeneration: discussion.scopeGeneration,
          contextEpoch: discussion.contextEpoch,
          lastEventSeq: latestEventSeq,
        },
        {
          eventType: "discussion.changed",
          changeKind: "turn_started",
          entityId: insertedTurn.id,
        },
      );

      turnDto = toTurnDTO(insertedTurn);
      queuedTurnId = insertedTurn.id;
    }

    const citations: SpaceDiscussionCitation[] = visibilityRefs.map((ref) => ({
      sourceKind: ref.sourceKind,
      projectId: ref.projectId ?? null,
      sourceId: ref.sourceId,
      sourceRevision: ref.sourceRevision ?? null,
      available: true,
    }));

    const messageDto: SpaceDiscussionMessageDTO = {
      id: insertedMsg.id,
      discussionId: insertedMsg.discussionId,
      seq: insertedMsg.seq.toString(),
      role: insertedMsg.role,
      authorUserId: insertedMsg.authorUserId ?? null,
      turnId: insertedMsg.turnId ?? null,
      scopeGeneration: insertedMsg.scopeGeneration,
      contextEpoch: insertedMsg.contextEpoch,
      body: question ? "" : insertedMsg.body,
      ...(question ? { askResponseToId: question.source.id } : {}),
      restricted: false,
      citations,
      ...(attachmentSummaries.length > 0
        ? { attachments: attachmentSummaries }
        : {}),
      injectedMemory: null,
      createdAt: insertedMsg.createdAt.toISOString(),
    };

    const result: SpaceDiscussionTurnResult = {
      message: messageDto,
      turn: turnDto,
    };

    await tx.insert(spaceIdempotencyRecords).values({
      principalUserId: actor.id,
      spaceId: discussion.spaceId ?? null,
      scopeKind: "discussion",
      resourceId,
      idempotencyKey,
      requestDigest,
      responseStatus: 202,
      responseJson: result as unknown as Record<string, unknown>,
      expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
    });

    log.info(
      {
        discussionId: discussion.id,
        messageId: insertedMsg.id,
        seq: insertedMsg.seq.toString(),
        actorId: actor.id,
        turnId: queuedTurnId,
      },
      "space discussion message appended",
    );

    return { result, queuedTurnId };
  });

  if (outcome.queuedTurnId) {
    opts.onTurnQueued?.(outcome.queuedTurnId);
  }

  return outcome.result;
}
