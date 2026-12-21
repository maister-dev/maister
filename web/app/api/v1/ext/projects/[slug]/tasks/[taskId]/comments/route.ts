import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { resolveProducingRunId } from "@/lib/agents/chain-depth";
import {
  isJsonBodyTooLargeError,
  readBoundedJson,
} from "@/lib/http/bounded-json";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import {
  addTaskComment,
  readCommentEffect,
  listTaskComments,
  toCommentDTOs,
} from "@/lib/social/comments";
import { projectWrite, taskDestination } from "@/lib/tokens/project-write";
import { handleExt, httpStatusForExtCode } from "@/lib/tokens/ext-handler";
import { socialActorForToken } from "@/lib/tokens/verify";

// FIXME(any): dual drizzle-orm peer-dep variants (matches lib/services/tasks.ts).
const { tasks } = schemaModule as unknown as Record<string, any>;

const ENDPOINT_COMMENTS_GET =
  "GET /api/v1/ext/projects/[slug]/tasks/[taskId]/comments";
const ENDPOINT_COMMENTS_POST =
  "POST /api/v1/ext/projects/[slug]/tasks/[taskId]/comments";

const postBodySchema = z
  .object({
    body: z.string().min(1).max(10_000),
  })
  .strict();

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

type RouteParams = { params: Promise<{ slug: string; taskId: string }> };

// `taskId` ownership is re-validated against the token's project (existing
// ext idiom — cross-project access hides existence with 404).
async function taskInProject(
  db: unknown,
  taskId: string,
  projectId: string,
): Promise<boolean> {
  const rows = await (db as { select: any })
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));

  return rows.length > 0;
}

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
      scopeLabel: "comments:read",
      admitLibrarian: true,
      endpoint: ENDPOINT_COMMENTS_GET,
      method: "GET",
      db,
    },
    async (ctx) => {
      if (!(await taskInProject(db, taskId, ctx.projectId))) {
        return NextResponse.json(
          { code: "NOT_FOUND", message: "task not found" },
          { status: 404 },
        );
      }

      const query = listQuerySchema.safeParse(
        Object.fromEntries(req.nextUrl.searchParams),
      );

      if (!query.success) {
        return NextResponse.json(
          { code: "CONFIG", message: "invalid limit/offset query" },
          { status: 422 },
        );
      }

      const rows = await listTaskComments(taskId, query.data, db);
      const comments = await toCommentDTOs(rows, db);

      return NextResponse.json({ comments }, { status: 200 });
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
      scopeLabel: "comments:create",
      admitLibrarian: true,
      endpoint: ENDPOINT_COMMENTS_POST,
      method: "POST",
      checkPublicAction: true,
      successAuditInWork: true,
      idempotency: {
        kind: "comment_create",
        target: { slug, taskId },
        parseBody: async (request) =>
          postBodySchema.parse(
            await readBoundedJson(request, 256 * 1024, undefined, {
              requireContentType: false,
            }),
          ),
      },
      db,
    },
    async (ctx) => {
      if (!(await taskInProject(db, taskId, ctx.projectId))) {
        return NextResponse.json(
          { code: "NOT_FOUND", message: "task not found" },
          { status: 404 },
        );
      }

      let body: z.infer<typeof postBodySchema>;

      try {
        body = postBodySchema.parse(
          await readBoundedJson(req, 256 * 1024, undefined, {
            requireContentType: false,
          }),
        );
      } catch (err) {
        if (isJsonBodyTooLargeError(err)) {
          return NextResponse.json(
            {
              code: "CONFIG",
              message: err instanceof Error ? err.message : "body too large",
              details: { reason: "json_body_too_large" },
            },
            { status: 413 },
          );
        }

        return NextResponse.json(
          {
            code: "CONFIG",
            message: `invalid body: ${(err as Error).message}`,
          },
          { status: 422 },
        );
      }

      // Actor mapping (ADR-078 D12 + ADR-089): user-owned token acts as that
      // user, agent token acts as the agent (the triager's Q&A channel), an
      // ownerless project token acts as system with the token recorded in the
      // comment-activity payload.
      const actor = socialActorForToken(ctx.actor);

      const projectComment = async (
        tx: Db,
        result: Awaited<ReturnType<typeof addTaskComment>>,
      ) => {
        const [comment] = await toCommentDTOs([result.comment], tx);

        return {
          comment,
          ...(result.mentionedAgents.length
            ? { mentionedAgents: result.mentionedAgents }
            : {}),
        };
      };

      return projectWrite({
        db,
        request: req,
        context: ctx,
        endpoint: ENDPOINT_COMMENTS_POST,
        kind: "extCreateTaskComment",
        destination: taskDestination(slug, taskId) + "/comments",
        body,
        replay: async (tx, receipt) =>
          projectComment(
            tx,
            await readCommentEffect(
              tx,
              taskId,
              receipt.nativeId,
              ctx.projectId,
            ),
          ),
        apply: async (tx, claim) => {
          const result = await addTaskComment(
            {
              taskId,
              body: body.body,
              actor,
              viaOperationId: claim?.nativeKey ?? ctx.operationId,
              // ADR-156: server-derived from the deterministic
              // `agent-run:<runId>` token name, never a request field — and
              // existence-checked, or a token outliving its run row FKs the
              // emit into a 500.
              producedByRunId: await resolveProducingRunId(
                ctx.actor.boundRunId,
                tx,
              ),
              ...(actor.type === "system"
                ? {
                    activityPayloadExtra: {
                      via: "ext",
                      tokenId: ctx.actor.tokenId,
                    },
                  }
                : ctx.operationId
                  ? {
                      activityPayloadExtra: {
                        via: "librarian",
                        operationId: ctx.operationId,
                      },
                    }
                  : {}),
            },
            tx,
          );

          return {
            body: await projectComment(tx, result),
            effect: {
              nativeKind: "comment",
              nativeId: result.comment.id,
              httpStatus: 201,
              status: "stored",
            },
          };
        },
      }).catch((error: unknown) => {
        if (!isMaisterError(error)) throw error;

        return NextResponse.json(
          { code: error.code, message: error.message, details: error.details },
          { status: httpStatusForExtCode(error.code) },
        );
      });
    },
  );
}
