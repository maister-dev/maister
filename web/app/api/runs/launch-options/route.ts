import "server-only";

import type { TaskLaunchRequest } from "@/lib/tasks/launch-schema";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { safeErrorCauseChain } from "../../../../../runtime/safe-error-cause";

import { requireActiveSession } from "@/lib/authz";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  assertInteractiveLaunchOrigin,
  readInteractiveLaunchPreview,
  taskLaunchErrorResponse,
} from "@/lib/tasks/launch-http";
import { loadLaunchOptions } from "@/lib/tasks/launch-options-read";
import { isIsolationLaunchReason } from "@/lib/tasks/launch-reason";
import { launchRefusal } from "@/lib/tasks/launch-resolution";
import {
  interactiveRunLaunchPreviewSchema,
  taskLaunchBodySchema,
} from "@/lib/tasks/launch-schema";

const log = pino({
  name: "api-runs-launch-options",
  level: process.env.LOG_LEVEL ?? "info",
});

const uuidParam = z.string().uuid();

const querySchema = z
  .object({
    taskId: uuidParam,
    editorTarget: z
      .string()
      .regex(/^(?:unassigned|(?:flow|agent):[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127})$/u)
      .optional(),
    flowId: uuidParam.optional(),
    executionHostId: uuidParam.optional(),
    placement: z.literal("anyEligible").optional(),
    branchCursor: z.string().min(1).max(512).optional(),
    runnerId: z.string().min(1).max(256).optional(),
    relaunchOfRunId: uuidParam.optional(),
    packageVersions: z.string().max(32768).optional(),
  })
  .strict()
  .refine((query) => !query.editorTarget || Object.keys(query).length === 2);

function packagePreviewSelection(
  raw: string | undefined,
): TaskLaunchRequest["packageVersions"] {
  if (raw === undefined) return undefined;
  try {
    return taskLaunchBodySchema.shape.packageVersions.parse(JSON.parse(raw));
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof z.ZodError))
      throw error;
    throw new MaisterError("CONFIG", "Choose valid existing package versions", {
      details: { reason: "launch_request_invalid", field: "packageVersions" },
    });
  }
}

function httpStatusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "CONFIG":
      return 422;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    case "EXECUTOR_UNAVAILABLE":
      return 503;
    default:
      return 500;
  }
}

function errorResponse(err: unknown): NextResponse {
  if (isMaisterError(err)) {
    return NextResponse.json(
      { code: err.code, message: err.message },
      {
        status: httpStatusForCode(err.code),
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  }

  log.error(
    { ...queryErrorDiagnostics(err), causeChain: safeErrorCauseChain(err) },
    "GET /api/runs/launch-options unhandled error",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500, headers: { "Cache-Control": "private, no-store" } },
  );
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();
    const query = req.nextUrl.searchParams;

    if ([...query.keys()].some((key) => query.getAll(key).length !== 1)) {
      throw new MaisterError(
        "CONFIG",
        "Launch options must not repeat query parameters",
      );
    }
    const parsed = querySchema.safeParse(Object.fromEntries(query));

    if (!parsed.success) {
      return NextResponse.json(
        {
          code: "CONFIG",
          message: "Invalid launch options query",
          details: { reason: "launch_options_invalid" },
        },
        { status: 400, headers: { "Cache-Control": "private, no-store" } },
      );
    }

    const { placement, ...values } = parsed.data;

    if (placement && values.executionHostId) {
      throw launchRefusal("launch_options_invalid", "CONFIG");
    }
    const selection = {
      ...values,
      ...(placement ? { placement: { kind: placement } } : {}),
      packageVersions: packagePreviewSelection(parsed.data.packageVersions),
    };
    const result = await loadLaunchOptions(user, selection);

    return NextResponse.json(result.options, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (err) {
    const response =
      isMaisterError(err) &&
      (err.details?.reason === "launch_not_found" ||
        isIsolationLaunchReason(err.details?.reason) ||
        ["flow_settings_enforcement_refused", "host_ineligible"].includes(
          String(err.details?.reason),
        ))
        ? taskLaunchErrorResponse(err)
        : errorResponse(err);

    response.headers.set("Cache-Control", "private, no-store");

    return response;
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();

    assertInteractiveLaunchOrigin(req);
    const parsed = interactiveRunLaunchPreviewSchema.safeParse(
      await readInteractiveLaunchPreview(req),
    );

    if (!parsed.success) {
      throw launchRefusal("launch_request_invalid", "CONFIG");
    }
    const result = await loadLaunchOptions(user, parsed.data);

    return NextResponse.json(result, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    const response = taskLaunchErrorResponse(error);

    response.headers.set("Cache-Control", "private, no-store");

    return response;
  }
}
