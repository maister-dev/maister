import "server-only";

import type { CompanyPlacementDemand } from "./company-placement";
import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";

import { and, eq, inArray } from "drizzle-orm";

import {
  executionHostCompanyReadiness,
  platformAcpRunners,
} from "@/lib/db/schema";
import { executionProfileDigest } from "./capability-evidence";
import { requiresIsolation } from "./operation-demand";
import { projectRunnerSmokeDigest } from "./project-readiness-predicate";

const COMPANY_RUNNER_READINESS_TTL_MS = 24 * 60 * 60 * 1000;

export async function companyRunnerEvidenceReady(
  db: Pick<Db, "select">,
  lease: ActiveDeliveryLease,
  demand: Pick<CompanyPlacementDemand, "companyId" | "isolation" | "runnerIds">,
  grantRevision: bigint,
): Promise<boolean> {
  const uniqueRunners = [...new Set(demand.runnerIds)];
  if (uniqueRunners.length === 0) return true;
  const protectedDemand = requiresIsolation(demand.isolation);
  const readinessRows = await db
    .select({
      runnerId: executionHostCompanyReadiness.runnerId,
      ready: executionHostCompanyReadiness.ready,
      observedAt: executionHostCompanyReadiness.observedAt,
      effectiveProfileDigest:
        executionHostCompanyReadiness.effectiveProfileDigest,
      smokeProfileDigest:
        executionHostCompanyReadiness.runnerSmokeProfileDigest,
    })
    .from(executionHostCompanyReadiness)
    .where(
      and(
        eq(executionHostCompanyReadiness.hostId, lease.hostId),
        eq(executionHostCompanyReadiness.companyId, demand.companyId),
        eq(executionHostCompanyReadiness.grantRevision, grantRevision),
        inArray(executionHostCompanyReadiness.runnerId, uniqueRunners),
      ),
    );
  const byRunner = new Map(readinessRows.map((row) => [row.runnerId, row]));
  const staleCutoffMs = Date.now() - COMPANY_RUNNER_READINESS_TTL_MS;
  const protectedRunners = protectedDemand
    ? await db
        .select()
        .from(platformAcpRunners)
        .where(
          and(
            inArray(platformAcpRunners.id, uniqueRunners),
            eq(platformAcpRunners.enabled, true),
          ),
        )
    : [];
  const exactSmokeDigests = new Map(
    protectedRunners.map((runner) => [
      runner.id,
      { digest: projectRunnerSmokeDigest(runner), updatedAt: runner.updatedAt },
    ]),
  );
  for (const runnerId of uniqueRunners) {
    const row = byRunner.get(runnerId);
    const expected = exactSmokeDigests.get(runnerId);
    if (
      !row ||
      !row.ready ||
      row.observedAt.getTime() < staleCutoffMs ||
      (protectedDemand &&
        (row.effectiveProfileDigest !== executionProfileDigest(lease) ||
          !expected ||
          row.smokeProfileDigest !== expected.digest ||
          row.observedAt < expected.updatedAt))
    ) {
      return false;
    }
  }
  return true;
}
