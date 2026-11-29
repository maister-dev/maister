import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { SpaceDb } from "./access";
import type {
  InstalledState,
  Observation,
  ReleaseObservationInput,
} from "./release-step-contract";

import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import { assertSpaceWritable, spaceNotFound } from "./access";
import {
  adoptNativeRelease,
  readNativeReleaseState,
} from "./release-adapters/native-package";
import {
  readExternalReleaseState,
  registeredSpaceReleaseObserver,
} from "./release-adapters/observers";
import {
  getSpaceReleaseSet,
  lockReleaseProjects,
  readReleaseSet,
  releaseConflict,
} from "./release-set";
import { releaseStepSummary } from "./release-step-store";
import { RESTORE_PENDING } from "./release-step-contract";
import { sealReleaseReviewBasis } from "./release-review-proof";
import { readAuthorizedInitiativeAgreement } from "./evidence";

import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import {
  spaceIdempotencyRecords,
  spaceReleaseClaims,
  spaceReleaseMatrixCells,
  spaceReleaseObservations,
  spaceReleaseSets,
  spaceReleaseStepAttempts,
  spaceReleaseStepDependencies,
  spaceReleaseSteps,
  spaceReleaseTargets,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";

const log = pino({
  name: "spaces.release-steps",
  level: process.env.LOG_LEVEL ?? "info",
});
const MAX_ATTEMPTS = 3;

type Viewer = Pick<SessionUser, "id" | "role">;
type Step = typeof spaceReleaseSteps.$inferSelect;
type Target = typeof spaceReleaseTargets.$inferSelect;
type Claim = typeof spaceReleaseClaims.$inferSelect;
type Operation = { revision: number; key: string };
type ObservationProof = {
  tokenId?: string;
  subjectId: string;
  callback: ReleaseObservationInput;
};

async function readStep(db: SpaceDb, releaseId: string, stepId: string) {
  const [entry] = await db
    .select({ step: spaceReleaseSteps, target: spaceReleaseTargets })
    .from(spaceReleaseSteps)
    .innerJoin(
      spaceReleaseTargets,
      eq(spaceReleaseTargets.id, spaceReleaseSteps.targetId),
    )
    .where(
      and(
        eq(spaceReleaseSteps.id, stepId),
        eq(spaceReleaseSteps.releaseSetId, releaseId),
      ),
    );

  if (!entry) throw spaceNotFound();

  return entry;
}

async function readAuthorizedStep(
  tx: SpaceDb,
  viewer: Viewer,
  releaseId: string,
  stepId: string,
  observer?: ObservationProof,
) {
  const visible = await readReleaseSet(tx, viewer, releaseId);
  const { space, initiative, agreement, memberRole } =
    await readAuthorizedInitiativeAgreement(
      tx,
      viewer,
      visible.row.spaceId,
      visible.row.initiativeId,
      { forUpdate: true },
    );
  const [row] = await tx
    .select()
    .from(spaceReleaseSets)
    .where(eq(spaceReleaseSets.id, releaseId))
    .for("update");

  if (!row) throw spaceNotFound();
  assertSpaceWritable(space);
  if (memberRole === "reader" && !observer)
    throw new MaisterError(
      "UNAUTHORIZED",
      "Current Space contribution and project release authority are required",
    );
  if (
    row.agreementRevision !== initiative.currentAgreementRevision ||
    row.status !== "qualified"
  )
    releaseConflict("stale_revision");
  if (!observer)
    await lockReleaseProjects(
      tx,
      space.id,
      agreement.participatingProjectIds,
      viewer,
    );
  const result = await readStep(tx, releaseId, stepId);
  const [target] = await tx
    .select()
    .from(spaceReleaseTargets)
    .where(eq(spaceReleaseTargets.id, result.target.id))
    .for("update");
  const [step] = await tx
    .select()
    .from(spaceReleaseSteps)
    .where(eq(spaceReleaseSteps.id, stepId))
    .for("update");

  if (!target || !step) throw spaceNotFound();
  if (target.status !== "active") releaseConflict("release_target_disabled");

  return { row, target, step };
}

async function assertPredecessorsVerified(
  tx: SpaceDb,
  step: Step,
): Promise<void> {
  const blocking = await tx
    .select({ id: spaceReleaseSteps.id })
    .from(spaceReleaseStepDependencies)
    .innerJoin(
      spaceReleaseSteps,
      eq(spaceReleaseSteps.id, spaceReleaseStepDependencies.dependsOnStepId),
    )
    .where(
      and(
        eq(spaceReleaseStepDependencies.stepId, step.id),
        sql`${spaceReleaseSteps.status} <> 'verified'`,
      ),
    );

  if (blocking.length) releaseConflict("no_safe_release_order");
}

function readTarget(db: SpaceDb, target: Target): Promise<Observation | null> {
  return target.targetKind === "native_project_package"
    ? readNativeReleaseState(db, target)
    : readExternalReleaseState(target);
}

function expectedMatches(step: Step, state: InstalledState): boolean {
  return (
    step.expectedRef === state.ref &&
    step.expectedDigest === state.digest &&
    (!step.expectedPackageInstallId ||
      state.installId === step.expectedPackageInstallId)
  );
}

function sameState(left: InstalledState, right: InstalledState): boolean {
  return contentDigest(left) === contentDigest(right);
}

async function updateStep(
  tx: SpaceDb,
  step: Step,
  updates: Partial<Pick<Step, "status" | "failureReason" | "verifiedAt">>,
) {
  const [saved] = await tx
    .update(spaceReleaseSteps)
    .set({ ...updates, revision: step.revision + 1, updatedAt: new Date() })
    .where(eq(spaceReleaseSteps.id, step.id))
    .returning();

  if (!saved) throw spaceNotFound();

  return saved;
}

function receipt(step: Step, claim?: Claim) {
  return {
    ...releaseStepSummary(step),
    ...(claim
      ? {
          leaseEpoch: claim.leaseEpoch,
          leaseExpiresAt: claim.leaseExpiresAt.toISOString(),
        }
      : {}),
  };
}

async function replayStepOperation(
  tx: SpaceDb,
  viewer: Viewer,
  step: Step,
  key: string,
  digest: string,
) {
  const [previous] = await tx
    .select()
    .from(spaceIdempotencyRecords)
    .where(
      and(
        eq(spaceIdempotencyRecords.principalUserId, viewer.id),
        eq(spaceIdempotencyRecords.scopeKind, "release_step"),
        eq(spaceIdempotencyRecords.resourceId, step.id),
        eq(spaceIdempotencyRecords.idempotencyKey, key),
      ),
    );

  if (previous && previous.requestDigest !== digest)
    releaseConflict("idempotency_payload_mismatch");

  return previous?.responseJson as ReturnType<typeof receipt> | undefined;
}

async function rememberStepOperation(
  tx: SpaceDb,
  viewer: Viewer,
  step: Step,
  key: string,
  digest: string,
  proof: ReturnType<typeof receipt>,
): Promise<void> {
  await tx.insert(spaceIdempotencyRecords).values({
    principalUserId: viewer.id,
    scopeKind: "release_step",
    spaceId: step.spaceId,
    resourceId: step.id,
    requestDigest: digest,
    idempotencyKey: key,
    responseStatus: 200,
    responseJson: proof,
    expiresAt: new Date(Date.now() + 90 * 86400_000),
  });
}

export async function claimSpaceReleaseStep(
  db: SpaceDb,
  viewer: Viewer,
  releaseId: string,
  stepId: string,
  input: Operation & { ttlSeconds: number },
) {
  await readReleaseSet(db, viewer, releaseId);
  const outside = await readStep(db, releaseId, stepId);
  const observed = await readTarget(db, outside.target);

  return db.transaction(async (tx) => {
    const { row, target, step } = await readAuthorizedStep(
      tx,
      viewer,
      releaseId,
      stepId,
    );
    const digest = contentDigest({ action: "claim", ...input });
    const replay = await replayStepOperation(
      tx,
      viewer,
      step,
      input.key,
      digest,
    );

    if (replay) return replay;
    if (
      step.revision !== input.revision ||
      !["ready", "held"].includes(step.status) ||
      outside.target.revision !== target.revision
    )
      releaseConflict("stale_revision");
    await assertPredecessorsVerified(tx, step);

    if (!observed) {
      const reason =
        target.targetKind === "external_environment" &&
        !registeredSpaceReleaseObserver(target)
          ? "missing_target_observer"
          : "effect_outcome_unknown";
      const saved = await updateStep(tx, step, {
        status: "held",
        failureReason: reason,
      });
      const proof = receipt(saved);

      await rememberStepOperation(tx, viewer, step, input.key, digest, proof);

      return proof;
    }
    const component =
      target.targetKind === "native_project_package"
        ? row.baselineTuple.pins.find(
            (pin) => pin.packageName === target.packageName,
          )
        : row.baselineTuple.pins.find(
            (pin) => pin.projectId === target.projectId,
          );
    const priorRef = component && (component.peeledSha ?? component.commitSha);

    if (
      step.stepKind !== "joint_verify" &&
      (!priorRef ||
        priorRef !== observed.state.ref ||
        (component?.materialDigest &&
          component.materialDigest !== observed.state.digest))
    )
      releaseConflict("release_ref_mismatch");

    const [last] = await tx
      .select({ epoch: spaceReleaseClaims.leaseEpoch })
      .from(spaceReleaseClaims)
      .where(eq(spaceReleaseClaims.releaseStepId, step.id))
      .orderBy(desc(spaceReleaseClaims.leaseEpoch))
      .limit(1);
    const [latestAttempt] = await tx
      .select({ seq: spaceReleaseStepAttempts.attemptSeq })
      .from(spaceReleaseStepAttempts)
      .where(eq(spaceReleaseStepAttempts.releaseStepId, step.id))
      .orderBy(desc(spaceReleaseStepAttempts.attemptSeq))
      .limit(1);
    const attemptSeq = (latestAttempt?.seq ?? 0) + 1;

    if (attemptSeq > MAX_ATTEMPTS) releaseConflict("effect_outcome_unknown");
    const [claim] = await tx
      .insert(spaceReleaseClaims)
      .values({
        id: randomUUID(),
        targetId: target.id,
        nativeAttachmentId: observed.state.attachmentId,
        deploymentScopeKey: target.deploymentScopeKey,
        releaseSetId: releaseId,
        releaseStepId: step.id,
        leaseEpoch: (last?.epoch ?? 0) + 1,
        claimedByUserId: viewer.id,
        leaseExpiresAt: new Date(Date.now() + input.ttlSeconds * 1000),
      })
      .onConflictDoNothing()
      .returning();

    if (!claim) releaseConflict("overlapping_release_in_flight");
    await tx.insert(spaceReleaseStepAttempts).values({
      id: randomUUID(),
      releaseStepId: step.id,
      attemptSeq,
      leaseEpoch: claim.leaseEpoch,
      operationKey: contentDigest({
        releaseId,
        stepId,
        leaseEpoch: claim.leaseEpoch,
      }),
      actorUserId: viewer.id,
      priorState: observed.state,
      status: "intent_committed",
    });
    const saved = await updateStep(tx, step, {
      status: "claimed",
      failureReason: null,
    });
    const proof = receipt(saved, claim);

    await rememberStepOperation(tx, viewer, step, input.key, digest, proof);
    log.info(
      {
        releaseId,
        stepId,
        attemptSeq,
        leaseEpoch: claim.leaseEpoch,
        targetId: target.id,
      },
      "release intent committed",
    );

    return proof;
  });
}

async function getActiveClaim(tx: SpaceDb, stepId: string) {
  const [claim] = await tx
    .select()
    .from(spaceReleaseClaims)
    .where(
      and(
        eq(spaceReleaseClaims.releaseStepId, stepId),
        eq(spaceReleaseClaims.claimState, "active"),
      ),
    )
    .for("update");
  const [attempt] = claim
    ? await tx
        .select()
        .from(spaceReleaseStepAttempts)
        .where(
          and(
            eq(spaceReleaseStepAttempts.releaseStepId, stepId),
            eq(spaceReleaseStepAttempts.leaseEpoch, claim.leaseEpoch),
          ),
        )
    : [];

  if (!claim || !attempt) releaseConflict("lease_fenced");

  return { claim, attempt };
}

async function releaseClaim(
  tx: SpaceDb,
  claim: Claim,
  reason: "released" | "expired",
) {
  await tx
    .update(spaceReleaseClaims)
    .set({ claimState: reason, releasedAt: new Date() })
    .where(eq(spaceReleaseClaims.id, claim.id));
}

async function findObservationReplay(
  db: SpaceDb,
  stepId: string,
  key: string,
  viewerId: string,
  callback: ReleaseObservationInput,
) {
  const [row] = await db
    .select()
    .from(spaceReleaseObservations)
    .where(
      and(
        eq(spaceReleaseObservations.releaseStepId, stepId),
        eq(spaceReleaseObservations.idempotencyKey, key),
      ),
    );

  if (
    row &&
    (row.observedByUserId !== viewerId ||
      row.evidence.callbackDigest !== contentDigest(callback))
  )
    releaseConflict("idempotency_payload_mismatch");

  return row;
}

async function reconcileObserved(
  db: SpaceDb,
  viewer: Viewer,
  releaseId: string,
  stepId: string,
  leaseEpoch: number,
  observed: Observation | null,
  opts: {
    recovery: boolean;
    proof?: ObservationProof;
    key?: string;
  },
) {
  return db.transaction(async (tx) => {
    const { row, step, target } = await readAuthorizedStep(
      tx,
      viewer,
      releaseId,
      stepId,
      opts.proof,
    );

    if (opts.key && opts.proof) {
      const previous = await findObservationReplay(
        tx,
        stepId,
        opts.key,
        viewer.id,
        opts.proof.callback,
      );

      if (previous)
        return {
          step,
          observationId: previous.id,
          verdict: previous.verdict,
          replayed: true,
          recordedAt: previous.createdAt,
        };
    }
    const { claim, attempt } = await getActiveClaim(tx, stepId);

    if (
      opts.proof &&
      (!claim.claimedByUserId ||
        !(await lockProjectWriteGrant(
          tx,
          target.projectId,
          claim.claimedByUserId,
          ["managePackages"],
        )))
    ) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "The release operator's current project grant is required",
      );
    }
    if (
      claim.leaseEpoch !== leaseEpoch ||
      (!opts.recovery && claim.leaseExpiresAt <= new Date())
    )
      releaseConflict("lease_fenced");
    if (
      !["dispatched", "unknown"].includes(step.status) &&
      !(
        opts.recovery &&
        step.status === "claimed" &&
        claim.leaseExpiresAt <= new Date()
      )
    )
      releaseConflict("lease_fenced");
    if (
      opts.proof &&
      (!observed ||
        registeredSpaceReleaseObserver(target) !== opts.proof.subjectId ||
        observed.sourceKind !== "external_observer" ||
        observed.producer !== opts.proof.subjectId)
    )
      throw new MaisterError(
        "UNAUTHORIZED",
        "The enrolled observer must supply current independent readback",
      );
    if (
      opts.proof &&
      observed &&
      (opts.proof.callback.observedRef !== observed.state.ref ||
        (opts.proof.callback.observedDigest ?? null) !== observed.state.digest)
    )
      releaseConflict("release_ref_mismatch");

    const restoring = step.failureReason === RESTORE_PENDING;
    const reached = Boolean(
      !restoring && observed && expectedMatches(step, observed.state),
    );
    const unchanged = Boolean(
      observed && sameState(observed.state, attempt.priorState),
    );
    const restored = Boolean(
      restoring &&
      observed &&
      observed.observedAt >= step.updatedAt &&
      observed.state.ref === attempt.priorState.ref &&
      observed.state.digest === attempt.priorState.digest &&
      observed.state.attachmentId === attempt.priorState.attachmentId &&
      observed.state.installId === attempt.priorState.installId,
    );
    const verified = reached || restored;
    let observationId: string | null = null;

    if (observed) {
      observationId = randomUUID();
      const evidence = {
        stepId,
        leaseEpoch,
        producer: observed.producer,
        purpose: restoring ? "restore_prior_state" : "verify_candidate",
        ...(opts.proof
          ? { callbackDigest: contentDigest(opts.proof.callback) }
          : {}),
        state: observed.state,
        observedAt: observed.observedAt.toISOString(),
      };

      await tx.insert(spaceReleaseObservations).values({
        id: observationId,
        spaceId: step.spaceId,
        releaseSetId: releaseId,
        releaseStepId: stepId,
        targetId: target.id,
        sourceKind: observed.sourceKind,
        verdict: verified ? "verified" : "mismatch",
        observedRef: observed.state.ref,
        observedDigest: observed.state.digest,
        observedPackageInstallId: observed.state.installId,
        effectiveGeneration: observed.state.effectiveGeneration,
        summary: verified
          ? "Independent readback matches the expected state"
          : "Independent readback differs from the expected state",
        evidence,
        evidenceDigest: contentDigest(evidence),
        leaseEpoch,
        idempotencyKey: opts.key,
        observedByUserId: viewer.id,
        tokenId: opts.proof?.tokenId,
        observedAt: observed.observedAt,
      });
    }

    if (verified) {
      const saved = await updateStep(tx, step, {
        status: restored ? "skipped" : "verified",
        verifiedAt: new Date(),
        failureReason: null,
      });

      await tx
        .update(spaceReleaseStepAttempts)
        .set({ status: "reconciled_verified", updatedAt: new Date() })
        .where(eq(spaceReleaseStepAttempts.id, attempt.id));
      await releaseClaim(tx, claim, "released");
      if (restored) {
        await tx
          .update(spaceReleaseSets)
          .set({ status: "held", updatedAt: new Date() })
          .where(eq(spaceReleaseSets.id, releaseId));
      } else {
        const [next] = await tx
          .select()
          .from(spaceReleaseSteps)
          .where(
            and(
              eq(spaceReleaseSteps.releaseSetId, releaseId),
              eq(spaceReleaseSteps.stepOrder, step.stepOrder + 1),
              eq(spaceReleaseSteps.status, "pending"),
            ),
          );

        if (next) await updateStep(tx, next, { status: "ready" });
        else
          await sealReleaseReviewBasis(tx, {
            releaseId: row.id,
            spaceId: row.spaceId,
            initiativeId: row.initiativeId,
            agreementRevision: row.agreementRevision,
          });
      }
      log.info(
        {
          releaseId,
          stepId,
          leaseEpoch,
          observationId,
          attemptSeq: attempt.attemptSeq,
          restored,
        },
        "release readback reconciled",
      );

      return {
        step: saved,
        observationId,
        verdict: "verified" as const,
        replayed: false,
        recordedAt: observed?.observedAt,
      };
    }

    const safeToRetry =
      !restoring &&
      opts.recovery &&
      unchanged &&
      claim.leaseExpiresAt <= new Date() &&
      (target.targetKind === "native_project_package" ||
        step.status === "claimed");
    const failureReason = restoring
      ? RESTORE_PENDING
      : "effect_outcome_unknown";
    const saved = await updateStep(tx, step, {
      status: safeToRetry ? "ready" : "unknown",
      failureReason: safeToRetry ? null : failureReason,
    });

    await tx
      .update(spaceReleaseStepAttempts)
      .set({
        status: safeToRetry ? "reconciled_retryable" : "unknown",
        errorReason: safeToRetry ? null : failureReason,
        updatedAt: new Date(),
      })
      .where(eq(spaceReleaseStepAttempts.id, attempt.id));
    if (safeToRetry) await releaseClaim(tx, claim, "expired");
    log.warn(
      { releaseId, stepId, leaseEpoch, observationId, retryable: safeToRetry },
      "release readback did not prove the expected installation",
    );

    return {
      step: saved,
      observationId,
      verdict: "mismatch" as const,
      replayed: false,
      recordedAt: observed?.observedAt,
    };
  });
}

export async function dispatchSpaceReleaseStep(
  db: SpaceDb,
  viewer: Viewer,
  releaseId: string,
  stepId: string,
  input: Operation & { leaseEpoch: number },
) {
  const reserved = await db.transaction(async (tx) => {
    const { step, target } = await readAuthorizedStep(
      tx,
      viewer,
      releaseId,
      stepId,
    );
    const digest = contentDigest({ action: "dispatch", ...input });
    const replay = await replayStepOperation(
      tx,
      viewer,
      step,
      input.key,
      digest,
    );

    if (replay) return { result: receipt(step), dispatch: null };
    const { claim, attempt } = await getActiveClaim(tx, stepId);

    if (
      step.revision !== input.revision ||
      claim.leaseEpoch !== input.leaseEpoch ||
      claim.claimedByUserId !== viewer.id ||
      claim.leaseExpiresAt <= new Date() ||
      step.status !== "claimed"
    )
      releaseConflict("lease_fenced");
    await assertPredecessorsVerified(tx, step);
    const saved = await updateStep(tx, step, {
      status: "dispatched",
      failureReason: null,
    });

    await tx
      .update(spaceReleaseStepAttempts)
      .set({ status: "dispatched", updatedAt: new Date() })
      .where(eq(spaceReleaseStepAttempts.id, attempt.id));
    const result = receipt(saved, claim);

    await rememberStepOperation(tx, viewer, step, input.key, digest, result);

    return {
      result,
      dispatch: { step, target, prior: attempt.priorState, claim },
    };
  });
  const active = reserved.dispatch;

  if (!active) return reserved.result;
  if (active.step.stepKind === "external_deploy") return reserved.result;

  if (active.step.stepKind === "native_package_adopt") {
    const pinnedDigest = active.step.expectedDigest;

    if (!pinnedDigest) releaseConflict("release_ref_mismatch");
    try {
      await adoptNativeRelease(
        db,
        viewer.id,
        active.target,
        active.prior,
        active.step.expectedRef,
        pinnedDigest,
        active.step.expectedPackageInstallId ?? undefined,
        active.claim,
        "deploy",
      );
    } catch (error) {
      log.warn(
        {
          releaseId,
          stepId,
          leaseEpoch: input.leaseEpoch,
          errorType: error instanceof Error ? error.name : "Unknown",
        },
        "native release effect requires readback",
      );
    }
  }
  const observed = await readTarget(db, active.target);
  const result = await reconcileObserved(
    db,
    viewer,
    releaseId,
    stepId,
    input.leaseEpoch,
    observed,
    { recovery: false },
  );

  return receipt(result.step);
}

export async function recoverSpaceReleaseStep(
  db: SpaceDb,
  viewer: Viewer,
  releaseId: string,
  stepId: string,
  input: Operation & {
    mode: "reconcile" | "restore";
    targetRef?: string | null;
  },
) {
  const context = await db.transaction(async (tx) => {
    const { step, target } = await readAuthorizedStep(
      tx,
      viewer,
      releaseId,
      stepId,
    );
    const digest = contentDigest({ action: "recover", ...input });
    const replay = await replayStepOperation(
      tx,
      viewer,
      step,
      input.key,
      digest,
    );

    if (replay) return { result: receipt(step), action: null };
    if (step.revision !== input.revision) releaseConflict("stale_revision");
    const { claim, attempt } = await getActiveClaim(tx, stepId);

    if (
      input.mode === "restore" &&
      (!["dispatched", "unknown"].includes(step.status) ||
        input.targetRef !== attempt.priorState.ref ||
        claim.claimedByUserId !== viewer.id ||
        claim.leaseExpiresAt <= new Date())
    )
      releaseConflict("lease_fenced");
    const authorizedStep =
      input.mode === "restore" && step.failureReason !== RESTORE_PENDING
        ? await updateStep(tx, step, {
            status: "unknown",
            failureReason: RESTORE_PENDING,
          })
        : step;

    await rememberStepOperation(
      tx,
      viewer,
      step,
      input.key,
      digest,
      receipt(authorizedStep),
    );

    return {
      result: receipt(authorizedStep),
      action: { step: authorizedStep, target, claim, attempt },
    };
  });

  if (!context.action) return context.result;
  const { target, claim, attempt, step } = context.action;
  let observed = await readTarget(db, target);

  if (
    input.mode === "restore" &&
    target.targetKind === "native_project_package" &&
    observed &&
    expectedMatches(step, observed.state) &&
    attempt.priorState.digest &&
    attempt.priorState.installId
  ) {
    await adoptNativeRelease(
      db,
      viewer.id,
      target,
      observed.state,
      attempt.priorState.ref,
      attempt.priorState.digest,
      attempt.priorState.installId,
      claim,
      "restore",
    );
    observed = await readTarget(db, target);
  }
  const result = await reconcileObserved(
    db,
    viewer,
    releaseId,
    stepId,
    claim.leaseEpoch,
    observed,
    {
      recovery: true,
    },
  );

  return receipt(result.step);
}

export async function inspectExternalReleaseStep(
  db: SpaceDb,
  releaseId: string,
  stepId: string,
) {
  return readStep(db, releaseId, stepId);
}

export async function observeSpaceReleaseStep(
  db: SpaceDb,
  viewer: Viewer,
  releaseId: string,
  stepId: string,
  callback: ReleaseObservationInput,
  key: string,
  tokenId?: string,
) {
  await readReleaseSet(db, viewer, releaseId);
  const { step, target } = await readStep(db, releaseId, stepId);

  if (
    target.targetKind !== "external_environment" ||
    registeredSpaceReleaseObserver(target) !== viewer.id ||
    callback.sourceKind !== "external_observer"
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Only the enrolled release observer may report this installation",
    );
  const existing = await findObservationReplay(
    db,
    stepId,
    key,
    viewer.id,
    callback,
  );

  if (existing) {
    return {
      observationId: existing.id,
      stepId,
      stepStatus: step.status,
      verdict: existing.verdict,
      observedRef: existing.observedRef,
      recordedAt: existing.createdAt.toISOString(),
      replayed: true,
    };
  }
  const [claim] = await db
    .select()
    .from(spaceReleaseClaims)
    .where(
      and(
        eq(spaceReleaseClaims.releaseStepId, stepId),
        eq(spaceReleaseClaims.claimState, "active"),
      ),
    );

  if (!claim) releaseConflict("lease_fenced");
  const observed = await readTarget(db, target);
  const result = await reconcileObserved(
    db,
    viewer,
    releaseId,
    stepId,
    claim.leaseEpoch,
    observed,
    {
      recovery: false,
      key,
      proof: { subjectId: viewer.id, tokenId, callback },
    },
  );

  if (!result.observationId || !observed)
    releaseConflict("effect_outcome_unknown");

  return {
    observationId: result.observationId,
    stepId,
    stepStatus: result.step.status,
    verdict: result.verdict,
    observedRef: observed.state.ref,
    recordedAt: (result.recordedAt ?? observed.observedAt).toISOString(),
    replayed: result.replayed,
  };
}

export async function actOnReleaseSet(
  db: SpaceDb,
  viewer: Viewer,
  releaseId: string,
  action: "hold" | "recheck" | "apply_next" | "reconcile" | "recover",
  key: string,
) {
  const actionInput = contentDigest({ action });
  const selected = await db.transaction(async (tx) => {
    const visible = await readReleaseSet(tx, viewer, releaseId);
    const { space, agreement, memberRole } =
      await readAuthorizedInitiativeAgreement(
        tx,
        viewer,
        visible.row.spaceId,
        visible.row.initiativeId,
        { forUpdate: true },
      );

    assertSpaceWritable(space);
    if (memberRole === "reader")
      throw new MaisterError(
        "UNAUTHORIZED",
        "Current Space contributor authority is required",
      );
    await lockReleaseProjects(
      tx,
      space.id,
      agreement.participatingProjectIds,
      viewer,
    );
    const [row] = await tx
      .select()
      .from(spaceReleaseSets)
      .where(eq(spaceReleaseSets.id, releaseId))
      .for("update");

    if (
      !row ||
      row.status === "stale" ||
      row.agreementRevision !== agreement.agreementRevision
    )
      releaseConflict("stale_revision");
    const [previous] = await tx
      .select()
      .from(spaceIdempotencyRecords)
      .where(
        and(
          eq(spaceIdempotencyRecords.principalUserId, viewer.id),
          eq(spaceIdempotencyRecords.scopeKind, "release_set"),
          eq(spaceIdempotencyRecords.resourceId, releaseId),
          eq(spaceIdempotencyRecords.idempotencyKey, key),
        ),
      );

    if (previous) {
      if (previous.requestDigest !== actionInput)
        releaseConflict("idempotency_payload_mismatch");

      return (
        previous.responseJson as {
          target: { stepId: string; revision: number } | null;
        }
      ).target;
    }
    let target: { stepId: string; revision: number } | null = null;

    if (action === "hold" || action === "recheck") {
      if (memberRole !== "owner")
        throw new MaisterError(
          "UNAUTHORIZED",
          "A current Space owner is required to hold or recheck a release",
        );
      const [active] = await tx
        .select({ id: spaceReleaseClaims.id })
        .from(spaceReleaseClaims)
        .where(
          and(
            eq(spaceReleaseClaims.releaseSetId, releaseId),
            eq(spaceReleaseClaims.claimState, "active"),
          ),
        )
        .limit(1);

      if (active) releaseConflict("stale_revision");
      await tx
        .update(spaceReleaseSets)
        .set({
          status: action === "hold" ? "held" : "pending",
          selectedOrder: null,
          updatedAt: new Date(),
        })
        .where(eq(spaceReleaseSets.id, releaseId));
      if (action === "recheck") {
        await tx
          .update(spaceReleaseMatrixCells)
          .set({ outcome: "pending", summary: null, updatedAt: new Date() })
          .where(eq(spaceReleaseMatrixCells.releaseSetId, releaseId));
      }
    } else {
      const allowed =
        action === "apply_next"
          ? (["ready", "held"] as const)
          : (["unknown", "dispatched", "claimed"] as const);
      const [next] = await tx
        .select({
          stepId: spaceReleaseSteps.id,
          revision: spaceReleaseSteps.revision,
        })
        .from(spaceReleaseSteps)
        .where(
          and(
            eq(spaceReleaseSteps.releaseSetId, releaseId),
            inArray(spaceReleaseSteps.status, allowed),
          ),
        )
        .orderBy(asc(spaceReleaseSteps.stepOrder))
        .limit(1);

      if (!next)
        releaseConflict(
          action === "apply_next" ? "no_safe_release_order" : "lease_fenced",
        );
      target = next;
    }
    await tx.insert(spaceIdempotencyRecords).values({
      principalUserId: viewer.id,
      spaceId: space.id,
      scopeKind: "release_set",
      resourceId: releaseId,
      idempotencyKey: key,
      requestDigest: actionInput,
      responseStatus: 202,
      responseJson: { target },
      expiresAt: new Date(Date.now() + 90 * 86400_000),
    });

    return target;
  });

  if (!selected) return getSpaceReleaseSet(db, viewer, releaseId);
  if (action === "apply_next") {
    const claim = await claimSpaceReleaseStep(
      db,
      viewer,
      releaseId,
      selected.stepId,
      { revision: selected.revision, ttlSeconds: 300, key },
    );

    if (claim.leaseEpoch)
      await dispatchSpaceReleaseStep(db, viewer, releaseId, selected.stepId, {
        revision: claim.revision,
        key: contentDigest({ releaseId, key, action: "dispatch" }),
        leaseEpoch: claim.leaseEpoch,
      });
  } else {
    await recoverSpaceReleaseStep(db, viewer, releaseId, selected.stepId, {
      mode: "reconcile",
      revision: selected.revision,
      key,
    });
  }

  return getSpaceReleaseSet(db, viewer, releaseId);
}
