import "server-only";

import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import {
  extResourceNotFoundResponse,
  extRunUnavailableTo404,
  visibleRunProjectResolver,
} from "../ext-run-visibility";

import { sendAgentMessage } from "@/lib/agents/launch";
import {
  isJsonBodyTooLargeError,
  readBoundedJson,
} from "@/lib/http/bounded-json";
import { getDb } from "@/lib/db/client";
import {
  agentTurns,
  librarianOperations,
  runMessages,
  runs,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { refreshSucceededLibrarianReceipt } from "@/lib/librarian/operations";
import { sendScratchUserMessage } from "@/lib/scratch-runs/service";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";
import { tokenAuditIdentity } from "@/lib/tokens/audit";
import {
  handleExt,
  httpStatusForExtCode,
  recordRequiredTokenAudit,
} from "@/lib/tokens/ext-handler";
import { admitOperatorMessage } from "@/lib/tokens/operator-admission";
import { projectWrite, publicWrite } from "@/lib/tokens/project-write";
import { actorUserIdForToken } from "@/lib/tokens/verify";

const ENDPOINT = "POST /api/v1/ext/runs/[runId]/operator-message";
const bodySchema = z
  .object({ message: z.string().min(1).max(60_000) })
  .strict();
const log = pino({
  name: "librarian.operator-message",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;
  const db = getDb();

  return handleExt(
    req,
    {
      scopeLabel: "runs:message",
      endpoint: ENDPOINT,
      method: "POST",
      admitLibrarian: true,
      resolveProjectId: visibleRunProjectResolver(runId),
      checkPublicAction: true,
      successAuditInWork: true,
      idempotency: {
        kind: "run_operator_message",
        target: { runId },
        parseBody: async (request) =>
          bodySchema.parse(
            await readBoundedJson(request, 256 * 1024, undefined, {
              requireContentType: false,
            }),
          ),
      },
      db,
    },
    async (ctx) => {
      const [run] = await db
        .select({
          id: runs.id,
          runKind: runs.runKind,
        })
        .from(runs)
        .where(and(eq(runs.id, runId), eq(runs.projectId, ctx.projectId)));

      if (!run) {
        return extResourceNotFoundResponse();
      }

      if (run.runKind === "scratch") {
        try {
          const auth = await authorizeProjectScratchRun(
            db,
            runId,
            actorUserIdForToken(ctx.actor),
            "operateScratchRun",
          );

          if (
            ctx.actor.ownerUserId &&
            auth.createdByUserId !== ctx.actor.ownerUserId
          ) {
            return extResourceNotFoundResponse();
          }
        } catch (err) {
          const unavailable = extRunUnavailableTo404(err);

          if (unavailable) return unavailable;
          if (isMaisterError(err)) {
            return NextResponse.json(
              { code: err.code, message: err.message, details: err.details },
              { status: httpStatusForExtCode(err.code) },
            );
          }
          throw err;
        }
      }

      if (!ctx.actor.ownerUserId) {
        return NextResponse.json(
          {
            code: "UNAUTHORIZED",
            message: "operator message requires a user owner",
          },
          { status: 403 },
        );
      }

      let body: z.infer<typeof bodySchema>;

      try {
        body = bodySchema.parse(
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

      let committedReceipt: {
        runId: string;
        messageId: string;
        outcome: "queued";
      } | null = null;

      const auditAccepted = async (
        tx: unknown,
        receipt: { runId: string; messageId: string; outcome: "queued" },
      ): Promise<void> => {
        committedReceipt = receipt;
        await recordRequiredTokenAudit(
          {
            ...tokenAuditIdentity(ctx.actor),
            projectId: ctx.projectId,
            scopeUsed: "runs:message",
            endpoint: ENDPOINT,
            method: "POST",
            result: "ok",
            statusCode: 202,
            operationId: ctx.operationId,
            operation: ctx.operationId
              ? {
                  id: ctx.operationId,
                  result: { statusCode: 202, body: receipt },
                }
              : undefined,
          },
          tx,
        );
      };

      try {
        const operation = {
          db,
          request: req,
          context: ctx,
          endpoint: ENDPOINT,
          body,
          kind: "extSendOperatorMessage" as const,
          destination: `/api/v1/ext/runs/${encodeURIComponent(runId)}/operator-message`,
        };
        const write = publicWrite(operation);
        const owner = ctx.actor.ownerUserId;

        if (write && (run.runKind === "scratch" || run.runKind === "agent"))
          return await admitOperatorMessage({
            db,
            write,
            context: ctx,
            runId,
            endpoint: ENDPOINT,
            nativeKind:
              run.runKind === "scratch" ? "scratch_message" : "agent_turn",
            send: (key, reserveMessage) =>
              run.runKind === "scratch"
                ? sendScratchUserMessage({
                    runId,
                    body: { content: body.message, attachments: [] },
                    operatorUserId: owner,
                    viaOperationId: key,
                    reserveMessage,
                  })
                : sendAgentMessage(runId, body.message, {
                    db,
                    requestKey: key,
                    requestedByUserId: owner,
                    reserveMessage,
                  }),
          });

        if (run.runKind === "flow") {
          const receipt = {
            runId,
            outcome: "refused_requires_rework",
            reason:
              "Use the run's node interrupt or rework controls to change an active Flow.",
          };

          return await projectWrite({
            ...operation,
            replay: async () => receipt,
            apply: async () => ({
              body: receipt,
              effect: {
                nativeKind: "flow",
                nativeId: runId,
                httpStatus: 202,
                status: "refused_requires_rework",
              },
            }),
          });
        }

        if (run.runKind === "scratch") {
          const sent = await sendScratchUserMessage({
            runId,
            body: { content: body.message, attachments: [] },
            operatorUserId: ctx.actor.ownerUserId,
            viaOperationId: ctx.operationId,
            recordAccepted: async (tx, messageId) =>
              auditAccepted(tx, { runId, messageId, outcome: "queued" }),
          });
          const receipt = {
            runId,
            messageId: sent.messageId,
            outcome: sent.delivery === "queued" ? "queued" : "delivered",
          };

          if (ctx.operationId) {
            await refreshSucceededLibrarianReceipt(
              {
                id: ctx.operationId,
                result: { statusCode: 202, body: receipt },
              },
              db,
            );
          }
          log.info(
            { runId, runKind: run.runKind, outcome: receipt.outcome },
            "operator message outcome",
          );

          return NextResponse.json(receipt, { status: 202 });
        }

        if (run.runKind === "agent") {
          const sent = await sendAgentMessage(runId, body.message, {
            db,
            requestKey: ctx.operationId,
            requestedByUserId: ctx.actor.ownerUserId,
            recordAccepted: async (tx, turn) =>
              auditAccepted(tx, {
                runId,
                messageId: turn.id,
                outcome: "queued",
              }),
          });
          const receipt = {
            runId,
            messageId: sent.messageId,
            outcome: sent.delivery === "queued" ? "queued" : "delivered",
          };

          if (ctx.operationId) {
            await refreshSucceededLibrarianReceipt(
              {
                id: ctx.operationId,
                result: { statusCode: 202, body: receipt },
              },
              db,
            );
          }
          log.info(
            { runId, runKind: run.runKind, outcome: receipt.outcome },
            "operator message outcome",
          );

          return NextResponse.json(receipt, { status: 202 });
        }

        return NextResponse.json(
          {
            code: "PRECONDITION",
            message: "run kind cannot receive operator messages",
          },
          { status: 409 },
        );
      } catch (err) {
        const committed = committedReceipt as {
          runId: string;
          messageId: string;
          outcome: "queued";
        } | null;

        if (!ctx.operationId && committed) {
          const persisted =
            run.runKind === "scratch"
              ? await db
                  .select({ id: runMessages.id })
                  .from(runMessages)
                  .where(
                    and(
                      eq(runMessages.id, committed.messageId),
                      eq(runMessages.runId, runId),
                    ),
                  )
                  .limit(1)
              : await db
                  .select({ id: agentTurns.id })
                  .from(agentTurns)
                  .where(
                    and(
                      eq(agentTurns.id, committed.messageId),
                      eq(agentTurns.runId, runId),
                    ),
                  )
                  .limit(1);

          if (persisted.length > 0) {
            log.warn(
              { runId, messageId: committed.messageId },
              "operator message committed before post-commit dispatch failure; returning accepted receipt",
            );

            return NextResponse.json(committed, { status: 202 });
          }
        }
        if (ctx.operationId) {
          const [operation] = await db
            .select({
              status: librarianOperations.status,
              result: librarianOperations.result,
            })
            .from(librarianOperations)
            .where(eq(librarianOperations.id, ctx.operationId));

          const storedResult = z
            .object({
              statusCode: z.number().int(),
              body: z.record(z.string(), z.unknown()),
            })
            .safeParse(operation?.result);

          if (operation?.status === "succeeded" && storedResult.success) {
            log.warn(
              { runId, operationId: ctx.operationId, error: err },
              "operator message delivery failed after acceptance",
            );

            return NextResponse.json(storedResult.data.body, {
              status: storedResult.data.statusCode,
            });
          }
        }
        const unavailable = extRunUnavailableTo404(err);

        if (unavailable) return unavailable;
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
