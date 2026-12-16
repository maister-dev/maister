import "server-only";

import type { ArtifactInstance } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";

import { isDeepStrictEqual } from "node:util";

import { and, eq } from "drizzle-orm";

import { artifactInstances } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

/** The artifact row owns the hold. A new locator must never inherit an open response. */
export function bindArtifactSource(
  db: Db,
  artifact: ArtifactInstance,
  authorize: () => Promise<void>,
): () => Promise<void> {
  return async () => {
    await authorize();
    const rows = await db.select().from(artifactInstances).where(and(
      eq(artifactInstances.id, artifact.id),
      eq(artifactInstances.runId, artifact.runId),
    ));
    const current = rows.find((row) => row.id === artifact.id && row.runId === artifact.runId);
    if (!current || current.visibility !== artifact.visibility || current.hash !== artifact.hash ||
        current.nodeAttemptId !== artifact.nodeAttemptId || current.artifactDefId !== artifact.artifactDefId ||
        current.sizeBytes !== artifact.sizeBytes || current.kind !== artifact.kind ||
        !isDeepStrictEqual(current.locator, artifact.locator))
      throw new MaisterError("UNAUTHORIZED", "The selected artifact changed before disclosure", {
        details: { reason: "source_access_revoked" },
      });
  };
}
