import "server-only";
import type { SpaceDb } from "./access";
import type { SessionUser } from "@/lib/authz";

import { and, eq, sql } from "drizzle-orm";

import { listSpaceDiscussionMessages } from "./conversations";
import { readableProposalIds } from "./proposals";

import { spaceDiscussionTurns } from "@/lib/db/schema";

export async function protectedInitiativeMessages(
  tx: SpaceDb,
  scopes: readonly string[],
  ids: string[],
) {
  if (scopes.includes("initiatives:read") || !ids.length)
    return new Set<string>();
  const rows = await tx.execute<{
    id: string;
  }>(sql`SELECT source_message_id AS id FROM space_proposal_revisions
   WHERE turn_id IS NULL AND source_message_id=ANY(${sql.param(ids)}::text[])
   UNION SELECT discussion_message_id FROM space_review_decisions WHERE discussion_message_id=ANY(${sql.param(ids)}::text[])`);

  return new Set(rows.rows.map((row) => row.id));
}

export async function visibleDiscussionEvent(
  tx: SpaceDb,
  user: SessionUser,
  discussionId: string,
  entityId: string | null,
  kind: string,
  scopes: readonly string[],
) {
  if (!entityId) return false;
  if (kind === "proposal_updated" || kind === "initiative_confirmed")
    return (
      scopes.includes("initiatives:read") &&
      (await readableProposalIds(tx, user, [entityId])).has(entityId)
    );
  const visible = async (messageId: string) => {
    if (
      (await protectedInitiativeMessages(tx, scopes, [messageId])).has(
        messageId,
      )
    )
      return false;
    const page = await listSpaceDiscussionMessages(tx, user, discussionId, {
      anchorMessageId: messageId,
      limit: 3,
    });

    return page.items.some(
      (item) =>
        item.id === messageId && !item.restricted && item.body.length > 0,
    );
  };

  if (kind === "message_created") return visible(entityId);
  if (kind !== "turn_started" && kind !== "turn_settled") return false;
  const [turn] = await tx
    .select({
      trigger: spaceDiscussionTurns.triggerMessageId,
      reply: spaceDiscussionTurns.responseMessageId,
    })
    .from(spaceDiscussionTurns)
    .where(
      and(
        eq(spaceDiscussionTurns.id, entityId),
        eq(spaceDiscussionTurns.discussionId, discussionId),
      ),
    );

  return Boolean(
    turn &&
    (await visible(turn.trigger)) &&
    (!turn.reply || (await visible(turn.reply))),
  );
}
