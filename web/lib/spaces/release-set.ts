import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { SpaceDb } from "./access";
import type {
  CreateReleaseSetInput,
  CreateReleaseTargetInput,
} from "./release-contract";

import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import pino from "pino";

import {
  assertSpaceWritable,
  hasProjectActionInTx,
  requireSpaceRole,
  spaceNotFound,
} from "./access";
import {
  initializeQualifiedReleaseSteps,
  listReleaseSteps,
} from "./release-step-store";
import { readAuthorizedInitiativeAgreement } from "./evidence";
import {
  canonicalReleaseTuple,
  deriveReleaseQualification,
  planReleaseMatrix,
  supportsNativeReleaseQualification,
} from "./release-matrix";
import {
  matchesQualificationGeneration,
  readCurrentReleaseQualification,
  releaseCheckMatchesTuple,
} from "./release-qualification-evidence";
import { sealReleaseReviewBasis } from "./release-review-proof";

import {
  projects,
  spaceIdempotencyRecords,
  spaceProjects,
  spaceReleaseChecks,
  spaceReleaseClaims,
  spaceReleaseMatrixCells,
  spaceReleaseSets,
  spaceReleaseTargets,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";

const log = pino({
  name: "spaces.release-set",
  level: process.env.LOG_LEVEL ?? "info",
});
const RELEASE_CHECKS = ["native_package_compatibility"];

type Viewer = Pick<SessionUser, "id" | "role">;
type Target = typeof spaceReleaseTargets.$inferSelect;
type ReleaseSet = typeof spaceReleaseSets.$inferSelect;
type ReleaseCheck = Omit<
  typeof spaceReleaseChecks.$inferInsert,
  "id" | "cellId"
>;

export function releaseConflict(reason: string): never {
  throw new MaisterError(
    "CONFLICT",
    "Release prerequisites changed or require verification",
    { details: { reason } },
  );
}

function targetResponse(row: Target) {
  return {
    targetId: row.id,
    spaceId: row.spaceId,
    projectId: row.projectId,
    targetKey: row.targetKey,
    displayName: row.displayName,
    targetKind: row.targetKind,
    environmentTier: row.environmentTier,
    packageName: row.packageName,
    canonicalTargetRef: row.canonicalTargetRef,
    deploymentScopeKey: row.deploymentScopeKey,
    status: row.status,
    revision: row.revision,
  };
}

function currentReleaseProjects(
  db: SpaceDb,
  spaceId: string,
  projectIds: string[],
) {
  return db
    .select({ id: projects.id })
    .from(projects)
    .innerJoin(spaceProjects, eq(spaceProjects.projectId, projects.id))
    .where(
      and(
        inArray(projects.id, projectIds),
        isNull(projects.archivedAt),
        eq(spaceProjects.spaceId, spaceId),
        eq(spaceProjects.status, "active"),
      ),
    )
    .orderBy(asc(projects.id));
}

export async function listCurrentReleaseProjectIds(
  db: SpaceDb,
  spaceId: string,
  projectIds: string[],
): Promise<string[]> {
  const rows = await currentReleaseProjects(db, spaceId, projectIds);

  return rows.map(({ id }) => id);
}

export async function lockReleaseProjects(
  tx: SpaceDb,
  spaceId: string,
  projectIds: string[],
  viewer: Viewer,
): Promise<void> {
  const ordered = [...new Set(projectIds)].sort();
  const rows = await currentReleaseProjects(tx, spaceId, ordered).for(
    "update",
    {
      of: projects,
    },
  );

  if (rows.length !== ordered.length) throw spaceNotFound();
  for (const id of ordered) {
    if (
      !(await lockProjectWriteGrant(tx, id, viewer.id, [
        "readRepoFiles",
        "managePackages",
      ]))
    )
      throw new MaisterError(
        "UNAUTHORIZED",
        "Current release authority is required in the participating projects",
      );
  }
}

async function readReleaseReplay(
  tx: SpaceDb,
  principal: string,
  resource: string,
  key: string,
  digest: string,
) {
  const [record] = await tx
    .select()
    .from(spaceIdempotencyRecords)
    .where(
      and(
        eq(spaceIdempotencyRecords.principalUserId, principal),
        eq(spaceIdempotencyRecords.scopeKind, "release_set"),
        eq(spaceIdempotencyRecords.resourceId, resource),
        eq(spaceIdempotencyRecords.idempotencyKey, key),
      ),
    );

  if (!record) return null;
  if (record.requestDigest !== digest)
    releaseConflict("idempotency_payload_mismatch");
  const saved = record.responseJson as { id: string };

  return saved.id;
}

async function rememberReleaseRequest(
  tx: SpaceDb,
  principal: string,
  spaceId: string,
  resource: string,
  key: string,
  digest: string,
  id: string,
): Promise<void> {
  await tx.insert(spaceIdempotencyRecords).values({
    principalUserId: principal,
    spaceId,
    scopeKind: "release_set",
    resourceId: resource,
    idempotencyKey: key,
    requestDigest: digest,
    responseStatus: 201,
    responseJson: { id },
    expiresAt: new Date(Date.now() + 90 * 86400_000),
  });
}

export async function listSpaceReleaseTargets(
  db: SpaceDb,
  viewer: Viewer,
  spaceId: string,
  projectId?: string,
) {
  await requireSpaceRole(db, spaceId, viewer.id, "reader");
  const rows = await db
    .select()
    .from(spaceReleaseTargets)
    .where(
      and(
        eq(spaceReleaseTargets.spaceId, spaceId),
        projectId ? eq(spaceReleaseTargets.projectId, projectId) : undefined,
      ),
    )
    .orderBy(asc(spaceReleaseTargets.targetKey))
    .limit(100);
  const visible = [];

  for (const row of rows) {
    if (
      await hasProjectActionInTx(db, row.projectId, viewer, ["readRepoFiles"])
    )
      visible.push(targetResponse(row));
  }

  return { items: visible };
}

export async function createSpaceReleaseTarget(
  db: SpaceDb,
  viewer: Viewer,
  spaceId: string,
  body: CreateReleaseTargetInput,
  key: string,
) {
  return db.transaction(async (tx) => {
    const { space } = await requireSpaceRole(tx, spaceId, viewer.id, "owner", {
      forUpdate: true,
    });

    assertSpaceWritable(space, { requireOwnerActive: true });
    await lockReleaseProjects(tx, spaceId, [body.projectId], viewer);
    const requestDigest = contentDigest({ kind: "target", body });
    const resultId = await readReleaseReplay(
      tx,
      viewer.id,
      spaceId,
      key,
      requestDigest,
    );

    if (resultId) {
      const [existing] = await tx
        .select()
        .from(spaceReleaseTargets)
        .where(eq(spaceReleaseTargets.id, resultId));

      if (!existing) throw spaceNotFound();

      return { result: targetResponse(existing), replayed: true };
    }
    const normalized = body.canonicalTargetRef?.normalize("NFC").toLowerCase();
    const deploymentScopeKey =
      body.targetKind === "native_project_package"
        ? `native:${body.projectId}:${body.packageName}`
        : `external:${body.environmentTier}:${normalized}`;
    const id = randomUUID();
    const [saved] = await tx
      .insert(spaceReleaseTargets)
      .values({
        id,
        spaceId,
        ...body,
        canonicalTargetRef: normalized,
        deploymentScopeKey,
      })
      .onConflictDoNothing({
        target: [spaceReleaseTargets.spaceId, spaceReleaseTargets.targetKey],
      })
      .returning();

    if (!saved) releaseConflict("stale_revision");
    await rememberReleaseRequest(
      tx,
      viewer.id,
      spaceId,
      spaceId,
      key,
      requestDigest,
      id,
    );

    return { result: targetResponse(saved), replayed: false };
  });
}

export async function readReleaseSet(
  db: SpaceDb,
  viewer: Viewer,
  releaseSetId: string,
) {
  const [row] = await db
    .select()
    .from(spaceReleaseSets)
    .where(eq(spaceReleaseSets.id, releaseSetId));

  if (!row) throw spaceNotFound();
  const authority = await readAuthorizedInitiativeAgreement(
    db,
    viewer,
    row.spaceId,
    row.initiativeId,
    { agreementRevision: row.agreementRevision },
  );

  for (const id of authority.agreement.participatingProjectIds) {
    if (!(await hasProjectActionInTx(db, id, viewer, ["readRepoFiles"])))
      throw spaceNotFound();
  }

  return { row, ...authority };
}

async function releaseSetDetail(db: SpaceDb, row: ReleaseSet, stale: boolean) {
  const cells = await db
    .select()
    .from(spaceReleaseMatrixCells)
    .where(eq(spaceReleaseMatrixCells.releaseSetId, row.id))
    .orderBy(asc(spaceReleaseMatrixCells.cellKey));
  const checks = cells.length
    ? await db
        .selectDistinctOn(
          [spaceReleaseChecks.cellId, spaceReleaseChecks.checkName],
          {
            id: spaceReleaseChecks.id,
            cellId: spaceReleaseChecks.cellId,
            checkName: spaceReleaseChecks.checkName,
            platformSha: spaceReleaseChecks.platformSha,
            packagePeeledSha: spaceReleaseChecks.packagePeeledSha,
            materialDigest: spaceReleaseChecks.materialDigest,
            engineVersion: spaceReleaseChecks.engineVersion,
            executedAt: spaceReleaseChecks.executedAt,
            outcome: spaceReleaseChecks.outcome,
          },
        )
        .from(spaceReleaseChecks)
        .where(
          and(
            inArray(
              spaceReleaseChecks.cellId,
              cells.map((cell) => cell.id),
            ),
            eq(
              spaceReleaseChecks.qualificationGeneration,
              row.qualificationGeneration,
            ),
          ),
        )
        .orderBy(
          asc(spaceReleaseChecks.cellId),
          asc(spaceReleaseChecks.checkName),
          desc(spaceReleaseChecks.executedAt),
        )
    : [];
  const matrix = planReleaseMatrix(
    row.baselineTuple,
    row.candidateTuple,
    row.declaredOrders,
  );
  const qualification = deriveReleaseQualification(matrix, cells);
  const unsupported = !supportsNativeReleaseQualification(
    row.baselineTuple,
    row.candidateTuple,
  );
  const invalidated = stale || row.status === "stale" || unsupported;
  const needsQualification =
    !invalidated &&
    row.status === "qualified" &&
    !(await readCurrentReleaseQualification(db, row));
  const evidenceStale = invalidated || needsQualification;
  const {
    targetPassed,
    safeIntermediateCount,
    evaluatedIntermediateCount,
    heldReason,
  } = qualification;

  return {
    releaseSetId: row.id,
    spaceId: row.spaceId,
    initiativeId: row.initiativeId,
    agreementRevision: row.agreementRevision,
    environmentTier: row.environmentTier,
    contractVersion: row.contractVersion,
    qualificationGeneration: row.qualificationGeneration,
    qualificationRequestedAt:
      row.qualificationRequestedAt?.toISOString() ?? null,
    baselineTuple: row.baselineTuple,
    candidateTuple: row.candidateTuple,
    tupleDigest: row.tupleDigest,
    status: invalidated
      ? ("stale" as const)
      : needsQualification
        ? ("held" as const)
        : row.status,
    selectedOrder: evidenceStale ? null : row.selectedOrder,
    transitionSafetySummary: {
      targetPassed: evidenceStale ? false : targetPassed,
      safeIntermediateCount: evidenceStale ? 0 : safeIntermediateCount,
      evaluatedIntermediateCount: evidenceStale
        ? 0
        : evaluatedIntermediateCount,
      heldReason:
        unsupported || needsQualification
          ? "incomplete_qualification"
          : invalidated
            ? "stale_revision"
            : heldReason,
    },
    matrixCells: cells.map((cell) => ({
      cellKey: cell.cellKey,
      cellRole: cell.cellRole,
      outcome: evidenceStale ? ("stale" as const) : cell.outcome,
      combinationDigest: cell.combinationDigest,
      summary: cell.summary,
      checks: checks
        .filter((proof) => proof.cellId === cell.id)
        .map(({ cellId: _cellId, executedAt, ...proof }) => ({
          ...proof,
          executedAt: executedAt.toISOString(),
        })),
    })),
    steps: await listReleaseSteps(db, row.id),
  };
}

export async function getSpaceReleaseSet(
  db: SpaceDb,
  viewer: Viewer,
  releaseSetId: string,
) {
  const { row, initiative } = await readReleaseSet(db, viewer, releaseSetId);

  return releaseSetDetail(
    db,
    row,
    initiative.currentAgreementRevision !== row.agreementRevision,
  );
}

export async function listSpaceReleaseSets(
  db: SpaceDb,
  viewer: Viewer,
  spaceId: string,
  initiativeId: string,
) {
  const { agreement } = await readAuthorizedInitiativeAgreement(
    db,
    viewer,
    spaceId,
    initiativeId,
  );

  if (agreement.coverageKind !== "release_coupled") return { items: [] };
  for (const id of agreement.participatingProjectIds) {
    if (!(await hasProjectActionInTx(db, id, viewer, ["readRepoFiles"])))
      return { items: [] };
  }
  const rows = await db
    .select()
    .from(spaceReleaseSets)
    .where(
      and(
        eq(spaceReleaseSets.spaceId, spaceId),
        eq(spaceReleaseSets.initiativeId, initiativeId),
        eq(spaceReleaseSets.agreementRevision, agreement.agreementRevision),
      ),
    )
    .orderBy(desc(spaceReleaseSets.createdAt), desc(spaceReleaseSets.id))
    .limit(100);

  return {
    items: await Promise.all(
      rows.map((row) => releaseSetDetail(db, row, false)),
    ),
  };
}

function verifyStepPins(targets: Target[], input: CreateReleaseSetInput): void {
  const ids = new Set<string>();
  const pins = input.candidateTuple.pins;

  for (const step of input.steps) {
    const target = targets.find((candidate) => candidate.id === step.targetId);

    if (!target) throw spaceNotFound();
    if (target.status !== "active") releaseConflict("release_target_disabled");
    if (ids.has(target.id) || target.environmentTier !== input.environmentTier)
      throw new MaisterError(
        "CONFIG",
        "Release steps must use distinct targets in the selected environment",
      );
    ids.add(target.id);
    const pin =
      step.stepKind === "native_package_adopt"
        ? pins.find(
            (entry) =>
              entry.packageName === target.packageName &&
              entry.peeledSha === step.expectedRef &&
              entry.materialDigest === step.expectedDigest,
          )
        : pins.find(
            (entry) =>
              entry.projectId === target.projectId &&
              entry.commitSha === step.expectedRef,
          );

    if (
      !pin ||
      !step.expectedDigest ||
      (step.stepKind === "native_package_adopt" &&
        target.targetKind !== "native_project_package") ||
      (step.stepKind === "external_deploy" &&
        target.targetKind !== "external_environment") ||
      step.stepKind === "rollback"
    )
      releaseConflict("release_ref_mismatch");
  }
}

async function carryIndependentReleaseChecks(
  tx: SpaceDb,
  prior: ReleaseSet,
  releaseId: string,
): Promise<number> {
  const activeCells = await tx
    .select()
    .from(spaceReleaseMatrixCells)
    .where(eq(spaceReleaseMatrixCells.releaseSetId, releaseId));
  const priorCells = await tx
    .select()
    .from(spaceReleaseMatrixCells)
    .where(eq(spaceReleaseMatrixCells.releaseSetId, prior.id));

  if (!priorCells.length) return 0;
  const checks = await tx
    .selectDistinctOn([spaceReleaseChecks.cellId, spaceReleaseChecks.checkName])
    .from(spaceReleaseChecks)
    .where(
      and(
        inArray(
          spaceReleaseChecks.cellId,
          priorCells.map((cell) => cell.id),
        ),
        eq(
          spaceReleaseChecks.qualificationGeneration,
          prior.qualificationGeneration,
        ),
      ),
    )
    .orderBy(
      asc(spaceReleaseChecks.cellId),
      asc(spaceReleaseChecks.checkName),
      desc(spaceReleaseChecks.executedAt),
    );

  let retainedCount = 0;

  for (const cell of activeCells) {
    const source = priorCells.find(
      (entry) =>
        entry.combinationDigest === cell.combinationDigest &&
        ["passed", "guarded_refusal", "failed"].includes(entry.outcome),
    );

    if (!source) continue;
    const evidence = checks.filter(
      (check) =>
        check.cellId === source.id &&
        check.combinationDigest === cell.combinationDigest &&
        check.outcome === source.outcome &&
        matchesQualificationGeneration(prior, check) &&
        releaseCheckMatchesTuple(cell.combination, check),
    );

    if (
      !RELEASE_CHECKS.every((name) =>
        evidence.some((check) => check.checkName === name),
      )
    )
      continue;
    await tx.insert(spaceReleaseChecks).values(
      evidence.map((check) => ({
        ...check,
        id: randomUUID(),
        cellId: cell.id,
        qualificationGeneration: 1,
        evidence: { ...check.evidence, retainedFromCheckId: check.id },
      })),
    );
    await tx
      .update(spaceReleaseMatrixCells)
      .set({ outcome: source.outcome, summary: source.summary })
      .where(eq(spaceReleaseMatrixCells.id, cell.id));
    retainedCount++;
  }

  return retainedCount;
}

export async function createSpaceReleaseSet(
  db: SpaceDb,
  viewer: Viewer,
  spaceId: string,
  initiativeId: string,
  input: CreateReleaseSetInput,
  key: string,
) {
  const created = await db.transaction(async (tx) => {
    const { space, memberRole, initiative, agreement } =
      await readAuthorizedInitiativeAgreement(
        tx,
        viewer,
        spaceId,
        initiativeId,
        { forUpdate: true },
      );

    assertSpaceWritable(space);
    if (
      (memberRole === "reader" || initiative.ownerUserId !== viewer.id) &&
      memberRole !== "owner"
    )
      throw new MaisterError(
        "UNAUTHORIZED",
        "Current initiative owner or Space owner authority is required",
      );
    if (
      agreement.agreementRevision !== input.expectedAgreementRevision ||
      agreement.coverageKind !== "release_coupled"
    )
      releaseConflict("stale_revision");
    const baselineTuple = canonicalReleaseTuple(input.baselineTuple);
    const candidateTuple = canonicalReleaseTuple(input.candidateTuple);
    const projects = [...agreement.participatingProjectIds].sort();

    if (!supportsNativeReleaseQualification(baselineTuple, candidateTuple))
      throw new MaisterError(
        "CONFIG",
        "Qualification requires the same platform project and one pinned package project in both tuples",
      );
    if (
      baselineTuple.pins.length !== projects.length ||
      baselineTuple.pins.some(
        (entry, index) => entry.projectId !== projects[index],
      )
    )
      releaseConflict("release_ref_mismatch");
    await lockReleaseProjects(tx, spaceId, projects, viewer);
    const targets = await tx
      .select()
      .from(spaceReleaseTargets)
      .where(
        and(
          eq(spaceReleaseTargets.spaceId, spaceId),
          inArray(spaceReleaseTargets.projectId, projects),
          inArray(
            spaceReleaseTargets.id,
            input.steps.map((item) => item.targetId),
          ),
        ),
      )
      .orderBy(asc(spaceReleaseTargets.id))
      .for("share");

    verifyStepPins(targets, input);
    const declaredOrders = input.declaredOrders ?? [];
    const matrix = planReleaseMatrix(
      baselineTuple,
      candidateTuple,
      declaredOrders,
    );
    const digest = contentDigest({
      ...input,
      baselineTuple,
      candidateTuple,
      declaredOrders,
      requiredChecks: RELEASE_CHECKS,
      targets: targets.map(({ id, revision }) => ({ id, revision })),
    });
    const resultId = await readReleaseReplay(
      tx,
      viewer.id,
      initiativeId,
      key,
      digest,
    );

    if (resultId) return { id: resultId, replayed: true };
    const [identical] = await tx
      .select({ id: spaceReleaseSets.id })
      .from(spaceReleaseSets)
      .where(
        and(
          eq(spaceReleaseSets.initiativeId, initiativeId),
          eq(spaceReleaseSets.tupleDigest, digest),
          inArray(spaceReleaseSets.status, ["pending", "qualified"]),
        ),
      )
      .orderBy(desc(spaceReleaseSets.createdAt))
      .limit(1);

    if (identical) {
      await rememberReleaseRequest(
        tx,
        viewer.id,
        spaceId,
        initiativeId,
        key,
        digest,
        identical.id,
      );

      return { id: identical.id, replayed: true };
    }
    const [inFlight] = await tx
      .select({ id: spaceReleaseClaims.id })
      .from(spaceReleaseClaims)
      .innerJoin(
        spaceReleaseSets,
        eq(spaceReleaseSets.id, spaceReleaseClaims.releaseSetId),
      )
      .where(
        and(
          eq(spaceReleaseSets.initiativeId, initiativeId),
          eq(spaceReleaseClaims.claimState, "active"),
        ),
      )
      .limit(1);

    if (inFlight) releaseConflict("overlapping_release_in_flight");
    const [prior] = await tx
      .select()
      .from(spaceReleaseSets)
      .where(
        and(
          eq(spaceReleaseSets.initiativeId, initiativeId),
          eq(
            spaceReleaseSets.agreementRevision,
            input.expectedAgreementRevision,
          ),
          eq(spaceReleaseSets.environmentTier, input.environmentTier),
          eq(spaceReleaseSets.contractVersion, input.contractVersion),
        ),
      )
      .orderBy(desc(spaceReleaseSets.createdAt))
      .limit(1);
    const id = randomUUID();

    await tx
      .update(spaceReleaseSets)
      .set({ status: "stale", updatedAt: new Date() })
      .where(
        and(
          eq(spaceReleaseSets.initiativeId, initiativeId),
          eq(
            spaceReleaseSets.agreementRevision,
            input.expectedAgreementRevision,
          ),
          eq(spaceReleaseSets.environmentTier, input.environmentTier),
        ),
      );
    const [saved] = await tx
      .insert(spaceReleaseSets)
      .values({
        id,
        spaceId,
        initiativeId,
        agreementRevision: input.expectedAgreementRevision,
        environmentTier: input.environmentTier,
        contractVersion: input.contractVersion,
        baselineTuple,
        candidateTuple,
        declaredOrders,
        requestedSteps: input.steps,
        requiredChecks: RELEASE_CHECKS,
        tupleDigest: digest,
        createdByUserId: viewer.id,
      })
      .returning();

    if (!saved) throw new MaisterError("CRASH", "Release set was not stored");
    await tx.insert(spaceReleaseMatrixCells).values(
      matrix.cells.map((cell) => ({
        ...cell,
        releaseSetId: id,
        id: randomUUID(),
      })),
    );
    const targetSignature = (steps: CreateReleaseSetInput["steps"]) =>
      steps.map((step) => `${step.targetId}:${step.stepKind}`).sort();

    if (
      prior &&
      targets.every(({ revision }) => revision === 1) &&
      contentDigest(targetSignature(prior.requestedSteps)) ===
        contentDigest(targetSignature(input.steps))
    ) {
      const retainedCount = await carryIndependentReleaseChecks(tx, prior, id);

      if (retainedCount > 0) await updateReleaseMatrixProjection(tx, saved);
    }
    await rememberReleaseRequest(
      tx,
      viewer.id,
      spaceId,
      initiativeId,
      key,
      digest,
      id,
    );
    log.info(
      {
        spaceId,
        initiativeId,
        releaseSetId: id,
        tupleDigest: digest,
        cellCount: matrix.cells.length,
        coverageComplete: matrix.coverageComplete,
      },
      "release set pinned",
    );

    return { id, replayed: false };
  });

  return {
    result: await getSpaceReleaseSet(db, viewer, created.id),
    replayed: created.replayed,
  };
}

// Trusted qualification harness records observed execution only. Browser requests cannot author these rows.
async function updateReleaseMatrixProjection(tx: SpaceDb, row: ReleaseSet) {
  const cells = await tx
    .select()
    .from(spaceReleaseMatrixCells)
    .where(eq(spaceReleaseMatrixCells.releaseSetId, row.id));
  const qualification = deriveReleaseQualification(
    planReleaseMatrix(
      row.baselineTuple,
      row.candidateTuple,
      row.declaredOrders,
    ),
    cells,
  );
  const planned = qualification.selectedOrder
    ? await initializeQualifiedReleaseSteps(
        tx,
        row,
        qualification.selectedOrder,
      )
    : true;

  await tx
    .update(spaceReleaseSets)
    .set({
      status: planned ? qualification.status : "held",
      selectedOrder: planned ? qualification.selectedOrder : null,
      updatedAt: new Date(),
    })
    .where(eq(spaceReleaseSets.id, row.id));

  return planned
    ? qualification
    : {
        ...qualification,
        status: "held" as const,
        selectedOrder: null,
        heldReason: "no_safe_release_order" as const,
      };
}

export async function recordReleaseCheck(
  db: SpaceDb,
  viewer: Viewer,
  releaseSetId: string,
  cellKey: string,
  check: ReleaseCheck,
) {
  return db.transaction(async (tx) => {
    const visible = await readReleaseSet(tx, viewer, releaseSetId);
    const { space, memberRole, initiative, agreement } =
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
        "Current Space contribution is required to record release checks",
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
      .where(eq(spaceReleaseSets.id, releaseSetId))
      .for("update");

    if (
      !row ||
      row.status === "stale" ||
      row.agreementRevision !== initiative.currentAgreementRevision
    )
      releaseConflict("stale_revision");
    if (!matchesQualificationGeneration(row, check))
      releaseConflict("stale_revision");
    if (
      !supportsNativeReleaseQualification(row.baselineTuple, row.candidateTuple)
    )
      releaseConflict("incomplete_qualification");
    const [cell] = await tx
      .select()
      .from(spaceReleaseMatrixCells)
      .where(
        and(
          eq(spaceReleaseMatrixCells.releaseSetId, releaseSetId),
          eq(spaceReleaseMatrixCells.cellKey, cellKey),
        ),
      );

    if (
      !cell ||
      cell.combinationDigest !== check.combinationDigest ||
      !releaseCheckMatchesTuple(cell.combination, check)
    )
      releaseConflict("release_ref_mismatch");
    if (!row.requiredChecks.includes(check.checkName))
      throw new MaisterError("CONFIG", "Unexpected release check");
    const [previous] = await tx
      .select()
      .from(spaceReleaseChecks)
      .where(
        and(
          eq(spaceReleaseChecks.cellId, cell.id),
          eq(spaceReleaseChecks.checkName, check.checkName),
          eq(
            spaceReleaseChecks.qualificationGeneration,
            row.qualificationGeneration,
          ),
        ),
      )
      .orderBy(desc(spaceReleaseChecks.executedAt))
      .limit(1);

    if (
      previous &&
      previous.executedAt.getTime() === check.executedAt.getTime() &&
      previous.outcome === check.outcome &&
      previous.combinationDigest === check.combinationDigest &&
      previous.platformSha === check.platformSha &&
      previous.packagePeeledSha === check.packagePeeledSha &&
      previous.materialDigest === check.materialDigest &&
      previous.engineVersion === check.engineVersion &&
      previous.refusalReason === (check.refusalReason ?? null) &&
      contentDigest(previous.evidence) === contentDigest(check.evidence ?? {})
    ) {
      const cells = await tx
        .select()
        .from(spaceReleaseMatrixCells)
        .where(eq(spaceReleaseMatrixCells.releaseSetId, releaseSetId));

      return deriveReleaseQualification(
        planReleaseMatrix(
          row.baselineTuple,
          row.candidateTuple,
          row.declaredOrders,
        ),
        cells,
      );
    }
    if (previous && previous.executedAt >= check.executedAt)
      releaseConflict("stale_revision");
    await tx
      .insert(spaceReleaseChecks)
      .values({ ...check, cellId: cell.id, id: randomUUID() });
    const outcome =
      check.outcome === "expired" || check.outcome === "error"
        ? "stale"
        : check.outcome;

    await tx
      .update(spaceReleaseMatrixCells)
      .set({ outcome, summary: check.refusalReason, updatedAt: new Date() })
      .where(eq(spaceReleaseMatrixCells.id, cell.id));
    const qualification = await updateReleaseMatrixProjection(tx, row);

    if (qualification.status === "qualified")
      await sealReleaseReviewBasis(tx, {
        releaseId: row.id,
        spaceId: row.spaceId,
        initiativeId: row.initiativeId,
        agreementRevision: row.agreementRevision,
      });
    log.info(
      {
        releaseSetId,
        cellKey,
        checkName: check.checkName,
        outcome,
        qualificationGeneration: row.qualificationGeneration,
        status: qualification.status,
        reason: qualification.heldReason,
        order: qualification.selectedOrder,
      },
      "release matrix check recorded",
    );

    return qualification;
  });
}
