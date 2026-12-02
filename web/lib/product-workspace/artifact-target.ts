import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { createHash } from "node:crypto";

import { eq } from "drizzle-orm";

import { parseStaticPreview } from "./static-preview";

import { getDb } from "@/lib/db/client";
import { productArtifactRevisions } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { readRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";
import { ARTIFACT_PREVIEW_MAX_BYTES } from "@/lib/http/artifact-preview";
import { authorizePeekRun } from "@/lib/runs/peek-read-model";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";

export async function readProductArtifactTarget(args: {
  actorId: string;
  projectId: string;
  revisionId: string;
  targetId: string;
  runId?: string;
}) {
  const db = getDb() as Db;

  if (args.runId) {
    await authorizeProjectScratchRun(
      db,
      args.runId,
      args.actorId,
      "readRepoFiles",
      { allowMissingScratchRowForNonScratch: true },
    );
  }
  const [revision] = await db
    .select()
    .from(productArtifactRevisions)
    .where(eq(productArtifactRevisions.id, args.revisionId));

  if (!revision?.artifactId || (args.runId && revision.runId !== args.runId))
    throw new MaisterError("PRECONDITION", "Artifact revision unavailable");
  await authorizeProjectScratchRun(
    db,
    revision.runId,
    args.actorId,
    "readRepoFiles",
    { allowMissingScratchRowForNonScratch: true },
  );
  const access = await authorizePeekRun(args.actorId, revision.runId);

  if (
    !access.canReadTranscript ||
    access.run.projectId !== args.projectId ||
    access.run.companyId ||
    access.run.localPackageId
  )
    throw new MaisterError("UNAUTHORIZED", "Artifact source unavailable");
  const { object, content } = await readRuntimeObjectContent({
    db,
    runId: revision.runId,
    objectId: revision.objectId,
    range: { start: 0, end: ARTIFACT_PREVIEW_MAX_BYTES - 1 },
    signal: AbortSignal.timeout(8_000),
  });

  if (
    object.sizeBytes !== BigInt(content.bytes.byteLength) ||
    createHash("sha256").update(content.bytes).digest("hex") !==
      revision.contentDigest
  )
    throw new MaisterError("PRECONDITION", "Artifact integrity check failed");
  const html = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(content.bytes);
  const { targets } = parseStaticPreview(html);
  const target = targets.find((item) => item.id === args.targetId);

  if (!target)
    throw new MaisterError("CONFIG", "Preview target is unavailable");

  return { revision, target, html };
}
