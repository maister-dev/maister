import "server-only";

import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import type {
  ProjectRunnerCheckControl,
  ProjectRunnerCheckRelay,
  ProjectRunnerCheckInput,
} from "../../../runtime/execution-host-runner-check";

import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import {
  PROJECT_RUNNER_CHECK_TIMEOUT_MS,
  readProjectRunnerCheckEvidence,
} from "../../../runtime/execution-host-runner-check";
import { runnerSmokeProfileDigest } from "../../../runtime/runner-smoke-profile";

import { databaseNow } from "./enrollment/invitations";
import { readActiveDeliveryLease } from "./enrollment/session-lease";
import { requireAppliedProjectBinding } from "./project-binding-delivery";
import { getProjectBindingSettings, isProjectBindingETag } from "./project-bindings";
import { supportsRunnerCheck } from "./project-readiness-predicate";
import { noteInteractiveRunnerDemand } from "./project-run-readiness";

import { probeRequiresIsolation } from "@/lib/acp-runners/isolation-settings";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";
import {
  executionHostProjectReadiness,
  executionHostRunnerCheckLocks,
  platformAcpRunners,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError } from "@/lib/errors";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";

const log = pino({ name: "execution-host-runner-check" });
const cooldownMs = 30_000;
const claimLeaseMs = PROJECT_RUNNER_CHECK_TIMEOUT_MS + 10_000;

type Scope = Readonly<{ projectId: string; actorId: string }>;
type Reference = ProjectRunnerCheckRelay["arguments"][0];
type Dispatch = (
  hostId: string,
  request: ProjectRunnerCheckRelay,
) => Promise<ExecutionHostReadResult>;
type Runner = typeof platformAcpRunners.$inferSelect;

function conflict() {
  return new MaisterError(
    "CONFLICT",
    "Reload project execution hosts and retry the named runner check",
    {
      details: { reason: "settings_revision_mismatch" },
    },
  );
}

async function assertProjectRunnerProbeAllowed(db: Db, projectId: string, runnerId: string): Promise<void> {
  if (await probeRequiresIsolation({ projectId, runnerIds: [runnerId] }, db))
    throw new MaisterError("PRECONDITION", "The project runner check lacks a qualified isolation driver", {
      details: { reason: "isolation_unavailable" },
    });
}

export function supportsProjectRunnerCheck(
  lease: Pick<ActiveDeliveryLease, "effectiveOperations">,
): boolean {
  return supportsRunnerCheck(lease.effectiveOperations);
}

function runnerProfile(runner: Runner) {
  return runnerSupervisorInput({
    snapshot: {
      ...runner,
      permissionPolicy: "default",
      providerKind: runner.provider.kind,
    },
  });
}

function claimScope(
  hostId: string,
  reference: Pick<Reference, "projectId" | "grantRevision" | "runnerId">,
) {
  const t = executionHostRunnerCheckLocks;

  return and(
    eq(t.hostId, hostId),
    eq(t.projectId, reference.projectId),
    eq(t.grantRevision, BigInt(reference.grantRevision)),
    eq(t.runnerId, reference.runnerId),
  );
}

export async function runnerCheckWorkloadControl(
  db: Db,
  lease: Pick<ActiveDeliveryLease, "hostId" | "effectiveOperations">,
  relay: ProjectRunnerCheckRelay,
): Promise<ProjectRunnerCheckControl> {
  const [reference] = relay.arguments;
  const { hostId } = lease;

  if (!supportsProjectRunnerCheck(lease)) throw conflict();
  await assertTaskLaunchUserAuthority(
    db,
    reference.projectId,
    reference.actorId,
    ["editSettings"],
  );
  const binding = await requireAppliedProjectBinding(
    db,
    hostId,
    reference.projectId,
  );

  if (binding.revision !== reference.grantRevision) throw conflict();
  const [claim] = await db
    .select({ claim: executionHostRunnerCheckLocks.inFlightToken })
    .from(executionHostRunnerCheckLocks)
    .where(
      and(
        claimScope(hostId, reference),
        eq(
          executionHostRunnerCheckLocks.profileDigest,
          reference.profileDigest,
        ),
        sql`${executionHostRunnerCheckLocks.inFlightUntil} > statement_timestamp()`,
      ),
    );

  if (claim?.claim !== reference.claimId) throw conflict();
  const [runner] = await db
    .select()
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, reference.runnerId));

  if (
    !runner?.enabled ||
    projectRunnerRevision(runner) !== reference.runnerRevision
  )
    throw conflict();
  await assertProjectRunnerProbeAllowed(db, reference.projectId, reference.runnerId);
  const profile = runnerProfile(runner);

  if (runnerSmokeProfileDigest(profile) !== reference.profileDigest)
    throw conflict();

  return {
    operation: "checkProjectRunner",
    arguments: [
      {
        repositoryId: binding.repositoryId,
        grantRevision: binding.revision,
        profileDigest: reference.profileDigest,
        runner: profile,
      },
    ],
  };
}

export function readProjectRunnerCheckResult(
  relay: ProjectRunnerCheckRelay,
  result: ExecutionHostReadResult,
): ExecutionHostReadResult {
  const [reference] = relay.arguments;
  const evidence = readProjectRunnerCheckEvidence(result.body);

  if (
    result.status !== 200 ||
    !evidence ||
    evidence.runnerId !== reference.runnerId ||
    (evidence.readiness === "ready" &&
      evidence.runnerSmokeProfileDigest !== reference.profileDigest) ||
    (evidence.runnerSmokeProfileDigest !== null &&
      evidence.runnerSmokeProfileDigest !== reference.profileDigest)
  )
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The workload did not return matching redacted runner evidence",
      {
        details: { reason: "host_readiness_probe_unavailable" },
      },
    );

  return { status: 200, body: evidence };
}

export async function checkProjectRunner(
  db: Db,
  scope: Scope,
  etag: string | null,
  request: ProjectRunnerCheckInput,
  dispatch: Dispatch,
) {
  if (!isProjectBindingETag(etag)) throw conflict();
  const { hostId, runnerId } = request;
  const claim = await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    if ((await getProjectBindingSettings(tx, scope)).etag !== etag)
      throw conflict();
    const binding = await requireAppliedProjectBinding(
      tx,
      hostId,
      scope.projectId,
    );
    const lease = await readActiveDeliveryLease(tx, hostId);

    if (!lease) throw conflict();
    if (!supportsProjectRunnerCheck(lease))
      return { kind: "unsupported" } as const;
    const [runner] = await tx
      .select()
      .from(platformAcpRunners)
      .where(eq(platformAcpRunners.id, runnerId))
      .for("share");

    if (
      !runner?.enabled ||
      projectRunnerRevision(runner) !== request.runnerRevision
    )
      throw conflict();
    await assertProjectRunnerProbeAllowed(tx, scope.projectId, runnerId);
    const now = await databaseNow(tx);
    const profileDigest = runnerSmokeProfileDigest(runnerProfile(runner));
    const reference: Reference = {
      ...scope,
      runnerId,
      grantRevision: binding.revision,
      runnerRevision: projectRunnerRevision(runner),
      profileDigest,
      claimId: randomUUID(),
    };
    const [previous] = await tx
      .select()
      .from(executionHostRunnerCheckLocks)
      .where(claimScope(hostId, reference))
      .for("update");

    if (previous?.inFlightUntil && previous.inFlightUntil > now)
      return { kind: "pending" } as const;
    if (previous?.cooldownUntil && previous.cooldownUntil > now)
      return {
        kind: "rateExceeded",
        retryAfter: Math.ceil(
          (previous.cooldownUntil.getTime() - now.getTime()) / 1000,
        ),
      } as const;
    const values = {
      hostId,
      runnerId,
      projectId: scope.projectId,
      grantRevision: BigInt(binding.revision),
      profileDigest,
      // Lost delivery, a failed check or an abandoned claim must never revive an older success.
      lastReason: "runner_smoke_required",
      lastCheckedAt: sql`clock_timestamp()`,
      inFlightToken: reference.claimId,
      inFlightUntil: new Date(now.getTime() + claimLeaseMs),
      cooldownUntil: new Date(now.getTime() + cooldownMs),
    };
    const table = executionHostRunnerCheckLocks;

    await tx
      .insert(table)
      .values(values)
      .onConflictDoUpdate({
        target: [
          table.hostId,
          table.projectId,
          table.grantRevision,
          table.runnerId,
        ],
        set: values,
      });
    await declareStageDHostRegistryWriter(tx);
    const readiness = executionHostProjectReadiness;

    await tx
      .update(readiness)
      .set({ expiresAt: sql`statement_timestamp()` })
      .where(
        and(
          eq(readiness.hostId, hostId),
          eq(readiness.projectId, scope.projectId),
          eq(readiness.runnerId, runnerId),
          eq(readiness.grantRevision, BigInt(reference.grantRevision)),
          sql`${readiness.checkedAt} < statement_timestamp() AND ${readiness.expiresAt} > statement_timestamp()`,
        ),
      );

    return {
      kind: "claimed",
      lease,
      relay: {
        operation: "checkProjectRunner",
        arguments: [reference],
      } satisfies ProjectRunnerCheckRelay,
    } as const;
  });

  if (claim.kind !== "claimed") return claim;
  const { lease, relay } = claim;
  const [reference] = relay.arguments;

  log.info(
    { hostId, projectId: scope.projectId, runnerId },
    "invalidated previous project runner evidence",
  );
  try {
    const result = readProjectRunnerCheckResult(
      relay,
      await dispatch(hostId, relay),
    );
    const evidence = readProjectRunnerCheckEvidence(result.body);

    if (!evidence) throw conflict();
    await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      const current = await readActiveDeliveryLease(tx, hostId);

      if (
        !current ||
        current.sessionId !== lease.sessionId ||
        current.generation !== lease.generation
      )
        throw conflict();
      await runnerCheckWorkloadControl(tx, current, relay);
      const [released] = await tx
        .update(executionHostRunnerCheckLocks)
        .set({
          inFlightToken: null,
          inFlightUntil: null,
          lastReason: evidence.readiness,
          lastCheckedAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            claimScope(hostId, reference),
            eq(executionHostRunnerCheckLocks.inFlightToken, reference.claimId),
          ),
        )
        .returning({ hostId: executionHostRunnerCheckLocks.hostId });

      if (!released) throw conflict();
      await noteInteractiveRunnerDemand(tx, scope.projectId, [runnerId]);
    });
    log.info(
      {
        hostId,
        projectId: scope.projectId,
        runnerId,
        reason: evidence.readiness,
      },
      "named workload runner check completed",
    );

    return { kind: "checked", evidence } as const;
  } catch (error) {
    log.warn({ hostId, projectId: scope.projectId, runnerId }, "releasing unsettled project runner check");
    await db
      .update(executionHostRunnerCheckLocks)
      .set({
        inFlightToken: null,
        inFlightUntil: null,
        lastCheckedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          claimScope(hostId, reference),
          eq(executionHostRunnerCheckLocks.inFlightToken, reference.claimId),
        ),
      );

    throw error;
  }
}
