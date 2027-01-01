import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import {
  maisterErrorBody,
  runUnavailableTo404,
} from "../workbench-lifecycle/route-utils";

import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { branchNameSchema } from "@/lib/git-ref-names";
import { isJsonBodyTooLargeError, readBoundedJson } from "@/lib/http/bounded-json";
import { deliveryPolicyOverrideSchema } from "@/lib/runs/delivery-policy";
import { promoteRun } from "@/lib/runs/promote";
import { existingBranchUpdateConfirmationSchema } from "@/lib/workbench-git/branch-continuation";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";

const log = pino({
  name: "api-run-promote",
  level: process.env.LOG_LEVEL ?? "info",
});

const promoteBodySchema = z
  .object({
    mode: z.enum(["local_merge", "rebase_merge", "pull_request"]).optional(),
    deliveryPolicyOverride: deliveryPolicyOverrideSchema.optional(),
    targetBranch: z.string().min(1).max(255).optional(),
    freshBranchName: branchNameSchema.optional(),
    reviewedTargetCommit: z.string().min(7).max(64).optional(),
    reviewedSource: z
      .strictObject({
        head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
        fingerprint: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      })
      .optional(),
    allowTargetDrift: z.boolean().optional(),
    // ADR-141: opt-in one-click chaining for a resolver-backed
    // ai_rebase_merge conflict (default OFF → two-step).
    autoFinalize: z.boolean().optional(),
    // ADR-257 (P9 / T45-T47): explicit fresh confirmation for updating a
    // verified predecessor's existing remote branch and/or original open PR.
    confirmExistingBranchUpdate:
      existingBranchUpdateConfirmationSchema.optional(),
  })
  .strict();

type PromoteBody = z.infer<typeof promoteBodySchema>;
type RouteParams = { params: Promise<{ runId: string }> };

function httpStatusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "CONFIG":
      return 400;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    case "EXECUTOR_UNAVAILABLE":
      return 503;
    default:
      return 500;
  }
}

function errorResponse(err: unknown, runId: string): NextResponse {
  const unavailable = runUnavailableTo404(err);

  if (unavailable) return unavailable;
  if (isMaisterError(err)) {
    return NextResponse.json(maisterErrorBody(err), {
      status: isJsonBodyTooLargeError(err) ? 413 : httpStatusForCode(err.code),
    });
  }
  log.error(
    { runId, ...queryErrorDiagnostics(err) },
    "POST /api/runs/[runId]/promote",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const sessionUser = await requireActiveSession();
    const auth = await authorizeProjectScratchRun(
      getDb(),
      runId,
      sessionUser.id,
      "promoteRun",
      { allowMissingScratchRowForNonScratch: true, authMode: "session" },
    );

    if (!auth.projectId) {
      throw unavailableScratchRun();
    }

    assertInteractiveLaunchOrigin(req);
    // Parsed AFTER auth + visibility gates — unauthorized or unavailable runs
    // fail closed before body schema errors leak run existence.
    let body: PromoteBody;

    try {
      body = promoteBodySchema.parse(
        await readBoundedJson(req, 16 * 1024, undefined, { requireContentType: false }),
      );
    } catch (err) {
      if (isMaisterError(err)) throw err;
      return errorResponse(
        new MaisterError(
          "CONFIG",
          `invalid POST body: ${(err as Error).message}`,
        ),
        runId,
      );
    }

    const result = await promoteRun(runId, body, {
      sessionUser,
      authorize: async (projectId: string) => {
        if (projectId !== auth.projectId) throw unavailableScratchRun();
        await requireProjectAction(projectId, "promoteRun");
        if (body.reviewedSource)
          await requireProjectAction(projectId, "readRepoFiles");
      },
    });

    return NextResponse.json(result);
  } catch (err) {
    return errorResponse(err, runId);
  }
}
