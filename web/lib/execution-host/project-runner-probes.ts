import "server-only";
import type { Db } from "./db";
import type {
  RunnerProbe,
  RunnerProbeScope,
} from "../../../runtime/project-runner-probe";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import { and, eq, sql } from "drizzle-orm";
import {
  providerEnvironmentNames,
  readRunnerProbe,
  readModels,
  readPresence,
} from "../../../runtime/project-runner-probe";
import { runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import {
  executionHostRunnerCheckLocks as checks,
  platformAcpRunners as runners,
} from "@/lib/db/schema";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { MaisterError } from "@/lib/errors";
import { projectRunnerSmokeDigest } from "./project-readiness-predicate";
import { requireAppliedProjectBinding } from "./project-binding-authority";
import { readActiveDeliveryLease } from "./enrollment/session-lease";

type Runner = typeof runners.$inferSelect;
export function runnerEnvironmentRefs(runner: Runner): string[] {
  const profile = runnerSupervisorInput({
    snapshot: { ...runner, providerKind: runner.provider.kind },
  });
  return providerEnvironmentNames(profile.provider);
}
function unavailable(): never {
  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "The named runner observation is unavailable or has changed",
    { details: { reason: "host_readiness_probe_unavailable" } },
  );
}

export async function currentRunnerProbe(
  db: Db,
  hostId: string,
  projectId: string,
  runnerId: string,
) {
  const lease = await readActiveDeliveryLease(db, hostId);
  if (!lease) unavailable();
  const binding = await requireAppliedProjectBinding(db, hostId, projectId);
  const [runner] = await db
    .select()
    .from(runners)
    .where(eq(runners.id, runnerId))
    .for("share");
  if (!runner?.enabled) unavailable();
  const scope: RunnerProbeScope = {
    hostId,
    storeId: lease.storeId,
    projectId,
    grantRevision: binding.revision,
    sourceRevision: binding.sourceRevision,
    runnerId,
    runnerRevision: projectRunnerRevision(runner),
    approvedProfile: projectRunnerSmokeDigest(runner),
  };
  return { lease, runner, scope };
}

export async function requireRunnerApproval(
  db: Db,
  q: RunnerProbeScope,
): Promise<void> {
  const [approval] = await db
    .select({ reason: checks.lastReason })
    .from(checks)
    .where(
      and(
        eq(checks.hostId, q.hostId),
        eq(checks.projectId, q.projectId),
        eq(checks.runnerId, q.runnerId),
        eq(checks.grantRevision, BigInt(q.grantRevision)),
        eq(checks.profileDigest, q.approvedProfile),
        sql`${checks.lastCheckedAt} BETWEEN statement_timestamp()-interval '24 hours' AND statement_timestamp() AND ${checks.inFlightToken} IS NULL`,
      ),
    )
    .for("share");
  if (approval?.reason !== "ready") unavailable();
}

export async function requireRunnerProbe(
  db: Db,
  hostId: string,
  input: RunnerProbe,
) {
  const request = readRunnerProbe(input.operation, input.arguments);
  const [, q] = request.arguments;
  if (q.hostId !== hostId) unavailable();
  const { lease, runner, scope } = await currentRunnerProbe(
    db,
    hostId,
    q.projectId,
    q.runnerId,
  );
  if (
    scope.storeId !== q.storeId ||
    scope.grantRevision !== q.grantRevision ||
    scope.sourceRevision !== q.sourceRevision ||
    scope.runnerRevision !== q.runnerRevision ||
    scope.approvedProfile !== q.approvedProfile ||
    !lease.effectiveOperations.includes(request.operation)
  )
    unavailable();
  await requireRunnerApproval(db, scope);
  if (request.operation === "resolveProjectModels") {
    await assertTaskLaunchUserAuthority(db, q.projectId, request.arguments[0], [
      "editSettings",
    ]);
    if (!lease.effectiveOperations.includes("transferProjectWindow"))
      unavailable();
  } else {
    const allowed = runnerEnvironmentRefs(runner);
    if (
      !request.arguments[1].envRefNames.every((name) => allowed.includes(name))
    )
      unavailable();
  }
  return lease;
}
export function validateRunnerReply(
  request: RunnerProbe,
  result: ExecutionHostReadResult,
): void {
  if (result.status !== 200) unavailable();
  if (request.operation === "resolveProjectModels")
    readModels(request, result.body);
  else readPresence(request, result.body);
}
