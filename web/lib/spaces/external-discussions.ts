import "server-only";
import type { SessionUser } from "@/lib/authz";
import type { TokenActor } from "@/lib/tokens/verify";
import type { SpaceDb } from "./access";
import type { SpaceDiscussionSummary } from "./types";

import { asc, inArray } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { assertActiveSpaceActorInTx, requireSpaceRole } from "./access";
import {
  appendSpaceDiscussionMessage,
  authorizeDiscussionAccessInTx,
  confirmSpaceDiscussionBind,
  createSpaceDiscussion,
  getSpaceDiscussion,
  listSpaceDiscussionMessages,
  listSpaceDiscussions,
  previewSpaceDiscussionBind,
} from "./conversations";
import { itemPage, pageParams, queryInput } from "./external";
import { lockSpaceToken } from "./external-authority";
import { spaceFailure } from "./external-http";
import { spaceWrite } from "./external-operation";
import { discussionStream } from "./external-stream";
import {
  protectedInitiativeMessages,
  visibleDiscussionEvent,
} from "./external-visibility";
import {
  encodeSpaceCursor,
  decodeSpaceCursor,
  parseSpaceJson,
  spaceJson,
} from "./http";
import {
  spaceDiscussionBindConfirmBodySchema,
  spaceDiscussionBindPreviewBodySchema,
  spaceDiscussionMessageCreateBodySchema,
  spaceDiscussionTitleSchema,
  spaceUuidSchema,
} from "./schemas";
import {
  actOnSpaceDiscussionTurn,
  dispatchSpaceDiscussionTurn,
  finishRequestedSpaceTurnStop,
} from "./scoped-turns";

import { getDb } from "@/lib/db/client";
import { projects } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  operationKey,
  qualifiedNativeKey,
} from "@/lib/tokens/external-operation-key";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";
import {
  issueCursor,
  readCursor,
  resyncRequired,
  snapshotRetention,
} from "@/lib/tokens/snapshot-cursor";

const log = pino({ name: "spaces.external-discussions" });
const names = {
  list: "List",
  create: "Create",
  get: "Get",
  history: "History",
  append: "Append",
  context: "Context",
  stop: "Stop",
  bind: "Bind",
  preview: "BindPreview",
  stream: "Stream",
} as const;

type Action = keyof typeof names;
const start = z
  .strictObject({
    title: spaceDiscussionTitleSchema,
    spaceId: spaceUuidSchema.optional(),
    expectedScopeGeneration: z.int().positive().optional(),
  })
  .refine((a) => Boolean(a.spaceId) === Boolean(a.expectedScopeGeneration));
const send = spaceDiscussionMessageCreateBodySchema
  .omit({ invokeLibrarian: true })
  .extend({ clientMessageId: operationKey, contextEpoch: z.int().positive() });

function summary(d: SpaceDiscussionSummary) {
  return {
    discussionId: d.id,
    title: d.title,
    scopeKind: d.scopeKind,
    ...(d.spaceId ? { spaceId: d.spaceId } : {}),
    ...(d.projectId ? { projectId: d.projectId } : {}),
    scopeGeneration: d.scopeGeneration,
    contextEpoch: d.contextEpoch,
    revision: d.scopeGeneration,
    allowedActions: [] as string[],
    proposals: [] as { proposalId: string; head: string }[],
  };
}
async function discussionRead(
  tx: SpaceDb,
  actor: TokenActor,
  user: SessionUser,
  request: Request,
  id: string,
  action: Action,
  scopes: readonly string[],
) {
  const scope = { tokenId: actor.tokenId, id, action };

  if (action === "context") {
    const { authorizedProjectIds, discussion } =
      await authorizeDiscussionAccessInTx(tx, user, id);
    const rows = await tx
      .select({ id: projects.id, label: projects.name })
      .from(projects)
      .where(inArray(projects.id, authorizedProjectIds))
      .orderBy(asc(projects.id));

    return itemPage(
      request,
      actor,
      rows.map((row) => ({
        ...row,
        projectId: row.id,
        revision: discussion.scopeGeneration,
      })),
    );
  }
  if (action === "get") {
    const {
      discussion: d,
      activeTurn,
      canSend,
      canBind,
      currentProposalId,
      currentProposalRevision,
    } = await getSpaceDiscussion(tx, user, id);
    const item = summary(d);

    if (
      scopes.includes("initiatives:read") &&
      currentProposalId &&
      currentProposalRevision
    )
      item.proposals.push({
        proposalId: currentProposalId,
        head: String(currentProposalRevision),
      });
    const visible =
      activeTurn &&
      (await visibleDiscussionEvent(
        tx,
        user,
        id,
        activeTurn.turnId,
        "turn_started",
        scopes,
      ));

    if (canSend && !activeTurn) item.allowedActions.push("append");
    if (canSend && visible) item.allowedActions.push("stop");
    if (canBind && !activeTurn) item.allowedActions.push("bind");

    return spaceJson({
      ...item,
      ...(activeTurn && visible
        ? { turnId: activeTurn.turnId, attemptId: activeTurn.turnId }
        : {}),
    });
  }
  const { limit, cursor } = z
    .strictObject(pageParams)
    .parse(queryInput(request));
  const filter = { ...scope, limit };
  const position = cursor ? readCursor("discussion", filter, cursor) : null;
  const continuation = (version: string, anchor?: string | null) =>
    anchor
      ? {
          nextCursor: issueCursor("discussion", filter, {
            anchor:
              action === "history"
                ? encodeSpaceCursor(actor.tokenId, id, "history", anchor)
                : anchor,
            version,
            expiresAt: position?.expiresAt ?? Date.now() + snapshotRetention,
          }),
        }
      : {};

  if (action === "list") {
    if (cursor && !position) return resyncRequired();
    const page = await listSpaceDiscussions(tx, user, {
      limit,
      cursor: position?.anchor,
    });

    return spaceJson({
      items: page.items.map(summary),
      ...continuation(contentDigest(filter), page.nextCursor),
    });
  }
  const { discussion: d, authorizedProjectIds } =
    await authorizeDiscussionAccessInTx(tx, user, id);

  if (cursor && !position) return resyncRequired();
  const version = contentDigest([
    d.scopeGeneration,
    d.contextEpoch,
    authorizedProjectIds.sort(),
    scopes,
  ]);

  if (position && position.version !== version) return resyncRequired();
  let beforeSeq = position
    ? decodeSpaceCursor(position.anchor, actor.tokenId, id).id
    : undefined;
  const visible = [];

  do {
    const page = await listSpaceDiscussionMessages(tx, user, id, {
      limit: 100,
      beforeSeq,
    });

    const protectedIds = await protectedInitiativeMessages(
      tx,
      scopes,
      page.items.map((item) => item.id),
    );

    for (const msg of [...page.items].reverse()) {
      if (protectedIds.has(msg.id)) continue;
      if (msg.restricted || !msg.body) continue;
      visible.push(msg);
      if (visible.length > limit) break;
    }
    beforeSeq = page.hasMoreBefore ? page.items[0]?.seq : undefined;
  } while (beforeSeq && visible.length <= limit);
  const rows = visible.slice(0, limit);

  return spaceJson({
    items: rows.map((m) => ({
      messageId: m.id,
      text: m.body,
      createdAt: m.createdAt,
      role: m.role,
      ...(m.turnId ? { turnId: m.turnId } : {}),
    })),
    ...continuation(version, visible.length > limit ? rows.at(-1)?.seq : null),
  });
}

export function discussionResponse(
  request: Request,
  params: { discussionId?: string },
  action: Action,
) {
  const endpoint =
    action === "stream"
      ? "externalDiscussionStream"
      : "externalSpaceDiscussion" + names[action];
  const write =
    action === "create" ||
    action === "append" ||
    action === "stop" ||
    action === "bind";
  const db = getDb();
  const id = params.discussionId ?? "";

  return handleOwnedExt(
    request,
    {
      publicCredentials: ["P"],
      method: request.method,
      scopeLabel: "spaces:discuss",
      endpoint,
      ...(write ? { successAuditInWork: true } : {}),
    },
    async ({ actor }) => {
      const input =
        request.method === "POST" ? await parseSpaceJson(request) : undefined;
      let queued: string | undefined, stopping: string | undefined;

      if (action === "stream") {
        const viewer = await db.transaction(async (tx) =>
          assertActiveSpaceActorInTx(
            tx,
            (await lockSpaceToken(tx, actor, "spaces:discuss")).userId,
          ),
        );

        return discussionStream(db, viewer, actor, id, request);
      }
      const response = await db.transaction(
        async (tx) => {
          const { userId, scopes } = await lockSpaceToken(
            tx,
            actor,
            "spaces:discuss",
          );
          const user = {
            ...(await assertActiveSpaceActorInTx(tx, userId)),
            knowledgeTokenId: actor.tokenId,
          };

          if (action === "preview") {
            const target = spaceDiscussionBindPreviewBodySchema.parse(input);
            const preview = await previewSpaceDiscussionBind(
              tx,
              user,
              id,
              target,
              actor.tokenId,
            );
            const affectedProjects =
              target.targetScopeKind === "project"
                ? [target.targetScopeId]
                : [];

            return spaceJson({
              previewToken: preview.previewToken,
              expiresAt: preview.expiresAt,
              affectedProjects,
              expectedScopeGeneration: preview.oldScopeGeneration,
              restrictedMessageCount: preview.restrictedMessageCount,
              newlyAdmittedUserCount: preview.newlyAdmittedUserCount,
            });
          }
          if (!write)
            return discussionRead(tx, actor, user, request, id, action, scopes);
          if (action === "create") {
            const body = start.parse(input);

            return spaceWrite(
              tx,
              actor,
              request,
              "externalSpaceDiscussionCreate",
              body,
              async (claim) => {
                if (body.spaceId) {
                  const { space } = await requireSpaceRole(
                    tx,
                    body.spaceId,
                    userId,
                    "contributor",
                    { forUpdate: true },
                  );

                  if (space.scopeGeneration !== body.expectedScopeGeneration)
                    throw new MaisterError(
                      "CONFLICT",
                      "Space generation changed",
                    );
                }
                const { discussion } = await createSpaceDiscussion(
                  tx,
                  user,
                  claim.nativeKey,
                  {
                    title: body.title,
                    spaceId: body.spaceId,
                    scopeKind: body.spaceId ? "space" : "unbound",
                  },
                );

                return {
                  nativeKind: "space_discussion",
                  nativeId: discussion.id,
                  status: "stored",
                  revision: summary(discussion).revision,
                  httpStatus: 201,
                  spaceProof: { discussionId: discussion.id, projects: [] },
                };
              },
            );
          }
          const spaceProof = { discussionId: id, projects: [] };

          if (action === "bind") {
            const body = spaceDiscussionBindConfirmBodySchema.parse(input);

            return spaceWrite(
              tx,
              actor,
              request,
              "externalSpaceDiscussionBind",
              body,
              async (claim) => {
                const bound = await confirmSpaceDiscussionBind(
                  tx,
                  user,
                  id,
                  claim.nativeKey,
                  body,
                  actor.tokenId,
                );

                return {
                  nativeKind: "space_discussion",
                  nativeId: id,
                  status: "stored",
                  revision: bound.newScopeGeneration,
                  httpStatus: 200,
                  spaceProof,
                };
              },
            );
          }
          if (action === "stop") {
            const body = z
              .strictObject({ expectedAttemptId: spaceUuidSchema })
              .parse(input);

            return spaceWrite(
              tx,
              actor,
              request,
              "externalSpaceDiscussionStop",
              body,
              async (claim) => {
                await authorizeDiscussionAccessInTx(tx, user, id, {
                  forUpdate: true,
                  requireWrite: true,
                });
                if (
                  !(await visibleDiscussionEvent(
                    tx,
                    user,
                    id,
                    body.expectedAttemptId,
                    "turn_started",
                    scopes,
                  ))
                )
                  throw new MaisterError(
                    "PRECONDITION",
                    "Discussion attempt unavailable",
                  );
                const turn = await actOnSpaceDiscussionTurn(
                  tx,
                  user,
                  id,
                  body.expectedAttemptId,
                  claim.nativeKey,
                  { ...body, action: "cancel" },
                  {
                    afterCommitStop: (turnId) => {
                      stopping = turnId;
                    },
                  },
                );

                return {
                  nativeKind: "space_turn_stop",
                  nativeId: turn.turnId,
                  status: "stored",
                  revision: turn.attemptSeq,
                  httpStatus: 202,
                  spaceProof,
                };
              },
            );
          }
          const { contextEpoch, clientMessageId, ...body } = send.parse(input);

          return spaceWrite(
            tx,
            actor,
            request,
            "externalSpaceDiscussionAppend",
            { contextEpoch, clientMessageId, ...body },
            async (claim) => {
              const messageKey = qualifiedNativeKey(actor.tokenId, {
                kind: "discussion_message",
                version: 1,
                destination: id,
                key: clientMessageId,
              });
              const added = await appendSpaceDiscussionMessage(
                tx,
                user,
                id,
                claim.nativeKey,
                { ...body, clientMessageId: messageKey, invokeLibrarian: true },
                {
                  expectedContextEpoch: contextEpoch,
                  onTurnQueued: (turnId) => {
                    queued = turnId;
                  },
                },
              );

              return {
                nativeKind: "space_message",
                nativeId: added.message.id,
                status: "stored",
                revision: added.message.scopeGeneration,
                httpStatus: 202,
                spaceProof: { ...spaceProof, messageId: added.message.id },
              };
            },
          );
        },
        write || action === "preview"
          ? {}
          : { isolationLevel: "repeatable read" },
      );

      if (queued)
        void dispatchSpaceDiscussionTurn(db, queued).catch((error: unknown) =>
          log.error(
            { turnId: queued, err: error },
            "space turn dispatch failed",
          ),
        );
      if (stopping)
        void finishRequestedSpaceTurnStop(db, stopping, new Date()).catch(
          (error: unknown) =>
            log.error(
              { turnId: stopping, err: error },
              "space stop pending reconciliation",
            ),
        );

      return response;
    },
    (error) => spaceFailure(error, endpoint),
  );
}
