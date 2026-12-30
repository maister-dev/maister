import "server-only";

import type {
  AttentionWebhookEventType,
  WebhookEventType,
} from "@/lib/webhooks/taxonomy";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import pino from "pino";

import { assertSharedOutboxRun } from "@/lib/agent-conversations/shared-run";
import { MaisterError } from "@/lib/errors";
import { webhookEvents } from "@/lib/db/schema";
import { runIdVisibleToViewerSql } from "@/lib/scratch-runs/visibility-sql";
import { projectWebhookDataSql } from "@/lib/webhooks/knowledge-policy";

import { isReferenceEvent } from "./taxonomy";

const log = pino({
  name: "webhooks-outbox",
  level: process.env.LOG_LEVEL ?? "info",
});

// FIXME(any): dual drizzle-orm peer-dep variants — accepts both a plain db and
// a tx handle so the capture rides the caller's transaction (matches the
// state-transitions.ts / gate-store.ts idiom).
type Db = any;

/**
 * ADR-173 D2 reader #1. `projectId` and `runId` are OPTIONAL since the ADR-173 widening: a
 * user-scoped `attention.*` fact has neither. They stay required-looking for
 * every existing caller because `emitWebhookEvent` is typed as a union —
 * omitting them is only legal on the user-scoped overload, so a run-scoped
 * caller cannot silently drop its ids.
 */
interface EmitProjectScopedInput {
  db: Db;
  type: WebhookEventType;
  projectId: string;
  runId: string;
  data: Record<string, unknown>;
  occurredAt?: Date;
}

interface EmitUserScopedInput {
  db: Db;
  type: AttentionWebhookEventType;
  /** The reader the fact belongs to. Fan-out matches on this, not on a project. */
  ownerUserId: string;
  data: Record<string, unknown>;
  occurredAt?: Date;
}

export type EmitWebhookEventInput =
  EmitProjectScopedInput | EmitUserScopedInput;

function isUserScoped(
  input: EmitWebhookEventInput,
): input is EmitUserScopedInput {
  return "ownerUserId" in input;
}

export async function emitWebhookEvent(
  input: EmitWebhookEventInput,
): Promise<string> {
  if (isReferenceEvent(input.type))
    throw new MaisterError(
      "CONFIG",
      "Reference events require native recipient capture",
    );
  const userScoped = isUserScoped(input);

  if (!userScoped) await assertSharedOutboxRun(input.db, input.runId);
  const id = randomUUID();

  await input.db.insert(webhookEvents).values({
    id,
    projectId: userScoped ? null : input.projectId,
    runId: userScoped ? null : input.runId,
    type: input.type,
    // The owner travels in `data` rather than in a column of its own: ADR-173
    // rejected adding `user_id` to the table (it would be D3's bug with an
    // extra column). Fan-out reads it back from here.
    data: userScoped
      ? { ...input.data, ownerUserId: input.ownerUserId }
      : projectWebhookDataSql(
          sql`${input.runId}`,
          sql`${JSON.stringify(input.data)}::jsonb`,
        ),
    payload: null,
    // Private facts stay available to the owner's attention stream, but must
    // never enter external fanout even if the conversation is later shared.
    fanoutAt: userScoped
      ? null
      : sql`CASE WHEN NOT (${runIdVisibleToViewerSql(sql`${input.runId}::text`, null)}) THEN now() END`,
    occurredAt: input.occurredAt ?? new Date(),
  });

  log.debug(
    {
      type: input.type,
      runId: userScoped ? null : input.runId,
      ownerUserId: userScoped ? input.ownerUserId : null,
      eventId: id,
    },
    "[webhooks.outbox] emitted",
  );

  return id;
}
