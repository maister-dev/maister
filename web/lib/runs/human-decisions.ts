import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { HumanAnswerAttribution } from "@/lib/hitl-response-contract";
import type { PackageAnswerDelivery, VersionedStructuredAsk } from "@/lib/structured-ask";

import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";

import { hitlRequests, users } from "@/lib/db/schema";
import { contentDigest } from "@/lib/evaluations/digest";
import { decodeKeysetCursor, encodeKeysetCursor } from "@/lib/keyset-cursor";
import { readPackageAnswerDelivery } from "@/lib/services/flow-question-media-delivery";
import { projectSessionRunStructuredAsk } from "@/lib/services/structured-ask-references";

const CURSOR_NAMESPACE = "maister.run-human-decisions.v1";
const PAGE_SIZE = 12;

type RecordedDecision = Readonly<{
  id: string;
  prompt: string;
  stepId: string;
  openedAt: Date;
  acceptedAt: Date | null;
  closedAt: Date | null;
  note: string | null;
  responderLabel: string;
  attribution: Pick<HumanAnswerAttribution, "answeredVia" | "ownerUserId">;
}>;

type RunHumanDecision = RecordedDecision &
  (
    | {
        kind: "structured_ask";
        schema: VersionedStructuredAsk;
        response: { answers: Record<string, unknown> };
        lookupLabels: Record<string, Record<string, string>> | undefined;
        pendingDelivery?: boolean;
        packageAnswerDelivery?: PackageAnswerDelivery;
      }
    | { kind: "review"; decision: string; reworkTarget: string | null }
  );

/** The caller proves current project Run transcript access before reading a page. */
export async function readProjectRunHumanDecisions(
  db: Db,
  userId: string,
  run: Readonly<{ runId: string; projectId: string }>,
  rawCursor?: string,
): Promise<{ items: RunHumanDecision[]; nextCursor: string | null }> {
  const scope = contentDigest({ userId, ...run });
  const cursor = rawCursor
    ? decodeKeysetCursor(CURSOR_NAMESPACE, rawCursor, scope)
    : null;
  const ordinaryReview = and(
    eq(hitlRequests.kind, "human"),
    sql`${hitlRequests.schema}->'review' = 'true'::jsonb`,
    sql`NOT jsonb_exists(${hitlRequests.schema}, 'planReview')`,
    sql`${hitlRequests.response}->>'decision' = ${hitlRequests.decision}`,
  );
  const structuredAnswer = and(
    inArray(hitlRequests.kind, ["human", "form", "agent_question"]),
    sql`coalesce(${hitlRequests.schema}->'structuredAsk', ${hitlRequests.schema})->>'kind' = 'structured_ask'`,
    sql`jsonb_typeof(${hitlRequests.response}->'answers') = 'object'`,
  );
  const rows = await db
    .select({
      id: hitlRequests.id,
      nativeKind: hitlRequests.kind,
      prompt: hitlRequests.prompt,
      stepId: hitlRequests.stepId,
      openedAt: hitlRequests.createdAt,
      cursorAt: sql<string>`to_char(${hitlRequests.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      acceptedAt: hitlRequests.flowAnswerAcceptedAt,
      closedAt: hitlRequests.respondedAt,
      note: hitlRequests.additionalNote,
      attribution: hitlRequests.answerAttribution,
      responderName: users.name,
      schema: hitlRequests.schema,
      response: hitlRequests.response,
      reviewDecision: sql<
        string | null
      >`CASE WHEN ${ordinaryReview} THEN ${hitlRequests.decision} END`,
      reworkTarget: hitlRequests.reworkTarget,
    })
    .from(hitlRequests)
    .leftJoin(
      users,
      eq(users.id, sql`${hitlRequests.answerAttribution}->>'ownerUserId'`),
    )
    .where(
      and(
        eq(hitlRequests.runId, run.runId),
        isNotNull(hitlRequests.answerAttribution),
        or(ordinaryReview, structuredAnswer),
        cursor
          ? sql`(${hitlRequests.createdAt}, ${hitlRequests.id}) < (${cursor.at}::timestamptz, ${cursor.id})`
          : undefined,
      ),
    )
    .orderBy(desc(hitlRequests.createdAt), desc(hitlRequests.id))
    .limit(PAGE_SIZE + 1);

  const page = rows.slice(0, PAGE_SIZE);
  const projected = await Promise.all(
    page.map(async (row): Promise<RunHumanDecision | null> => {
      if (!row.attribution) return null;
      const { answeredVia, ownerUserId } = row.attribution;
      const common: RecordedDecision = {
        id: row.id,
        prompt: row.prompt,
        stepId: row.stepId,
        openedAt: row.openedAt,
        acceptedAt: row.acceptedAt,
        closedAt: row.closedAt,
        note: row.note,
        responderLabel: row.responderName?.trim() || ownerUserId,
        attribution: { answeredVia, ownerUserId },
      };

      if (row.reviewDecision !== null)
        return {
          ...common,
          kind: "review",
          decision: row.reviewDecision,
          reworkTarget: row.reworkTarget,
        };
      const form = await projectSessionRunStructuredAsk(
        db,
        userId,
        run,
        row.schema,
        row.response,
      );

      if (!form?.displayedAskResponse) return null;
      const delivery =
        form.schema.version === 2
          ? await readPackageAnswerDelivery(
              db,
              {
                runId: run.runId,
                requestId: row.id,
                kind: row.nativeKind,
                formId: row.stepId,
                storedSchema: row.schema,
              },
              form.displayedAskResponse.answers,
            )
          : undefined;

      return {
        ...common,
        kind: "structured_ask",
        schema: form.schema,
        response: form.displayedAskResponse,
        lookupLabels: form.lookupLabels,
        ...(form.schema.version === 2 && {
          pendingDelivery: delivery
            ? delivery === "pending"
            : row.closedAt === null,
          ...(delivery && { packageAnswerDelivery: delivery }),
        }),
      };
    }),
  );

  const first = page[0];
  const last = page.at(-1);
  const nextCursor =
    rows.length > PAGE_SIZE && first && last
      ? encodeKeysetCursor(CURSOR_NAMESPACE, {
          version: 1,
          scope,
          at: last.cursorAt,
          id: last.id,
          upper: cursor?.upper ?? first.cursorAt,
        })
      : null;

  return { items: projected.filter((item) => item !== null), nextCursor };
}
