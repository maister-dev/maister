import "server-only";

import type { Db } from "./db";
import type { ExecutionHost } from "@/lib/db/schema";

import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { platformAcpRunners } from "@/lib/db/schema";

const directRunnerEvidence = z.strictObject({ checkedAt: z.iso.datetime(), revisions: z.record(z.string(), z.string()) });

export function readyDirectRunners(
  host: ExecutionHost,
  runners: readonly (typeof platformAcpRunners.$inferSelect)[],
  requireEvidence: boolean,
) {
  if (!requireEvidence && host.capabilities.directProjectRunners === undefined)
    return runners;
  const evidence = directRunnerEvidence.safeParse(
    host.capabilities.directProjectRunners,
  );
  if (!evidence.success) return [];
  const ageMs = Date.now() - Date.parse(evidence.data.checkedAt);
  if (!Number.isFinite(ageMs) || Math.abs(ageMs) > 60_000) return [];
  return runners.filter(
    (runner) =>
      evidence.data.revisions[runner.id] === projectRunnerRevision(runner),
  );
}

export async function directRunnersAreReady(
  db: Pick<Db, "select">,
  host: ExecutionHost,
  runnerIds: readonly string[],
  options: Readonly<{
    requireEvidence: boolean;
    expectedRevisions?: Readonly<Record<string, string>>;
    lockRows?: boolean;
  }> = { requireEvidence: true },
): Promise<boolean> {
  const uniqueIds = [...new Set(runnerIds)];
  if (uniqueIds.length === 0) return true;
  const query = db
    .select()
    .from(platformAcpRunners)
    .where(
      and(
        inArray(platformAcpRunners.id, uniqueIds),
        eq(platformAcpRunners.enabled, true),
      ),
    );
  const runners = options.lockRows ? await query.for("share") : await query;
  if (runners.length !== uniqueIds.length) return false;
  if (options.expectedRevisions) {
    for (const runner of runners) {
      const expected = options.expectedRevisions[runner.id];
      if (expected !== undefined && projectRunnerRevision(runner) !== expected) {
        return false;
      }
    }
  }
  return (
    readyDirectRunners(host, runners, options.requireEvidence).length ===
    runners.length
  );
}
