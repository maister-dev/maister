import "server-only";

import { NextRequest, NextResponse } from "next/server";

import {
  handleBackchannelLogout,
  isBackchannelLogoutEnabledForProvider,
} from "@/lib/auth/oidc-backchannel-logout";

const MAX_BODY_BYTES = 16 * 1024;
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

  const contentType = req.headers.get("content-type") ?? "";

  if (
    !contentType.toLowerCase().includes("application/x-www-form-urlencoded")
  ) {
    return NextResponse.json(
      { error: "invalid_request" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const contentLength = Number(req.headers.get("content-length") ?? "0");

  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return NextResponse.json(
      { error: "invalid_request" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const rawBody = await req.text();

  if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
    return NextResponse.json(
      { error: "invalid_request" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const formParams = new URLSearchParams(rawBody);
  const logoutToken = formParams.get("logout_token") ?? "";
  const result = await handleBackchannelLogout(providerId, logoutToken);

  if (!result.ok) {
    return NextResponse.json(
      { error: result.status === 404 ? "not_found" : "invalid_request" },
      { status: result.status, headers: NO_STORE_HEADERS },
    );
  }

  return new NextResponse(null, { status: 200, headers: NO_STORE_HEADERS });
}
