import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { SpaceDb } from "./access";
import type { SpaceDiscussionWake } from "./discussion-wake";
import type {
  SpaceDiscussionChangedFrame,
  SpaceDiscussionHeartbeatFrame,
  SpaceDiscussionResetFrame,
  SpaceDiscussionResetReason,
} from "./types";

import { setTimeout as delay } from "node:timers/promises";

import { and, asc, eq, gt, lte, sql } from "drizzle-orm";
import pino from "pino";
import { NextResponse } from "next/server";

import { isProjectVisibleToActorInTx, spaceNotFound } from "./access";
import { subscribeSpaceDiscussionWake } from "./discussion-wake";
import { readableProposalIds } from "./proposals";
import { SPACE_SEQ_REGEX, spaceUuidSchema } from "./schemas";
import { SPACE_LIBRARIAN_EVENT_RETENTION_DAYS } from "./types";

import { streamAbortSignal } from "@/lib/api/stream-abort-signal";
import * as schema from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";

const log = pino({
  name: "spaces.discussion-stream",
  level: process.env.LOG_LEVEL ?? "info",
});

const { spaceDiscussionEvents, spaceDiscussions, spaceMembers, spaces, users } =
  schema;

export const SPACE_DISCUSSION_STREAM_TIMINGS = {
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
  viewerRole: SessionUser["role"];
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

  return {
    discussion: {
      ...discussion,
      lastEventSeq: BigInt(discussion.lastEventSeq),
    },
    viewerRole: liveViewer.role,
  };
}

/** Evaluate only the touched relationship against this thread and its retained sources. */
async function grantAffectsDiscussion(
  db: SpaceDb,
  viewerId: string,
  access: SpaceDiscussionStreamAccess,
  hint: Exclude<SpaceDiscussionWake, { kind: "discussion" }>,
): Promise<boolean> {
  if (hint.userId !== null && hint.userId !== viewerId) return false;
  if (hint.kind === "viewer") return true;
  if (hint.kind === "space_grant")
    return hint.spaceId === access.discussion.spaceId;
  if (hint.projectId === access.discussion.projectId) return true;

  const { projectId } = hint;
  const { discussion } = access;
  const relevant = await db.execute<{ relevant: boolean }>(sql`
    SELECT (
      (${hint.userId !== null || access.viewerRole === "admin"} OR EXISTS (
        SELECT 1 FROM project_members
        WHERE project_id = ${projectId} AND user_id = ${viewerId}
      )) AND (
        EXISTS (
          SELECT 1 FROM space_projects
          WHERE space_id = ${discussion.spaceId} AND project_id = ${projectId}
        ) OR EXISTS (
          SELECT 1 FROM space_discussion_messages AS msg
          WHERE msg.discussion_id = ${discussion.id}
            AND msg.visibility_refs @> ${JSON.stringify([{ projectId }])}::jsonb
        )
      )
    ) AS relevant
  `);

  return relevant.rows[0]?.relevant === true;
}

function wakeKey(hint: SpaceDiscussionWake): string {
  switch (hint.kind) {
    case "discussion":
      return hint.discussionId;
    case "viewer":
      return hint.userId;
    case "space_grant":
      return `${hint.spaceId}:${hint.userId}`;
    case "project_grant":
      return `${hint.projectId}:${hint.userId}`;
  }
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
 * - Verifies current discussion access for every replay batch and relevant grant
 *   hint. Heartbeats need no database queries.
 */
export async function* spaceDiscussionStreamFrames(input: {
  db: SpaceDb;
  viewer: Pick<SessionUser, "id" | "role">;
  discussionId: string;
  initialCursor: bigint | null;
  signal: AbortSignal;
  timings?: Partial<SpaceDiscussionStreamTimings>;
  now?: () => Date;
}): AsyncGenerator<string> {
  if (input.signal.aborted) return;

  const timings: SpaceDiscussionStreamTimings = {
    ...SPACE_DISCUSSION_STREAM_TIMINGS,
    ...input.timings,
  };
  const nowFn = input.now ?? (() => new Date());
  const disconnected = new AbortController();
  const signal = AbortSignal.any([input.signal, disconnected.signal]);
  const wakes = new Map<string, SpaceDiscussionWake>();
  let wakeWaiter: AbortController | undefined;
  const unsubscribe = await subscribeSpaceDiscussionWake(
    (hint) => {
      if (
        hint.kind === "discussion" &&
        hint.discussionId !== input.discussionId
      )
        return;
      if (
        "userId" in hint &&
        hint.userId !== null &&
        hint.userId !== input.viewer.id
      )
        return;

      wakes.set(`${hint.kind}:${wakeKey(hint)}`, hint);
      wakeWaiter?.abort();
    },
    () => disconnected.abort(),
  );

  try {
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
    let access = initialAccess;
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

    let firstIteration = true;

    log.debug(
      {
        discussionId: input.discussionId,
        viewerId: input.viewer.id,
        initialCursor: input.initialCursor?.toString() ?? null,
        startCursor: cursor.toString(),
      },
      "space discussion stream open",
    );

    while (!signal.aborted) {
      const hints = [...wakes.values()];

      wakes.clear();
      let accessChanged = false;

      for (const hint of hints) {
        if (
          hint.kind !== "discussion" &&
          (await grantAffectsDiscussion(
            input.db,
            input.viewer.id,
            access,
            hint,
          ))
        ) {
          accessChanged = true;
          break;
        }
      }

      if (
        firstIteration ||
        accessChanged ||
        hints.some((hint) => hint.kind === "discussion") ||
        cursor < access.discussion.lastEventSeq
      ) {
        try {
          access = await assertSpaceDiscussionStreamReadAccess(
            input.db,
            input.viewer,
            input.discussionId,
          );
        } catch (err) {
          if (!isMaisterError(err) || err.code !== "PRECONDITION") throw err;
          log.info(
            { discussionId: input.discussionId, viewerId: input.viewer.id },
            "space discussion stream closed: viewer access revoked",
          );

          return;
        }
      }

      firstIteration = false;
      const { discussion } = access;
      const tickNow = nowFn();

      if (discussion.scopeGeneration !== lastScopeGeneration) {
        lastScopeGeneration = discussion.scopeGeneration;
        lastContextEpoch = discussion.contextEpoch;
        cursor = discussion.lastEventSeq;
        if (signal.aborted) return;
        yield formatIdFrame(
          makeResetFrame(discussion, "scope_resync", tickNow),
        );
        lastFrameAt = tickNow.getTime();
      } else if (discussion.contextEpoch !== lastContextEpoch) {
        lastContextEpoch = discussion.contextEpoch;
        cursor = discussion.lastEventSeq;
        if (signal.aborted) return;
        yield formatIdFrame(
          makeResetFrame(discussion, "context_reset", tickNow),
        );
        lastFrameAt = tickNow.getTime();
      } else if (accessChanged) {
        if (signal.aborted) return;
        cursor = discussion.lastEventSeq;
        yield formatIdFrame(
          makeResetFrame(discussion, "access_changed", tickNow),
        );
        lastFrameAt = tickNow.getTime();
      }

      const events =
        cursor < discussion.lastEventSeq
          ? await input.db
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
                  lte(spaceDiscussionEvents.seq, discussion.lastEventSeq),
                ),
              )
              .orderBy(asc(spaceDiscussionEvents.seq))
              .limit(200)
          : [];

      for (const ev of events) {
        if (signal.aborted) return;
        if (wakes.size) break;

        const evSeq = BigInt(ev.seq);

        if (
          ev.scopeGeneration !== discussion.scopeGeneration ||
          ev.contextEpoch !== discussion.contextEpoch
        ) {
          cursor = evSeq;
          continue;
        }

        if (
          ev.changeKind === "initiative_confirmed" ||
          ev.changeKind === "proposal_updated"
        ) {
          const allowed = ev.entityId
            ? await readableProposalIds(
                input.db,
                {
                  id: input.viewer.id,
                  role: access.viewerRole,
                },
                [ev.entityId],
              )
            : new Set<string>();

          if (!ev.entityId || !allowed.has(ev.entityId)) {
            cursor = evSeq;
            continue;
          }
          if (signal.aborted) return;
          if (wakes.size) break;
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

      if (wakes.size) continue;
      const afterEventsMs = nowFn().getTime();

      if (afterEventsMs - lastFrameAt >= timings.quietCloseMs) {
        return;
      }

      if (afterEventsMs - lastHeartbeatAt >= timings.heartbeatMs) {
        if (signal.aborted) return;
        const heartbeat: SpaceDiscussionHeartbeatFrame = {
          type: "discussion.heartbeat",
          occurredAt: nowFn().toISOString(),
        };

        yield formatHeartbeatFrame(heartbeat);
        lastHeartbeatAt = nowFn().getTime();
      }

      if (events.length === 200 || wakes.size) continue;
      wakeWaiter = new AbortController();
      const waitSignal = AbortSignal.any([signal, wakeWaiter.signal]);
      const waitMs = Math.min(
        timings.heartbeatMs - (afterEventsMs - lastHeartbeatAt),
        timings.quietCloseMs - (afterEventsMs - lastFrameAt),
      );

      try {
        await delay(waitMs, undefined, { signal: waitSignal });
      } catch (err) {
        if (!waitSignal.aborted) throw err;
      } finally {
        wakeWaiter = undefined;
      }
    }
  } finally {
    await unsubscribe();
    log.debug(
      { discussionId: input.discussionId, viewerId: input.viewer.id },
      "space discussion stream closed",
    );
  }
}

/** Pull one frame at a time so a slow reader cannot queue stale grants. */
export function discussionStreamResponse(
  request: Request,
  frames: (signal: AbortSignal) => AsyncGenerator<string>,
) {
  const cancellation = new AbortController();
  const signal = streamAbortSignal(request.signal, cancellation.signal);
  const encoder = new TextEncoder();
  const iterator = frames(signal);
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const step = await iterator.next();

        if (signal.aborted || step.done) {
          controller.close();

          return;
        }
        controller.enqueue(encoder.encode(step.value));
      },
      async cancel(reason: unknown) {
        cancellation.abort(reason);
        await iterator.return(undefined);
      },
    },
    { highWaterMark: 0 },
  );

  return new NextResponse(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "private, no-cache, no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      Vary: "Cookie, Authorization",
    },
  });
}
