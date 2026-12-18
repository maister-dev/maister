import "server-only";

import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";

import { readableKnowledgeRunIds, runDisclosureGovernedSql } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { hitlRequests, librarianTurns, runs, taskClarifications, tasks } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { projectStoredStructuredAskDisplay } from "@/lib/hitl-answer-view";
import { structuredAskDeclaration } from "@/lib/structured-ask";
import { tokenHasScope } from "@/lib/tokens/scopes";
import {
  clarificationRequestSchema,
  requestClarification,
} from "@/lib/tasks/clarification-requests";
import { tokenAuditIdentity } from "@/lib/tokens/audit";
import {
  handleExt,
  httpStatusForExtCode,
  recordRequiredTokenAudit,
} from "@/lib/tokens/ext-handler";

const ENDPOINT =
  "POST /api/v1/ext/projects/[slug]/tasks/[taskId]/clarifications";

type RouteParams = { params: Promise<{ slug: string; taskId: string }> };

export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { slug, taskId } = await params;
  const db = getDb();

  return handleExt(
    req,
    {
      slug,
      scopeLabel: "tasks:read",
      endpoint: "GET /api/v1/ext/projects/[slug]/tasks/[taskId]/clarifications",
      method: "GET",
      admitLibrarian: true,
      db,
    },
    async (ctx) => {
      const [task] = await db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.projectId, ctx.projectId)));

      if (!task)
        return NextResponse.json(
          { code: "NOT_FOUND", message: "task not found" },
          { status: 404 },
        );
      const rows = await db
        .select({
          id: taskClarifications.id,
          seq: taskClarifications.seq,
          originKind: taskClarifications.originKind,
          question: taskClarifications.question,
          answer: taskClarifications.answer,
          sourceId: runs.id,
          governed: runDisclosureGovernedSql(runs),
          storedSchema: hitlRequests.schema,
          reason: taskClarifications.reason,
          answerFormat: taskClarifications.answerFormat,
          requesterUserId: taskClarifications.requesterUserId,
          recipientUserId: taskClarifications.recipientUserId,
          blocking: taskClarifications.blocking,
          status: taskClarifications.status,
          cancelReason: taskClarifications.cancelReason,
          answeredAt: taskClarifications.answeredAt,
          createdAt: taskClarifications.createdAt,
        })
        .from(taskClarifications)
        .leftJoin(hitlRequests, and(
          eq(hitlRequests.id, taskClarifications.sourceHitlRequestId),
          eq(hitlRequests.runId, taskClarifications.originRunId),
          eq(hitlRequests.taskId, taskId),
        ))
        .leftJoin(runs, and(eq(runs.id, hitlRequests.runId), eq(runs.projectId, ctx.projectId)))
        .where(eq(taskClarifications.taskId, taskId))
        .orderBy(taskClarifications.seq);

      const protectedIds = rows.flatMap(({ governed, sourceId }) => governed && sourceId ? [sourceId] : []);
      const allowed = tokenHasScope(ctx.actor.scopes, "knowledge:read")
        ? await readableKnowledgeRunIds(db, { kind: "token", tokenId: ctx.actor.tokenId }, protectedIds)
        : new Set<string>();
      const items = rows.flatMap(({ storedSchema, sourceId, governed, ...item }) => {
        if (item.originKind === "user") return [item];
        if (!sourceId || (governed && !allowed.has(sourceId))) return [];
        const tagged = structuredAskDeclaration(storedSchema) !== undefined;
        const hasAnswers = item.answer !== null && typeof item.answer === "object" && "answers" in item.answer;
        const answer = tagged || hasAnswers
          ? projectStoredStructuredAskDisplay(storedSchema, item.answer) ?? null
          : storedSchema ? item.answer : null;
        return [{ ...item, answer }];
      });

      return NextResponse.json({ items });
    },
  );
}

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { slug, taskId } = await params;
  const db = getDb();

  return handleExt(
    req,
    {
      slug,
      scopeLabel: "hitl:request",
      endpoint: ENDPOINT,
      method: "POST",
      admitLibrarian: true,
      successAuditInWork: true,
      idempotency: {
        kind: "clarification_request",
        target: { slug, taskId },
        parseBody: async (request) =>
          clarificationRequestSchema.parse(await request.json()),
      },
      db,
    },
    async (ctx) => {
      if (
        ctx.actor.tokenKind !== "librarian" ||
        !ctx.actor.ownerUserId ||
        !ctx.actor.librarianTurnId ||
        !ctx.operationId
      ) {
        return NextResponse.json(
          {
            code: "UNAUTHORIZED",
            message: "an owner-message librarian turn is required",
          },
          { status: 403 },
        );
      }
      const [task] = await db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.projectId, ctx.projectId)));

      if (!task)
        return NextResponse.json(
          { code: "NOT_FOUND", message: "task not found" },
          { status: 404 },
        );
      const [turn] = await db
        .select({
          messageId: librarianTurns.messageId,
          variant: librarianTurns.variant,
        })
        .from(librarianTurns)
        .where(eq(librarianTurns.id, ctx.actor.librarianTurnId));

      if (turn?.variant !== "owner_message" || !turn.messageId) {
        return NextResponse.json(
          {
            code: "UNAUTHORIZED",
            message: "an owner-message librarian turn is required",
          },
          { status: 403 },
        );
      }

      try {
        const request = clarificationRequestSchema.parse(await req.json());
        const receipt = await requestClarification(
          {
            taskId,
            requesterUserId: ctx.actor.ownerUserId,
            sourceMessageId: turn.messageId,
            viaOperationId: ctx.operationId,
            request,
            recordCreated: async (tx, created) => {
              await recordRequiredTokenAudit(
                {
                  ...tokenAuditIdentity(ctx.actor),
                  projectId: ctx.projectId,
                  scopeUsed: "hitl:request",
                  endpoint: ENDPOINT,
                  method: "POST",
                  result: "ok",
                  statusCode: 201,
                  operationId: ctx.operationId,
                  operation: {
                    id: ctx.operationId!,
                    result: { statusCode: 201, body: created },
                  },
                },
                tx,
              );
            },
          },
          db,
        );

        return NextResponse.json(receipt, { status: 201 });
      } catch (err) {
        if (!isMaisterError(err)) throw err;

        return NextResponse.json(
          { code: err.code, message: err.message, details: err.details },
          {
            status: httpStatusForExtCode(err.code),
          },
        );
      }
    },
  );
}
