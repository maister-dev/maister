import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { eq } from "drizzle-orm";

import { installationReadAdapter } from "@/lib/agents/installation-facade";
import { createSelection } from "@/lib/librarian/task-selection";
import {
  isJsonBodyTooLargeError,
  readBoundedJson,
} from "@/lib/http/bounded-json";
import { getDb } from "@/lib/db/client";
import {
  librarianTaskLinks,
  librarianTurns,
  taskStatementRevisions,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { resolveFlowRef } from "@/lib/flows/resolve-flow-ref";
import { listLaunchableFlowSummaries } from "@/lib/queries/project";
import { recordTaskActivity } from "@/lib/social/activity";
import { renderStatementPrompt } from "@/lib/tasks/statement";
import { createTaskInTransaction, getTaskDTO } from "@/lib/services/tasks";
import { postBodySchema } from "@/lib/tasks/external-create-schema";
import { taskSnapshot } from "@/lib/tasks/external-list";
import { listTaskDTOs } from "@/lib/services/tasks";
import { projectWrite, taskDestination } from "@/lib/tokens/project-write";
import {
  handleExt,
  httpStatusForExtError,
} from "@/lib/tokens/ext-handler";
import { assertExplicitTaskTargetAuthority } from "@/lib/tokens/public-project-authority";
import { resolveProducingRunId } from "@/lib/agents/chain-depth";
import { socialActorForToken, actorUserIdForToken } from "@/lib/tokens/verify";

const ENDPOINT_TASKS = "POST /api/v1/ext/projects/[slug]/tasks";
const ENDPOINT_TASKS_GET = "GET /api/v1/ext/projects/[slug]/tasks";

const nativeBodySchema = postBodySchema.extend({
  selection: createSelection.optional(),
});

type RouteParams = { params: Promise<{ slug: string }> };

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { slug } = await params;
  const db = getDb();

  return handleExt(
    req,
    {
      slug,
      scopeLabel: "tasks:create",
      admitLibrarian: true,
      endpoint: ENDPOINT_TASKS,
      method: "POST",
      checkPublicAction: true,
      successAuditInWork: true,
      idempotency: {
        kind: "task_create",
        target: { slug },
        parseBody: async (request) =>
          nativeBodySchema.parse(
            await readBoundedJson(request, 256 * 1024, undefined, {
              requireContentType: false,
            }),
          ),
      },
      db,
    },
    async (ctx) => {
      // Authenticate first (handleExt above), then validate the body.
      let body: z.infer<typeof postBodySchema>;

      try {
        const raw: unknown = await readBoundedJson(req, 256 * 1024, undefined, {
          requireContentType: false,
        });

        if (ctx.actor.tokenKind === "librarian") {
          const native = nativeBodySchema.parse(raw);

          if (native.selection)
            return NextResponse.json(
              {
                code: "PRECONDITION",
                message:
                  "Private files have not been published. Keep the draft and its selection.",
                details: { reason: "task_attachment_publication_unavailable" },
              },
              { status: 409 },
            );
        }
        body = postBodySchema.parse(raw);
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

      const librarian = ctx.actor.tokenKind === "librarian";

      if (librarian && !body.statement) {
        return NextResponse.json(
          { code: "CONFIG", message: "a librarian task requires a statement" },
          { status: 422 },
        );
      }
      // Librarian tasks originate in a conversation, never an external tracker.
      if (librarian && body.source) {
        return NextResponse.json(
          {
            code: "CONFIG",
            message: "a librarian token cannot attach an external source",
            details: { reason: "source_not_allowed_for_token" },
          },
          { status: 422 },
        );
      }
      if (!librarian && !body.prompt) {
        return NextResponse.json(
          { code: "CONFIG", message: "prompt is required" },
          { status: 422 },
        );
      }

      const hasExplicitTarget = body.executionTarget !== undefined;

      if (hasExplicitTarget) {
        try {
          await db.transaction((tx) =>
            assertExplicitTaskTargetAuthority(
              tx,
              ctx.actor,
              ctx.projectId,
              "tasks:create",
              "createTask",
            ),
          );
        } catch (err) {
          if (isMaisterError(err)) {
            return NextResponse.json(
              { code: err.code, message: err.message, details: err.details },
              { status: httpStatusForExtError(err) },
            );
          }
          throw err;
        }
      }

      // Resolve against every installed Flow first. A disabled sibling still
      // makes a shared local name ambiguous.
      const requestedFlow =
        librarian && !hasExplicitTarget && body.flowId
          ? await resolveFlowRef(ctx.projectId, body.flowId, db)
          : null;
      const launchableFlows =
        librarian && !hasExplicitTarget
          ? await listLaunchableFlowSummaries(ctx.projectId, db)
          : [];

      if (
        requestedFlow &&
        (!requestedFlow.ok ||
          !launchableFlows.some((flow) => flow.id === requestedFlow.flowId))
      ) {
        return NextResponse.json(
          { code: "CONFIG", message: "selected flow is not launchable" },
          { status: 422 },
        );
      }

      // Disable implicit single-Flow selection when an explicit target or clear is supplied.
      const flowId = hasExplicitTarget
        ? undefined
        : librarian
          ? (requestedFlow?.flowId ??
            (launchableFlows.length === 1 ? launchableFlows[0].id : undefined))
          : body.flowId;
      const turn =
        librarian && ctx.actor.librarianTurnId
          ? await db.query.librarianTurns.findFirst({
              where: eq(librarianTurns.id, ctx.actor.librarianTurnId),
              columns: { conversationId: true, messageId: true },
            })
          : null;

      if (librarian && (!turn || !ctx.operationId)) {
        return NextResponse.json(
          { code: "PRECONDITION", message: "librarian turn has no operation" },
          { status: 409 },
        );
      }

      const receipt = librarian
        ? {
            revision: 1,
            launchability: flowId ? "requires_admission_check" : "unconfigured",
            nextStep: flowId
              ? "check_launch_options"
              : "send_to_triage_or_choose_flow",
          }
        : {};

      try {
        return await projectWrite({
          request: req,
          context: ctx,
          db,
          body,
          endpoint: ENDPOINT_TASKS,
          kind: "extCreateTask",
          destination: taskDestination(slug),
          replay: async (tx, prior) => {
            if (hasExplicitTarget) {
              await assertExplicitTaskTargetAuthority(
                tx,
                ctx.actor,
                ctx.projectId,
                "tasks:create",
                "createTask",
              );
            }
            const task = await getTaskDTO(prior.nativeId, ctx.projectId, tx);

            if (!task)
              throw new MaisterError(
                "CONFLICT",
                "Original task no longer available",
              );

            return {
              taskId: task.id,
              ...(body.source ? { source: task.source } : {}),
            };
          },
          apply: async (tx) => {
            if (hasExplicitTarget) {
              await assertExplicitTaskTargetAuthority(
                tx,
                ctx.actor,
                ctx.projectId,
                "tasks:create",
                "createTask",
              );
            }
            const created = await createTaskInTransaction(
              {
                title: body.title,
                prompt:
                  librarian && body.statement
                    ? renderStatementPrompt(body.statement)
                    : body.prompt!,
                flowId,
                executionTarget: body.executionTarget,
                source: body.source,
              },
              {
                projectId: ctx.projectId,
                actorUserId: actorUserIdForToken(ctx.actor),
                librarianOperationId: ctx.operationId,
                // ADR-156: an agent token cannot be expressed as an
                // actorUserId — without this the emitted `task.created` is
                // `actor_type='system'` and the chain-depth cap never binds.
                actor: socialActorForToken(ctx.actor),
                // Server-derived from the deterministic `agent-run:<runId>`
                // token name, never a request field — and existence-checked, or
                // a token outliving its run row FKs the emit into a 500.
                producedByRunId: await resolveProducingRunId(
                  ctx.actor.boundRunId,
                  tx,
                ),
              },
              tx,
            );

            if (librarian && body.statement && turn) {
              const typedTx = tx;

              await typedTx.insert(taskStatementRevisions).values({
                taskId: created.taskId,
                revision: 1,
                statement: { ...body.statement },
                authorActorType: "user",
                authorActorId: ctx.actor.ownerUserId,
                viaOperationId: ctx.operationId,
              });
              await typedTx.insert(librarianTaskLinks).values({
                conversationId: turn.conversationId,
                taskId: created.taskId,
                meaning: "created_from",
                fromMessageId: turn.messageId,
                toMessageId: turn.messageId,
                statementRevision: 1,
              });
              await recordTaskActivity(typedTx, {
                taskId: created.taskId,
                projectId: ctx.projectId,
                actor: socialActorForToken(ctx.actor),
                eventKind: "statement_accepted",
                payload: {
                  statementRevision: 1,
                  viaOperationId: ctx.operationId,
                },
              });
            }

            return {
              body: {
                taskId: created.taskId,
                ...receipt,
                ...(body.source ? { source: created.source } : {}),
              },
              effect: {
                nativeKind: "task",
                nativeId: created.taskId,
                httpStatus: 201,
                status: "stored",
                revision: librarian ? 1 : 0,
              },
            };
          },
        });
      } catch (err) {
        if (isMaisterError(err)) {
          return NextResponse.json(
            { code: err.code, message: err.message, details: err.details },
            { status: httpStatusForExtError(err) },
          );
        }
        throw err;
      }
    },
  );
}

export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { slug } = await params;
  const db = getDb();

  return handleExt(
    req,
    {
      slug,
      scopeLabel: "tasks:read",
      installation: installationReadAdapter(req, "tasks", { slug }),
      admitLibrarian: true,
      endpoint: ENDPOINT_TASKS_GET,
      method: "GET",
      db,
    },
    async (ctx) => {
      const params = req.nextUrl.searchParams;

      if (
        params.has("pagination") ||
        params.has("cursor") ||
        params.has("status")
      )
        return taskSnapshot(params, ctx.actor, ctx.projectId);
      const tasks = await listTaskDTOs(ctx.projectId, db);

      return NextResponse.json({ tasks }, { status: 200 });
    },
  );
}
