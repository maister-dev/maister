import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { QueueWriteFields } from "@/lib/tasks/queue-fields";

import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import {
  prepareTaskQualification,
  taskQualificationReceipt,
  type TaskQualificationAuthor,
} from "@/lib/tasks/qualification";
import { taskQualificationWriteSchema } from "@/lib/tasks/qualification-schema";
import {
  assertTaskRoutingAuthority,
  lockPublicTaskRoutingAuthority,
} from "@/lib/tasks/qualifier-authority";
import {
  isJsonBodyTooLargeError,
  readBoundedJson,
} from "@/lib/http/bounded-json";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  applyTriageFlag,
  applyTriageVerdict,
  setTaskQueueFields,
  validateVerdictRefs,
} from "@/lib/services/triage";
import { projectWrite, taskDestination } from "@/lib/tokens/project-write";
import { handleExt, httpStatusForExtCode } from "@/lib/tokens/ext-handler";
import { socialActorForToken } from "@/lib/tokens/verify";

// FIXME(any): dual drizzle-orm peer-dep variants (matches lib/services/tasks.ts).
const { tasks } = schemaModule as unknown as Record<string, any>;

const ENDPOINT_TRIAGE =
  "POST /api/v1/ext/projects/[slug]/tasks/[taskId]/triage";

// ADR-089 D8 / ADR-112: at least one field. A verdict body (flowId / runnerId /
// baseBranch / targetBranch / promotionMode) stamps triage_status='triaged'; a
// `flag: true` body stamps 'flagged' (held). `flag` is mutually exclusive with
// every verdict field (enforced below → 422 CONFIG). `enqueue: true` additionally
// sets launch_mode='auto' (the auto_launch_triaged tick fires the run) — valid
// ONLY alongside a verdict that sets a flowId (else 422 CONFIG).
const VERDICT_FIELDS = [
  "flowId",
  "runnerId",
  "baseBranch",
  "targetBranch",
  "promotionMode",
] as const;

const postBodySchema = z
  .object({
    flowId: z.string().min(1).optional(),
    runnerId: z.string().min(1).optional(),
    baseBranch: z.string().min(1).max(255).optional(),
    targetBranch: z.string().min(1).max(255).optional(),
    promotionMode: z.enum(["local_merge", "pull_request"]).optional(),
    flag: z.boolean().optional(),
    enqueue: z.boolean().optional(),
    // ADR-121 (F6): priority + advisory confidence — INDEPENDENT of `flag` and the
    // verdict fields (settable alongside either). `null` clears (priority → 'normal',
    // confidence → NULL). Out-of-range confidence → 422 (wire validation + DB CHECK).
    priority: z.enum(["low", "normal", "high", "urgent"]).nullable().optional(),
    confidence: z.number().min(0).max(1).nullable().optional(),
    qualification: taskQualificationWriteSchema.shape.qualification.optional(),
    routing: taskQualificationWriteSchema.shape.routing.optional(),
    expectedInputRevision:
      taskQualificationWriteSchema.shape.expectedInputRevision.optional(),
    expectedQualificationRevision:
      taskQualificationWriteSchema.shape.expectedQualificationRevision.optional(),
    expectedTargetRevision:
      taskQualificationWriteSchema.shape.expectedTargetRevision.optional(),
    requestKey: taskQualificationWriteSchema.shape.requestKey.optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, {
    message: "at least one field is required",
  });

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
      scopeLabel: "tasks:triage",
      endpoint: ENDPOINT_TRIAGE,
      method: "POST",
      checkPublicAction: true,
      successAuditInWork: true,
      db,
    },
    async (ctx) => {
      // taskId ownership re-validated against the token's project (ext
      // idiom — cross-project access hides existence with 404).
      const taskRows = await (db as { select: any })
        .select({ id: tasks.id, flowId: tasks.flowId })
        .from(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.projectId, ctx.projectId)));

      if (taskRows.length === 0) {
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

      const write = {
        context: ctx,
        db,
        request: req,
        body,
        endpoint: ENDPOINT_TRIAGE,
        kind: "extTriageTask" as const,
        destination: taskDestination(slug, taskId) + "/triage",
      };

      if (
        body.qualification !== undefined ||
        body.routing !== undefined ||
        body.expectedInputRevision !== undefined ||
        body.expectedQualificationRevision !== undefined ||
        body.expectedTargetRevision !== undefined ||
        body.requestKey !== undefined
      ) {
        if (
          body.qualification === undefined ||
          body.flag !== undefined ||
          body.targetBranch !== undefined ||
          body.promotionMode !== undefined ||
          Buffer.byteLength(JSON.stringify(body)) > 65536
        )
          return NextResponse.json(
            {
              code: "CONFIG",
              message:
                "Structured routing and qualification require a complete qualification payload, cannot be mixed with flag/targetBranch/promotionMode, and are limited to 64 KiB",
            },
            { status: 422 },
          );
        const request = taskQualificationWriteSchema.safeParse({
          qualification: body.qualification,
          expectedInputRevision: body.expectedInputRevision,
          expectedQualificationRevision: body.expectedQualificationRevision,
          ...(body.expectedTargetRevision !== undefined
            ? { expectedTargetRevision: body.expectedTargetRevision }
            : {}),
          requestKey: body.requestKey,
          ...(body.routing !== undefined ? { routing: body.routing } : {}),
          ...(body.flowId !== undefined ? { flowId: body.flowId } : {}),
          ...(body.runnerId !== undefined ? { runnerId: body.runnerId } : {}),
          ...(body.baseBranch !== undefined
            ? { baseBranch: body.baseBranch }
            : {}),
          ...(body.enqueue !== undefined ? { enqueue: body.enqueue } : {}),
        });

        if (!request.success)
          return NextResponse.json(
            {
              code: "CONFIG",
              message:
                "Complete structured qualification and both expected revisions are required",
            },
            { status: 422 },
          );
        if (
          !request.data.routing &&
          ctx.actor.tokenKind === "agent" &&
          !ctx.actor.boundRunId
        )
          return NextResponse.json(
            {
              code: "PRECONDITION",
              message: "An agent assessment requires its bound qualifier run",
            },
            { status: 409 },
          );
        const author: TaskQualificationAuthor =
          ctx.actor.tokenKind === "agent"
            ? {
                kind: "agent_run",
                runId: ctx.actor.boundRunId!,
                tokenId: ctx.actor.tokenId,
              }
            : {
                kind: "project_token",
                identity: `token:${ctx.actor.tokenId}`,
                tokenId: ctx.actor.tokenId,
                userId: ctx.actor.ownerUserId,
                publicCredential: ctx.actor.publicCredential,
              };

        try {
          if (request.data.routing)
            await assertTaskRoutingAuthority(db as Db, {
              projectId: ctx.projectId,
              actor: ctx.actor,
              taskId,
            });

          return await projectWrite({
            ...write,
            replay: async (tx, receipt) => {
              if (request.data.routing && author.kind === "project_token")
                await lockPublicTaskRoutingAuthority(tx, ctx.projectId, author);
              const q = schemaModule.taskQualifications;
              const [row] = await tx
                .select()
                .from(q)
                .where(
                  and(
                    eq(q.id, receipt.nativeId),
                    eq(q.projectId, ctx.projectId),
                    eq(q.taskId, taskId),
                  ),
                );

              if (!row)
                throw new MaisterError(
                  "CONFLICT",
                  "Original qualification no longer available",
                );

              return taskQualificationReceipt(row);
            },
            prepare: async () => {
              const prepared = await prepareTaskQualification(db as Db, {
                projectId: ctx.projectId,
                taskId,
                author,
                request: request.data,
              });

              return async (tx) => {
                const receipt = await prepared.apply(tx);

                if (
                  body.priority !== undefined ||
                  body.confidence !== undefined
                )
                  await setTaskQueueFields(tx, {
                    projectId: ctx.projectId,
                    taskId,
                    actor: socialActorForToken(ctx.actor),
                    queueFields: {
                      ...(body.priority !== undefined
                        ? { priority: body.priority }
                        : {}),
                      ...(body.confidence !== undefined
                        ? { triageConfidence: body.confidence }
                        : {}),
                    },
                  });

                return {
                  body: receipt,
                  effect: {
                    nativeId: receipt.qualificationId,
                    nativeKind: "qualification",
                    status: "stored",
                    httpStatus: author.kind === "agent_run" ? 202 : 200,
                    revision: receipt.qualificationRevision,
                  },
                };
              };
            },
          });
        } catch (error) {
          if (isMaisterError(error))
            return NextResponse.json(
              {
                code: error.code,
                message: error.message,
                ...(typeof error.details?.reason === "string"
                  ? { details: { reason: error.details.reason } }
                  : {}),
              },
              { status: httpStatusForExtCode(error.code) },
            );
          throw error;
        }
      }

      // ADR-112: `flag` is mutually exclusive with every verdict field —
      // a held duplicate / rejected intake carries no launch verdict.
      const flagged = body.flag === true;
      const verdictFieldsPresent = VERDICT_FIELDS.filter(
        (f) => body[f] !== undefined,
      );

      if (flagged && verdictFieldsPresent.length > 0) {
        return NextResponse.json(
          {
            code: "CONFIG",
            message: `flag is mutually exclusive with verdict fields (${verdictFieldsPresent.join(", ")})`,
          },
          { status: 422 },
        );
      }

      // ADR-112 / OpenAPI: `enqueue` arms the auto_launch_triaged tick — valid
      // when the flow resolves from EITHER this body OR the task's existing
      // flow_id (the task ends with a non-null flow_id). `enqueue` + `flag` is
      // excluded by the mutual-exclusion above.
      const enqueue = body.enqueue === true;
      // ADR-121 (F6): priority/confidence ride alongside whichever triage action
      // the agent performs (flag / verdict / pure update) — never gated by `flag`.
      // `null` = explicit clear (priority → 'normal', confidence → NULL); absent =
      // leave unchanged.
      const queueFields: QueueWriteFields = {};

      if (body.priority !== undefined) queueFields.priority = body.priority;
      if (body.confidence !== undefined) {
        queueFields.triageConfidence = body.confidence;
      }

      try {
        const actor = socialActorForToken(ctx.actor);

        return await projectWrite({
          ...write,
          replay: async (_tx, receipt) => ({
            ok: true,
            ...(receipt.reason ? { triageStatus: receipt.reason } : {}),
          }),
          apply: async (tx) => {
            const target = {
              taskId,
              projectId: ctx.projectId,
              actor,
              queueFields,
            };
            let triageStatus: string | undefined;

            if (flagged) {
              if (enqueue)
                throw new MaisterError("CONFIG", "enqueue requires a verdict");
              await applyTriageFlag(tx, target);
              triageStatus = "flagged";
            } else if (verdictFieldsPresent.length === 0 && !enqueue) {
              await setTaskQueueFields(tx, target);
            } else {
              if (enqueue && !body.flowId && !taskRows[0].flowId)
                throw new MaisterError(
                  "CONFIG",
                  "enqueue requires a verdict that yields a flowId (in the body or the task's existing flow)",
                );
              const verdict = await validateVerdictRefs(
                ctx.projectId,
                {
                  flowId: body.flowId,
                  runnerId: body.runnerId,
                  baseBranch: body.baseBranch,
                  targetBranch: body.targetBranch,
                  promotionMode: body.promotionMode,
                },
                tx,
              );

              await applyTriageVerdict(tx, { ...target, verdict, enqueue });
              const [updated] = await tx
                .select({ triageStatus: schemaModule.tasks.triageStatus })
                .from(schemaModule.tasks)
                .where(eq(schemaModule.tasks.id, taskId));

              triageStatus = updated.triageStatus ?? undefined;
            }

            return {
              body: { ok: true, ...(triageStatus ? { triageStatus } : {}) },
              effect: {
                nativeKind: "task_triage",
                nativeId: taskId,
                httpStatus: 200,
                status: "stored",
                ...(triageStatus ? { reason: triageStatus } : {}),
              },
            };
          },
        });
      } catch (err) {
        if (isMaisterError(err)) {
          return NextResponse.json(
            { code: err.code, message: err.message },
            { status: httpStatusForExtCode(err.code) },
          );
        }
        throw err;
      }
    },
  );
}
