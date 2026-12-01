import "server-only";

import type { MaisterError, MaisterErrorCode } from "@/lib/errors";

import { NextResponse } from "next/server";

export function statusForErrorCode(code: MaisterErrorCode): number {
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
    default:
      return 500;
  }
}

export function typedErrorResponse(
  error: MaisterError,
  allowReason?: (code: MaisterErrorCode, reason: unknown) => reason is string,
): NextResponse {
  const reason = error.details?.reason;

  return NextResponse.json(
    {
      code: error.code,
      message: error.message,
      ...(allowReason?.(error.code, reason) ? { details: { reason } } : {}),
    },
    { status: statusForErrorCode(error.code) },
  );
}

export function adminErrorResponse(
  error: MaisterError,
  allowReason: (code: MaisterErrorCode, reason: unknown) => reason is string,
): NextResponse {
  return typedErrorResponse(error, allowReason);
}
