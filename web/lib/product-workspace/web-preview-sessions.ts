import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { createHash, randomBytes, randomUUID } from "node:crypto";

import { and, eq, gt, isNull, lt } from "drizzle-orm";
import pino from "pino";
import { getDomain } from "tldts";

import { users, webPreviewBundles, webPreviewSessions } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

import { authorizedWebPreviewBundle, isPreviewMemberPath, previewUnavailable, readPreviewMember } from "./web-preview-bundles";

const log = pino({ name: "web-preview-sessions", level: process.env.LOG_LEVEL ?? "info" });
const ACCESS_TTL = 10 * 60_000;
const EXCHANGE_TTL = 60_000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const SESSION_ID = /^[a-f0-9-]{36}$/u;
const SESSION_COOKIE = "__Host-maister-preview";

const tokenDigest = (value: string) => createHash("sha256").update(value).digest("hex");
const makeToken = () => randomBytes(32).toString("base64url");

function configuredIsolatedOrigin(sessionId: string, appOrigin: string): string | null {
  const base = process.env.MAISTER_PREVIEW_ORIGIN_BASE;
  const url = base ? URL.parse(base) : null;
  const app = URL.parse(appOrigin);
  if (!url || !app) return null;
  const loopbackDevelopment = url.protocol === "http:" && url.hostname === "localhost" &&
    process.env.MAISTER_PREVIEW_LOCAL_HTTP === "1";
  const domain = getDomain(url.hostname, { allowPrivateDomains: true });
  const appDomain = getDomain(app.hostname, { allowPrivateDomains: true });
  if ((url.protocol !== "https:" && !loopbackDevelopment) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash || url.hostname === app.hostname ||
      (!loopbackDevelopment && (domain !== null || !appDomain ||
        url.hostname.endsWith(`.${app.hostname}`) || app.hostname.endsWith(`.${url.hostname}`) ||
        !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(url.hostname))))
    return null;
  url.hostname = `${sessionId}.${url.hostname}`;
  if (!loopbackDevelopment && getDomain(url.hostname, { allowPrivateDomains: true }) !== url.hostname)
    return null;
  return url.origin;
}

export function isInteractiveWebPreviewAvailable(appOrigin: string): boolean {
  return configuredIsolatedOrigin("preview-session", appOrigin) !== null;
}

export async function createWebPreviewSession(db: Db, input: {
  runId: string; bundleId: string; reviewerId: string; appOrigin: string;
}) {
  const id = randomUUID();
  const ticket = makeToken();
  const now = Date.now();
  const expiresAt = new Date(now + ACCESS_TTL);
  const origin = await db.transaction(async (tx) => {
    const { bundle } = await authorizedWebPreviewBundle(tx, input.runId, input.bundleId, input.reviewerId);
    if (bundle.profile !== "interactive") return previewUnavailable();
    const isolated = configuredIsolatedOrigin(id, input.appOrigin);
    if (!isolated) throw new MaisterError("PRECONDITION", "Configure an isolated preview origin before opening this report", {
      details: { reason: "preview_origin_unavailable" },
    });
    await tx.delete(webPreviewSessions).where(and(eq(webPreviewSessions.reviewerId, input.reviewerId),
      lt(webPreviewSessions.expiresAt, new Date(now))));
    await tx.insert(webPreviewSessions).values({
      id, bundleId: bundle.id, reviewerId: input.reviewerId, origin: isolated,
      embedderOrigin: new URL(input.appOrigin).origin,
      exchangeDigest: tokenDigest(ticket), exchangeExpiresAt: new Date(now + EXCHANGE_TTL), expiresAt,
    });
    return isolated;
  });
  log.info({ sessionId: id, bundleId: input.bundleId }, "web-preview-session-created");
  return { id, expiresAt, url: `${origin}/api/preview-content/${id}/exchange/${ticket}` };
}

export async function revokeWebPreviewSession(db: Db, input: {
  runId: string; bundleId: string; reviewerId: string; sessionId: string;
}): Promise<void> {
  await db.transaction(async (tx) => {
    await authorizedWebPreviewBundle(tx, input.runId, input.bundleId, input.reviewerId);
    const [revoked] = await tx.update(webPreviewSessions).set({ revokedAt: new Date() })
      .where(and(eq(webPreviewSessions.id, input.sessionId), eq(webPreviewSessions.bundleId, input.bundleId),
        eq(webPreviewSessions.reviewerId, input.reviewerId))).returning({ id: webPreviewSessions.id });
    if (!revoked) return previewUnavailable();
  });
}

async function readSession(tx: Db, request: Request, sessionId: string) {
  const [row] = await tx.select({ session: webPreviewSessions, runId: webPreviewBundles.runId })
    .from(webPreviewSessions)
    .innerJoin(webPreviewBundles, eq(webPreviewBundles.id, webPreviewSessions.bundleId))
    .innerJoin(users, and(eq(users.id, webPreviewSessions.reviewerId), eq(users.accountStatus, "active"),
      eq(users.mustChangePassword, false)))
    .where(and(eq(webPreviewSessions.id, sessionId), gt(webPreviewSessions.expiresAt, new Date()),
      isNull(webPreviewSessions.revokedAt)));
  if (!row || request.headers.get("host") !== new URL(row.session.origin).host)
    return previewUnavailable();
  return row;
}

function privatePreviewHeaders(): Headers {
  return new Headers({
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  });
}

export async function serveWebPreviewResource(db: Db, request: Request, sessionId: string, parts: readonly string[]) {
  const [operation, ...segments] = parts;
  if (!SESSION_ID.test(sessionId) || request.headers.has("authorization"))
    return previewUnavailable();
  const headers = privatePreviewHeaders();
  if (operation === "exchange") {
    const [ticket] = segments;
    if (segments.length !== 1 || !ticket || !TOKEN.test(ticket)) return previewUnavailable();
    const readToken = makeToken();
    const location = await db.transaction(async (tx) => {
      const { session, runId } = await readSession(tx, request, sessionId);
      if (session.exchangeDigest !== tokenDigest(ticket) || session.accessDigest || session.exchangeExpiresAt <= new Date())
        return previewUnavailable();
      const { bundle } = await authorizedWebPreviewBundle(tx, runId, session.bundleId, session.reviewerId);
      const [updated] = await tx.update(webPreviewSessions).set({ accessDigest: tokenDigest(readToken) })
        .where(and(eq(webPreviewSessions.id, sessionId), isNull(webPreviewSessions.accessDigest),
          isNull(webPreviewSessions.revokedAt), gt(webPreviewSessions.exchangeExpiresAt, new Date())))
        .returning({ id: webPreviewSessions.id });
      if (!updated) return previewUnavailable();
      return `${session.origin}/api/preview-content/${sessionId}/members/${bundle.entryPath}`;
    });
    headers.set("Location", location);
    headers.set("Set-Cookie", `${SESSION_COOKIE}=${readToken}; Path=/; Max-Age=${ACCESS_TTL / 1000}; HttpOnly; Secure; SameSite=None; Partitioned`);
    return new Response(null, { status: 303, headers });
  }
  const path = segments.join("/");
  const visitorCookies = (request.headers.get("cookie") ?? "").split(";").map((entry) => entry.trim());
  const cookie = visitorCookies.find((entry) => entry.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  if (operation !== "members" || !isPreviewMemberPath(path) || !cookie || !TOKEN.test(cookie)) return previewUnavailable();
  const digest = tokenDigest(cookie);
  const authorize = (tx: Db) => readSession(tx, request, sessionId).then(async ({ session, runId }) => {
    if (session.accessDigest !== digest) return previewUnavailable();
    const { members } = await authorizedWebPreviewBundle(tx, runId, session.bundleId, session.reviewerId);
    const member = members.find(({ seal }) => seal.path === path);
    if (!member) return previewUnavailable();
    return { session, member };
  });
  const { member, session } = await db.transaction(authorize);
  const bytes = await readPreviewMember(db, member, request.signal);
  await db.transaction(authorize);
  headers.set("Content-Type", member.seal.mediaType.startsWith("text/")
    ? `${member.seal.mediaType}; charset=utf-8` : member.seal.mediaType);
  headers.set("Content-Length", String(bytes.length));
  headers.set("Content-Security-Policy", [
    "sandbox allow-scripts allow-same-origin allow-downloads",
    "default-src 'none'",
    `script-src ${session.origin} 'unsafe-inline' blob:`,
    `style-src ${session.origin} 'unsafe-inline'`,
    `img-src ${session.origin} data: blob:`,
    `media-src ${session.origin} blob:`,
    `connect-src ${session.origin} blob:`,
    `font-src ${session.origin} data:`,
    "worker-src blob:", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
    `frame-ancestors ${session.embedderOrigin}`,
  ].join("; "));
  return new Response(new Uint8Array(bytes), { headers });
}
