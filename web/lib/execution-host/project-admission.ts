import "server-only";

import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type { PlacementDemand } from "./operation-demand";

import { and, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import { executionHostProjectReadiness, platformAcpRunners } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";

import { executionProfileDigest } from "./capability-evidence";
import { lockPlacementHost, readActiveDeliveryLease } from "./enrollment/session-lease";
import { evaluateOperationDemand, retainedOperationDemand } from "./operation-demand";
import { requireAppliedProjectBinding } from "./project-binding-authority";
import { matchesProjectRunnerEvidence, projectRunnerSmokeDigest, runnerTransportRefusal } from "./project-readiness-predicate";

type Reader = Pick<Db, "select">;
const log = pino({ name: "project-admission" });

export async function readRunnerEvidence(
  db: Reader, lease: ActiveDeliveryLease, demand: PlacementDemand, grantRevision: string,
) {
  const runnerIds = [...new Set(demand.runnerIds)];
  const profile = executionProfileDigest(lease);
  if (!lease.observationId) return { reason: "launch_execution_host_unavailable" } as const;
  const evidence = await db.select({ ready: executionHostProjectReadiness, runner: platformAcpRunners })
    .from(executionHostProjectReadiness)
    .innerJoin(
      platformAcpRunners,
      eq(platformAcpRunners.id, executionHostProjectReadiness.runnerId),
    )
    .where(
      and(
        eq(executionHostProjectReadiness.hostId, lease.hostId),
        eq(executionHostProjectReadiness.projectId, demand.projectId),
        eq(executionHostProjectReadiness.grantRevision, BigInt(grantRevision)),
        eq(executionHostProjectReadiness.observationId, lease.observationId),
        inArray(executionHostProjectReadiness.runnerId, runnerIds),
        sql`${executionHostProjectReadiness.expiresAt} > statement_timestamp()`,
      ),
    );
  const current = new Map(
    evidence
      .filter(
        ({ ready, runner }) =>
          runner.enabled &&
          (!demand.runnerConfigs?.[runner.id] ||
            demand.runnerConfigs[runner.id] ===
              workspaceEvidenceDigest(
                snapshotRunner(runnerCatalogEntry(runner)),
              )) &&
          matchesProjectRunnerEvidence(
            ready,
            projectRunnerRevision(runner),
            profile,
            projectRunnerSmokeDigest(runner),
          ),
      )
      .map(({ ready }) => [ready.runnerId, ready.reason] as const),
  );
  log.debug(
    {
      hostId: lease.hostId,
      projectId: demand.projectId,
      profile,
      required: runnerIds.length,
      matched: current.size,
      oldestEvidenceAgeMs: evidence.length
        ? Math.max(
            ...evidence.map(
              ({ ready }) => Date.now() - ready.checkedAt.getTime(),
            ),
          )
        : null,
    },
    "checked project runner evidence",
  );
  return { current, profile, runnerIds, evidence };
}

export async function assessRunnerEvidence(
  db: Reader,
  lease: ActiveDeliveryLease,
  demand: PlacementDemand,
  grantRevision: string,
) {
  const result = await readRunnerEvidence(db, lease, demand, grantRevision);
  if (!result.current) return result;
  const { current, profile, runnerIds, evidence } = result;
  // Surface a known refusal before pending probes, in Flow order regardless of SQL row order.
  for (const runnerId of runnerIds) {
    const reason = current.get(runnerId);
    if (reason) return { reason, runnerId } as const;
  }
  const pending = runnerIds.find((id) => !current.has(id));
  if (pending !== undefined)
    return { reason: "launch_runner_readiness_required", runnerId: pending } as const;
  const runnerDigest = workspaceEvidenceDigest(evidence.map(({ ready }) =>
    [ready.runnerId, ready.runnerRevision, ready.runnerSmokeProfileDigest]).sort(([a], [b]) => String(a).localeCompare(String(b))));
  return { profile, runnerIds, runnerDigest } as const;
}

/** Re-evaluate the original owner before the first interactive effect or a new assignment epoch. */
export async function assertRetainedProjectDemand(
  db: Reader, runId: string, hostId: string, claim?: { assignmentId: string; operation: string },
): Promise<void> {
  const host = await lockPlacementHost(db, hostId);
  if (host?.kind !== "outbound") return;
  const demand = await retainedOperationDemand(db, runId);
  const scoped = demand && (demand.flowRevisionId || demand.agentId || demand.runnerIds.length);
  if (!claim && !scoped) return;
  const lease = host.retiredAt ? undefined : await readActiveDeliveryLease(db, hostId);
  const refuse = (reason: string, operation?: string) => new MaisterError(
    "EXECUTOR_UNAVAILABLE", "The original supervisor cannot currently execute the pinned Run",
    { details: { reason, runId, hostId, assignmentId: claim?.assignmentId, operation } },
  );
  if (!lease) throw refuse("host_channel_unavailable", claim?.operation);
  if (!scoped) {
    if (claim && !lease.effectiveOperations.includes(claim.operation))
      throw refuse("host_channel_unavailable", claim.operation);
    return;
  }
  const decision = await evaluateOperationDemand(db, host, lease, demand);
  if (claim && decision.reason)
    throw new MaisterError("PRECONDITION", "The retained supervisor no longer satisfies the pinned Run", {
      details: {
        reason: "host_channel_unavailable", runId, hostId, assignmentId: claim.assignmentId,
        operation: decision.missing, exclusion: decision.reason,
      },
    });
  if (decision.reason) throw refuse("host_channel_unavailable", decision.missing);
  const refusal = runnerTransportRefusal(lease.effectiveOperations);
  if (refusal) throw refuse(refusal);
  const binding = await requireAppliedProjectBinding(db, hostId, demand.projectId).catch((error: unknown) => {
    if (isMaisterError(error) && error.details?.reason === "project_binding_required")
      throw refuse("project_binding_required");
    throw error;
  });
  const readiness = await assessRunnerEvidence(db, lease, demand, binding.revision);
  if (readiness.reason) throw refuse(readiness.reason);
}
