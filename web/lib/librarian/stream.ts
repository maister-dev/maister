import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ConfirmationOwner } from "./confirmation-availability";
import type { LibrarianSettings } from "./settings";
import type { LibrarianWake } from "./stream-wake";

import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { and, asc, eq, gt, isNotNull, lte, sql } from "drizzle-orm";
import pino from "pino";

import { readEligibleConfirmations } from "./confirmation-availability";
import { readLibrarianSettings } from "./settings";
import { subscribeLibrarianWake } from "./stream-wake";
import { librarianActivityIndicator, loadLatestTurn } from "./view";

import { isPasswordChangeEnforced } from "@/lib/authz";
import {
  librarianCards,
  librarianConversations,
  librarianMessages,
  users,
} from "@/lib/db/schema";

const log = pino({
  name: "librarian.stream",
  level: process.env.LOG_LEVEL ?? "info",
});

export const LIBRARIAN_STREAM_TIMINGS = {
  heartbeatMs: 15_000,
  quietCloseMs: 5 * 60_000,
  governedRecheckMs: 15_000,
  pendingRecheckMs: 60_000,
};

export type LibrarianStreamTimings = typeof LIBRARIAN_STREAM_TIMINGS;
type Frame = Record<string, unknown> & { type: string };

function sse(frame: Frame, id: string | null): string {
  return `${id !== null ? `id: ${id}\n` : ""}data: ${JSON.stringify(frame)}\n\n`;
}

async function readOwner(db: Db, ownerId: string) {
  const [row] = await db
    .select({
      accountStatus: users.accountStatus,
      mustChangePassword: users.mustChangePassword,
      hasLocalPassword: isNotNull(users.passwordHash).mapWith(Boolean),
      conversation: {
        id: librarianConversations.id,
        userId: librarianConversations.userId,
        lastSeq: librarianConversations.lastSeq,
        readThroughSeq: librarianConversations.readThroughSeq,
        resetState: librarianConversations.resetState,
        currentSegmentId: librarianConversations.currentSegmentId,
        contextEpoch: librarianConversations.contextEpoch,
        generation: librarianConversations.historyGeneration,
      },
    })
    .from(users)
    .leftJoin(
      librarianConversations,
      eq(librarianConversations.userId, users.id),
    )
    .where(eq(users.id, ownerId));

  return row?.accountStatus === "active" && !isPasswordChangeEnforced(row)
    ? row
    : null;
}

type Confirmations = {
  eligible: ReadonlySet<string>;
  governedEligible: ReadonlySet<string>;
  expiresAt: number | null;
  recheckAt: number | null;
};

const noConfirmations: Confirmations = {
  eligible: new Set(),
  governedEligible: new Set(),
  expiresAt: null,
  recheckAt: null,
};

async function readConfirmations(
  db: Db,
  conversation: ConfirmationOwner,
  timings: LibrarianStreamTimings,
): Promise<Confirmations> {
  // Expiry changes without a write. Use the DB clock to calculate the delay.
  const [expiry] = await db
    .select({
      ms: sql<number>`ceil(1000 * extract(epoch from (${librarianCards.expiresAt} - statement_timestamp())))::float8`,
    })
    .from(librarianCards)
    .where(
      and(
        eq(librarianCards.conversationId, conversation.id),
        sql`${librarianCards.status} = 'pending'`,
        gt(librarianCards.expiresAt, sql`now()`),
      ),
    )
    .orderBy(asc(librarianCards.expiresAt))
    .limit(1);

  if (!expiry) return noConfirmations;
  const expiresAt = Date.now() + Math.max(0, expiry.ms);
  const { eligibleIds, evaluatedGovernedPendingIds } =
    await readEligibleConfirmations(db, conversation);

  return {
    eligible: new Set(eligibleIds),
    governedEligible: new Set(
      eligibleIds.filter((id) => evaluatedGovernedPendingIds.has(id)),
    ),
    expiresAt,
    // A target write can overlap card creation and miss its new owner in the
    // trigger snapshot. Recheck until expiry, even if the card is currently stale.
    recheckAt:
      Date.now() +
      (evaluatedGovernedPendingIds.size
        ? timings.governedRecheckMs
        : timings.pendingRecheckMs),
  };
}

async function readSnapshot(
  db: Db,
  ownerId: string,
  previous: Confirmations | null,
  timings: LibrarianStreamTimings,
) {
  return db.transaction(
    async (tx) => {
      const owner = await readOwner(tx, ownerId);

      if (!owner) return null;
      const conversation = owner.conversation;

      if (!conversation)
        return {
          conversation,
          confirmations: noConfirmations,
          turn: null,
          indicator: null,
        };
      const confirmations =
        previous ?? (await readConfirmations(tx, conversation, timings));
      const turn = await loadLatestTurn(tx, conversation.id);
      const indicator = confirmations.eligible.size
        ? "action_required"
        : await librarianActivityIndicator(tx, conversation);

      return { conversation, confirmations, turn, indicator };
    },
    { isolationLevel: "repeatable read" },
  );
}

/** Bound both memory and the replay horizon when a producer is still appending. */
async function* replayMessages(
  db: Db,
  conversationId: string,
  after: bigint,
  through: bigint,
) {
  let cursor = after;
  const batchSize = 200;

  while (cursor < through) {
    const rows = await db
      .select({ id: librarianMessages.id, seq: librarianMessages.seq })
      .from(librarianMessages)
      .where(
        and(
          eq(librarianMessages.conversationId, conversationId),
          gt(librarianMessages.seq, cursor),
          lte(librarianMessages.seq, through),
        ),
      )
      .orderBy(asc(librarianMessages.seq))
      .limit(batchSize);

    for (const row of rows) yield row;
    if (rows.length < batchSize) return;
    cursor = rows[rows.length - 1].seq;
  }
}

type StateKeys = {
  turnKey: string | null;
  indicator: string | null;
  reset: string | null;
};

function stateChanges(
  snapshot: Awaited<ReturnType<typeof readSnapshot>> | undefined,
  previous: StateKeys,
): { frames: string[]; keys: StateKeys } {
  const frames: string[] = [];

  if (!snapshot?.conversation) return { frames, keys: previous };
  const conversation = snapshot.conversation;
  const seq = conversation.lastSeq.toString();
  const turn = snapshot.turn;

  const turnKey = turn ? `${turn.id}:${turn.status}` : null;

  if (turn && turnKey !== previous.turnKey)
    frames.push(
      sse(
        {
          type: "librarian.turn",
          id: seq,
          seq,
          turnId: turn.id,
          status: turn.status,
          ...(turn.status === "failed" && turn.failureReason
            ? { reason: turn.failureReason }
            : {}),
        },
        seq,
      ),
    );
  const indicator = snapshot.indicator;

  if (indicator !== previous.indicator)
    frames.push(
      sse({ type: "librarian.indicator", id: seq, seq, state: indicator }, seq),
    );
  const reset = `${conversation.resetState}:${conversation.currentSegmentId}:${conversation.generation}`;

  if (
    reset !== previous.reset &&
    (previous.reset !== null || conversation.resetState !== "none")
  )
    frames.push(
      sse(
        {
          type: "librarian.reset",
          id: seq,
          seq,
          resetState: conversation.resetState === "none" ? "none" : "resetting",
          ...(conversation.resetState === "none" &&
          conversation.currentSegmentId
            ? { segmentId: conversation.currentSegmentId }
            : {}),
        },
        seq,
      ),
    );

  return { frames, keys: { turnKey, indicator, reset } };
}

/** Subscribe before reading durable owner state. A broken LISTEN closes the stream;
 * EventSource reconnects through the session gate and replays from its delivered id. */
export async function* librarianStreamFrames(input: {
  db: Db;
  ownerId: string;
  cursor: bigint | null;
  signal: AbortSignal;
  timings?: Partial<LibrarianStreamTimings>;
  subscribe?: typeof subscribeLibrarianWake;
}): AsyncGenerator<string> {
  if (input.signal.aborted) return;
  const timings = { ...LIBRARIAN_STREAM_TIMINGS, ...input.timings };
  const disconnected = new AbortController();
  const signal = AbortSignal.any([input.signal, disconnected.signal]);
  let waiter: AbortController | undefined;
  let pending = new Set<LibrarianWake>(["conversation", "settings"]);
  const release = await (input.subscribe ?? subscribeLibrarianWake)(
    input.ownerId,
    (hint) => {
      pending.add(hint);
      waiter?.abort();
    },
    () => disconnected.abort(),
  );

  // A backpressured reader can stop pulling while the generator is suspended at yield.
  let releasing: Promise<void> | undefined;
  const close = (): Promise<void> => (releasing ??= release());
  const onAbort = (): void => {
    void close().catch((err: unknown) =>
      log.error({ err }, "Librarian subscription release failed"),
    );
  };

  signal.addEventListener("abort", onAbort, { once: true });

  let first = true;
  let cursor = input.cursor;
  let previous: StateKeys = { turnKey: null, indicator: null, reset: null };
  let lastSettings: LibrarianSettings | null = null;
  let confirmations = noConfirmations;
  let lastFrameAt = Date.now();
  let lastHeartbeatAt = lastFrameAt;

  try {
    while (!signal.aborted) {
      const now = Date.now();
      const expired =
        confirmations.expiresAt !== null && confirmations.expiresAt <= now;
      const recheckDue =
        confirmations.recheckAt !== null && confirmations.recheckAt <= now;

      if (first || pending.size || expired || recheckDue) {
        const changes = pending;

        pending = new Set();
        const refreshWork =
          first ||
          expired ||
          recheckDue ||
          changes.has("access") ||
          changes.has("work");
        const snapshot =
          refreshWork || changes.has("conversation")
            ? await readSnapshot(
                input.db,
                input.ownerId,
                refreshWork ? null : confirmations,
                timings,
              )
            : undefined;

        if (snapshot === null || signal.aborted) return;
        const settings: LibrarianSettings | null =
          first || changes.has("settings")
            ? await readLibrarianSettings(input.db)
            : lastSettings;
        const conversation = snapshot?.conversation;
        const { frames, keys } = stateChanges(snapshot, previous);
        let interrupted = false;

        if (snapshot && !conversation) cursor = 0n;
        if (conversation) {
          const through = conversation.lastSeq;

          if (cursor === null || cursor > through || cursor < 0n)
            cursor = through;
          for await (const message of replayMessages(
            input.db,
            conversation.id,
            cursor,
            through,
          )) {
            if (signal.aborted) return;
            if (pending.has("access")) {
              interrupted = true;
              break;
            }
            cursor = message.seq;
            const seq = cursor.toString();

            lastFrameAt = Date.now();
            yield sse(
              {
                type: "librarian.message",
                id: seq,
                seq,
                messageId: message.id,
              },
              seq,
            );
          }
        }
        if (settings && !isDeepStrictEqual(settings, lastSettings))
          frames.push(sse({ type: "librarian.settings" }, null));
        // A governed card can lose authority through an external source with no DB write.
        const eligibilityChanged =
          recheckDue &&
          snapshot &&
          !isDeepStrictEqual(
            confirmations.eligible,
            snapshot.confirmations.eligible,
          );
        const governedAccessChanged =
          eligibilityChanged &&
          snapshot &&
          !isDeepStrictEqual(
            confirmations.governedEligible,
            snapshot.confirmations.governedEligible,
          );
        const reason = first
          ? "sync"
          : changes.has("access") || governedAccessChanged
            ? "access"
            : changes.has("work") || expired || eligibilityChanged
              ? "work"
              : null;

        if (reason) frames.push(sse({ type: "librarian.work", reason }, null));
        for (const frame of frames) {
          if (signal.aborted) return;
          if (pending.has("access")) {
            interrupted = true;
            break;
          }
          lastFrameAt = Date.now();
          yield frame;
        }
        if (interrupted) {
          // A grant changed during reads or delivery. Re-authorize the interrupted work.
          for (const hint of changes) pending.add(hint);
          continue;
        }
        if (conversation) cursor = conversation.lastSeq;
        first = false;
        previous = keys;
        lastSettings = settings;
        if (snapshot) confirmations = snapshot.confirmations;
      }

      const time = Date.now();

      if (signal.aborted || time >= lastFrameAt + timings.quietCloseMs) return;
      if (time >= lastHeartbeatAt + timings.heartbeatMs) {
        lastHeartbeatAt = time;
        yield sse({ type: "librarian.heartbeat" }, null);
      }
      if (pending.size) continue;
      const next = Math.min(
        lastFrameAt + timings.quietCloseMs,
        lastHeartbeatAt + timings.heartbeatMs,
        confirmations.expiresAt ?? Infinity,
        confirmations.recheckAt ?? Infinity,
      );

      waiter = new AbortController();
      const waitSignal = AbortSignal.any([signal, waiter.signal]);

      try {
        await delay(Math.max(0, next - Date.now()), undefined, {
          signal: waitSignal,
        });
      } catch (err) {
        if (!waitSignal.aborted) throw err;
      } finally {
        waiter = undefined;
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    await close();
    log.debug(
      { ownerId: input.ownerId, lastEventId: cursor?.toString() ?? null },
      "librarian stream closed",
    );
  }
}
