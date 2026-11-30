import { readFile } from "node:fs/promises";

import { z } from "zod";

import { requireActiveUserById } from "@/lib/authz";
import { closeDb, getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  nativeCompatibilityPins,
  planReleaseMatrix,
  supportsNativeReleaseQualification,
} from "@/lib/spaces/release-matrix";
import { readReleaseSet, recordReleaseCheck } from "@/lib/spaces/release-set";

const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const observations = z
  .array(
    z.object({
      platformSha: sha,
      packagePeeledSha: sha,
      tag: z.string().max(128),
      digest: z.string().regex(/^[a-f0-9]{64}$/u),
      engine: z.string().max(64),
      packageName: z.string().max(128),
      outcome: z.enum(["passed", "failed", "guarded_refusal"]),
      refusal: z.string().max(2000).nullable(),
      nativeInstallId: z.string().nullable(),
      executedAt: z.iso.datetime(),
      qualificationGeneration: z.number().int().positive().default(1),
    }),
  )
  .min(1)
  .max(64);

async function main(): Promise<void> {
  const args = z
    .tuple([z.string().uuid(), z.string().uuid(), z.string().min(1)])
    .safeParse(process.argv.slice(2));
  if (!args.success)
    throw new MaisterError(
      "CONFIG",
      "Usage: record-space-qualification <releaseSetId> <reviewedOperatorUserId> <qualificationReport>",
    );
  const [releaseId, viewerId, file] = args.data;
  const viewer = await requireActiveUserById(viewerId);
  const db = getDb();
  const content = await readFile(file, "utf8");
  if (Buffer.byteLength(content) > 131_072)
    throw new MaisterError(
      "CONFIG",
      "Qualification report exceeds its size limit",
    );
  const report = observations.parse(JSON.parse(content));
  const { row } = await readReleaseSet(db, viewer, releaseId);

  if (
    !supportsNativeReleaseQualification(row.baselineTuple, row.candidateTuple)
  )
    throw new MaisterError(
      "CONFIG",
      "The qualification runner requires one platform and one package project",
    );
  const matrix = planReleaseMatrix(
    row.baselineTuple,
    row.candidateTuple,
    row.declaredOrders,
  );
  if (!matrix.coverageComplete)
    throw new MaisterError(
      "CONFLICT",
      "Release matrix has incomplete transition coverage",
    );
  const witnessed = matrix.cells.map((cell) => {
    const pins = nativeCompatibilityPins(cell.combination);

    if (!pins)
      throw new MaisterError("CONFIG", "Invalid native qualification cell");
    const { platform, pkg } = pins;
    const matching = report.filter(
      (entry) =>
        entry.qualificationGeneration === row.qualificationGeneration &&
        entry.platformSha === platform.commitSha &&
        entry.packagePeeledSha === pkg.peeledSha &&
        entry.digest === pkg.materialDigest &&
        entry.tag === pkg.packageTag &&
        entry.packageName === pkg.packageName,
    );
    if (matching.length !== 1)
      throw new MaisterError(
        "CONFLICT",
        "Every release cell needs one independent qualification report",
      );
    const observation = matching[0]!;
    if (observation.outcome === "passed" && !observation.nativeInstallId)
      throw new MaisterError(
        "CONFLICT",
        "Passing qualification requires the native installation receipt",
      );
    const evidence: Record<string, string> = {
      packageName: observation.packageName,
      packageTag: observation.tag,
    };
    if (observation.nativeInstallId)
      evidence.nativeInstallId = observation.nativeInstallId;
    return {
      cellKey: cell.cellKey,
      check: {
        platformSha: observation.platformSha,
        packagePeeledSha: observation.packagePeeledSha,
        materialDigest: observation.digest,
        engineVersion: observation.engine,
        qualificationGeneration: observation.qualificationGeneration,
        executedAt: new Date(observation.executedAt),
        combinationDigest: cell.combinationDigest,
        checkName: "native_package_compatibility",
        outcome: observation.outcome,
        refusalReason: observation.refusal,
        evidence,
      },
    };
  });
  await db.transaction(async (tx) => {
    for (const { cellKey, check } of witnessed)
      await recordReleaseCheck(tx, viewer, releaseId, cellKey, check);
  });
  process.stdout.write(
    JSON.stringify({ releaseId, observations: witnessed.length }) + "\n",
  );
}

try {
  await main();
} finally {
  await closeDb();
}
