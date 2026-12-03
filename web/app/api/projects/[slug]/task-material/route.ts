import { NextResponse } from "next/server";
import pino from "pino";

import { requireActiveSession } from "@/lib/authz";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import {
  attachProductTaskMaterial,
  productTaskMaterialSchema,
} from "@/lib/product-workspace/task-material";
import { SCRATCH_SHARE_CONFIRMATION_REQUIRED } from "@/lib/scratch-runs/visibility-contract";

const log = pino({
  name: "product-task-material-http",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function POST(
  request: Request,
  {
    params,
  }: {
    params: Promise<{ slug: string }>;
  },
): Promise<Response> {
  try {
    await requireActiveSession();
    const { slug } = await params;
    const input = productTaskMaterialSchema.safeParse(
      await readBoundedJson(request, 65_536),
    );

    if (!input.success)
      throw new MaisterError("CONFIG", "Invalid task material selection");
    const {
      created,
      replayed: _replayed,
      ...receipt
    } = await attachProductTaskMaterial(slug, input.data);

    return NextResponse.json(receipt, {
      status: created ? 201 : 200,
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    const code = isMaisterError(error) ? error.code : "CRASH";
    const cause = error instanceof Error ? error.cause : undefined;

    log.warn(
      {
        code,
        databaseCode:
          typeof cause === "object" && cause !== null && "code" in cause
            ? cause.code
            : undefined,
        databaseConstraint:
          typeof cause === "object" && cause !== null && "constraint" in cause
            ? cause.constraint
            : undefined,
        errorType: error instanceof Error ? error.name : typeof error,
      },
      "Task material write refused",
    );
    const status =
      code === "UNAUTHENTICATED"
        ? 401
        : [
              "UNAUTHORIZED",
              "ACCOUNT_INACTIVE",
              "PASSWORD_CHANGE_REQUIRED",
            ].includes(code)
          ? 403
          : code === "PRECONDITION"
            ? 404
            : code === "CONFLICT"
              ? 409
              : code === "CONFIG"
                ? 422
                : 500;

    const reason = isMaisterError(error) ? error.details?.reason : undefined;

    return NextResponse.json(
      {
        code,
        message: "Task material unavailable",
        ...(reason === "discussion_selection_changed" ||
        reason === "run_write_busy" ||
        reason === SCRATCH_SHARE_CONFIRMATION_REQUIRED
          ? { reason }
          : {}),
      },
      { status, headers: { "Cache-Control": "private, no-store" } },
    );
  }
}
