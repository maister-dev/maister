import "server-only";

import type { HitlRequest } from "@/lib/db/schema";
import type {
  HitlAnswerState,
  HitlStoredResponse,
} from "@/lib/hitl-response-contract";

import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";

import {
  extResourceNotFoundResponse,
  extRunUnavailableTo404,
  visibleRunProjectResolver,
} from "../ext-run-visibility";

import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { isMaisterError } from "@/lib/errors";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { projectHitlAnswer } from "@/lib/hitl-answer-view";
import {
  extractOptions,
  getHitlRequestsForRun,
  projectQuestionForm,
} from "@/lib/queries/hitl";
import { assertScratchRunVisibleForActor } from "@/lib/scratch-runs/visibility";
import { handleExt, httpStatusForExtCode } from "@/lib/tokens/ext-handler";
import {
  externalHitlDetails,
  pageExternalHitl,
  readExternalHitlQuery,
  readExternalStructuredAskChunk,
} from "@/lib/runs/external-hitl-view";
import { admitCompanyHitlRun, personalHitlReader } from "@/lib/runs/personal-hitl-reader";
import { structuredAskDeclaration } from "@/lib/structured-ask";
import { privateJson } from "@/lib/api/private-json";
import { actorUserIdForToken } from "@/lib/tokens/verify";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { runs } = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const ENDPOINT = "GET /api/v1/ext/runs/[runId]/hitl";
const SCOPE = "hitl:read";

type ExtHitlRequestDTO = {
  hitlRequestId: string;
  stepId: string;
  kind: HitlRequest["kind"];
  prompt: string;
  schema: unknown;
  options: { optionId: string; label: string }[];
  criticality: "low" | "medium" | "high" | "critical" | null;
  requestedAt: string;
  assignedQuestionVersion?: 1;
  requestedDisposition?: NonNullable<HitlRequest["requestedDisposition"]>;
  answerState: HitlAnswerState;
  storedResponse: HitlStoredResponse | null;
};

function toExtHitlDTO(
  row: HitlRequest & { responseIsNotNull: boolean },
  personal: boolean,
): ExtHitlRequestDTO {
  const hiddenStructuredAsk = !personal && structuredAskDeclaration(row.schema) !== undefined;
  const answer = projectHitlAnswer({
    kind: row.kind,
    schema: row.schema,
    response: row.response,
    responseIsNotNull: row.responseIsNotNull,
    respondedAt: row.respondedAt,
    confidence: row.humanConfidence,
  });
  return {
    hitlRequestId: row.id,
    stepId: row.stepId,
    kind: row.kind,
    prompt: row.prompt,
    // permission `schema` carries supervisor-internal handles (requestId,
    // supervisorSessionId, toolCall) written by runner-agent — NEVER cross the
    // external trust boundary. The OpenAPI contract documents schema=null for
    // permission; the actionable surface is `options` (projected below).
    schema:
      row.kind === "permission" || hiddenStructuredAsk
        ? null
        : projectQuestionForm(row.kind, row.schema ?? null, { includeMedia: true }),
    options: extractOptions(row.kind, row.schema),
    criticality: row.criticality ?? null,
    requestedAt: row.createdAt.toISOString(),
    ...(personal && row.assignedQuestionVersion === 1 && row.requestedDisposition
      ? { assignedQuestionVersion: 1 as const, requestedDisposition: row.requestedDisposition }
      : {}),
    ...answer,
    storedResponse: hiddenStructuredAsk ? null : answer.storedResponse,
  };
}

type RouteParams = { params: Promise<{ runId: string }> };

export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;
  const db = getDb() as Db;

  return handleExt(
    req,
    {
      scopeLabel: SCOPE,
      admitLibrarian: true,
      allowGlobalActorWithoutProject: true,
      admitProjectlessResource: admitCompanyHitlRun(runId),
      resolveProjectId: visibleRunProjectResolver(runId),
      endpoint: ENDPOINT,
      method: "GET",
      requireScope: true,
      db,
    },
    async (ctx) => {
      try {
        // Existence-hide: a run outside the token's project is indistinguishable
        // from a missing run (both 404).
        const runRows = await db
          .select({ id: runs.id, companyId: runs.companyId })
          .from(runs)
          .where(
            and(
              eq(runs.id, runId),
              ctx.projectId
                ? eq(runs.projectId, ctx.projectId)
                : and(isNull(runs.projectId), isNotNull(runs.companyId)),
            ),
          );

        if (runRows.length === 0) {
          return extResourceNotFoundResponse();
        }

        const viewerUserId = actorUserIdForToken(ctx.actor);

        await assertScratchRunVisibleForActor(db, runId, viewerUserId);

        const recipient = {
          kind: "token" as const,
          tokenId: ctx.actor.tokenId,
        };

        await assertRunKnowledgeDisclosure(db, recipient, runId);
        const query = readExternalHitlQuery(req, false);
        const rows = await getHitlRequestsForRun(runId, ctx.projectId || null, {
          db,
          hitlRequestId: query.schemaRequestId,
          viewerUserId,
          scratchAuthorId: personalHitlReader(ctx.actor) ? ctx.actor.ownerUserId : null,
        });

        const externallyVisible = rows.filter(
          (row) => row.kind !== "decision_request",
        );

        if (query.schemaRequestId) {
          const row = personalHitlReader(ctx.actor) ? externallyVisible[0] : undefined;
          if (!row)
            return privateJson({ code: "NOT_FOUND", message: "Structured Ask unavailable" }, 404);
          const details = await externalHitlDetails(db, ctx.actor, {
            runId,
            hitlRequestId: row.id,
            projectId: ctx.projectId || null,
            companyId: runRows[0].companyId,
            schema: row.schema,
          });

          if (!details?.structuredAsk)
            return privateJson({ code: "NOT_FOUND", message: "Structured Ask unavailable" }, 404);
          const schemaChunk = readExternalStructuredAskChunk(
            ctx.actor, runId, row.id, details.structuredAsk, query.schemaCursor,
          );
          await assertRunKnowledgeDisclosure(db, recipient, runId);
          await assertScratchRunVisibleForActor(db, runId, viewerUserId);

          return privateJson({ schemaChunk });
        }
        const result = await pageExternalHitl({
          items: externallyVisible.map((row) => ({
            ...row,
            hitlRequestId: row.id,
            createdAt: row.createdAt.toISOString(),
            row,
          })),
          query,
          tokenId: ctx.actor.tokenId,
          scope: runId,
          allowSchemaDetail: true,
          project: async ({ row }) => ({
            ...toExtHitlDTO(row, personalHitlReader(ctx.actor)),
            ...(await externalHitlDetails(db, ctx.actor, {
              runId,
              projectId: ctx.projectId || null,
              companyId: runRows[0].companyId,
              hitlRequestId: row.id,
              schema: row.schema,
              attribution: row.answerAttribution,
              additionalNote: row.additionalNote ?? undefined,
            })),
          }),
        });

        await assertRunKnowledgeDisclosure(db, recipient, runId);
        await assertScratchRunVisibleForActor(db, runId, viewerUserId);

        return privateJson({
          hitl: result.items,
          nextCursor: result.nextCursor,
        });
      } catch (error) {
        const unavailable = extRunUnavailableTo404(error);

        if (unavailable) return unavailable;
        if (!isMaisterError(error)) throw error;

        return NextResponse.json(
          {
            code: error.code,
            message: error.message,
            ...(error.details?.reason === "stale_source" ? { details: { reason: "stale_source" } } : {}),
          },
          { status: httpStatusForExtCode(error.code) },
        );
      }
    },
  );
}
