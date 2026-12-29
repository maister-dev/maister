import "server-only";

import { and, eq } from "drizzle-orm";
import { after, NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { runUnavailableTo404 } from "../../../workbench-lifecycle/route-utils";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { assertCompanyRunReadAccess } from "@/lib/agents/company-run-read-access";
import { hitlRequests, runs } from "@/lib/db/schema";
import { getDb } from "@/lib/db/client";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { publicHitlRespondError } from "@/lib/hitl-response-error";
import { STRUCTURED_ASK_RESPONSE_MAX_BYTES } from "@/lib/hitl-response-contract";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { structuredAskDeclaration } from "@/lib/structured-ask";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";
import { respondToHitl } from "@/lib/services/hitl";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

const log = pino({
  name: "api-hitl",
  level: process.env.LOG_LEVEL ?? "info",
});

const bodySchema = z
  .object({
    optionId: z.string().min(1).optional(),
    response: z.unknown().optional(),
    // M17 ADR-054: responder self-reported confidence in [0,1].
    // Validation happens in the service layer (resolveConfidence → 422 NEEDS_INPUT).
    confidence: z.unknown().optional(),
    additionalNote: z.string().optional(),
    retryDelivery: z.literal(true).optional(),
    // Cost-budget governance (ADR-101): raised token ceiling for a budget_breach
    // "raise" decision. Transport-only — re-validated fail-closed (positive int >
    // breached limit) in handleBudgetBreachResponse. Omitting it here lets
    // z.object() strip the client's field, so the service sees undefined and every
    // Raise fails PRECONDITION. (budget_breach is human-actor-only, so the ext
    // route never reaches this branch and needs no equivalent field.)
    raiseTo: z.number().int().positive().optional(),
    // ADR-125 budget discard/drop compatibility alias. The service canonicalizes
    // this with response.dropWorkspace after deriving the HITL kind from DB state.
    dropWorkspace: z.boolean().optional(),
    // ADR-138: opaque values from the side-effect-free review preview. The
    // service accepts them only for a first review-rework claim and rejects any
    // other review-rework transport fields after it knows the stored gate kind.
    reviewSourceFingerprint: z.string().optional(),
    reviewFeedbackFingerprint: z.string().optional(),
    // ADR-256: chosen disposition for versioned assigned primary agent_question.
    chosenDisposition: z.enum(["resume", "new_attempt", "record_only"]).optional(),
  })
  .passthrough();

function errorResponse(
  err: unknown,
  ctx: { runId: string; hitlRequestId: string },
): NextResponse {
  const unavailable = runUnavailableTo404(err);

  if (unavailable) {
    log.warn(
      { ...ctx, code: "PRECONDITION", reason: "run_unavailable", status: 404 },
      "respond error",
    );

    return unavailable;
  }
  if (isMaisterError(err)) {
    const status =
      err.details?.reason === "json_body_too_large"
        ? 413
        : httpStatusForCode(err.code);
    const body = publicHitlRespondError(err);

    log.warn(
      {
        ...ctx,
        code: err.code,
        message: err.message,
        status,
        details: body.details,
      },
      "respond error",
    );

    return NextResponse.json(body, { status });
  }
  log.error(
    { ...ctx, ...queryErrorDiagnostics(err) },
    "respond unhandled error",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

function httpStatusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    case "EXECUTOR_UNAVAILABLE":
      return 503;
    case "HITL_TIMEOUT":
      return 410;
    case "CONFIG":
      return 400;
    case "NEEDS_INPUT":
      return 422;
    // Supervisor rejected the delivery at the protocol level — terminal upstream
    // failure, distinct from a generic 500 or a retryable 503.
    case "ACP_PROTOCOL":
      return 502;
    default:
      return 500;
  }
}

type RouteParams = {
  params: Promise<{ runId: string; hitlRequestId: string }>;
};

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId, hitlRequestId } = await params;

  try {
    // Auth-first: authenticate AND clear the forced-password-change gate
    // BEFORE any resource lookup, so unauthenticated or must-change callers
    // cannot probe HITL/run existence via PRECONDITION shape-leaks. Project
    // membership is enforced below, once projectId is derived from the run row.
    const sessionUser = await requireActiveSession();

    // FIXME(any): narrow the HITL service injection seam to its operations.
    const db = getDb() as any;
    const [owner] = await db
      .select({
        schema: hitlRequests.schema,
        runKind: runs.runKind,
        projectId: runs.projectId,
        companyId: runs.companyId,
      })
      .from(hitlRequests)
      .innerJoin(runs, eq(runs.id, hitlRequests.runId))
      .where(and(eq(hitlRequests.id, hitlRequestId), eq(runs.id, runId)));

    if (owner?.runKind === "scratch" && owner.projectId) {
      await authorizeProjectScratchRun(
        db,
        runId,
        sessionUser.id,
        "answerHitl",
        {
          authMode: "session",
        },
      );
    }
    const structured = structuredAskDeclaration(owner?.schema) !== undefined;

    if (structured) {
      if (owner.projectId && owner.runKind !== "scratch")
        await requireProjectAction(owner.projectId, "answerHitl");
      else if (owner.companyId)
        await assertCompanyRunReadAccess(db, sessionUser.id, runId);
    }

    let body: z.infer<typeof bodySchema>;
    let bodyKeys: string[];

    try {
      const rawBody: unknown = structured
        ? await readBoundedJson(req, STRUCTURED_ASK_RESPONSE_MAX_BYTES)
        : await req.json();

      body = bodySchema.parse(rawBody);
      bodyKeys =
        rawBody !== null &&
        typeof rawBody === "object" &&
        !Array.isArray(rawBody)
          ? Object.keys(rawBody)
          : [];
    } catch (err) {
      if (isMaisterError(err)) throw err;

      return errorResponse(
        new MaisterError(
          "CONFIG",
          `invalid response body: ${(err as Error).message}`,
        ),
        { runId, hitlRequestId },
      );
    }

    const label = sessionUser.name ?? sessionUser.email ?? sessionUser.id;
    const isRestart = body.optionId === "restart";

    if (isRestart) assertInteractiveLaunchOrigin(req);

    return await respondToHitl(
      { runId, hitlRequestId, body, bodyKeys },
      { kind: "user", userId: sessionUser.id, label },
      {
        db,
        wakeFlowQueue: () =>
          after(async () => {
            const { promoteNextPending } = await import("@/lib/scheduler");

            await promoteNextPending({ db, pool: "flow" });
          }),
        ...(isRestart
          ? { restartPrincipal: await interactiveTaskLaunchPrincipal() }
          : {}),
      },
    );
  } catch (err) {
    return errorResponse(err, { runId, hitlRequestId });
  }
}
