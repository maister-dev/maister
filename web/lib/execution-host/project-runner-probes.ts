import "server-only";
import type { Db } from "./db";
import type {
  RunnerProbe,
  RunnerProbeScope,
} from "../../../runtime/project-runner-probe";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  providerEnvironmentNames,
  readRunnerProbe,
  readModels,
  readPresence,
} from "../../../runtime/project-runner-probe";
import { runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import {
  capabilityRecords,
  executionHostRunnerCheckLocks as checks,
  platformMcpServers,
  platformAcpRunners as runners,
  projectMcpBindings,
} from "@/lib/db/schema";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { MaisterError } from "@/lib/errors";
import { referencedEnvNames } from "@/lib/mcp/value-grammar";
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

function extractMcpEnvRefs(source: unknown): string[] {
  if (!source || typeof source !== "object" || Array.isArray(source)) return [];
  const record = source as Record<string, unknown>;
  const env =
    record.env && typeof record.env === "object" && !Array.isArray(record.env)
      ? (record.env as Record<string, string>)
      : undefined;
  const headers =
    record.headers &&
    typeof record.headers === "object" &&
    !Array.isArray(record.headers)
      ? (record.headers as Record<string, string>)
      : undefined;
  const bearerTokenEnv =
    typeof record.bearerTokenEnv === "string"
      ? record.bearerTokenEnv
      : undefined;
  return referencedEnvNames({ env, headers, bearerTokenEnv });
}

export async function projectMcpEnvironmentRefs(
  db: Db,
  projectId: string,
): Promise<string[]> {
  const names = new Set<string>();
  const projectRecords = await db
    .select({ material: capabilityRecords.material })
    .from(capabilityRecords)
    .where(
      and(
        eq(capabilityRecords.projectId, projectId),
        eq(capabilityRecords.kind, "mcp"),
        isNull(capabilityRecords.disabledAt),
      ),
    );
  for (const row of projectRecords) {
    for (const name of extractMcpEnvRefs(row.material)) names.add(name);
  }
  const boundRows = await db
    .select({
      configOverlay: projectMcpBindings.configOverlay,
      targetKind: projectMcpBindings.targetKind,
      platformEnv: platformMcpServers.env,
      platformHeaders: platformMcpServers.headers,
      platformBearer: platformMcpServers.bearerTokenEnv,
    })
    .from(projectMcpBindings)
    .leftJoin(
      platformMcpServers,
      and(
        eq(projectMcpBindings.targetKind, "platform"),
        eq(platformMcpServers.id, projectMcpBindings.targetId),
      ),
    )
    .where(
      and(
        eq(projectMcpBindings.projectId, projectId),
        eq(projectMcpBindings.enabled, true),
      ),
    );
  for (const row of boundRows) {
    for (const name of extractMcpEnvRefs(row.configOverlay)) names.add(name);
    if (row.targetKind === "platform") {
      for (const name of referencedEnvNames({
        env: row.platformEnv,
        headers: row.platformHeaders,
        bearerTokenEnv: row.platformBearer,
      }))
        names.add(name);
    }
  }
  return [...names];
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
    const allowed = new Set([
      ...runnerEnvironmentRefs(runner),
      ...(await projectMcpEnvironmentRefs(db, q.projectId)),
    ]);
    if (!request.arguments[1].envRefNames.every((name) => allowed.has(name)))
      unavailable();
  }
  return lease;
}
export function validateRunnerReply(
  request: RunnerProbe,
  result: ExecutionHostReadResult,
): void {
  if (result.status !== 200) unavailable();
  try {
    if (request.operation === "resolveProjectModels")
      readModels(request, result.body);
    else readPresence(request, result.body);
  } catch (error) {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The execution host returned an invalid runner probe reply",
      { cause: error },
    );
  }
}
