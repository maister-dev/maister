import "server-only";

import type { ConversationActor } from "./access";
import type { ThreadOwner } from "./citations";
import type { ProjectAgentConversationSummary } from "./projection";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { lockConversationReader } from "./access";
import { ownedThreads, readAuthorizedThread, threadReader } from "./citations";
import { conversationRefusal } from "./http-errors";
import {
  attachmentReader,
  attachmentState,
  mayMatchThread,
  matchesThread,
  projectConversation,
  threadSummary,
} from "./projection";
import { expectedVersion } from "./requests";
import { retrySourceContention } from "./retry-contention";

import { utcTimestamp } from "@/lib/agents/activity-queries";

import {
  WORK_BATCH_LIMIT,
  WORK_BATCH_SIZE,
} from "@/lib/agents/work-history-query";
import {
  projectAgentConversations as threads,
  projectAgentConversationTurns as turns,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  InvalidKeysetCursorError,
  parseCursorPayload,
  signCursorPayload,
} from "@/lib/keyset-cursor";

const log = pino({ name: "private-thread" });
// A single candidate can carry 64 full turns, including answer and source payloads.
const HISTORY_BATCH_SIZE = 16;
const THREAD_SCAN_LIMIT = WORK_BATCH_SIZE * WORK_BATCH_LIMIT;
const cursor = z.string().min(1).max(2048).optional();
export const conversationPage = z.strictObject({
  limit: z
    .string()
    .regex(/^(?:[1-9][0-9]?|100)$/u)
    .transform(Number)
    .default(25),
  cursor,
});
export const conversationSearch = z.strictObject({
  query: z
    .string()
    .min(1)
    .refine((s) => [...s].length <= 256 && !s.includes("\0"))
    .optional(),
  limit: z.number().int().min(1).max(100).default(25),
  cursor,
  archive: z.enum(["open", "archived", "all"]).default("open"),
});
export const conversationUpdate = z.strictObject({
  action: z.enum(["archive", "reopen"]),
  expectedVersion,
});

const positionSchema = z.strictObject({
  highWater: z.iso.datetime({ precision: 6 }),
  at: z.iso.datetime({ precision: 6 }),
  id: z.string().min(1).max(128),
});
type Position = z.infer<typeof positionSchema>;
const namespace = (scope: object) =>
  "maister.private-conversation.v1:" + contentDigest(scope);

function position(scope: string, raw?: string): Position | undefined {
  if (!raw) return undefined;
  try {
    const parsed = positionSchema.safeParse(parseCursorPayload(scope, raw));
    if (
      !parsed.success ||
      parsed.data.at > parsed.data.highWater ||
      Date.parse(parsed.data.highWater) + 900_000 <= Date.now()
    )
      throw conversationRefusal("invalid_cursor");
    return parsed.data;
  } catch (error) {
    if (error instanceof InvalidKeysetCursorError)
      throw conversationRefusal("invalid_cursor");
    throw error;
  }
}

const instant = utcTimestamp(sql`clock_timestamp()`);
async function watermark(tx: ExecutionDbTransaction): Promise<string> {
  return (await tx.execute<{ at: string }>(sql`SELECT ${instant} AS at`))
    .rows[0].at;
}

export async function getConversation(
  db: Db,
  owner: ThreadOwner,
  readFilter: () => z.infer<typeof conversationPage>,
) {
  return retrySourceContention(() =>
    db.transaction(async (tx) => {
      const authorized = await readAuthorizedThread(tx, owner);
      const filter = readFilter();
      const { history } = authorized;
      const scope = namespace({ ...owner, kind: "turns", limit: filter.limit });
      const before = position(scope, filter.cursor);
      const end = before
        ? history.findIndex((turn) => turn.runId === before.id)
        : history.length;
      if (end <= 0) throw conversationRefusal("invalid_cursor");
      const start = Math.max(0, end - filter.limit);
      const items = history.slice(start, end);
      const highWater = before?.highWater ?? (await watermark(tx));
      const nextCursor =
        start === 0
          ? null
          : signCursorPayload(scope, {
              highWater,
              at: highWater,
              id: items[0].runId,
            });
      return projectConversation(tx, owner, authorized, { items, nextCursor });
    }),
  );
}

export type ProjectAgentConversationPage = {
  items: ProjectAgentConversationSummary[];
  nextCursor: string | null;
  limitation: "scan_budget" | null;
};

export async function searchConversations(
  db: Db,
  actor: ConversationActor,
  filter: z.infer<typeof conversationSearch>,
): Promise<ProjectAgentConversationPage> {
  return retrySourceContention(() =>
    db.transaction(async (tx) => {
      const authorize = await threadReader(tx, actor);
      const disclose = async (result: ProjectAgentConversationPage) => {
        await lockConversationReader(tx, actor);
        return result;
      };
      const stateFor = await attachmentReader(
        tx,
        actor.projectId,
        actor.agentId,
      );
      const { cursor: raw, ...filters } = filter;
      const scope = namespace({ ...actor, kind: "threads", filters });
      let before = position(scope, raw);
      const highWater = before?.highWater ?? (await watermark(tx));
      const archived =
        filter.archive === "all"
          ? sql`TRUE`
          : filter.archive === "archived"
            ? sql`archived_at IS NOT NULL`
            : sql`archived_at IS NULL`;
      const items: ProjectAgentConversationSummary[] = [];
      let last: Position | undefined;
      let scanned = 0;
      while (scanned < THREAD_SCAN_LIMIT) {
        const batchSize = Math.min(
          scanned === 0 ? filter.limit + 1 : HISTORY_BATCH_SIZE,
          HISTORY_BATCH_SIZE,
          THREAD_SCAN_LIMIT - scanned,
        );
        const boundary = before
          ? sql`(updated_at,id)<(${before.at}::timestamptz,${before.id})`
          : undefined;
        const rows = await tx
          .select({
            thread: threads,
            at: utcTimestamp(sql`${threads.updatedAt}`),
          })
          .from(threads)
          .where(
            and(
              ownedThreads(actor),
              archived,
              sql`${threads.updatedAt}<=${highWater}::timestamptz`,
              boundary,
            ),
          )
          .orderBy(
            sql`${threads.updatedAt} DESC NULLS LAST`,
            sql`${threads.id} DESC NULLS LAST`,
          )
          .limit(batchSize + 1)
          .for("share");
        const page = rows.slice(0, batchSize);
        scanned += page.length;
        const histories = Map.groupBy(
          await tx
            .select()
            .from(turns)
            .where(
              inArray(
                turns.conversationId,
                page.map(({ thread }) => thread.id),
              ),
            )
            .orderBy(asc(turns.ordinal)),
          (turn) => turn.conversationId,
        );
        for (const { thread, at } of page) {
          before = { highWater, id: thread.id, at };
          const history = histories.get(thread.id) ?? [];
          if (!mayMatchThread(history, filter.query)) continue;
          try {
            const authorized = await authorize(thread, history);
            if (!matchesThread(authorized, filter.query)) continue;
            if (items.length === filter.limit && last)
              return disclose({
                items,
                nextCursor: signCursorPayload(scope, last),
                limitation: null,
              });
            items.push(threadSummary(authorized, stateFor(thread.agentLinkId)));
            last = before;
          } catch (error) {
            if (!(
              isMaisterError(error) &&
              error.details?.reason === "conversation_resource_not_found"
            ))
              throw error;
          }
        }
        if (rows.length <= batchSize)
          return disclose({ items, nextCursor: null, limitation: null });
      }
      return disclose({ items, nextCursor: null, limitation: "scan_budget" });
    }),
  );
}

export async function updateConversation(
  db: Db,
  owner: ThreadOwner,
  input: z.infer<typeof conversationUpdate>,
) {
  return retrySourceContention(() =>
    db.transaction(async (tx) => {
      await tx
        .select({ id: threads.id })
        .from(threads)
        .where(
          and(
            eq(threads.id, owner.conversationId),
            eq(threads.ownerUserId, owner.userId),
            eq(threads.projectId, owner.projectId),
            eq(threads.sourceAgentId, owner.agentId),
          ),
        )
        .for("update");
      const authorized = await readAuthorizedThread(tx, owner);
      const { thread, history } = authorized;
      if ((await attachmentState(tx, thread)) !== "attached")
        throw conversationRefusal("attachment_changed");
      if (String(thread.version) !== input.expectedVersion)
        throw conversationRefusal("version_conflict");
      if (history.some((turn) => !turn.releasedAt))
        throw conversationRefusal("active_turn_exists");
      const archive = input.action === "archive";
      if (archive === Boolean(thread.archivedAt))
        throw conversationRefusal(
          archive ? "conversation_archived" : "conversation_not_archived",
        );
      const [updated] = await tx
        .update(threads)
        .set({
          archivedAt: archive ? sql`clock_timestamp()` : null,
          updatedAt: sql`clock_timestamp()`,
          version: thread.version + 1n,
        })
        .where(eq(threads.id, thread.id))
        .returning();
      log.info(
        { action: input.action, version: String(updated.version) },
        "Changed private thread state",
      );
      return threadSummary(
        { ...authorized, thread: updated },
        await attachmentState(tx, updated),
      );
    }),
  );
}
