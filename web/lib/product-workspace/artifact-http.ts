import "server-only";

import { NextResponse } from "next/server";

import { isMaisterError } from "@/lib/errors";

export function productPublicationError(error: unknown): NextResponse {
  if (!isMaisterError(error)) {
    return NextResponse.json(
      { code: "CRASH", message: "Publication failed" },
      { status: 500 },
    );
  }
  const status =
    error.code === "CONFIG"
      ? 400
      : error.code === "UNAUTHORIZED"
        ? 403
        : error.code === "UNAUTHENTICATED"
          ? 401
          : error.code === "CONFLICT"
            ? 409
            : error.code === "EXECUTOR_UNAVAILABLE"
              ? 503
              : 404;

  return NextResponse.json(
    { code: error.code, message: "Publication unavailable" },
    {
      status,
      headers: { "Cache-Control": "private, no-store" },
    },
  );
}
