import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { isDeepStrictEqual } from "node:util";

import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
  retainedArtifactTextType,
  TEXT_PREVIEW_LOOKAHEAD_BYTES,
  TEXT_PREVIEW_MAX_BYTES,
} from "../../../runtime/workspace-change-preview";

import {
  artifactInstances as artifacts,
  executionRuntimeObjects as objects,
  runs,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { readRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";
import {
  evidenceBody,
  evidenceUnavailable,
} from "@/lib/runs/external-evidence";

const retainedTextPreview = z.strictObject({
  text: z.string().max(TEXT_PREVIEW_MAX_BYTES),
  truncated: z.boolean(),
  byteLimit: z.literal(TEXT_PREVIEW_MAX_BYTES),
  bytesReturned: z.number().int().min(0).max(TEXT_PREVIEW_MAX_BYTES),
});
const selector = z.string().min(1).max(192);
const pageInput = z.object({
  limit: z.coerce.number().int().min(1).max(50),
  cursor: z.string().max(2048).optional(),
});
const cursorShape = z.strictObject({
  after: selector,
  scope: z.string().length(64),
});

const safeContentType =
  /^(?:text\/[a-z0-9.+-]+|application\/(?:json|[a-z0-9.+-]+\+json))$/i;
const assetContentType = /^(?:image|video|audio)\/[a-z0-9.+-]+$/i;

function artifactMetadata(db: Db) {
  return db
    .select({
      artifactId: artifacts.id,
      kind: artifacts.kind,
      validity: artifacts.validity,
      size: artifacts.sizeBytes,
      locator: sql<string>`${artifacts.locator}->>'kind'`,
      localPath: sql<string | null>`CASE WHEN ${artifacts.locator}->>'kind' = 'file' THEN ${artifacts.locator}->>'path' END`,
      mediaName: sql<string | null>`CASE WHEN ${artifacts.locator}->>'kind' = 'execution-object' THEN ${artifacts.locator}->>'mediaName' END`,
      hasFilePreview: sql<boolean>`coalesce(jsonb_typeof(${artifacts.locator}->'externalTextPreview') = 'object', false)`,
      contentType: objects.mimeType,
      objectId: objects.id,
      generation: objects.generation,
      sha256: objects.sha256,
      objectSize: objects.sizeBytes,
      state: objects.state,
    })
    .from(artifacts)
    .innerJoin(
      runs,
      and(eq(runs.id, artifacts.runId), isNull(runs.agentConversationId)),
    )
    .leftJoin(
      objects,
      and(
        eq(objects.runId, artifacts.runId),
        eq(objects.id, sql<string>`${artifacts.locator}->>'objectId'`),
        sql`${artifacts.locator}->>'kind' = 'execution-object'`,
      ),
    )
    .$dynamic();
}

type Metadata = Awaited<ReturnType<typeof artifactMetadata>>[number];

function artifactDto(row: Metadata) {
  const rawType = row.contentType?.split(";")[0].trim().toLowerCase() ?? null;
  const inferredMediaTextType =
    row.locator === "execution-object" &&
    rawType === "application/octet-stream" &&
    row.mediaName
      ? retainedArtifactTextType(row.mediaName)
      : null;
  const contentType =
    row.locator === "inline"
      ? "text/plain"
      : row.locator === "file"
        ? retainedArtifactTextType(row.localPath)
      : inferredMediaTextType ??
        (rawType &&
          (safeContentType.test(rawType) ||
            assetContentType.test(rawType) ||
            rawType === "application/octet-stream")
          ? rawType
          : null);
  const size =
    row.objectSize === null || row.objectSize > BigInt(Number.MAX_SAFE_INTEGER)
      ? row.size
      : Number(row.objectSize);
  const availability =
    row.locator === "inline" ||
    row.state === "available" ||
    (row.locator === "file" && row.hasFilePreview && contentType)
      ? "available"
      : row.state === "deleting" || row.state === "deleted"
        ? "gone"
        : "unavailable";

  return {
    artifactId: row.artifactId,
    kind: row.kind,
    validity: row.validity,
    contentType,
    size,
    availability,
    representations:
      availability === "available" &&
      contentType &&
      safeContentType.test(contentType)
        ? ["text" as const]
        : [],
  };
}

function parseCursor(value: string, scope: string): string {
  let raw: unknown;

  try {
    raw = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const cursor = cursorShape.safeParse(raw);

  if (!cursor.success || cursor.data.scope !== scope)
    throw new MaisterError(
      "CONFIG",
      "Artifact cursor does not match the requested run",
    );

  return cursor.data.after;
}

export async function listExternalArtifacts(
  db: Db,
  runId: string,
  query: URLSearchParams,
) {
  const input = pageInput.safeParse({
    limit: query.get("limit") ?? 20,
    cursor: query.get("cursor") ?? undefined,
  });

  if (!input.success)
    throw new MaisterError("CONFIG", "Invalid artifact page parameters");
  const { cursor, limit } = input.data;
  const scope = contentDigest({ runId, resource: "artifacts" });
  const after = cursor ? parseCursor(cursor, scope) : undefined;
  const rows = await artifactMetadata(db)
    .where(
      and(
        eq(artifacts.runId, runId),
        eq(artifacts.visibility, "shared"),
        after === undefined ? undefined : gt(artifacts.id, after),
      ),
    )
    .orderBy(asc(artifacts.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit).map(artifactDto);
  const last = items.at(-1);

  return {
    items,
    nextCursor:
      last && rows.length > limit
        ? Buffer.from(
            JSON.stringify({ after: last.artifactId, scope }),
          ).toString("base64url")
        : null,
  };
}

export async function readExternalArtifact(
  db: Db,
  runId: string,
  artifactId: string,
  signal: AbortSignal,
  authorizeWindow?: () => Promise<void>,
) {
  if (!selector.safeParse(artifactId).success)
    throw new MaisterError("CONFIG", "Invalid artifact selector");
  const filter = and(
    eq(artifacts.runId, runId),
    eq(artifacts.id, artifactId),
    eq(artifacts.visibility, "shared"),
  );
  const [row] = await artifactMetadata(db).where(filter).limit(1);

  if (!row) evidenceUnavailable("resource_unavailable");
  const artifact = artifactDto(row);

  if (artifact.availability === "gone")
    evidenceUnavailable("runtime_object_deleted");
  if (row.state === "corrupt")
    evidenceUnavailable("runtime_object_integrity_mismatch");
  if (
    row.locator === "execution-object" &&
    artifact.availability === "unavailable"
  )
    evidenceUnavailable("runtime_object_missing");
  if (row.locator === "file" && artifact.contentType && !row.hasFilePreview)
    evidenceUnavailable("artifact_revision_unsealed");
  if (!artifact.representations.length)
    evidenceUnavailable("unsupported_representation");

  if (row.locator === "inline") {
    const [source] = await db
      .select({
        text: sql<
          string | null
        >`left(${artifacts.locator}->>'text', ${TEXT_PREVIEW_LOOKAHEAD_BYTES})`,
      })
      .from(artifacts)
      .where(and(filter, sql`${artifacts.locator}->>'kind' = 'inline'`))
      .limit(1);

    if (typeof source?.text !== "string")
      evidenceUnavailable("resource_unavailable");

    return {
      artifact,
      preview: evidenceBody(Buffer.from(source.text, "utf8")),
    };
  }

  if (row.locator === "file") {
    const [source] = await db
      .select({
        preview: sql<unknown>`${artifacts.locator}->'externalTextPreview'`,
      })
      .from(artifacts)
      .where(and(filter, sql`${artifacts.locator}->>'kind' = 'file'`))
      .limit(1);
    const parsed = retainedTextPreview.safeParse(source?.preview);

    if (!parsed.success)
      evidenceUnavailable("runtime_object_integrity_mismatch");
    const { text, truncated, bytesReturned } = parsed.data;
    const bytes = Buffer.from(text, "utf8");

    if (bytesReturned !== bytes.length)
      evidenceUnavailable("runtime_object_integrity_mismatch");

    return { artifact, preview: evidenceBody(bytes, truncated) };
  }

  if (!row.objectId || row.objectSize === null)
    evidenceUnavailable("runtime_object_missing");
  const { object, content } = await readRuntimeObjectContent({
    db,
    runId,
    objectId: row.objectId,
    signal,
    authorizeWindow: async () => {
      await authorizeWindow?.();
      const [current] = await artifactMetadata(db).where(filter).limit(1);
      if (!isDeepStrictEqual(current, row)) evidenceUnavailable("resource_unavailable");
    },
    range: { start: 0, end: TEXT_PREVIEW_LOOKAHEAD_BYTES - 1 },
  });
  const sourceTruncated =
    object.sizeBytes !== null &&
    object.sizeBytes > BigInt(content.bytes.byteLength);
  const [current] = await artifactMetadata(db).where(filter).limit(1);

  if (
    !current ||
    !isDeepStrictEqual(current, row) ||
    current.state !== "available"
  )
    evidenceUnavailable("resource_unavailable");

  return {
    artifact: artifactDto(current),
    preview: evidenceBody(content.bytes, sourceTruncated),
  };
}
