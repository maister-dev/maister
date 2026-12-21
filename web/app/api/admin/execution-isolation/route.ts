import "server-only";

import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import pino from "pino";

import { requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { platformRuntimeSettings } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import {
  isolationState,
  readIsolationPatch,
  writePlatformIsolation,
} from "@/lib/execution-isolation/settings";

const log = pino({
  name: "api-admin-execution-isolation",
  level: process.env.LOG_LEVEL ?? "info",
});
const headers = { "Cache-Control": "private, no-store" };
const statuses: Readonly<Record<string, number>> = {
  UNAUTHENTICATED: 401,
  UNAUTHORIZED: 403,
  PASSWORD_CHANGE_REQUIRED: 403,
  ACCOUNT_INACTIVE: 403,
  CONFIG: 422,
  CONFLICT: 409,
  PRECONDITION: 409,
};

function refusal(error: unknown): NextResponse {
  if (isMaisterError(error) && statuses[error.code])
    return NextResponse.json(
      { code: error.code, message: error.message, details: error.details },
      { status: statuses[error.code], headers },
    );
  log.error(
    { errorType: error instanceof Error ? error.name : "unknown" },
    "execution isolation settings failed",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500, headers },
  );
}

export async function GET(): Promise<NextResponse> {
  try {
    await requireGlobalRole("admin");
    const [row] = await getDb()
      .select({
        isolationPolicy: platformRuntimeSettings.isolationPolicy,
        isolationRevision: platformRuntimeSettings.isolationRevision,
      })
      .from(platformRuntimeSettings)
      .where(eq(platformRuntimeSettings.id, "singleton"));

    return NextResponse.json(
      isolationState(row ?? { isolationRevision: 0n, isolationPolicy: null }),
      { headers },
    );
  } catch (error) {
    return refusal(error);
  }
}

export async function PATCH(request: Request): Promise<NextResponse> {
  try {
    const actor = await requireGlobalRole("admin");
    const patch = await readIsolationPatch(request);
    const state = await getDb().transaction((tx) =>
      writePlatformIsolation(tx, actor.id, patch),
    );

    log.info(
      { actorId: actor.id, revision: state.revision },
      "platform isolation settings updated",
    );

    return NextResponse.json(state, { headers });
  } catch (error) {
    return refusal(error);
  }
}
