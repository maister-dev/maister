import "server-only";

import type { SpaceDb } from "./access";
import type { ReleaseTuple } from "./release-matrix";

import { and, asc, desc, eq, inArray } from "drizzle-orm";

import {
  deriveReleaseQualification,
  nativeCompatibilityPins,
  planReleaseMatrix,
  supportsNativeReleaseQualification,
} from "./release-matrix";

import {
  spaceReleaseChecks,
  spaceReleaseMatrixCells,
  type spaceReleaseSets,
} from "@/lib/db/schema";
import { contentDigest } from "@/lib/evaluations/digest";

type CheckCoordinates = Pick<
  typeof spaceReleaseChecks.$inferInsert,
  | "platformSha"
  | "packagePeeledSha"
  | "materialDigest"
  | "outcome"
  | "engineVersion"
  | "evidence"
>;
type MatrixCell = typeof spaceReleaseMatrixCells.$inferSelect;
type Release = typeof spaceReleaseSets.$inferSelect;

export function releaseCheckMatchesTuple(
  tuple: ReleaseTuple,
  check: CheckCoordinates,
): boolean {
  const pins = nativeCompatibilityPins(tuple);

  return Boolean(
    pins &&
    pins.platform.commitSha === check.platformSha &&
    pins.pkg.peeledSha === check.packagePeeledSha &&
    pins.pkg.materialDigest === check.materialDigest &&
    pins.pkg.packageName === check.evidence?.packageName &&
    pins.pkg.packageTag === check.evidence?.packageTag &&
    (check.outcome !== "passed" || check.evidence?.nativeInstallId) &&
    check.engineVersion &&
    (!pins.platform.engineVersion ||
      pins.platform.engineVersion === check.engineVersion),
  );
}

export function matchesQualificationGeneration(
  release: Pick<
    Release,
    "qualificationGeneration" | "qualificationRequestedAt"
  >,
  check: { qualificationGeneration?: number; executedAt: Date },
): boolean {
  return (
    Number.isFinite(check.executedAt.getTime()) &&
    check.executedAt.getTime() <= Date.now() + 60_000 &&
    (check.qualificationGeneration ?? 1) === release.qualificationGeneration &&
    (!release.qualificationRequestedAt ||
      check.executedAt > release.qualificationRequestedAt)
  );
}

export async function readCurrentReleaseQualification(
  db: SpaceDb,
  release: Release,
): Promise<string[] | null> {
  if (
    !release.selectedOrder ||
    !supportsNativeReleaseQualification(
      release.baselineTuple,
      release.candidateTuple,
    )
  )
    return null;
  const cells = await db
    .select()
    .from(spaceReleaseMatrixCells)
    .where(eq(spaceReleaseMatrixCells.releaseSetId, release.id));
  const decision = deriveReleaseQualification(
    planReleaseMatrix(
      release.baselineTuple,
      release.candidateTuple,
      release.declaredOrders,
    ),
    cells,
  );

  if (
    decision.status !== "qualified" ||
    contentDigest(decision.selectedOrder) !==
      contentDigest(release.selectedOrder)
  )
    return null;

  return readCurrentReleaseCheckIds(db, release, cells);
}

async function readCurrentReleaseCheckIds(
  db: SpaceDb,
  release: Release,
  cells: MatrixCell[],
): Promise<string[] | null> {
  if (!cells.length || !release.requiredChecks.length) return null;
  const receipts = await db
    .selectDistinctOn([spaceReleaseChecks.cellId, spaceReleaseChecks.checkName])
    .from(spaceReleaseChecks)
    .where(
      and(
        eq(
          spaceReleaseChecks.qualificationGeneration,
          release.qualificationGeneration,
        ),
        inArray(
          spaceReleaseChecks.cellId,
          cells.map(({ id }) => id),
        ),
      ),
    )
    .orderBy(
      asc(spaceReleaseChecks.cellId),
      asc(spaceReleaseChecks.checkName),
      desc(spaceReleaseChecks.executedAt),
      desc(spaceReleaseChecks.id),
    );
  const byCellAndName = new Map(
    receipts.map((receipt) => [
      `${receipt.cellId}:${receipt.checkName}`,
      receipt,
    ]),
  );
  const ids: string[] = [];

  for (const cell of cells) {
    for (const checkName of release.requiredChecks) {
      const check = byCellAndName.get(`${cell.id}:${checkName}`);

      if (
        !check ||
        check.outcome !== cell.outcome ||
        check.combinationDigest !== cell.combinationDigest ||
        !matchesQualificationGeneration(release, check) ||
        !releaseCheckMatchesTuple(cell.combination, check)
      )
        return null;
      ids.push(check.id);
    }
  }

  return ids.sort();
}
