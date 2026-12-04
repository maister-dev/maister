import "server-only";

import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { StaticPreviewRaster } from "./static-preview";

import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray, ne } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { getDb } from "@/lib/db/client";
import { executionRuntimeObjects, mediaPublications, webPreviewBundles, webPreviewMembers } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { validatePassiveMedia } from "@/lib/execution-host/media-representation";
import { readRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";
import { authorizeRunMediaReader } from "@/lib/services/workspace-media";

import { parseStaticPreview } from "./static-preview";

const log = pino({ name: "web-preview-bundles", level: process.env.LOG_LEVEL ?? "info" });
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_MEMBER_BYTES = 8 * 1024 * 1024;
const MAX_STATIC_HTML = 65536;
const MAX_STATIC_RENDER = 4 * 1024 * 1024;
const pathPart = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u;

export function isPreviewMemberPath(path: string): boolean {
  return path.length <= 512 && path.split("/").every((part) => pathPart.test(part));
}

const memberPath = z.string().refine(isPreviewMemberPath);
const contentTypes = {
  html: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript",
  json: "application/json", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  webm: "video/webm", mp4: "video/mp4", zip: "application/zip", txt: "text/plain",
} as const;

function mediaTypeFor(path: string): string | undefined {
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  return Object.hasOwn(contentTypes, extension) ? contentTypes[extension as keyof typeof contentTypes] : undefined;
}

export const webPreviewDeclaration = z.strictObject({
  intentKey: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u),
  label: z.string().trim().min(1).max(128),
  profile: z.enum(["static", "interactive"]),
  entryPath: memberPath,
  members: z.array(z.strictObject({ path: memberPath, attachmentId: z.guid() })).min(1).max(64),
}).refine(({ entryPath, members }) =>
  mediaTypeFor(entryPath) === "text/html" && members.some(({ path }) => path === entryPath) &&
  new Set(members.map(({ path }) => path)).size === members.length,
);

type Declaration = z.infer<typeof webPreviewDeclaration>;
type MemberSeal = Pick<typeof webPreviewMembers.$inferSelect, "path" | "publicationId" | "generation" | "sha256" | "sizeBytes" | "mediaType">;
export type PreviewBundle = typeof webPreviewBundles.$inferSelect;

export function previewUnavailable(): never {
  throw new MaisterError("PRECONDITION", "Preview unavailable", { details: { reason: "resource_unavailable" } });
}

function sealManifest(bundle: Pick<PreviewBundle, "profile" | "entryPath" | "label">, members: readonly MemberSeal[]) {
  return contentDigest({
    profile: bundle.profile, entryPath: bundle.entryPath, label: bundle.label,
    members: members.map(({ path, publicationId, generation, sha256, sizeBytes, mediaType }) =>
      ({ path, publicationId, generation, sha256, sizeBytes, mediaType }),
    ),
  });
}

function validateMemberLimits(declaration: Declaration, members: readonly MemberSeal[]) {
  if (members.length !== declaration.members.length || members.some(({ sizeBytes }) => sizeBytes > MAX_MEMBER_BYTES) ||
      members.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0) > MAX_TOTAL_BYTES)
    throw new MaisterError("CONFIG", "Preview manifest exceeds the admitted member bounds");
  if (declaration.profile === "interactive") return;
  if (members.length > 16 || members.some((member) => member.path === declaration.entryPath
    ? member.sizeBytes > MAX_STATIC_HTML
    : !["image/png", "image/jpeg"].includes(member.mediaType)))
    throw new MaisterError("CONFIG", "Static preview requires bounded HTML and same-bundle raster members");
}

export async function publishWebPreviewBundle(
  db: Db, runId: string, declaration: Declaration,
  principal: { userId?: string; authorize: (tx: ExecutionDbTransaction) => Promise<void> },
) {
  return db.transaction(async (tx) => {
    await principal.authorize(tx);
    const candidates = await tx.select({ publication: mediaPublications, object: executionRuntimeObjects })
      .from(mediaPublications)
      .innerJoin(executionRuntimeObjects, and(eq(executionRuntimeObjects.id, mediaPublications.objectId),
        eq(executionRuntimeObjects.runId, runId), eq(executionRuntimeObjects.generation, mediaPublications.generation),
        eq(executionRuntimeObjects.sha256, mediaPublications.sha256)))
      .where(and(eq(mediaPublications.runId, runId), eq(mediaPublications.state, "available"),
        eq(executionRuntimeObjects.state, "available"), ne(mediaPublications.sourceKind, "responder_upload"),
        inArray(mediaPublications.id, declaration.members.map(({ attachmentId }) => attachmentId))))
      .orderBy(asc(executionRuntimeObjects.id)).for("share");
    const selections = new Map(candidates.map(({ publication }) => [publication.id, publication]));
    const members = [...declaration.members].sort((a, b) => a.path < b.path ? -1 : 1).map<MemberSeal>(
      ({ path, attachmentId }) => {
        const publication = selections.get(attachmentId);
        const mediaType = mediaTypeFor(path);
        if (!publication?.sha256 || !publication.generation || publication.sizeBytes === null || !mediaType)
          return previewUnavailable();
        if (["image/png", "image/jpeg", "video/webm", "video/mp4"].includes(mediaType) &&
            publication.verifiedMediaType !== mediaType) return previewUnavailable();
        return { path, publicationId: attachmentId, generation: publication.generation,
          sha256: publication.sha256, sizeBytes: Number(publication.sizeBytes), mediaType };
      },
    );
    validateMemberLimits(declaration, members);
    const { label, profile, entryPath, intentKey } = declaration;
    const manifestDigest = sealManifest({ label, profile, entryPath }, members);
    const [published] = await tx.insert(webPreviewBundles).values({
      id: randomUUID(), runId, authorId: principal.userId, profile, entryPath, intentKey, label, manifestDigest,
    }).onConflictDoNothing().returning();
    if (published) {
      await tx.insert(webPreviewMembers).values(members.map((row) => ({ ...row, runId, bundleId: published.id })));
      log.info({ bundleId: published.id, runId, profile, members: members.length }, "web-preview-bundle-published");
      return { bundle: published, replayed: false };
    }
    const [existing] = await tx.select().from(webPreviewBundles)
      .where(and(eq(webPreviewBundles.runId, runId), eq(webPreviewBundles.intentKey, intentKey)));
    if (!existing || existing.manifestDigest !== manifestDigest)
      throw new MaisterError("CONFLICT", "Preview intent refers to a different recorded manifest");
    return { bundle: existing, replayed: true };
  });
}

export async function authorizedWebPreviewBundle(tx: Db, runId: string, bundleId: string, userId: string) {
  await authorizeRunMediaReader(runId, userId)(tx);
  const [bundle] = await tx.select().from(webPreviewBundles)
    .where(and(eq(webPreviewBundles.id, bundleId), eq(webPreviewBundles.runId, runId)));
  if (!bundle) return previewUnavailable();
  const members = await tx.select({ seal: webPreviewMembers, object: executionRuntimeObjects }).from(webPreviewMembers)
    .innerJoin(mediaPublications, and(eq(mediaPublications.id, webPreviewMembers.publicationId),
      eq(mediaPublications.generation, webPreviewMembers.generation), eq(mediaPublications.sha256, webPreviewMembers.sha256),
      eq(mediaPublications.state, "available")))
    .innerJoin(executionRuntimeObjects, and(eq(executionRuntimeObjects.id, mediaPublications.objectId),
      eq(executionRuntimeObjects.runId, runId), eq(executionRuntimeObjects.generation, webPreviewMembers.generation),
      eq(executionRuntimeObjects.sha256, webPreviewMembers.sha256), eq(executionRuntimeObjects.state, "available")))
    .where(eq(webPreviewMembers.bundleId, bundle.id)).orderBy(asc(webPreviewMembers.path));
  const seals = members.map(({ seal }) => seal).sort((a, b) => a.path < b.path ? -1 : 1);
  if (sealManifest(bundle, seals) !== bundle.manifestDigest || members.some(({ object, seal }) =>
    object.sizeBytes !== BigInt(seal.sizeBytes),
  )) return previewUnavailable();
  return { bundle, members };
}

type ResolvedMember = Awaited<ReturnType<typeof authorizedWebPreviewBundle>>["members"][number];

export async function readPreviewMember(db: Db, member: ResolvedMember, signal: AbortSignal) {
  const { object, content } = await readRuntimeObjectContent({
    db, runId: member.seal.runId, objectId: member.object.id, signal,
  });
  if (object.generation !== member.seal.generation || object.sha256 !== member.seal.sha256 ||
      content.bytes.length !== member.seal.sizeBytes) return previewUnavailable();
  if (/^(?:text|application\/json)/u.test(member.seal.mediaType)) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(content.bytes);
    } catch (error) {
      throw new MaisterError("PRECONDITION", "Preview text is invalid UTF-8", {
        cause: error, details: { reason: "invalid_media" },
      });
    }
  }
  return content.bytes;
}

export async function readStaticWebPreview(runId: string, bundleId: string, userId: string, signal: AbortSignal) {
  const db = getDb();
  const authorize = (tx: Db) => authorizedWebPreviewBundle(tx, runId, bundleId, userId);
  const { bundle, members } = await db.transaction(authorize);
  if (bundle.profile !== "static") return previewUnavailable();
  const rasters = new Map<string, StaticPreviewRaster>();
  const entry = members.find(({ seal }) => seal.path === bundle.entryPath);
  if (!entry) return previewUnavailable();
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await readPreviewMember(db, entry, signal));
  const separator = bundle.entryPath.lastIndexOf("/");
  const relativeRoot = bundle.entryPath.slice(0, separator + 1);
  let encodedBytes = 0;
  for (const member of members) {
    const { path, mediaType } = member.seal;
    if (path === bundle.entryPath || !path.startsWith(relativeRoot)) continue;
    if (mediaType !== "image/png" && mediaType !== "image/jpeg") return previewUnavailable();
    const raster = await validatePassiveMedia(Buffer.from(await readPreviewMember(db, member, signal)), mediaType);
    if (raster.kind !== "image") return previewUnavailable();
    const base64 = raster.bytes.toString("base64");
    encodedBytes += base64.length;
    if (encodedBytes > MAX_STATIC_RENDER)
      throw new MaisterError("PRECONDITION", "Static preview assets exceed the rendered size limit",
        { details: { reason: "invalid_media" } });
    const relative = path.slice(relativeRoot.length);
    const representation = { mediaType: raster.mediaType, base64 };
    rasters.set(relative, representation);
    rasters.set(`./${relative}`, representation);
  }
  const { markup } = parseStaticPreview(text, rasters);
  await db.transaction(authorize);
  return new Response(`<!doctype html><meta charset="utf-8">${markup}`, { headers: {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store",
    "Content-Security-Policy": "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", Vary: "Cookie, Authorization",
  } });
}
