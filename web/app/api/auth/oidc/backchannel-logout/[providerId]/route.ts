import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import { readBoundedUtf8Body } from "@/lib/auth/http-body";
import {
  handleBackchannelLogout,
  isBackchannelLogoutEnabledForProvider,
} from "@/lib/auth/oidc-backchannel-logout";

const log = pino({
  name: "api-auth-backchannel-logout",
  level: process.env.LOG_LEVEL ?? "info",
});

const MAX_BODY_BYTES = 16 * 1024;
const FORM_URLENCODED_RE = /^application\/x-www-form-urlencoded(?:\s*;|$)/i;
const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ providerId: string }> },
): Promise<NextResponse> {
  const { providerId } = await context.params;

  if (!isBackchannelLogoutEnabledForProvider(providerId)) {
    return NextResponse.json(
      { error: "not_found" },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  const contentType = req.headers.get("content-type")?.trim() ?? "";

  if (!FORM_URLENCODED_RE.test(contentType)) {
    return NextResponse.json(
      { error: "invalid_request" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const contentLengthHeader = req.headers.get("content-length");

  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);

    if (
      !Number.isFinite(contentLength) ||
      contentLength < 0 ||
      contentLength > MAX_BODY_BYTES
    ) {
      return NextResponse.json(
        { error: "invalid_request" },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
  }

  const rawBody = await readBoundedUtf8Body(req.body, MAX_BODY_BYTES);

  if (rawBody === null) {
    log.warn(
      { providerId, maxBytes: MAX_BODY_BYTES },
      "[FIX:bcl-body-cap] rejected oversized backchannel logout body",
    );

    return NextResponse.json(
      { error: "invalid_request" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const formParams = new URLSearchParams(rawBody);
  const logoutToken = formParams.get("logout_token") ?? "";

  try {
    const result = await handleBackchannelLogout(providerId, logoutToken);

    if (!result.ok) {
      return NextResponse.json(
        { error: result.status === 404 ? "not_found" : "invalid_request" },
        { status: result.status, headers: NO_STORE_HEADERS },
      );
    }

    return new NextResponse(null, { status: 200, headers: NO_STORE_HEADERS });
  } catch (err) {
    log.error(
      {
        providerId,
        errorType: err instanceof Error ? err.name : typeof err,
      },
      "[FIX:bcl-error-handler] unexpected backchannel logout failure",
    );

    return NextResponse.json(
      { error: "server_error" },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}
