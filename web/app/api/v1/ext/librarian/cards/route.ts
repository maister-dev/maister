import "server-only";

import { eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";

import { readVaultJson } from "@/lib/agent-memory-vault/http";
import { getDb } from "@/lib/db/client";
import { librarianTurns } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import {
  librarianCardProposalSchema,
  proposeLibrarianCard,
} from "@/lib/librarian/cards";
import {
  assertScratchRunVisibleForActor,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";
import { tokenAuditIdentity } from "@/lib/tokens/audit";
import {
  handleExt,
  httpStatusForExtCode,
  recordRequiredTokenAudit,
} from "@/lib/tokens/ext-handler";
import { replayTaskSelection } from "@/lib/librarian/task-selection";
import { actorUserIdForToken } from "@/lib/tokens/verify";

const ENDPOINT = "POST /api/v1/ext/librarian/cards";

export async function POST(req: NextRequest): Promise<NextResponse> {
  const db = getDb();

  return handleExt(
    req,
    {
      scopeLabel: "librarian:cards",
      endpoint: ENDPOINT,
      method: "POST",
      allowGlobalActorWithoutProject: true,
      admitLibrarian: true,
      successAuditInWork: true,
      idempotency: {
        kind: "card_propose",
        target: { route: "/api/v1/ext/librarian/cards" },
        parseBody: async (request, turnId) => {
          const proposal = librarianCardProposalSchema.parse(
            await readVaultJson(request),
          );

          return proposal.action === "task_files"
            ? { proposal, turnId }
            : proposal;
        },
        projectReplay: async (body, tokenId, operationId, original) =>
          body && typeof body === "object" && "turnId" in body
            ? replayTaskSelection(db, tokenId, operationId)
            : original,
      },
      db,
    },
    async (ctx) => {
      if (
        ctx.actor.tokenKind !== "librarian" ||
        !ctx.actor.ownerUserId ||
        !ctx.actor.librarianTurnId
      ) {
        return NextResponse.json(
          {
            code: "UNAUTHORIZED",
            message: "only a running librarian turn can propose a card",
          },
          { status: 403 },
        );
      }

      try {
        const proposal = librarianCardProposalSchema.parse(
          await readVaultJson(req),
        );

        if ("runId" in proposal && typeof proposal.runId === "string") {
          await assertScratchRunVisibleForActor(
            db,
            proposal.runId,
            actorUserIdForToken(ctx.actor),
          );
        }

        const [turn] = await db
          .select({
            conversationId: librarianTurns.conversationId,
            segmentId: librarianTurns.segmentId,
          })
          .from(librarianTurns)
          .where(eq(librarianTurns.id, ctx.actor.librarianTurnId));

        if (!turn) {
          return NextResponse.json(
            { code: "PRECONDITION", message: "librarian turn is unavailable" },
            { status: 409 },
          );
        }

        const result = await proposeLibrarianCard(
          {
            conversationId: turn.conversationId,
            segmentId: turn.segmentId,
            ownerUserId: ctx.actor.ownerUserId,
            turnId: ctx.actor.librarianTurnId,
            tokenId: ctx.actor.tokenId,
            proposal,
            operationId: ctx.operationId,
            recordCreated: async (tx, cardId, selection) => {
              const receipt = {
                cardId,
                status: selection ? "selected" : "pending",
                selection,
              };

              await recordRequiredTokenAudit(
                {
                  ...tokenAuditIdentity(ctx.actor),
                  projectId: null,
                  scopeUsed: "librarian:cards",
                  endpoint: ENDPOINT,
                  method: "POST",
                  result: "ok",
                  statusCode: 201,
                  operationId: ctx.operationId,
                  operation: ctx.operationId
                    ? {
                        id: ctx.operationId,
                        result: { statusCode: 201, body: receipt },
                      }
                    : undefined,
                },
                tx,
              );
            },
          },
          db,
        );

        return NextResponse.json(
          {
            cardId: result.cardId,
            status: result.selection ? "selected" : "pending",
            selection: result.selection,
          },
          { status: 201 },
        );
      } catch (err) {
        if (isMaisterError(err) && isRunUnavailableError(err)) {
          return NextResponse.json(
            { code: err.code, message: err.message, details: err.details },
            { status: 404 },
          );
        }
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
