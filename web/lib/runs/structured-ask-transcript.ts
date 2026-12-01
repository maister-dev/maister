import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";
import type { Db } from "@/lib/execution-host/db";
import type { StructuredAsk } from "@/lib/structured-ask";
import type { HumanAnswerAttribution } from "@/lib/hitl-response-contract";

import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { hitlRequests, runs } from "@/lib/db/schema";
import {
  projectStructuredAskDefaults,
  readVisibleStructuredAskChoices,
} from "@/lib/services/structured-ask-options";
import {
  authorizePinnedWorktreeReferences,
  projectStructuredAskReferences,
} from "@/lib/services/structured-ask-references";

import {
  projectUnresolvedStructuredAsk,
  structuredAskDeclaration,
  structuredAskResponseSchema,
  structuredAskSchema,
} from "@/lib/structured-ask";

const HITL_MARKER = "structured-ask:";

export type TranscriptStructuredAsk = {
  id: string;
  prompt: string;
  schema: StructuredAsk;
  closed: boolean;
  pendingDelivery: boolean;
  answer?: {
    response: { answers: Record<string, unknown> };
    note?: string | null;
    lookupLabels?: Record<string, Record<string, string>>;
    attribution?: HumanAnswerAttribution | null;
  };
};

export async function resolveTranscriptAskReferences<
  Message extends { id: string; structuredAsk?: TranscriptStructuredAsk },
>(
  db: Db,
  userId: string,
  runId: string,
  messages: Message[],
): Promise<Message[]> {
  const questionIds = [
    ...new Set(
      messages.flatMap(({ structuredAsk }) =>
        structuredAsk ? [structuredAsk.id] : [],
      ),
    ),
  ];
  if (!questionIds.length) return messages;
  const rows = await db
    .select({
      id: hitlRequests.id,
      schema: hitlRequests.schema,
      projectId: runs.projectId,
      companyId: runs.companyId,
      response: hitlRequests.response,
      deliveredAt: hitlRequests.respondedAt,
    })
    .from(hitlRequests)
    .innerJoin(runs, eq(runs.id, hitlRequests.runId))
    .where(and(eq(runs.id, runId), inArray(hitlRequests.id, questionIds)));
  const owned = new Map(rows.map((row) => [row.id, row]));
  const reader = {
    version: 1 as const,
    answeredVia: "session" as const,
    ownerUserId: userId,
  };

  return Promise.all(
    messages.map(async (message) => {
      const ask = message.structuredAsk;
      const row = ask ? owned.get(ask.id) : undefined;
      if (!ask || !row) return message;
      const form = structuredAskSchema.safeParse(
        structuredAskDeclaration(row.schema),
      );
      if (!form.success) return message;
      const principal = { kind: "user" as const, userId };
      const references = await projectStructuredAskReferences(db, form.data, {
        userId,
        principal,
        projectIds: row.projectId ? [row.projectId] : [],
        companyId: row.companyId,
        allowTasks: true,
        allowBrain: true,
        allowWorktree: await authorizePinnedWorktreeReferences(db, {
          runId,
          projectId: row.projectId,
          userId,
          principal,
          storedSchema: row.schema,
        }),
      });
      const scope = {
        id: runId,
        projectId: row.projectId,
        companyId: row.companyId,
      };
      const schema = await projectStructuredAskDefaults(
        db,
        reader,
        scope,
        form.data,
        references,
      );
      const rawAnswer =
        row.response &&
        typeof row.response === "object" &&
        "answers" in row.response
          ? structuredAskResponseSchema.safeParse({
              answers: row.response.answers,
            })
          : null;
      if (!ask.answer || !rawAnswer?.success)
        return { ...message, structuredAsk: { ...ask, schema } };

      const selections = await readVisibleStructuredAskChoices(
        db,
        reader,
        scope,
        form.data,
        rawAnswer.data.answers,
      );
      const lookupLabels = Object.fromEntries(
        [...selections].map(([key, items]) => [
          key,
          Object.fromEntries(
            items.map(({ id, label }) => [id, label.slice(0, 256)]),
          ),
        ]),
      );
      const answers = { ...ask.answer.response.answers };
      for (const id of selections.keys())
        answers[id] = rawAnswer.data.answers[id];
      const complete =
        Object.keys(answers).length ===
        Object.keys(rawAnswer.data.answers).length;
      const enriched = {
        ...ask,
        schema,
        pendingDelivery: row.deliveredAt === null && complete,
        answer: { ...ask.answer, response: { answers }, lookupLabels },
      };
      return { ...message, structuredAsk: enriched };
    }),
  );
}
const attribution = z.discriminatedUnion("answeredVia", [
  z.strictObject({
    version: z.literal(1),
    answeredVia: z.literal("session"),
    ownerUserId: z.string(),
  }),
  z.strictObject({
    version: z.literal(1),
    answeredVia: z.literal("personal_token"),
    ownerUserId: z.string(),
    tokenId: z.string(),
    tokenLabel: z.string(),
  }),
]);

export async function readTranscriptStructuredAsks(
  db: SqlTransaction,
  runId: string,
  messageIds: readonly string[],
): Promise<ReadonlyMap<string, TranscriptStructuredAsk>> {
  if (!messageIds.length) return new Map();
  const { rows } = await db.execute(sql`
    SELECT m.id AS message_id, h.id, h.prompt, h.schema, h.response, h.responded_at, h.activation_state,
      h.superseded_at, h.kind, h.additional_note, h.answer_attribution, r.status
    FROM run_messages m
    JOIN hitl_requests h ON h.run_id=m.run_id AND m.projection_tool_key = ${HITL_MARKER} || h.id
    JOIN runs r ON r.id=h.run_id
    WHERE m.run_id=${runId} AND m.role='system'
      AND m.id IN (${sql.join(
        messageIds.map((id) => sql`${id}`),
        sql`,`,
      )})
      AND (h.activation_state IS NULL OR h.activation_state='active' OR h.response IS NOT NULL)
  `);
  const result = new Map<string, TranscriptStructuredAsk>();

  for (const row of rows) {
    if (
      typeof row.id !== "string" ||
      typeof row.message_id !== "string" ||
      typeof row.prompt !== "string"
    )
      continue;
    const form = structuredAskSchema.safeParse(
      structuredAskDeclaration(row.schema),
    );

    if (!form.success) continue;
    const active =
      row.superseded_at === null &&
      (row.kind === "agent_question"
        ? row.activation_state === "active"
        : row.status === "NeedsInput" || row.status === "NeedsInputIdle");
    const answer = structuredAskResponseSchema.safeParse(
      row.response &&
        typeof row.response === "object" &&
        "answers" in row.response
        ? { answers: row.response.answers }
        : undefined,
    );
    const channel = attribution.safeParse(row.answer_attribution);
    const safeForm = projectUnresolvedStructuredAsk(form.data);
    // Dynamic selections keep their existence and shape private until the owner
    // can resolve the current directory/record. A replay uses the native answer.
    const withheld = new Set(
      form.data.sections
        .flatMap(({ questions }) => questions)
        .filter(
          (field) => field.type === "lookup" && field.source.kind === "server",
        )
        .map(({ id }) => id),
    );
    const resolvedAnswer = answer.success
      ? {
          response: {
            answers: Object.fromEntries(
              Object.entries(answer.data.answers).filter(
                ([id]) => !withheld.has(id),
              ),
            ),
          },
          note:
            typeof row.additional_note === "string"
              ? row.additional_note
              : null,
          attribution: channel.success ? channel.data : null,
        }
      : undefined;

    result.set(row.message_id, {
      id: row.id,
      prompt: row.prompt,
      schema: safeForm,
      pendingDelivery:
        answer.success &&
        row.responded_at === null &&
        !Object.keys(answer.data.answers).some((id) => withheld.has(id)),
      closed: !answer.success && !active,
      ...(resolvedAnswer ? { answer: resolvedAnswer } : {}),
    });
  }

  return result;
}
