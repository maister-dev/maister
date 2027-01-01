import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { installationReadAdapter } from "@/lib/agents/installation-facade";
import { updateSelection } from "@/lib/librarian/task-selection";
import {
  isJsonBodyTooLargeError,
  readBoundedJson,
} from "@/lib/http/bounded-json";
import { getDb } from "@/lib/db/client";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { getTaskDTO, updateTask } from "@/lib/services/tasks";
import { tryLockTaskLaunchReservation } from "@/lib/tasks/launch-locks";
import { executionTargetSchema } from "@/lib/tasks/execution-target-schema";
import { projectWrite, taskDestination } from "@/lib/tokens/project-write";
import { handleExt, httpStatusForExtError } from "@/lib/tokens/ext-handler";
import { assertExplicitTaskTargetAuthority } from "@/lib/tokens/public-project-authority";
import { actorUserIdForToken, socialActorForToken } from "@/lib/tokens/verify";

const ENDPOINT_TASK_GET = "GET /api/v1/ext/projects/[slug]/tasks/[taskId]";
const ENDPOINT_TASK_PATCH = "PATCH /api/v1/ext/projects/[slug]/tasks/[taskId]";

const patchBodyFields = {
  title: z.string().min(1).optional(),
  prompt: z.string().min(1).optional(),
  executionTarget: executionTargetSchema.optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  expectedTargetRevision: z.number().int().nonnegative().optional(),
};

const patchBodySchema = z
  .object(patchBodyFields)
  .strict()
  .refine(
    (body) =>
      body.title !== undefined ||
      body.prompt !== undefined ||
      body.executionTarget !== undefined,
    "at least one of title, prompt, or executionTarget is required",
  );

const nativeBodySchema = z
  .object({
    ...patchBodyFields,
    selection: updateSelection.optional(),
  })
  .strict()
  .refine(
    (body) =>
      body.title !== undefined ||
      body.prompt !== undefined ||
      body.executionTarget !== undefined ||
      body.selection !== undefined,
    "at least one of title, prompt, executionTarget, or selection is required",
  );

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
      installation: installationReadAdapter(req, "tasks", { slug, id: taskId }),
      admitLibrarian: true,
      endpoint: ENDPOINT_TASK_GET,
      method: "GET",
      db,
    },
    async (ctx) => {
      const task = await getTaskDTO(taskId, ctx.projectId, db);

      if (!task) {
        return NextResponse.json(
          { code: "NOT_FOUND", message: "task not found" },
          { status: 404 },
        );
      }

      return NextResponse.json(task, { status: 200 });
    },
  );
}

export async function PATCH(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { slug, taskId } = await params;
  const db = getDb();

  return handleExt(
    req,
    {
      slug,
      scopeLabel: "tasks:update",
      admitLibrarian: true,
      endpoint: ENDPOINT_TASK_PATCH,
      method: "PATCH",
      checkPublicAction: true,
      successAuditInWork: true,
      idempotency: {
        kind: "task_update",
        target: { slug, taskId },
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
      const task = await getTaskDTO(taskId, ctx.projectId, db);

      if (!task) {
        return NextResponse.json(
          { code: "NOT_FOUND", message: "task not found" },
          { status: 404 },
        );
      }

      // Authenticate and check resource existence first, then validate the body.
      let body: z.infer<typeof patchBodySchema>;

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
        body = patchBodySchema.parse(raw);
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

      const hasExplicitTarget = body.executionTarget !== undefined;

      try {
        if (hasExplicitTarget) {
          await db.transaction((tx) =>
            assertExplicitTaskTargetAuthority(
              tx,
              ctx.actor,
              ctx.projectId,
              "tasks:update",
              "editTask",
            ),
          );
        }

        return await projectWrite({
          request: req,
          context: ctx,
          db,
          body,
          endpoint: ENDPOINT_TASK_PATCH,
          kind: "extUpdateTask",
          destination: taskDestination(slug, taskId),
          replay: async (tx, prior) => {
            if (hasExplicitTarget) {
              await assertExplicitTaskTargetAuthority(
                tx,
                ctx.actor,
                ctx.projectId,
                "tasks:update",
                "editTask",
              );
            }
            const current = await getTaskDTO(prior.nativeId, ctx.projectId, tx);

            if (!current)
              throw new MaisterError(
                "CONFLICT",
                "Original task no longer available",
              );

            return current;
          },
          apply: async (tx, claim) => {
            if (hasExplicitTarget) {
              await assertExplicitTaskTargetAuthority(
                tx,
                ctx.actor,
                ctx.projectId,
                "tasks:update",
                "editTask",
              );
            }
            // A receipt claim or explicit target check already holds the
            // project. Never wait here for a detach that reserved this task.
            if ((claim || hasExplicitTarget) && !(await tryLockTaskLaunchReservation(tx, taskId))) {
              throw new MaisterError("CONFLICT", "Task launch ownership is changing. Retry the edit.", {
                details: { reason: "task_reservation_busy" },
              });
            }
            const updated = await updateTask(
              taskId,
              ctx.projectId,
              {
                ...body,
                actor: socialActorForToken(ctx.actor),
                actorUserId: actorUserIdForToken(ctx.actor),
              },
              tx,
            );

            return {
              body: updated,
              effect: {
                nativeKind: "task",
                nativeId: taskId,
                status: "stored",
                httpStatus: 200,
                revision: updated.revision,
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
