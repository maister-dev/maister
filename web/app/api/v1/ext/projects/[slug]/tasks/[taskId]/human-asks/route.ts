import "server-only";

import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { createOrActivateAgentQuestion } from "@/lib/services/agent-question";
import {
  humanAskBodySchema,
  humanAskSchemaIssues,
  SCOPED_HUMAN_ASK_MAX_BYTES,
  versionedTaskHumanAskBodySchema,
  STRUCTURED_ASK_VERSION_UNAVAILABLE,
} from "@/lib/services/agent-question-contract";
import { tokenAuditIdentity } from "@/lib/tokens/audit";
import {
  handleExt,
  httpStatusForExtCode,
  recordRequiredTokenAudit,
} from "@/lib/tokens/ext-handler";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { runs } = schemaModule as unknown as Record<string, any>;

const ENDPOINT = "POST /api/v1/ext/projects/[slug]/tasks/[taskId]/human-asks";
const SCOPE = "hitl:request";

type RouteParams = { params: Promise<{ slug: string; taskId: string }> };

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
      scopeLabel: SCOPE,
      endpoint: ENDPOINT,
      method: "POST",
      successAuditInWork: true,
      db,
    },
    async (ctx) => {
      if (
        ctx.actor.tokenKind !== "agent" ||
        ctx.actor.agentId === null ||
        ctx.actor.boundRunId === null
      ) {
        return NextResponse.json(
          { code: "NOT_FOUND", message: "task not found" },
          { status: 404 },
        );
      }

      let rawBody: unknown;

      try {
        // The original task endpoint also admitted JSON sent as a plain body.
        rawBody = await readBoundedJson({
          body: req.body, headers: new Headers({ "content-type": "application/json" }),
        }, SCOPED_HUMAN_ASK_MAX_BYTES);
      } catch (error) {
        if (!isMaisterError(error) || error.code !== "CONFIG") throw error;
        const tooLarge = error.details?.reason === "json_body_too_large";

        return NextResponse.json(
          {
            code: "CONFIG",
            message: tooLarge ? error.message : "Human-ask body must be valid JSON",
            details: {
              reason: tooLarge ? "json_body_too_large" : "human_ask_body_invalid",
              format: "form_schema_v1",
            },
          },
          { status: tooLarge ? 413 : 422 },
        );
      }
      const legacy = humanAskBodySchema.safeParse(rawBody);
      const parsed = legacy.success
        ? legacy
        : versionedTaskHumanAskBodySchema.safeParse(rawBody);

      if (!parsed.success)
        return NextResponse.json(
          {
            code: "CONFIG",
            message:
                  "Invalid Human-ask body: use the owner-supported Structured Ask or MAIster form schema",
            details: {
              reason: "human_ask_body_invalid",
              format: "form_schema_v1",
              issues: humanAskSchemaIssues(parsed.error)
                .slice(0, 16)
                .map(({ path, code }) => ({
                  path,
                  code,
                })),
            },
          },
          { status: 422 },
        );
      const body = parsed.data;

      const sourceRows = await db
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.id, ctx.actor.boundRunId),
            eq(runs.projectId, ctx.projectId),
            eq(runs.taskId, taskId),
            eq(runs.agentId, ctx.actor.agentId),
            eq(runs.runKind, "agent"),
            eq(runs.status, "Running"),
          ),
        );

      if (!sourceRows[0]) {
        return NextResponse.json(
          { code: "NOT_FOUND", message: "task not found" },
          { status: 404 },
        );
      }

      try {
        const result = await createOrActivateAgentQuestion(
          {
            projectId: ctx.projectId,
            taskId,
            sourceRunId: ctx.actor.boundRunId,
            sourceAgentId: ctx.actor.agentId,
            question: body.question,
            schema: body.schema,
            reTriggerMode: body.reTriggerMode,
          },
          {
            db,
            recordSuccessAudit: (tx, statusCode) =>
              recordRequiredTokenAudit(
                {
                  ...tokenAuditIdentity(ctx.actor),
                  projectId: ctx.projectId,
                  scopeUsed: SCOPE,
                  endpoint: ENDPOINT,
                  method: "POST",
                  result: "ok",
                  statusCode,
                },
                tx,
              ),
          },
        );
        const status =
          result.activationState === "active"
            ? result.created
              ? 201
              : 200
            : 202;

        return NextResponse.json(
          {
            hitlRequestId: result.hitlRequestId,
            taskId: result.taskId,
            sourceRunId: result.sourceRunId,
            activationState: result.activationState,
          },
          { status },
        );
      } catch (error) {
        if (!isMaisterError(error)) throw error;

        const status =
          error.code === "UNAUTHORIZED"
            ? 403
            : httpStatusForExtCode(error.code);

        return NextResponse.json(
          {
            code: error.code,
            message: error.message,
            ...(error.details?.reason === STRUCTURED_ASK_VERSION_UNAVAILABLE && {
              details: { reason: STRUCTURED_ASK_VERSION_UNAVAILABLE },
            }),
          },
          { status },
        );
      }
    },
  );
}
