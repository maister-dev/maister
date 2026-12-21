import "server-only";
import type { SessionUser } from "@/lib/authz";
import type { TokenActor } from "@/lib/tokens/verify";
import type { SpaceDb } from "./access";

import { z } from "zod";

import { authorizeDiscussionAccessInTx } from "./conversations";
import {
  assertSpaceDiscussionStreamReadAccess,
  discussionStreamResponse,
  spaceDiscussionStreamFrames,
} from "./discussion-stream";
import { visibleDiscussionEvent } from "./external-visibility";
import { encodeSpaceCursor, decodeSpaceCursor } from "./http";
import { lockSpaceToken } from "./external-authority";

import { isMaisterError } from "@/lib/errors";
import { cursorSignature } from "@/lib/cursor-signature";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  issueCursor,
  readCursor,
  resyncRequired,
  snapshotRetention,
} from "@/lib/tokens/snapshot-cursor";

export async function discussionStream(
  db: SpaceDb,
  user: SessionUser,
  actor: TokenActor,
  discussionId: string,
  request: Request,
) {
  const scope = {
    discussionId,
    tokenId: actor.tokenId,
    userId: user.id,
    stream: true,
  };
  const authority = (event?: {
    changeKind?: string;
    entityId?: string | null;
  }) =>
    db.transaction(
      async (tx) => {
        const { scopes } = await lockSpaceToken(tx, actor, "spaces:discuss");
        const { discussion, viewerRole } =
          await assertSpaceDiscussionStreamReadAccess(tx, user, discussionId);
        const { authorizedProjectIds } = await authorizeDiscussionAccessInTx(
          tx,
          { ...user, role: viewerRole },
          discussionId,
        );

        if (event?.changeKind) {
          const viewer = {
            ...user,
            role: viewerRole,
            knowledgeTokenId: actor.tokenId,
          };

          if (
            !(await visibleDiscussionEvent(
              tx,
              viewer,
              discussionId,
              event.entityId ?? null,
              event.changeKind,
              scopes,
            ))
          )
            return null;
        }

        return contentDigest([
          scopes,
          viewerRole,
          discussion.scopeGeneration,
          discussion.contextEpoch,
          authorizedProjectIds.sort(),
        ]);
      },
      { isolationLevel: "repeatable read" },
    );
  const version = (await authority())!;
  const cursor =
    request.headers.get("last-event-id") ??
    new URL(request.url).searchParams.get("lastEventId");
  const position =
    cursor && cursor !== "0" ? readCursor("discussion", scope, cursor) : null;

  if (
    cursor !== null &&
    cursor !== "0" &&
    (!position || position.version !== version)
  )
    return resyncRequired();
  const initialCursor = position
    ? BigInt(decodeSpaceCursor(position.anchor, actor.tokenId, discussionId).id)
    : cursor === "0"
      ? 0n
      : null;

  return discussionStreamResponse(request, async function* (signal) {
    for await (const raw of spaceDiscussionStreamFrames({
      db,
      viewer: user,
      discussionId,
      initialCursor,
      signal,
    })) {
      const data = raw.split("\n").find((line) => line.startsWith("data: "))!;
      const frame = z
        .object({
          type: z.enum([
            "discussion.changed",
            "discussion.reset",
            "discussion.heartbeat",
          ]),
          id: z.string().optional(),
          changeKind: z.string().optional(),
          entityId: z.string().nullable().optional(),
        })
        .parse(JSON.parse(data.slice(6)));

      try {
        const current = await authority(frame);

        if (current === null) continue;
        if (current !== version) return;
      } catch (error) {
        if (
          isMaisterError(error) &&
          [
            "UNAUTHORIZED",
            "PRECONDITION",
            "ACCOUNT_INACTIVE",
            "PASSWORD_CHANGE_REQUIRED",
          ].includes(error.code)
        )
          return;
        throw error;
      }
      if (frame.type === "discussion.heartbeat") {
        yield ": heartbeat\n\n";
        continue;
      }
      const anchor = z
        .string()
        .regex(/^[0-9]+$/)
        .parse(frame.id);
      const cursor = issueCursor("discussion", scope, {
        version,
        anchor: encodeSpaceCursor(actor.tokenId, discussionId, "event", anchor),
        expiresAt: Date.now() + snapshotRetention,
      });
      const payload = {
        type: frame.type === "discussion.changed" ? "changed" : "reset",
        cursor,
        eventId: cursorSignature(
          "external-discussion-event/v1",
          JSON.stringify([actor.tokenId, discussionId, anchor, frame.type]),
        ).toString("hex"),
      };

      yield `event: ${frame.type}\nid: ${cursor}\ndata: ${JSON.stringify(payload)}\n\n`;
    }
  });
}
