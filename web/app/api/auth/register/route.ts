import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { typedErrorResponse } from "@/lib/api/admin-error-response";
import {
  isLocalLoginEnabled,
  isLocalRegistrationEnabled,
} from "@/lib/auth/config";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { registerPendingUser } from "@/lib/users";

const log = pino({
  name: "api-auth-register",
  level: process.env.LOG_LEVEL ?? "info",
});

const registerBodySchema = z.object({
  name: z.string().min(1).max(120),
  email: z.string().email(),
  password: z.string().min(12),
});

function isRegisterErrorReason(
  code: string,
  reason: unknown,
): reason is "local_registration_disabled" {
  return code === "UNAUTHORIZED" && reason === "local_registration_disabled";
}

function errorResponse(err: unknown): NextResponse {
  if (isMaisterError(err)) {
    return typedErrorResponse(err, isRegisterErrorReason);
  }

  log.error(
    { err: err instanceof Error ? err.message : String(err) },
    "register user unhandled error",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

async function parseJson(req: NextRequest): Promise<unknown> {
  try {
    return await req.json();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    throw new MaisterError("CONFIG", `invalid JSON body: ${message}`);
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!isLocalLoginEnabled() || !isLocalRegistrationEnabled()) {
    log.warn("local registration rejected: disabled by auth configuration");

    return errorResponse(
      new MaisterError("UNAUTHORIZED", "Local registration is disabled", {
        details: { reason: "local_registration_disabled" },
      }),
    );
  }

  const body = await parseJson(req).catch(errorResponse);

  if (body instanceof NextResponse) {
    return body;
  }

  const parsed = registerBodySchema.safeParse(body);

  if (!parsed.success) {
    return errorResponse(
      new MaisterError("CONFIG", `invalid POST body: ${parsed.error.message}`),
    );
  }

  try {
    const result = await registerPendingUser(parsed.data);

    return NextResponse.json({ status: result.status }, { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}
