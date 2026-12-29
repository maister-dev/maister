import "server-only";

import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import pino from "pino";

import {
  extResourceNotFoundResponse,
  extRunUnavailableTo404,
  visibleRunProjectResolver,
} from "../../../ext-run-visibility";

import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { publicHitlRespondError } from "@/lib/hitl-response-error";
import { isSpecialPlanReview } from "@/lib/services/personal-hitl-review";
import { STRUCTURED_ASK_RESPONSE_MAX_BYTES } from "@/lib/hitl-response-contract";
import { structuredAskDeclaration } from "@/lib/structured-ask";
import {
  isJsonBodyTooLargeError,
  readBoundedJson,
} from "@/lib/http/bounded-json";
import {
  HUMAN_HITL_SCOPE,
  requiresPersonalHumanGrant,
} from "@/lib/services/human-hitl-authority";
import {
  assertScratchRunVisibleForActor,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";
import { respondToHitl } from "@/lib/services/hitl";
import { tokenAuditIdentity } from "@/lib/tokens/audit";
import {
  handleExt,
  httpStatusForExtCode,
  recordRequiredTokenAudit,
} from "@/lib/tokens/ext-handler";
import { actorUserIdForToken } from "@/lib/tokens/verify";
import { tokenHasExactScope } from "@/lib/tokens/scopes";
import { admitCompanyHitlRun } from "@/lib/runs/personal-hitl-reader";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { hitlRequests, runs } = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const ENDPOINT = "POST /api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/respond";
const SCOPE = "hitl:respond";
const HUMAN_SCOPE = HUMAN_HITL_SCOPE;
const LEGACY_RESPONSE_MAX_BYTES = 64 * 1024;
const log = pino({
  name: "ext-hitl-respond",
  level: process.env.LOG_LEVEL ?? "info",
});

const responseBodySchema = z.strictObject({
  optionId: z.string().min(1).optional(),
  response: z.unknown().optional(),
  confidence: z.unknown().optional(),
  additionalNote: z.string().optional(),
  reviewSourceFingerprint: z.string().optional(),
  reviewFeedbackFingerprint: z.string().optional(),
  chosenDisposition: z.enum(["resume", "new_attempt", "record_only"]).optional(),
});

type RouteParams = {
  params: Promise<{ runId: string; hitlRequestId: string }>;
};

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId, hitlRequestId } = await params;
  const db = getDb() as Db;

  let acceptanceAudited = false;

  return handleExt(
    req,
    {
      scopeLabel: SCOPE,
      endpoint: ENDPOINT,
      method: "POST",
      requireScope: true,
      successAuditInWork: true,
      hasCommittedWorkAudit: () => acceptanceAudited,
      allowGlobalActorWithoutProject: true,
      admitProjectlessResource: admitCompanyHitlRun(runId),
      resolveProjectId: visibleRunProjectResolver(runId),
      resolveScopeLabel: async ({ actor, db }) => {
        try {
          await assertScratchRunVisibleForActor(
            db,
            runId,
            actorUserIdForToken(actor),
          );
        } catch (err) {
          if (isRunUnavailableError(err)) return SCOPE;
          throw err;
        }
        const hitlRows = await db
          .select({ kind: hitlRequests.kind, schema: hitlRequests.schema })
          .from(hitlRequests)
          .where(
            and(
              eq(hitlRequests.id, hitlRequestId),
              eq(hitlRequests.runId, runId),
            ),
          );

        return requiresPersonalHumanGrant(
          hitlRows[0]?.kind,
          hitlRows[0]?.schema,
        )
          ? HUMAN_SCOPE
          : SCOPE;
      },
      db,
    },
    async (ctx) => {
      // Existence-hide: a run outside the token's project is indistinguishable
      // from a missing run (both 404).
      const runRows = await db
        .select({ id: runs.id, projectId: runs.projectId })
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

      try {
        await assertScratchRunVisibleForActor(
          db,
          runId,
          actorUserIdForToken(ctx.actor),
        );
      } catch (err) {
        const unavailable = extRunUnavailableTo404(err);

        if (unavailable) return unavailable;

        throw err;
      }

      // Existence-hide hitlRequest within this run.
      const hitlRows = await db
        .select({
          id: hitlRequests.id,
          kind: hitlRequests.kind,
          schema: hitlRequests.schema,
        })
        .from(hitlRequests)
        .where(
          and(
            eq(hitlRequests.id, hitlRequestId),
            eq(hitlRequests.runId, runId),
          ),
        );

      if (hitlRows.length === 0) {
        return NextResponse.json(
          { code: "NOT_FOUND", message: "hitl request not found" },
          { status: 404 },
        );
      }

      if (isSpecialPlanReview(hitlRows[0].schema)) {
        return NextResponse.json(
          {
            code: "PRECONDITION",
            message:
              "plan review gates require the authenticated Review Workspace",
          },
          { status: 409 },
        );
      }

      const hitlKind = hitlRows[0].kind as string;

      if (hitlKind === "decision_request") {
        return NextResponse.json(
          {
            code: "UNAUTHORIZED",
            message: "external tokens cannot answer plan decisions",
          },
          { status: 403 },
        );
      }
      const humanOnly = requiresPersonalHumanGrant(
        hitlKind,
        hitlRows[0].schema,
      );

      if (!ctx.projectId && !humanOnly)
        return NextResponse.json(
          {
            code: "UNAUTHORIZED",
            message:
              "This company decision requires its native browser surface",
          },
          { status: 403 },
        );
      const scopeUsed = humanOnly ? HUMAN_SCOPE : SCOPE;
      const actor =
        humanOnly &&
        ctx.actor.tokenKind === "user" &&
        ctx.actor.ownerUserId !== null &&
        ctx.actor.projectId === null &&
        tokenHasExactScope(ctx.actor.scopes, HUMAN_SCOPE)
          ? {
              kind: "user" as const,
              userId: ctx.actor.ownerUserId,
              label: ctx.actor.actorLabel,
              preauthorizedProjectId: ctx.projectId,
              personalTokenId: ctx.actor.tokenId,
            }
          : {
              kind: "api_token" as const,
              publicCredential: ctx.actor.publicCredential,
              tokenId: ctx.actor.tokenId,
              projectId: ctx.projectId,
              label: ctx.actor.actorLabel,
              ownerUserId: ctx.actor.ownerUserId,
            };

      try {
        const structured =
          structuredAskDeclaration(hitlRows[0].schema) !== undefined;
        let raw: unknown;

        if (structured) {
          raw = await readBoundedJson(req, STRUCTURED_ASK_RESPONSE_MAX_BYTES);
        } else {
          try {
            raw = await readBoundedJson(
              req,
              LEGACY_RESPONSE_MAX_BYTES,
              undefined,
              { requireContentType: false },
            );
          } catch (parseErr) {
            if (isJsonBodyTooLargeError(parseErr)) throw parseErr;
            raw = undefined;
          }
        }
        const parsed = responseBodySchema.safeParse(raw);

        if (!parsed.success)
          return NextResponse.json(
            { code: "CONFIG", message: "Invalid HITL response body" },
            { status: 400 },
          );

        return await respondToHitl(
          {
            runId,
            hitlRequestId,
            body: parsed.data,
            bodyKeys: Object.keys(raw as object),
          },
          actor,
          {
            db,
            wakeFlowQueue: () =>
              after(async () => {
                const { promoteNextPending } = await import("@/lib/scheduler");

                await promoteNextPending({ db, pool: "flow" });
              }),
            onAcceptanceAuditCommitted: () => {
              acceptanceAudited = true;
            },
            recordSuccessAudit: (tx, statusCode) =>
              recordRequiredTokenAudit(
                {
                  ...tokenAuditIdentity(ctx.actor),
                  projectId: ctx.projectId || null,
                  scopeUsed,
                  endpoint: ENDPOINT,
                  method: "POST",
                  result: "ok",
                  statusCode,
                  ...(actor.kind === "user"
                    ? {
                        humanAnswer: {
                          targetKind: "hitl",
                          targetId: hitlRequestId,
                          ownerUserId: actor.userId,
                        },
                      }
                    : {}),
                },
                tx,
              ),
          },
        );
      } catch (err) {
        const unavailable = extRunUnavailableTo404(err);

        if (unavailable) return unavailable;
        if (isMaisterError(err)) {
          // Genuine-absence (run/hitl not found) is already existence-hidden as
          // 404 by the pre-checks above. A service-thrown PRECONDITION here is
          // only the transient race / server-inconsistency flavor ("row vanished
          // mid-transaction", "project slug not found"), so it must fall through
          // to httpStatusForExtCode (409 — retryable), NOT a terminal 404.
          const status =
            err.details?.reason === "json_body_too_large"
              ? 413
              : err.code === "UNAUTHORIZED"
                ? 403
                : err.code === "CONFIG" &&
                    structuredAskDeclaration(hitlRows[0].schema) !== undefined
                  ? 400
                  : err.code === "NEEDS_INPUT"
                  ? 422
                  : httpStatusForExtCode(err.code);
          const responseBody = publicHitlRespondError(err);

          log.warn(
            {
              runId,
              hitlRequestId,
              code: err.code,
              status,
              details: responseBody.details,
            },
            "respond error",
          );

          return NextResponse.json(responseBody, { status });
        }

        throw err;
      }
    },
  );
}
