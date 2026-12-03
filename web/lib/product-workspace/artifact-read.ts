import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { productArtifactRevisions } from "@/lib/db/schema";
import { authorizePeekRun } from "@/lib/runs/peek-read-model";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";

export interface ProductArtifactLink {
  revisionId: string;
  artifactId: string;
  title: string;
  number: number;
  digest: string;
}

export async function listProductArtifactLinks(
  runId: string,
): Promise<ProductArtifactLink[]> {
  const viewer = await requireActiveSession();

  await authorizeProjectScratchRun(
    getDb() as Db,
    runId,
    viewer.id,
    "readBoard",
    { allowMissingScratchRowForNonScratch: true },
  );
  const access = await authorizePeekRun(viewer.id, runId);

  if (!access.run.projectId || !access.canReadTranscript) return [];
  const rows = await getDb()
    .select({
      revisionId: productArtifactRevisions.id,
      artifactId: productArtifactRevisions.artifactId,
      title: productArtifactRevisions.title,
      number: productArtifactRevisions.revision,
      digest: productArtifactRevisions.contentDigest,
    })
    .from(productArtifactRevisions)
    .where(
      and(
        eq(productArtifactRevisions.runId, runId),
        isNotNull(productArtifactRevisions.artifactId),
      ),
    )
    .orderBy(
      desc(productArtifactRevisions.createdAt),
      desc(productArtifactRevisions.id),
    )
    .limit(25);

  return rows.flatMap((row) =>
    row.artifactId ? [{ ...row, artifactId: row.artifactId }] : [],
  );
}

export async function readPinnedProductArtifact(
  runId: string,
  revisionId: string,
): Promise<ProductArtifactLink | null> {
  const viewer = await requireActiveSession();

  await authorizeProjectScratchRun(
    getDb() as Db,
    runId,
    viewer.id,
    "readBoard",
    { allowMissingScratchRowForNonScratch: true },
  );
  const access = await authorizePeekRun(viewer.id, runId);

  if (!access.run.projectId || !access.canReadTranscript) return null;
  const [row] = await getDb()
    .select({
      revisionId: productArtifactRevisions.id,
      artifactId: productArtifactRevisions.artifactId,
      title: productArtifactRevisions.title,
      number: productArtifactRevisions.revision,
      digest: productArtifactRevisions.contentDigest,
    })
    .from(productArtifactRevisions)
    .where(
      and(
        eq(productArtifactRevisions.runId, runId),
        eq(productArtifactRevisions.id, revisionId),
        isNotNull(productArtifactRevisions.artifactId),
        isNull(productArtifactRevisions.abandonedAt),
      ),
    )
    .limit(1);

  return row?.artifactId ? { ...row, artifactId: row.artifactId } : null;
}
