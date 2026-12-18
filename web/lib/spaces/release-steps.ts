import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { SpaceDb } from "./access";
import type {
  InstalledState,
  Observation,
  ReleaseObservationInput,
} from "./release-step-contract";
import type { SpaceRole } from "./types";

import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import {
  assertSpaceWritable,
  hasProjectActionInTx,
  lockProjectWriteGrantAllowArchived,
  requireSpaceRole,
  spaceNotFound,
} from "./access";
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
  listCurrentReleaseProjectIds,
  lockReleaseProjects,
  readReleaseSet,
  releaseConflict,
} from "./release-set";
import { recordReleaseHold } from "./initiative-holds";
import { releaseStepSummary } from "./release-step-store";
import { RESTORE_PENDING } from "./release-step-contract";
import { sealReleaseReviewBasis } from "./release-review-proof";
import { readAuthorizedInitiativeAgreement } from "./evidence";
import { readCurrentReleaseQualification } from "./release-qualification-evidence";

import { classifyPublicCredential } from "@/lib/tokens/verify";
import { lockPublicProjectAuthority } from "@/lib/tokens/public-project-authority";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import {
  projectTokens,
  spaceIdempotencyRecords,
  spaceInitiatives,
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
type RecordedObservation = typeof spaceReleaseObservations.$inferSelect;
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
  action: "execute" | "restore" | "observe" = "execute",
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
  if (memberRole === "reader" && action !== "observe")
    throw new MaisterError(
      "UNAUTHORIZED",
      "Current Space contribution and project release authority are required",
    );
  if (
    row.agreementRevision !== initiative.currentAgreementRevision ||
    (row.status !== "qualified" &&
      !(
        action === "restore" &&
        ["held", "pending", "target_failed", "no_safe_order"].includes(
          row.status,
        )
      ))
  )
    releaseConflict("stale_revision");
  if (action === "execute" && !(await readCurrentReleaseQualification(tx, row)))
    releaseConflict("incomplete_qualification");
  if (action !== "observe")
    await lockReleaseProjects(
      tx,
      space.id,
      agreement.participatingProjectIds,
      viewer,
    );
  const { target, step } = await lockReleaseStep(tx, releaseId, stepId);

  if (target.status !== "active") releaseConflict("release_target_disabled");

  const canAdvance =
    action === "execute" ||
    (action === "observe" &&
      (
        await listCurrentReleaseProjectIds(
          tx,
          space.id,
          agreement.participatingProjectIds,
        )
      ).length === agreement.participatingProjectIds.length &&
      Boolean(await readCurrentReleaseQualification(tx, row)));

  return { row, target, step, memberRole, canAdvance };
}

async function lockReleaseStep(tx: SpaceDb, releaseId: string, stepId: string) {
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

  return { target, step };
}

async function readRecoveryStep(
  tx: SpaceDb,
  viewer: Viewer,
  releaseId: string,
  stepId: string,
) {
  const [identity] = await tx
    .select({
      spaceId: spaceReleaseSets.spaceId,
      initiativeId: spaceReleaseSets.initiativeId,
    })
    .from(spaceReleaseSets)
    .where(eq(spaceReleaseSets.id, releaseId));

  if (!identity) throw spaceNotFound();
  const { space, memberRole } = await requireSpaceRole(
    tx,
    identity.spaceId,
    viewer.id,
    "contributor",
    { forUpdate: true },
  );
  const [initiative] = await tx
    .select({
      currentAgreementRevision: spaceInitiatives.currentAgreementRevision,
    })
    .from(spaceInitiatives)
    .where(eq(spaceInitiatives.id, identity.initiativeId))
    .for("update");
  const [row] = await tx
    .select()
    .from(spaceReleaseSets)
    .where(eq(spaceReleaseSets.id, releaseId))
    .for("update");

  if (!row || !initiative) throw spaceNotFound();
  const known = await readStep(tx, releaseId, stepId);
  let canAdvance = false;

  if (
    space.status === "active" &&
    !space.ownerFrozenAt &&
    row.agreementRevision === initiative.currentAgreementRevision &&
    row.status === "qualified" &&
    known.target.status === "active" &&
    (await readCurrentReleaseQualification(tx, row))
  ) {
    const projectIds = row.baselineTuple.pins.map(({ projectId }) => projectId);
    const active = await listCurrentReleaseProjectIds(tx, space.id, projectIds);
    const grants = await Promise.all(
      active.map((id) =>
        hasProjectActionInTx(tx, id, viewer, [
          "readRepoFiles",
          "managePackages",
        ]),
      ),
    );

    if (active.length === projectIds.length && grants.every(Boolean)) {
      await lockReleaseProjects(tx, space.id, projectIds, viewer);
      canAdvance = true;
    }
  }
  if (
    !canAdvance &&
    !(await lockProjectWriteGrantAllowArchived(
      tx,
      known.target.projectId,
      viewer.id,
      ["readRepoFiles", "managePackages"],
    ))
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Current target project release authority is required for readback",
    );

  return {
    row,
    ...(await lockReleaseStep(tx, releaseId, stepId)),
    memberRole,
    canAdvance,
  };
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

  if (!claim || !attempt) return null;

  return { claim, attempt };
}

async function authorizeNativeEffect(
  tx: SpaceDb,
  viewer: Viewer,
  lease: Claim,
  intent: "deploy" | "restore",
): Promise<void> {
  const { step } = await readAuthorizedStep(
    tx,
    viewer,
    lease.releaseSetId,
    lease.releaseStepId,
    intent === "restore" ? "restore" : "execute",
  );
  const active = await getActiveClaim(tx, step.id);
  const restoring = intent === "restore";

  if (
    (restoring
      ? step.status !== "unknown" || step.failureReason !== RESTORE_PENDING
      : step.status !== "dispatched" ||
        step.failureReason === RESTORE_PENDING) ||
    !active ||
    active.claim.id !== lease.id ||
    active.claim.leaseEpoch !== lease.leaseEpoch ||
    active.claim.claimedByUserId !== viewer.id ||
    active.claim.leaseExpiresAt <= new Date()
  )
    releaseConflict("lease_fenced");
}

function requireRecoveryOperator(
  viewer: Viewer,
  memberRole: SpaceRole,
  claim: Claim,
): void {
  if (memberRole !== "owner" && claim.claimedByUserId !== viewer.id)
    throw new MaisterError(
      "UNAUTHORIZED",
      "Only a current Space owner or the assigned operator may recover this claim",
    );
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

async function authorizeObserverToken(
  tx: SpaceDb,
  tokenId: string,
  viewerId: string,
  projectId: string,
): Promise<void> {
  const [row] = await tx
    .select()
    .from(projectTokens)
    .where(eq(projectTokens.id, tokenId))
    .for("share");
  const kind = row && classifyPublicCredential(row);

  if (
    !row ||
    row.owner_user_id !== viewerId ||
    row.revoked_at ||
    !row.scopes.includes("spaces:release:observe") ||
    (row.expires_at && row.expires_at.getTime() <= Date.now())
  )
    throw spaceNotFound();
  if (kind === "P") return;
  if (kind !== "U") throw spaceNotFound();
  await lockPublicProjectAuthority(
    tx,
    { kind, tokenId, ownerUserId: viewerId },
    projectId,
    ["spaces:release:observe"],
    ["readRepoFiles"],
  );
}

async function findObservationReplay(
  db: SpaceDb,
  stepId: string,
  key: string,
  viewerId: string,
  callback: ReleaseObservationInput,
  tokenId?: string,
) {
  const [row] = await db
    .select()
    .from(spaceReleaseObservations)
    .where(
      and(
        eq(spaceReleaseObservations.releaseStepId, stepId),
        eq(spaceReleaseObservations.idempotencyKey, key),
        tokenId
          ? eq(spaceReleaseObservations.tokenId, tokenId)
          : sql`${spaceReleaseObservations.tokenId} IS NULL`,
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

function observationStepStatus(
  observation: RecordedObservation,
): Step["status"] {
  if (observation.verdict !== "verified") return "unknown";

  return observation.evidence.purpose === "restore_prior_state"
    ? "skipped"
    : "verified";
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
    const { row, step, target, canAdvance, memberRole } = opts.recovery
      ? await readRecoveryStep(tx, viewer, releaseId, stepId)
      : await readAuthorizedStep(
          tx,
          viewer,
          releaseId,
          stepId,
          opts.proof ? "observe" : "execute",
        );

    if (opts.key && opts.proof) {
      if (opts.proof.tokenId)
        await authorizeObserverToken(
          tx,
          opts.proof.tokenId,
          viewer.id,
          step.projectId,
        );
      if (registeredSpaceReleaseObserver(target) !== viewer.id)
        throw spaceNotFound();
      const previous = await findObservationReplay(
        tx,
        stepId,
        opts.key,
        viewer.id,
        opts.proof.callback,
        opts.proof.tokenId,
      );

      if (previous)
        return {
          step,
          observationId: previous.id,
          verdict: previous.verdict,
          stepStatus: observationStepStatus(previous),
          replayed: true,
          recordedAt: previous.createdAt,
          observedRef: previous.observedRef,
        };
    }
    const active = await getActiveClaim(tx, stepId);

    if (!active) releaseConflict("lease_fenced");
    const { claim, attempt } = active;

    if (opts.recovery) requireRecoveryOperator(viewer, memberRole, claim);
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
      (opts.proof && opts.proof.callback.leaseEpoch !== claim.leaseEpoch) ||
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
    const verified =
      (reached || restored) &&
      (!opts.proof || opts.proof.callback.verdict === "verified");
    const verdict = verified
      ? "verified"
      : opts.proof?.callback.verdict === "failed"
        ? "failed"
        : "mismatch";
    const failureReason = restoring
      ? RESTORE_PENDING
      : "effect_outcome_unknown";
    const safeToRetry =
      !restoring &&
      opts.recovery &&
      unchanged &&
      claim.leaseExpiresAt <= new Date() &&
      (target.targetKind === "native_project_package" ||
        step.status === "claimed");
    let observationId: string | null = null;
    let recordedAt: Date | undefined;

    const [previousMismatch] =
      !opts.proof && observed && !verified
        ? await tx
            .select({ id: spaceReleaseObservations.id })
            .from(spaceReleaseObservations)
            .where(
              and(
                eq(spaceReleaseObservations.releaseStepId, stepId),
                eq(spaceReleaseObservations.leaseEpoch, leaseEpoch),
                eq(spaceReleaseObservations.verdict, "mismatch"),
                sql`${spaceReleaseObservations.idempotencyKey} IS NULL`,
              ),
            )
            .limit(1)
        : [];

    if (observed && !previousMismatch) {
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

      const [observation] = await tx
        .insert(spaceReleaseObservations)
        .values({
          id: observationId,
          spaceId: step.spaceId,
          releaseSetId: releaseId,
          releaseStepId: stepId,
          targetId: target.id,
          sourceKind: observed.sourceKind,
          verdict,
          observedRef: observed.state.ref,
          observedDigest: observed.state.digest,
          observedPackageInstallId: observed.state.installId,
          effectiveGeneration: observed.state.effectiveGeneration,
          summary: verified
            ? "Independent readback matches the expected state"
            : "The observation does not verify the expected state",
          evidence,
          evidenceDigest: contentDigest(evidence),
          leaseEpoch,
          idempotencyKey: opts.key,
          observedByUserId: viewer.id,
          tokenId: opts.proof?.tokenId,
          observedAt: observed.observedAt,
        })
        .returning({ createdAt: spaceReleaseObservations.createdAt });

      recordedAt = observation.createdAt;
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
      if (restored && row.status !== "stale") {
        await tx
          .update(spaceReleaseSets)
          .set({ status: "held", updatedAt: new Date() })
          .where(eq(spaceReleaseSets.id, releaseId));
      } else if (!restored && canAdvance) {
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
          canAdvance,
        },
        "release readback reconciled",
      );

      return {
        step: saved,
        observationId,
        stepStatus: saved.status,
        verdict: "verified" as const,
        replayed: false,
        recordedAt,
        observedRef: observed?.state.ref,
      };
    }

    if (observed) await recordReleaseHold(tx, releaseId);
    const status = safeToRetry ? (canAdvance ? "ready" : "held") : "unknown";
    const reason = safeToRetry
      ? canAdvance
        ? null
        : "stale_revision"
      : failureReason;
    const changed = step.status !== status || step.failureReason !== reason;
    const saved = changed
      ? await updateStep(tx, step, { status, failureReason: reason })
      : step;

    if (changed) {
      await tx
        .update(spaceReleaseStepAttempts)
        .set({
          status: safeToRetry ? "reconciled_retryable" : "unknown",
          errorReason: reason,
          updatedAt: new Date(),
        })
        .where(eq(spaceReleaseStepAttempts.id, attempt.id));
    }
    if (safeToRetry) await releaseClaim(tx, claim, "expired");
    log.warn(
      { releaseId, stepId, leaseEpoch, observationId, retryable: safeToRetry },
      "release readback did not prove the expected installation",
    );

    return {
      step: saved,
      observationId,
      stepStatus: saved.status,
      verdict,
      replayed: false,
      recordedAt,
      observedRef: observed?.state.ref,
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
    const active = await getActiveClaim(tx, stepId);

    if (!active) releaseConflict("lease_fenced");
    const { claim, attempt } = active;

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
        (tx) => authorizeNativeEffect(tx, viewer, active.claim, "deploy"),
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
    await readReleaseSet(tx, viewer, releaseId);
    const wasNative =
      input.mode === "restore" &&
      (await readStep(tx, releaseId, stepId)).target.targetKind ===
        "native_project_package";
    const { row, step, target, memberRole } = wasNative
      ? await readAuthorizedStep(tx, viewer, releaseId, stepId, "restore")
      : await readRecoveryStep(tx, viewer, releaseId, stepId);
    const digest = contentDigest({ action: "recover", ...input });
    const replay = await replayStepOperation(
      tx,
      viewer,
      step,
      input.key,
      digest,
    );
    const active = await getActiveClaim(tx, stepId);

    if (
      replay &&
      (!active ||
        replay.leaseEpoch !== active.claim.leaseEpoch ||
        (input.mode === "restore" && step.failureReason !== RESTORE_PENDING))
    )
      return { result: receipt(step), action: null };
    if (!active) releaseConflict("lease_fenced");
    if (!replay && step.revision !== input.revision)
      releaseConflict("stale_revision");

    const { attempt } = active;
    let { claim } = active;

    requireRecoveryOperator(viewer, memberRole, claim);
    if (input.mode === "restore") {
      const expired = claim.leaseExpiresAt <= new Date();

      if (
        !["dispatched", "unknown"].includes(step.status) ||
        input.targetRef !== attempt.priorState.ref ||
        (!expired && claim.claimedByUserId !== viewer.id)
      )
        releaseConflict("lease_fenced");
      if (expired && !replay) {
        await requireSpaceRole(tx, row.spaceId, viewer.id, "owner");
        // Preserve the exclusive reservation. The restore intent fences any
        // earlier deploy while the replacement operator verifies the target.
        if (target.targetKind === "native_project_package") {
          const [renewed] = await tx
            .update(spaceReleaseClaims)
            .set({
              claimedByUserId: viewer.id,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            })
            .where(eq(spaceReleaseClaims.id, claim.id))
            .returning();

          if (!renewed) releaseConflict("lease_fenced");
          claim = renewed;
        }
      }
    }
    const authorizedStep =
      input.mode === "restore" && step.failureReason !== RESTORE_PENDING
        ? await updateStep(tx, step, {
            status: "unknown",
            failureReason: RESTORE_PENDING,
          })
        : step;

    if (!replay)
      await rememberStepOperation(
        tx,
        viewer,
        step,
        input.key,
        digest,
        receipt(authorizedStep, claim),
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
    try {
      await adoptNativeRelease(
        db,
        viewer.id,
        target,
        observed.state,
        attempt.priorState.ref,
        attempt.priorState.digest,
        attempt.priorState.installId,
        (tx) => authorizeNativeEffect(tx, viewer, claim, "restore"),
      );
    } catch (error) {
      log.warn(
        {
          releaseId,
          stepId,
          leaseEpoch: claim.leaseEpoch,
          errorType: error instanceof Error ? error.name : "Unknown",
        },
        "native restore effect requires readback",
      );
    }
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

  await readReleaseSet(db, viewer, releaseId);

  return receipt(result.step);
}

export async function reconcileExpiredReleaseClaim(
  db: SpaceDb,
  viewer: Viewer,
  claim: Claim,
): Promise<void> {
  const target = await db.transaction(async (tx) => {
    const { target, memberRole } = await readRecoveryStep(
      tx,
      viewer,
      claim.releaseSetId,
      claim.releaseStepId,
    );
    const active = await getActiveClaim(tx, claim.releaseStepId);

    if (
      active?.claim.id !== claim.id ||
      active.claim.leaseExpiresAt > new Date()
    )
      return null;
    requireRecoveryOperator(viewer, memberRole, active.claim);

    return target;
  });

  if (target)
    await reconcileObserved(
      db,
      viewer,
      claim.releaseSetId,
      claim.releaseStepId,
      claim.leaseEpoch,
      await readTarget(db, target),
      { recovery: true },
    );
}

export async function resolveExternalReleaseStep(
  db: SpaceDb,
  viewer: Viewer,
  spaceId: string,
  stepId: string,
  tokenProjectId: string | null,
): Promise<string> {
  await requireSpaceRole(db, spaceId, viewer.id, "reader");
  const [step] = await db
    .select({
      releaseId: spaceReleaseSteps.releaseSetId,
      projectId: spaceReleaseSteps.projectId,
    })
    .from(spaceReleaseSteps)
    .where(
      and(
        eq(spaceReleaseSteps.spaceId, spaceId),
        eq(spaceReleaseSteps.id, stepId),
      ),
    );

  if (!step || (tokenProjectId && tokenProjectId !== step.projectId))
    throw spaceNotFound();

  return step.releaseId;
}

export async function observeSpaceReleaseStep(
  db: SpaceDb,
  viewer: Viewer,
  releaseId: string,
  stepId: string,
  callback: ReleaseObservationInput,
  clientKey: string,
  tokenId?: string,
) {
  await readReleaseSet(db, viewer, releaseId);
  const { target } = await readStep(db, releaseId, stepId);

  if (
    target.targetKind !== "external_environment" ||
    registeredSpaceReleaseObserver(target) !== viewer.id ||
    callback.sourceKind !== "external_observer"
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Only the enrolled release observer may report this installation",
    );
  // Slash cannot occur in a client key. Keep historical unqualified rows immutable.
  const key = tokenId
    ? `external/${contentDigest([tokenId, stepId, clientKey])}`
    : clientKey;
  const existing = await db.transaction(async (tx) => {
    if (tokenId)
      await authorizeObserverToken(tx, tokenId, viewer.id, target.projectId);
    const receipt = await findObservationReplay(
      tx,
      stepId,
      key,
      viewer.id,
      callback,
      tokenId,
    );

    if (receipt || !tokenId) return receipt;

    return findObservationReplay(
      tx,
      stepId,
      clientKey,
      viewer.id,
      callback,
      tokenId,
    );
  });

  if (existing) {
    return {
      observationId: existing.id,
      stepId,
      stepStatus: observationStepStatus(existing),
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

  if (
    !claim ||
    claim.leaseEpoch !== callback.leaseEpoch ||
    claim.leaseExpiresAt <= new Date()
  )
    releaseConflict("lease_fenced");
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

  if (!result.observationId || !result.observedRef || !result.recordedAt)
    releaseConflict("effect_outcome_unknown");

  return {
    observationId: result.observationId,
    stepId,
    stepStatus: result.stepStatus,
    verdict: result.verdict,
    observedRef: result.observedRef,
    recordedAt: result.recordedAt.toISOString(),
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
  const recovering = action === "reconcile" || action === "recover";
  const selected = await db.transaction(async (tx) => {
    const visible = await readReleaseSet(tx, viewer, releaseId);
    const { space, memberRole, initiative, agreement } =
      await readAuthorizedInitiativeAgreement(
        tx,
        viewer,
        visible.row.spaceId,
        visible.row.initiativeId,
        {
          forUpdate: true,
          agreementRevision: recovering
            ? visible.row.agreementRevision
            : undefined,
        },
      );

    if (memberRole === "reader")
      throw new MaisterError(
        "UNAUTHORIZED",
        "Current Space contributor authority is required",
      );
    const [row] = await tx
      .select()
      .from(spaceReleaseSets)
      .where(eq(spaceReleaseSets.id, releaseId))
      .for("update");

    if (!row) throw spaceNotFound();
    if (!recovering) {
      assertSpaceWritable(space);
      if (
        row.status === "stale" ||
        row.agreementRevision !== initiative.currentAgreementRevision
      )
        releaseConflict("stale_revision");
      await lockReleaseProjects(
        tx,
        space.id,
        agreement.participatingProjectIds,
        viewer,
      );
    }
    if (action === "apply_next" && row.status !== "qualified")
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
      if (action === "recheck") {
        const [restored] = await tx
          .select({ id: spaceReleaseSteps.id })
          .from(spaceReleaseSteps)
          .where(
            and(
              eq(spaceReleaseSteps.releaseSetId, releaseId),
              eq(spaceReleaseSteps.status, "skipped"),
            ),
          )
          .limit(1);

        if (restored) releaseConflict("stale_revision");
      }
      const requestedAt = new Date();

      await tx
        .update(spaceReleaseSets)
        .set({
          status: action === "hold" ? "held" : "pending",
          selectedOrder: null,
          updatedAt: requestedAt,
          ...(action === "recheck"
            ? {
                qualificationGeneration: row.qualificationGeneration + 1,
                qualificationRequestedAt: requestedAt,
              }
            : {}),
        })
        .where(eq(spaceReleaseSets.id, releaseId));
      await recordReleaseHold(tx, releaseId);
      if (action === "recheck") {
        await tx
          .update(spaceReleaseMatrixCells)
          .set({ outcome: "pending", summary: null, updatedAt: requestedAt })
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
