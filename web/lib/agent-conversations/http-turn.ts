import "server-only";

import type { NextResponse } from "next/server";
import type { ConversationActor } from "./access";
import type { ThreadOwner } from "./citations";
import type { ProjectAgentParams } from "./http-input";
import type { ConversationSendRequest } from "./requests";

import pino from "pino";
import { z } from "zod";

import { privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { promoteNextPending } from "@/lib/scheduler";

import { requireConversationReader } from "./access";
import { readAuthorizedThread } from "./citations";
import { conversationRefusal } from "./http-errors";
import {
  requireConversationPrincipal,
  readConversationQuery,
} from "./http-input";
import { sendConversation } from "./intake";
import { retrySourceContention } from "./retry-contention";

const log = pino({
  name: "conversation-route",
  level: process.env.LOG_LEVEL ?? "info",
});
const noQuery = z.strictObject({});

export type ThreadPath = ProjectAgentParams & { conversationId: string };

export async function conversationActor(
  request: Request,
  path: ProjectAgentParams,
): Promise<ConversationActor> {
  const actor = await requireConversationPrincipal(request, path);

  await requireConversationReader(getDb(), actor);
  readConversationQuery(request, noQuery);

  return actor;
}

export async function conversationOwner(
  request: Request,
  path: ThreadPath,
): Promise<ThreadOwner> {
  const actor = await requireConversationPrincipal(request, path);

  if (
    !path.conversationId ||
    path.conversationId.length > 128 ||
    path.conversationId.includes("\0")
  )
    throw conversationRefusal("conversation_resource_not_found");

  return { ...actor, conversationId: path.conversationId };
}

/** Verify the addressed parent before parsing bodies, even for malformed writes. */
export async function writableThread(
  request: Request,
  path: ThreadPath,
  turnId?: string,
): Promise<ThreadOwner> {
  const owner = await conversationOwner(request, path);
  const { history } = await retrySourceContention(() =>
    getDb().transaction((tx) => readAuthorizedThread(tx, owner)),
  );

  if (turnId !== undefined && !history.some((turn) => turn.runId === turnId))
    throw conversationRefusal("conversation_resource_not_found");
  readConversationQuery(request, noQuery);

  return owner;
}

export function readConversationKey(request: Request): string {
  const key = request.headers.get("Idempotency-Key");

  if (key === null) throw conversationRefusal("missing_idempotency_key");
  if (!/^[A-Za-z0-9_.:-]{8,128}$/u.test(key))
    throw conversationRefusal("invalid_idempotency_key");

  return key;
}

export async function acceptedTurn(
  request: Request,
  actor: ConversationActor,
  input: ConversationSendRequest,
): Promise<NextResponse> {
  const key = readConversationKey(request);
  const db = getDb();
  const { replayed, receipt } = await sendConversation(db, actor, key, input);

  if (receipt.runStatus === "Pending") {
    // Committed demand survives a failed wake and is picked up by the normal scheduler.
    void promoteNextPending({ pool: "agent", db }).catch(() =>
      log.warn(
        { reason: "promotion_unavailable", pool: "agent" },
        "Private turn queued for scheduler recovery",
      ),
    );
  }

  return privateJson(receipt, replayed ? 200 : 202);
}
