import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { asc, eq } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";

type Db = NodePgDatabase<typeof schema>;

function resolveDb(db?: Db): Db {
  return db ?? (getDb() as unknown as Db);
}

const pi = schema.packageInstalls;
const lp = schema.localPackages;

export type RunPackageProvenance = {
  packageName: string;
  versionLabel: string;
  localPackageName: string | null;
  // ADR-132: provenance kind + short digest for the comparison-lab badges.
  kind: "local_cut" | "upstream";
  installDigest12: string;
};

// Provenance for a run's snapshotted flow revision: match `runs.flow_revision`
// to the install that shipped it. Two arms (ADR-132): a centralized local-cut
// install (carries `source_local_package_id`) or a plain upstream install.
// Derivable with NO `runs` column (ADR-107). Null when no install matches
// (degradation — the lab renders the run without package badges). A local-cut
// row wins over an upstream row on a shared revision string; the `asc(pi.id)`
// tie-break makes the pick STABLE even when two byte-identical forks collide on
// one digest (their identical `resolved_revision` means the same content ran —
// only the fork NAME badge is then lossy, deterministically).
export async function resolvePackageProvenanceByRevision(
  resolvedRevision: string,
  db?: Db,
): Promise<RunPackageProvenance | null> {
  const d = resolveDb(db);
  const rows = await d
    .select({
      packageName: pi.name,
      versionLabel: pi.versionLabel,
      localPackageName: lp.name,
      sourceLocalPackageId: pi.sourceLocalPackageId,
      resolvedRevision: pi.resolvedRevision,
    })
    .from(pi)
    .leftJoin(lp, eq(lp.id, pi.sourceLocalPackageId))
    .where(eq(pi.resolvedRevision, resolvedRevision))
    .orderBy(asc(pi.id))
    .limit(2);
  const row =
    rows.find(
      (candidate: Record<string, unknown>) => candidate.sourceLocalPackageId,
    ) ?? rows[0];

  if (!row) return null;

  return {
    packageName: row.packageName,
    versionLabel: row.versionLabel,
    localPackageName: row.localPackageName ?? null,
    kind: row.sourceLocalPackageId ? "local_cut" : "upstream",
    installDigest12: String(row.resolvedRevision ?? resolvedRevision).slice(
      0,
      12,
    ),
  };
}

export async function getRunPackageProvenance(
  runId: string,
  db?: Db,
): Promise<RunPackageProvenance | null> {
  const d = resolveDb(db);
  const [run] = await d
    .select({ flowRevision: schema.runs.flowRevision })
    .from(schema.runs)
    .where(eq(schema.runs.id, runId));

  if (!run?.flowRevision) return null;

  return resolvePackageProvenanceByRevision(run.flowRevision, d);
}
