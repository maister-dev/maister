import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";
import type { Db } from "@/lib/execution-host/db";
import type { PackageAnswerDelivery, VersionedStructuredAsk, VersionedStructuredAskQuestion } from "@/lib/structured-ask";
import type { HumanAnswerAttribution } from "@/lib/hitl-response-contract";

import { projectAssignedQuestionContinuationView, type AssignedQuestionDisposition } from "@/lib/hitl-assigned-question-view";
import { activeSessionCapabilityAgent, activeSessionRunnerSnapshot } from "@/lib/runs/active-run-session";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { ownsStructuredAskFileDelivery } from "@/lib/hitl-response-contract";
import { hitlRequests, runs } from "@/lib/db/schema";
import { readPackageAnswerDelivery } from "@/lib/services/flow-question-media-delivery";
import { projectSessionRunStructuredAsk } from "@/lib/services/structured-ask-references";

import {
  projectUnresolvedStructuredAsk,
  readStoredStructuredAskResponse,
  structuredAskDeclaration,
  versionedStructuredAskPublicationSchema,
} from "@/lib/structured-ask";

const HITL_MARKER = "structured-ask:";

export type TranscriptStructuredAsk = {
  id: string;
  prompt: string;
  schema: VersionedStructuredAsk;
  declarationFingerprint?: string;
  closed: boolean;
  pendingDelivery: boolean;
  packageAnswerDelivery?: PackageAnswerDelivery;
  canRetryDelivery?: boolean;
  assignedDisposition?: AssignedQuestionDisposition;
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
      kind: hitlRequests.kind,
      stepId: hitlRequests.stepId,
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
  return Promise.all(
    messages.map(async (message) => {
      const ask = message.structuredAsk;
      const row = ask ? owned.get(ask.id) : undefined;
      if (!ask || !row) return message;
      const scope = {
        runId,
        projectId: row.projectId,
        companyId: row.companyId,
      };
      const projection = await projectSessionRunStructuredAsk(db, userId, scope, row.schema, row.response);
      if (!projection) return message;
      const delivery =
        ask.answer &&
        projection.displayedAskResponse &&
        projection.schema.version === 2
          ? await readPackageAnswerDelivery(
              db,
              {
                runId,
                requestId: row.id,
                kind: row.kind,
                formId: row.stepId,
                storedSchema: row.schema,
              },
              projection.displayedAskResponse.answers,
            )
          : undefined;
      const enriched = {
        ...ask,
        schema: projection.schema,
        declarationFingerprint: projection.declarationFingerprint,
        pendingDelivery: delivery
          ? delivery === "pending"
          : row.deliveredAt === null && ask.pendingDelivery,
        ...(delivery && { packageAnswerDelivery: delivery }),
        ...(ask.answer &&
          projection.displayedAskResponse && {
            answer: {
              ...ask.answer,
              response: projection.displayedAskResponse,
              lookupLabels: projection.lookupLabels,
            },
          }),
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
      h.superseded_at, h.kind, h.additional_note, h.answer_attribution, h.flow_node_attempt_id, h.scratch_question_source, runs.status,
      h.assigned_question_version, h.requested_disposition,
      CASE WHEN h.assigned_question_version = 1 AND h.response IS NULL THEN
        COALESCE(${activeSessionRunnerSnapshot(runs.id)}->>'adapter', ${activeSessionCapabilityAgent(runs.id)})
      END AS adapter
    FROM run_messages m
    JOIN hitl_requests h ON h.run_id=m.run_id AND m.projection_tool_key = ${HITL_MARKER} || h.id
    JOIN runs ON runs.id=h.run_id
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
    const form = versionedStructuredAskPublicationSchema.safeParse(
      structuredAskDeclaration(row.schema),
    );

    if (!form.success) continue;
    const active =
      row.superseded_at === null &&
      (row.kind === "agent_question"
        ? row.activation_state === "active"
        : row.status === "NeedsInput" || row.status === "NeedsInputIdle");
    const answer = readStoredStructuredAskResponse(row.response);
    const channel = attribution.safeParse(row.answer_attribution);
    const safeForm = projectUnresolvedStructuredAsk(form.data);
    // Dynamic selections keep their existence and shape private until the owner
    // can resolve the current directory/record. A replay uses the native answer.
    const withheld = new Set(
      form.data.sections
        .flatMap<VersionedStructuredAskQuestion>(({ questions }) => questions)
        .filter(
          (field) => field.type === "file" || field.type === "image" ||
            (field.type === "lookup" && field.source.kind === "server"),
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

    // Keep this in the bounded base page too. Reference enrichment can be
    // omitted for a large page, but an actionable answer still needs a choice.
    const disposition = active && row.response === null && row.assigned_question_version === 1
      ? projectAssignedQuestionContinuationView({
          schema: row.schema,
          assignedQuestionVersion: 1,
          requestedDisposition: String(row.requested_disposition),
          chosenDisposition: null,
          continuationOutcome: null,
          continuationReason: null,
          successorRunId: null,
          respondedAt: null,
          runStatus: String(row.status),
          adapter: typeof row.adapter === "string" ? row.adapter : null,
        })
      : null;

    result.set(row.message_id, {
      ...(disposition && {
        assignedDisposition: {
          requestedDisposition: disposition.requestedDisposition,
          feasibleDispositions: disposition.feasibleDispositions,
          blockerReason: disposition.blockerReason,
        },
      }),
      id: row.id,
      prompt: row.prompt,
      schema: safeForm,
      pendingDelivery:
        answer.success && row.responded_at === null,
      canRetryDelivery: ownsStructuredAskFileDelivery({
          kind: String(row.kind),
          flowNodeAttemptId: row.flow_node_attempt_id,
          scratchQuestionSource: row.scratch_question_source,
      }),
      closed: !answer.success && !active,
      ...(resolvedAnswer ? { answer: resolvedAnswer } : {}),
    });
  }

  return result;
}
