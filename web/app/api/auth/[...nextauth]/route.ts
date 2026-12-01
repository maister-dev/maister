import { NextRequest } from "next/server";

import { handlers } from "@/auth";
import { resolveRequestPublicOrigin } from "@/lib/auth/safe-redirect";

async function withPublicOrigin(req: NextRequest): Promise<NextRequest> {
  const publicOrigin = resolveRequestPublicOrigin(req);

  if (req.nextUrl.origin === publicOrigin) {
    return req;
  }

  const targetUrl = new URL(
    `${req.nextUrl.pathname}${req.nextUrl.search}`,
    publicOrigin,
  );
  const headers = new Headers(req.headers);

  if (!headers.has("x-forwarded-host")) {
    headers.set("x-forwarded-host", targetUrl.host);
  }
  if (!headers.has("x-forwarded-proto")) {
    headers.set("x-forwarded-proto", targetUrl.protocol.replace(/:$/, ""));
  }

  if (req.method === "GET" || req.method === "HEAD") {
    return new NextRequest(targetUrl, {
      method: req.method,
      headers,
    });
  }

  const body = await req.arrayBuffer();

  return new NextRequest(targetUrl, {
    method: req.method,
    headers,
    body: body.byteLength > 0 ? body : undefined,
  });
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function preserveLoopbackRedirectOrigin(
  response: Response,
  publicOrigin: string,
): Response {
  const location = response.headers.get("location");

  if (!location || response.status < 300 || response.status >= 400) {
    return response;
  }

  try {
    const locUrl = new URL(location);
    const pubUrl = new URL(publicOrigin);

    if (
      locUrl.origin !== pubUrl.origin &&
      locUrl.protocol === pubUrl.protocol &&
      locUrl.port === pubUrl.port &&
      LOOPBACK_HOSTS.has(locUrl.hostname) &&
      LOOPBACK_HOSTS.has(pubUrl.hostname)
    ) {
      const headers = new Headers(response.headers);

      headers.set(
        "location",
        `${pubUrl.origin}${locUrl.pathname}${locUrl.search}${locUrl.hash}`,
      );

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
  } catch {
    // Relative Location header — browser resolves against its own origin.
  }

  return response;
}

export async function GET(req: NextRequest) {
  const publicOrigin = resolveRequestPublicOrigin(req);
  const response = await handlers.GET(await withPublicOrigin(req));

  return preserveLoopbackRedirectOrigin(response, publicOrigin);
}

export async function POST(req: NextRequest) {
  const publicOrigin = resolveRequestPublicOrigin(req);
  const response = await handlers.POST(await withPublicOrigin(req));

  return preserveLoopbackRedirectOrigin(response, publicOrigin);
}
