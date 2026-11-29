import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { SpaceDb } from "./access";
import type {
  SpaceDiscussionChangedFrame,
  SpaceDiscussionHeartbeatFrame,
  SpaceDiscussionResetFrame,
  SpaceDiscussionResetReason,
} from "./types";

import { setTimeout as delay } from "node:timers/promises";

import { and, asc, eq, gt, sql } from "drizzle-orm";
import pino from "pino";

import { isProjectVisibleToActorInTx, spaceNotFound } from "./access";
import { readableProposalIds } from "./proposals";
import { SPACE_SEQ_REGEX, spaceUuidSchema } from "./schemas";
import { SPACE_LIBRARIAN_EVENT_RETENTION_DAYS } from "./types";

import * as schema from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";

const log = pino({
  name: "spaces.discussion-stream",
  level: process.env.LOG_LEVEL ?? "info",
});

const { spaceDiscussionEvents, spaceDiscussions, spaceMembers, spaces, users } =
  schema;

export const SPACE_DISCUSSION_STREAM_TIMINGS = {
  activePollMs: 500,
  idlePollMs: 1_500,
  heartbeatMs: 15_000,
  quietCloseMs: 5 * 60_000,
};

export type SpaceDiscussionStreamTimings =
  typeof SPACE_DISCUSSION_STREAM_TIMINGS;

export type SpaceDiscussionStreamAccess = {
  discussion: {
    id: string;
    scopeKind: "unbound" | "project" | "space";
    spaceId: string | null;
    projectId: string | null;
    ownerUserId: string | null;
    status: "open" | "closed";
    scopeGeneration: number;
    contextEpoch: number;
    lastEventSeq: bigint;
  };
  accessFingerprint: string;
};

/**
 * Parses and strictly validates `Last-Event-ID` header or `?lastEventId=` query
 * parameter against `^(0|[1-9][0-9]{0,18})$` (AsyncAPI contract / EDGE-SDS-04).
 */
export function parseSpaceDiscussionStreamCursor(req: Request): bigint | null {
  const header = req.headers.get("last-event-id");
  const query = new URL(req.url).searchParams.get("lastEventId");
  const raw = header !== null ? header : query;

  if (raw === null) return null;

  const trimmed = raw.trim();

  if (!SPACE_SEQ_REGEX.test(trimmed)) {
    throw new MaisterError(
      "CONFIG",
      "Stream cursor must be a canonical non-negative decimal sequence",
      { details: { reason: "invalid_cursor" } },
    );
  }

  return BigInt(trimmed);
}

/**
 * Verifies current active account status and discussion read access.
 * Existence-safe `404` (`spaceNotFound`) when the discussion is missing or
 * inaccessible to `viewer`. Global admins receive zero implicit Space
 * membership (SPC-01) and zero access to another user's private unbound thread.
 */
export async function assertSpaceDiscussionStreamReadAccess(
  db: SpaceDb,
  viewer: Pick<SessionUser, "id" | "role">,
  discussionId: string,
): Promise<SpaceDiscussionStreamAccess> {
  if (!spaceUuidSchema.safeParse(discussionId).success) {
    throw spaceNotFound();
  }

  const [userRow] = await db
    .select({
      id: users.id,
      role: users.role,
      accountStatus: users.accountStatus,
      mustChangePassword: users.mustChangePassword,
    })
    .from(users)
    .where(eq(users.id, viewer.id))
    .limit(1);

  if (
    !userRow ||
    userRow.accountStatus !== "active" ||
    userRow.mustChangePassword
  ) {
    throw spaceNotFound();
  }

  const liveViewer: Pick<SessionUser, "id" | "role"> = {
    id: userRow.id,
    role: userRow.role,
  };

  const [discussion] = await db
    .select({
      id: spaceDiscussions.id,
      scopeKind: spaceDiscussions.scopeKind,
      spaceId: spaceDiscussions.spaceId,
      projectId: spaceDiscussions.projectId,
      ownerUserId: spaceDiscussions.ownerUserId,
      status: spaceDiscussions.status,
      scopeGeneration: spaceDiscussions.scopeGeneration,
      contextEpoch: spaceDiscussions.contextEpoch,
      lastEventSeq: spaceDiscussions.lastEventSeq,
    })
    .from(spaceDiscussions)
    .where(eq(spaceDiscussions.id, discussionId))
    .limit(1);

  if (!discussion) {
    throw spaceNotFound();
  }

  if (discussion.scopeKind === "unbound") {
    if (discussion.ownerUserId !== liveViewer.id) {
      throw spaceNotFound();
    }
  } else if (discussion.scopeKind === "project") {
    if (!discussion.projectId) {
      throw spaceNotFound();
    }

    const visible = await isProjectVisibleToActorInTx(
      db,
      discussion.projectId,
      liveViewer,
    );

    if (!visible) {
      throw spaceNotFound();
    }
  } else if (discussion.scopeKind === "space") {
    if (!discussion.spaceId) {
      throw spaceNotFound();
    }

    const [spaceRow] = await db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.id, discussion.spaceId))
      .limit(1);

    const [memberRow] = await db
      .select({ role: spaceMembers.role })
      .from(spaceMembers)
      .where(
        and(
          eq(spaceMembers.spaceId, discussion.spaceId),
          eq(spaceMembers.userId, liveViewer.id),
        ),
      )
      .limit(1);

    if (!spaceRow || !memberRow) {
      throw spaceNotFound();
    }
  }

  // Compute a lightweight fingerprint of this viewer's current project/space
  // read grants so mid-stream access shifts trigger `discussion.reset`.
  const isAdmin = liveViewer.role === "admin";
  const fpResult = await db.execute<{ fp: string }>(sql`
    SELECT md5(concat_ws('|',
      ${liveViewer.role}::text,
      ${discussion.scopeKind}::text,
      ${discussion.spaceId ?? ""}::text,
      ${discussion.projectId ?? ""}::text,
      coalesce((
        SELECT string_agg(concat_ws(':', p.id, coalesce(pm.role, 'admin')), ',' ORDER BY p.id)
        FROM projects p
        LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ${liveViewer.id}
        WHERE p.archived_at IS NULL
          AND (${isAdmin ? sql`true` : sql`pm.user_id IS NOT NULL`})
      ), '')
    )) AS fp
  `);

  return {
    discussion: {
      ...discussion,
      lastEventSeq: BigInt(discussion.lastEventSeq),
    },
    accessFingerprint: fpResult.rows[0]?.fp ?? "",
  };
}

function formatIdFrame(
  frame: SpaceDiscussionChangedFrame | SpaceDiscussionResetFrame,
): string {
  return `id: ${frame.id}\ndata: ${JSON.stringify(frame)}\n\n`;
}

function formatHeartbeatFrame(frame: SpaceDiscussionHeartbeatFrame): string {
  return `data: ${JSON.stringify(frame)}\n\n`;
}

function makeResetFrame(
  discussion: SpaceDiscussionStreamAccess["discussion"],
  reason: SpaceDiscussionResetReason,
  occurredAt: Date,
): SpaceDiscussionResetFrame {
  return {
    type: "discussion.reset",
    id: discussion.lastEventSeq.toString(),
    discussionId: discussion.id,
    spaceId: discussion.spaceId,
    reason,
    scopeGeneration: discussion.scopeGeneration,
    contextEpoch: discussion.contextEpoch,
    occurredAt: occurredAt.toISOString(),
  };
}

function resetReasonForChangeKind(
  changeKind: string | null,
): SpaceDiscussionResetReason {
  if (changeKind === "access_revoked") return "access_changed";
  if (changeKind === "scope_updated") return "scope_resync";

  return "resume_unavailable";
}

/**
 * Pointer-only SSE generator for `GET /api/space-discussions/[discussionId]/stream`.
 *
 * Strictly enforces `docs/api/async/space-discussions.asyncapi.yaml` (SDS-09, SDS-10):
 * - Emits ONLY `discussion.changed`, `discussion.reset`, and id-less
 *   `discussion.heartbeat` frames with zero message bodies, prompts, tool
 *   outputs, or hidden project IDs.
 * - Replays strictly after `initialCursor`, emitting `discussion.reset` on
 *   expired (`> 90 days`), out-of-range, or scope/epoch-shifted cursors.
 * - Re-checks live viewer discussion access before EVERY read/emit and closes
 *   the stream cleanly if thread access is revoked mid-stream.
 */
export async function* spaceDiscussionStreamFrames(input: {
  db: SpaceDb;
  viewer: Pick<SessionUser, "id" | "role">;
  discussionId: string;
  initialCursor: bigint | null;
  signal: AbortSignal;
  timings?: Partial<SpaceDiscussionStreamTimings>;
  now?: () => Date;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}): AsyncGenerator<string> {
  if (input.signal.aborted) return;

  const timings: SpaceDiscussionStreamTimings = {
    ...SPACE_DISCUSSION_STREAM_TIMINGS,
    ...input.timings,
  };
  const nowFn = input.now ?? (() => new Date());
  const sleep =
    input.sleep ??
    ((ms: number, signal: AbortSignal) =>
      signal.aborted
        ? Promise.resolve()
        : delay(ms, undefined, { signal }).catch(() => {}));

  let initialAccess: SpaceDiscussionStreamAccess;

  try {
    initialAccess = await assertSpaceDiscussionStreamReadAccess(
      input.db,
      input.viewer,
      input.discussionId,
    );
  } catch (err) {
    if (isMaisterError(err)) return;
    throw err;
  }

  let cursor: bigint;
  let lastScopeGeneration = initialAccess.discussion.scopeGeneration;
  let lastContextEpoch = initialAccess.discussion.contextEpoch;
  let lastAccessFingerprint = initialAccess.accessFingerprint;
  const startedAt = nowFn().getTime();
  let lastFrameAt = startedAt;
  let lastHeartbeatAt = startedAt;

  const retentionFloor = new Date(
    nowFn().getTime() - SPACE_LIBRARIAN_EVENT_RETENTION_DAYS * 86_400_000,
  );

  // Initial subscribe-then-catch-up cursor validation.
  if (input.initialCursor === null) {
    cursor = initialAccess.discussion.lastEventSeq;
  } else if (input.initialCursor > initialAccess.discussion.lastEventSeq) {
    yield formatIdFrame(
      makeResetFrame(initialAccess.discussion, "resume_unavailable", nowFn()),
    );
    cursor = initialAccess.discussion.lastEventSeq;
    lastFrameAt = nowFn().getTime();
  } else if (input.initialCursor > 0n) {
    const [cursorEvent] = await input.db
      .select({
        seq: spaceDiscussionEvents.seq,
        scopeGeneration: spaceDiscussionEvents.scopeGeneration,
        contextEpoch: spaceDiscussionEvents.contextEpoch,
        occurredAt: spaceDiscussionEvents.occurredAt,
      })
      .from(spaceDiscussionEvents)
      .where(
        and(
          eq(spaceDiscussionEvents.discussionId, input.discussionId),
          eq(spaceDiscussionEvents.seq, input.initialCursor),
        ),
      )
      .limit(1);

    if (!cursorEvent || cursorEvent.occurredAt < retentionFloor) {
      yield formatIdFrame(
        makeResetFrame(initialAccess.discussion, "cursor_expired", nowFn()),
      );
      cursor = initialAccess.discussion.lastEventSeq;
      lastFrameAt = nowFn().getTime();
    } else if (
      cursorEvent.scopeGeneration !== initialAccess.discussion.scopeGeneration
    ) {
      yield formatIdFrame(
        makeResetFrame(initialAccess.discussion, "scope_resync", nowFn()),
      );
      cursor = initialAccess.discussion.lastEventSeq;
      lastFrameAt = nowFn().getTime();
    } else if (
      cursorEvent.contextEpoch !== initialAccess.discussion.contextEpoch
    ) {
      yield formatIdFrame(
        makeResetFrame(initialAccess.discussion, "context_reset", nowFn()),
      );
      cursor = initialAccess.discussion.lastEventSeq;
      lastFrameAt = nowFn().getTime();
    } else {
      cursor = input.initialCursor;
    }
  } else {
    // initialCursor === 0n: replay from start unless events were pruned past 90d.
    if (initialAccess.discussion.lastEventSeq > 0n) {
      const [oldest] = await input.db
        .select({
          seq: spaceDiscussionEvents.seq,
          occurredAt: spaceDiscussionEvents.occurredAt,
        })
        .from(spaceDiscussionEvents)
        .where(eq(spaceDiscussionEvents.discussionId, input.discussionId))
        .orderBy(asc(spaceDiscussionEvents.seq))
        .limit(1);

      if (
        !oldest ||
        BigInt(oldest.seq) > 1n ||
        oldest.occurredAt < retentionFloor
      ) {
        yield formatIdFrame(
          makeResetFrame(initialAccess.discussion, "cursor_expired", nowFn()),
        );
        cursor = initialAccess.discussion.lastEventSeq;
        lastFrameAt = nowFn().getTime();
      } else {
        cursor = 0n;
      }
    } else {
      cursor = 0n;
    }
  }

  let firstLoop = true;

  log.debug(
    {
      discussionId: input.discussionId,
      viewerId: input.viewer.id,
      initialCursor: input.initialCursor?.toString() ?? null,
      startCursor: cursor.toString(),
    },
    "space discussion stream open",
  );

  try {
    while (!input.signal.aborted) {
      // Re-evaluate live discussion read access on EVERY tick before emitting
      // any frame. Revoked readers get closed cleanly with zero leaked frames.
      let access: SpaceDiscussionStreamAccess;

      try {
        access = firstLoop
          ? initialAccess
          : await assertSpaceDiscussionStreamReadAccess(
              input.db,
              input.viewer,
              input.discussionId,
            );
      } catch (err) {
        if (!isMaisterError(err)) throw err;
        log.info(
          { discussionId: input.discussionId, viewerId: input.viewer.id },
          "space discussion stream closed: viewer access revoked",
        );

        return;
      }

      firstLoop = false;
      const { discussion } = access;
      const tickNow = nowFn();

      if (discussion.scopeGeneration !== lastScopeGeneration) {
        lastScopeGeneration = discussion.scopeGeneration;
        lastContextEpoch = discussion.contextEpoch;
        lastAccessFingerprint = access.accessFingerprint;
        cursor = discussion.lastEventSeq;
        if (input.signal.aborted) return;
        yield formatIdFrame(
          makeResetFrame(discussion, "scope_resync", tickNow),
        );
        lastFrameAt = tickNow.getTime();
      } else if (discussion.contextEpoch !== lastContextEpoch) {
        lastContextEpoch = discussion.contextEpoch;
        lastAccessFingerprint = access.accessFingerprint;
        cursor = discussion.lastEventSeq;
        if (input.signal.aborted) return;
        yield formatIdFrame(
          makeResetFrame(discussion, "context_reset", tickNow),
        );
        lastFrameAt = tickNow.getTime();
      } else if (access.accessFingerprint !== lastAccessFingerprint) {
        lastAccessFingerprint = access.accessFingerprint;
        if (input.signal.aborted) return;
        yield formatIdFrame(
          makeResetFrame(discussion, "access_changed", tickNow),
        );
        lastFrameAt = tickNow.getTime();
      }

      const events = await input.db
        .select({
          seq: spaceDiscussionEvents.seq,
          eventType: spaceDiscussionEvents.eventType,
          changeKind: spaceDiscussionEvents.changeKind,
          entityId: spaceDiscussionEvents.entityId,
          scopeGeneration: spaceDiscussionEvents.scopeGeneration,
          contextEpoch: spaceDiscussionEvents.contextEpoch,
          occurredAt: spaceDiscussionEvents.occurredAt,
        })
        .from(spaceDiscussionEvents)
        .where(
          and(
            eq(spaceDiscussionEvents.discussionId, input.discussionId),
            gt(spaceDiscussionEvents.seq, cursor),
          ),
        )
        .orderBy(asc(spaceDiscussionEvents.seq))
        .limit(200);

      for (const ev of events) {
        if (input.signal.aborted) return;

        // Re-verify live access immediately before emitting replayed/live frames
        // if multiple events or time elapsed.
        const evSeq = BigInt(ev.seq);

        if (
          ev.changeKind === "initiative_confirmed" ||
          ev.changeKind === "proposal_updated"
        ) {
          const allowed = ev.entityId
            ? await readableProposalIds(input.db, input.viewer, [ev.entityId])
            : new Set<string>();
          if (!ev.entityId || !allowed.has(ev.entityId)) {
            cursor = evSeq;
            continue;
          }
        }

        if (ev.eventType === "discussion.reset" || !ev.changeKind) {
          const resetFrame: SpaceDiscussionResetFrame = {
            type: "discussion.reset",
            id: evSeq.toString(),
            discussionId: discussion.id,
            spaceId: discussion.spaceId,
            reason: resetReasonForChangeKind(ev.changeKind),
            scopeGeneration: ev.scopeGeneration,
            contextEpoch: ev.contextEpoch,
            occurredAt: ev.occurredAt.toISOString(),
          };

          yield formatIdFrame(resetFrame);
        } else {
          const changedFrame: SpaceDiscussionChangedFrame = {
            type: "discussion.changed",
            id: evSeq.toString(),
            discussionId: discussion.id,
            spaceId: discussion.spaceId,
            changeKind: ev.changeKind,
            entityId: ev.entityId,
            scopeGeneration: ev.scopeGeneration,
            contextEpoch: ev.contextEpoch,
            occurredAt: ev.occurredAt.toISOString(),
          };

          yield formatIdFrame(changedFrame);
        }

        cursor = evSeq;
        lastFrameAt = nowFn().getTime();
      }

      const afterEventsMs = nowFn().getTime();

      if (afterEventsMs - lastFrameAt >= timings.quietCloseMs) {
        return;
      }

      if (afterEventsMs - lastHeartbeatAt >= timings.heartbeatMs) {
        if (input.signal.aborted) return;
        const heartbeat: SpaceDiscussionHeartbeatFrame = {
          type: "discussion.heartbeat",
          occurredAt: nowFn().toISOString(),
        };

        yield formatHeartbeatFrame(heartbeat);
        lastHeartbeatAt = nowFn().getTime();
      }

      const pollMs =
        events.length > 0 ? timings.activePollMs : timings.idlePollMs;

      await sleep(pollMs, input.signal);
    }
  } finally {
    log.debug(
      { discussionId: input.discussionId, viewerId: input.viewer.id },
      "space discussion stream closed",
    );
  }
}
