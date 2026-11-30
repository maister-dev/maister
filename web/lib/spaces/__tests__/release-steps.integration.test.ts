import type { ReleaseTuple } from "../release-matrix";

import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { startDisposableDeployment } from "./disposable-deployment";

import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));

type Deployment = Awaited<ReturnType<typeof startDisposableDeployment>>;
let baselineDeployment: Deployment | undefined;
let candidateDeployment: Deployment | undefined;

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "space_release_steps",
  });
  const {
    MAISTER_SPACE_RUNTIME_BASELINE_ROOT: baselineRoot,
    MAISTER_SPACE_RUNTIME_CANDIDATE_ROOT: candidateRoot,
  } = process.env;

  if (!baselineRoot && !candidateRoot) return;
  if (!baselineRoot || !candidateRoot)
    throw new Error("Both pinned production Web roots are required");
  baselineDeployment = await startDisposableDeployment(baselineRoot);
  candidateDeployment = await startDisposableDeployment(candidateRoot);
  expect(baselineDeployment.ref).not.toBe(candidateDeployment.ref);
  expect(baselineDeployment.digest).not.toBe(candidateDeployment.digest);
}, 150_000);
afterAll(async () => {
  try {
    await candidateDeployment?.stop();
  } finally {
    try {
      await baselineDeployment?.stop();
    } finally {
      await database?.stop();
    }
  }
});

it("fences simultaneous target, attachment and deployment-scope installation claims", async () => {
  const result = await database.pool.query<{ indexname: string }>(
    "SELECT indexname FROM pg_indexes WHERE tablename='space_release_claims' AND indexname LIKE 'space_release_claims_active_%' ORDER BY indexname",
  );

  expect(result.rows.map(({ indexname }) => indexname)).toEqual([
    "space_release_claims_active_attachment_uq",
    "space_release_claims_active_scope_uq",
    "space_release_claims_active_target_uq",
  ]);
});

it("IT-CRL-02 IT-CRL-05 IT-CRL-06 IT-CRL-07 IT-CRL-08 IT-CRL-09 IT-CRL-10 IT-EDGE-CRL-01 IT-EDGE-CRL-02 IT-EDGE-CRL-03 IT-EDGE-CRL-04 IT-EDGE-CRL-05 allows one overlapping deployment lease and only reconciles its exact independent readback", async () => {
  const { randomUUID } = await import("node:crypto");
  const { and, eq } = await import("drizzle-orm");
  const { createServer } = await import("node:http");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const schema = await import("@/lib/db/schema");
  const { seedProject, seedRun } =
    await import("@/test-support/execution-host-seed");
  const {
    actOnReleaseSet,
    claimSpaceReleaseStep,
    dispatchSpaceReleaseStep,
    observeSpaceReleaseStep,
    recoverSpaceReleaseStep,
  } = await import("../release-steps");
  const { recoverExpiredReleaseClaims } = await import("../release-recovery");
  const { issueToken } = await import("@/lib/tokens/issue");
  const { POST: observeRoute } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/release-steps/[stepId]/observations/route");
  const { readConfirmedReleasePin, verifyCurrentReleaseReadback } =
    await import("../release-review-proof");
  const { bindArtifactCriterionEvidence, readSpaceReviewBasis } =
    await import("../evidence");
  const { decideSpaceReview } = await import("../review");
  const { createSpaceReleaseSet, getSpaceReleaseSet, recordReleaseCheck } =
    await import("../release-set");
  const { nativeCompatibilityPins, planReleaseMatrix } =
    await import("../release-matrix");
  const { listViewerRestoreTargets } = await import("../release-step-store");
  const db = drizzle(database.pool, { schema });

  const observer = {
    id: randomUUID(),
    role: "member" as const,
    accountStatus: "active" as const,
    mustChangePassword: false,
    name: "Observer",
    email: "release-observer@example.test",
  };
  const operator = {
    id: randomUUID(),
    role: "admin" as const,
    accountStatus: "active" as const,
    mustChangePassword: false,
    name: "Operator",
    email: "release-operator@example.test",
  };

  await db.insert(schema.users).values([observer, operator]);
  const projectId = await seedProject(database.db, {
    slug: "shared-deployment",
  });
  const packageProjectId = await seedProject(database.db, {
    slug: "deployment-package",
  });

  await db.insert(schema.projectMembers).values(
    [projectId, packageProjectId].map((projectId) => ({
      projectId,
      userId: observer.id,
      role: "member" as const,
    })),
  );

  const baseline = baselineDeployment?.ref ?? "1".repeat(40);
  const candidate = candidateDeployment?.ref ?? "2".repeat(40);
  const digest = candidateDeployment?.digest ?? "3".repeat(64);
  const unchangedPackage = {
    projectId: packageProjectId,
    commitSha: "a".repeat(40),
    packageName: "rah",
    packageTag: "rah/v1.0.0",
    peeledSha: "a".repeat(40),
    materialDigest: "b".repeat(64),
  };
  const baselineTuple = {
    pins: [{ projectId, commitSha: baseline }, unchangedPackage],
  };
  const candidateTuple = {
    pins: [{ projectId, commitSha: candidate }, unchangedPackage],
  };
  const previous = {
    ref: baseline,
    digest: baselineDeployment?.digest ?? digest,
  };
  let deployed = previous;
  const scopeKey = "external:dev:qualification-target";
  const independent = createServer((_request, response) => {
    const declared = deployed;
    const serving =
      declared.ref === candidate && declared.digest === digest
        ? candidateDeployment
        : baselineDeployment;

    void (serving?.readback() ?? Promise.resolve(declared.digest)).then(
      (materialDigest) => {
        response.setHeader("Content-Type", "application/json");
        response.end(
          JSON.stringify({
            deploymentScopeKey: scopeKey,
            installedRef: declared.ref,
            materialDigest,
            observedAt: new Date().toISOString(),
          }),
        );
      },
      () => {
        response.writeHead(503).end();
      },
    );
  });

  await new Promise<void>((resolve, reject) => {
    independent.once("error", reject);
    independent.listen(0, "127.0.0.1", resolve);
  });
  const address = independent.address();

  if (!address || typeof address === "string")
    throw new Error("Expected an independent HTTP readback port");
  const original = process.env.MAISTER_SPACE_RELEASE_OBSERVERS;

  process.env.MAISTER_SPACE_RELEASE_OBSERVERS = JSON.stringify({
    [scopeKey]: {
      endpoint: `http://127.0.0.1:${address.port}`,
      principalId: observer.id,
    },
  });

  function observedChecks(
    current: ReleaseTuple,
    intended: ReleaseTuple,
    executedAt = new Date(),
    qualificationGeneration = 1,
  ) {
    return planReleaseMatrix(current, intended).cells.map((cell) => {
      const { platform, pkg } = nativeCompatibilityPins(cell.combination)!;

      return {
        cell,
        check: {
          checkName: "native_package_compatibility",
          combinationDigest: cell.combinationDigest,
          platformSha: platform.commitSha,
          packagePeeledSha: pkg.peeledSha,
          materialDigest: pkg.materialDigest,
          engineVersion: "3.15.0",
          outcome: "passed" as const,
          evidence: {
            packageName: pkg.packageName!,
            packageTag: pkg.packageTag!,
            nativeInstallId: randomUUID(),
          },
          executedAt,
          qualificationGeneration,
        },
      };
    });
  }

  async function seedQualifiedMatrix(
    releaseId: string,
    current: ReleaseTuple = baselineTuple,
    intended: ReleaseTuple = candidateTuple,
  ): Promise<void> {
    const cells = observedChecks(current, intended).map(({ cell, check }) => ({
      cell: { ...cell, id: randomUUID() },
      check,
    }));

    await db.insert(schema.spaceReleaseMatrixCells).values(
      cells.map(({ cell }) => ({
        ...cell,
        releaseSetId: releaseId,
        outcome: "passed" as const,
      })),
    );
    await db.insert(schema.spaceReleaseChecks).values(
      cells.map(({ cell, check }) => ({
        ...check,
        id: randomUUID(),
        cellId: cell.id,
      })),
    );
  }

  async function readyRelease(suffix: string) {
    const spaceId = randomUUID();
    const discussionId = randomUUID();
    const proposalId = randomUUID();
    const messageId = randomUUID();
    const initiativeId = randomUUID();
    const targetId = randomUUID();
    const releaseId = randomUUID();
    const stepId = randomUUID();
    const verificationTargetId = randomUUID();
    const verificationStepId = randomUUID();

    await db.insert(schema.spaces).values({
      id: spaceId,
      slug: `deployment-${suffix}`,
      name: "Shared deploy",
      createdByUserId: operator.id,
    });
    await db.insert(schema.spaceMembers).values([
      { spaceId, userId: observer.id, role: "reader" },
      { spaceId, userId: operator.id, role: "owner" },
    ]);
    await db.insert(schema.spaceProjects).values(
      [projectId, packageProjectId].map((projectId) => ({
        spaceId,
        projectId,
        addedInGeneration: 1,
      })),
    );
    await db.insert(schema.spaceDiscussions).values({
      id: discussionId,
      scopeKind: "space",
      spaceId,
      title: "Deploy reviewed candidate",
      createdByUserId: operator.id,
    });
    await db.insert(schema.spaceDiscussionMessages).values({
      id: messageId,
      discussionId,
      seq: 1n,
      role: "assistant",
      body: "Deploy reviewed candidate",
      scopeGeneration: 1,
      contextEpoch: 1,
    });
    await db.insert(schema.spaceProposals).values({
      id: proposalId,
      spaceId,
      discussionId,
      coverageKind: "release_coupled",
      proposedOwnerUserId: operator.id,
      status: "confirmed",
    });
    await db.insert(schema.spaceProposalRevisions).values({
      id: randomUUID(),
      proposalId,
      revision: 1,
      scopeGeneration: 1,
      sourceMessageId: messageId,
      coverageKind: "release_coupled",
      title: "Shared deployment",
      outcomeSummary: "Verify installed platform",
      criteria: [{ criterionId: "platform", summary: "Installed" }],
      items: [
        {
          itemId: "deploy",
          projectId,
          title: "Deliver",
          summary: "Observe platform",
        },
      ],
      edges: [],
      visibilityRefs: [],
      payloadDigest: digest,
    });
    await db.insert(schema.spaceInitiatives).values({
      id: initiativeId,
      spaceId,
      keySeq: 1,
      title: "Shared deployment",
      outcomeSummary: "Verify installed platform",
      coverageKind: "release_coupled",
      originDiscussionId: discussionId,
      originMessageId: messageId,
      ownerUserId: operator.id,
    });
    await db.insert(schema.spaceAgreementRevisions).values({
      id: randomUUID(),
      initiativeId,
      agreementRevision: 1,
      proposalId,
      proposalRevision: 1,
      coverageKind: "release_coupled",
      participatingProjectIds: [projectId, packageProjectId],
      criteria: [{ criterionId: "platform", summary: "Installed" }],
      confirmedByUserId: operator.id,
    });
    const externalTarget = {
      spaceId,
      projectId,
      targetKind: "external_environment" as const,
      environmentTier: "dev" as const,
      canonicalTargetRef: "qualification-target",
      deploymentScopeKey: scopeKey,
      observerPrincipalId: observer.id,
    };

    await db.insert(schema.spaceReleaseTargets).values([
      {
        ...externalTarget,
        id: targetId,
        targetKey: "dev-stand",
        displayName: "Dev stand",
      },
      {
        ...externalTarget,
        id: verificationTargetId,
        targetKey: "dev-verify",
        displayName: "Dev verification",
      },
    ]);
    const requestedStep = {
      targetId,
      stepKind: "external_deploy" as const,
      expectedRef: candidate,
      expectedDigest: digest,
    };
    const verificationStep = {
      ...requestedStep,
      targetId: verificationTargetId,
      stepKind: "joint_verify" as const,
    };

    await db.insert(schema.spaceReleaseSets).values({
      id: releaseId,
      spaceId,
      initiativeId,
      agreementRevision: 1,
      environmentTier: "dev",
      contractVersion: "v1",
      baselineTuple,
      candidateTuple,
      tupleDigest: digest,
      selectedOrder: [projectId],
      requiredChecks: ["native_package_compatibility"],
      requestedSteps: [requestedStep, verificationStep],
      status: "qualified",
    });
    await seedQualifiedMatrix(releaseId);
    await db.insert(schema.spaceReleaseSteps).values([
      {
        id: stepId,
        releaseSetId: releaseId,
        spaceId,
        projectId,
        ...requestedStep,
        stepOrder: 1,
        status: "ready",
      },
      {
        id: verificationStepId,
        releaseSetId: releaseId,
        spaceId,
        projectId,
        ...verificationStep,
        stepOrder: 2,
        status: "pending",
      },
    ]);
    await db.insert(schema.spaceReleaseStepDependencies).values({
      releaseSetId: releaseId,
      stepId: verificationStepId,
      dependsOnStepId: stepId,
    });

    return {
      releaseId,
      stepId,
      spaceId,
      initiativeId,
      targetId,
      verificationStepId,
      agreementRevision: 1,
    };
  }

  try {
    const first = await readyRelease("first");
    const second = await readyRelease("second");
    const race = await Promise.allSettled(
      [first, second].map(({ releaseId, stepId }) =>
        claimSpaceReleaseStep(db, operator, releaseId, stepId, {
          revision: 1,
          ttlSeconds: 60,
          key: "claim-once",
        }),
      ),
    );
    const claims = race.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );

    if (claims.length === 0)
      throw new AggregateError(
        race.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        ),
        "Both release claims failed",
      );
    expect(claims).toHaveLength(1);
    const refused = race.find((result) => result.status === "rejected");

    expect(refused).toMatchObject({
      reason: {
        code: "CONFLICT",
        details: { reason: "overlapping_release_in_flight" },
      },
    });
    const winner = race[0].status === "fulfilled" ? first : second;
    const taskId = randomUUID();

    await db.insert(schema.tasks).values({
      id: taskId,
      projectId,
      number: 1,
      status: "Done",
      title: "Verify installed UX",
      prompt: "Check the installed result",
    });
    await db.insert(schema.spaceInitiativeTasks).values({
      id: randomUUID(),
      initiativeId: winner.initiativeId,
      agreementRevision: 1,
      proposalItemId: "deploy",
      projectId,
      taskId,
      state: "active",
    });
    const sampleRun = await seedRun(database.db, {
      projectId,
      runKind: "scratch",
      status: "Done",
    });
    const artifactId = randomUUID();
    const artifactRevisionId = randomUUID();

    await db.insert(schema.artifactInstances).values({
      id: artifactId,
      runId: sampleRun,
      kind: "preview",
      producer: "human",
      locator: {
        kind: "inline",
        text: "Compatibility is visible before launch.",
      },
    });
    await db.insert(schema.productArtifactRevisions).values({
      id: artifactRevisionId,
      runId: sampleRun,
      artifactId,
      resultId: randomUUID(),
      revision: 1,
      intentKey: randomUUID(),
      requestDigest: digest,
      contentDigest: digest,
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
      turnId: randomUUID(),
      title: "Installed behavior sample",
      objectId: randomUUID(),
    });
    await db.insert(schema.productTaskMaterials).values({
      id: randomUUID(),
      taskId,
      runId: sampleRun,
      kind: "artifact",
      revisionId: artifactRevisionId,
      fingerprint: digest,
    });
    const pendingBasis = await bindArtifactCriterionEvidence(
      db,
      operator,
      winner.spaceId,
      winner.initiativeId,
      {
        expectedAgreementRevision: 1,
        expectedReviewGeneration: 1,
        criterionIds: ["platform"],
        artifactRevisionId,
      },
    );

    expect(
      await readSpaceReviewBasis(
        db,
        operator,
        winner.spaceId,
        winner.initiativeId,
      ),
    ).toMatchObject({ eligibleToDecide: false });
    expect(await readConfirmedReleasePin(db, winner)).toBeNull();
    const { leaseEpoch, revision } = claims[0]!;

    expect(leaseEpoch).toBe(1);
    await expect(
      dispatchSpaceReleaseStep(db, operator, winner.releaseId, winner.stepId, {
        leaseEpoch: leaseEpoch! + 1,
        revision,
        key: "fenced-dispatch",
      }),
    ).rejects.toMatchObject({ details: { reason: "lease_fenced" } });
    const dispatched = await dispatchSpaceReleaseStep(
      db,
      operator,
      winner.releaseId,
      winner.stepId,
      { leaseEpoch: leaseEpoch!, revision, key: "dispatch-once" },
    );

    expect(dispatched.status).toBe("dispatched");
    expect(
      await recoverSpaceReleaseStep(
        db,
        operator,
        winner.releaseId,
        winner.stepId,
        {
          mode: "reconcile",
          revision: dispatched.revision,
          key: "callback-lost-before-effect",
        },
      ),
    ).toMatchObject({
      status: "unknown",
      failureReason: "effect_outcome_unknown",
    });
    const callback = {
      sourceKind: "external_observer" as const,
      leaseEpoch: leaseEpoch!,
      verdict: "verified" as const,
      observedRef: candidate,
      observedDigest: digest,
      summary: "Platform deployment reported",
    };

    await expect(
      observeSpaceReleaseStep(
        db,
        observer,
        winner.releaseId,
        winner.stepId,
        callback,
        "early-callback",
      ),
    ).rejects.toMatchObject({ details: { reason: "release_ref_mismatch" } });
    deployed = { ref: candidate, digest };
    await db
      .update(schema.users)
      .set({ accountStatus: "pending" })
      .where(eq(schema.users.id, operator.id));
    await expect(
      observeSpaceReleaseStep(
        db,
        observer,
        winner.releaseId,
        winner.stepId,
        callback,
        "revoked-operator",
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await db
      .update(schema.users)
      .set({ accountStatus: "active" })
      .where(eq(schema.users.id, operator.id));
    const token = await issueToken(
      {
        tokenKind: "user",
        name: "release-observer",
        ownerUserId: observer.id,
        projectId: null,
        scopes: ["spaces:release:observe"],
      },
      database.db,
    );
    const observationParams = {
      params: Promise.resolve({
        spaceId: winner.spaceId,
        stepId: winner.stepId,
      }),
    };
    const observe = (key: string, payload: Record<string, unknown>) =>
      observeRoute(
        new NextRequest(
          `http://localhost/api/v1/ext/spaces/${winner.spaceId}/release-steps/${winner.stepId}/observations`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${token.secret}`,
              "idempotency-key": key,
              "content-type": "application/json",
            },
            body: JSON.stringify(payload),
          },
        ),
        observationParams,
      );

    expect(
      (
        await observe("expired-epoch-callback", {
          ...callback,
          leaseEpoch: leaseEpoch! + 1,
        })
      ).status,
    ).toBe(409);
    const negative = await observe("negative-verdict-callback", {
      ...callback,
      verdict: "failed",
    });

    expect(negative.status).toBe(201);
    const negativeProof = await negative.json();

    expect(negativeProof).toMatchObject({
      stepStatus: "unknown",
      verdict: "failed",
    });
    expect(await readConfirmedReleasePin(db, winner)).toBeNull();

    const accepted = await observe("installed-callback", callback);

    expect(accepted.status).toBe(201);
    const proof = await accepted.json();

    expect(proof).toMatchObject({
      stepStatus: "verified",
      verdict: "verified",
      replayed: false,
    });
    const replay = await observe("installed-callback", callback);

    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ ...proof, replayed: true });
    const negativeReplay = await observe("negative-verdict-callback", {
      ...callback,
      verdict: "failed",
    });

    expect(negativeReplay.status).toBe(200);
    expect(await negativeReplay.json()).toEqual({
      ...negativeProof,
      replayed: true,
    });
    expect(await readConfirmedReleasePin(db, winner)).toBeNull();
    expect(
      await readSpaceReviewBasis(
        db,
        operator,
        winner.spaceId,
        winner.initiativeId,
      ),
    ).toMatchObject({ eligibleToDecide: false });
    const commissioned = (
      await getSpaceReleaseSet(db, operator, winner.releaseId)
    ).steps;

    expect(commissioned).toEqual([
      expect.objectContaining({
        stepId: winner.stepId,
        latestReadback: expect.objectContaining({
          ref: candidate,
          digest,
          verdict: "verified",
        }),
      }),
      expect.objectContaining({
        stepId: winner.verificationStepId,
        status: "ready",
        latestReadback: null,
      }),
    ]);
    const verificationClaim = await claimSpaceReleaseStep(
      db,
      operator,
      winner.releaseId,
      winner.verificationStepId,
      {
        revision: commissioned[1]!.revision,
        ttlSeconds: 60,
        key: "claim-joint-verification",
      },
    );

    expect(
      await dispatchSpaceReleaseStep(
        db,
        operator,
        winner.releaseId,
        winner.verificationStepId,
        {
          revision: verificationClaim.revision,
          leaseEpoch: verificationClaim.leaseEpoch!,
          key: "verify-joint-result",
        },
      ),
    ).toMatchObject({ status: "verified" });
    const installed = await readConfirmedReleasePin(db, winner);

    expect(installed?.observations.map(({ proof }) => proof.id)).toEqual([
      proof.observationId,
      expect.any(String),
    ]);
    expect(
      await readConfirmedReleasePin(db, { ...winner, agreementRevision: 2 }),
    ).toBeNull();
    expect(await verifyCurrentReleaseReadback(db, winner)).toMatchObject({
      pinDigest: installed?.pinDigest,
    });
    deployed = { ref: candidate, digest: "7".repeat(64) };
    expect(await verifyCurrentReleaseReadback(db, winner)).toBeNull();
    const ready = await readSpaceReviewBasis(
      db,
      operator,
      winner.spaceId,
      winner.initiativeId,
    );

    expect(ready).toMatchObject({
      eligibleToDecide: true,
      releaseSetId: winner.releaseId,
    });
    expect(ready?.reviewBasisId).not.toBe(pendingBasis);
    await expect(
      decideSpaceReview(
        db,
        operator,
        winner.spaceId,
        winner.initiativeId,
        { reviewBasisId: pendingBasis, decision: "accept" },
        "stale-tab",
      ),
    ).rejects.toMatchObject({ details: { reason: "review_basis_stale" } });
    deployed = { ref: candidate, digest: "7".repeat(64) };
    await expect(
      decideSpaceReview(
        db,
        operator,
        winner.spaceId,
        winner.initiativeId,
        { reviewBasisId: ready!.reviewBasisId, decision: "accept" },
        "wrong-deployed-bytes",
      ),
    ).rejects.toMatchObject({
      details: { reason: "evidence_missing_or_stale" },
    });
    deployed = { ref: candidate, digest };
    const oldChecks = observedChecks(
      baselineTuple,
      candidateTuple,
      new Date(0),
    );
    const rechecked = await actOnReleaseSet(
      db,
      operator,
      winner.releaseId,
      "recheck",
      "new-qualification-run",
    );

    expect(rechecked).toMatchObject({
      status: "pending",
      qualificationGeneration: 2,
    });
    expect(await readConfirmedReleasePin(db, winner)).toBeNull();
    const older = oldChecks[0]!;

    await expect(
      recordReleaseCheck(db, operator, winner.releaseId, older.cell.cellKey, {
        ...older.check,
        qualificationGeneration: 2,
      }),
    ).rejects.toMatchObject({ details: { reason: "stale_revision" } });
    const qualifiedAt = new Date(
      new Date(rechecked.qualificationRequestedAt!).getTime() + 1,
    );
    const refreshedChecks = observedChecks(
      baselineTuple,
      candidateTuple,
      qualifiedAt,
      rechecked.qualificationGeneration,
    );

    for (const { cell, check } of refreshedChecks)
      await recordReleaseCheck(
        db,
        operator,
        winner.releaseId,
        cell.cellKey,
        check,
      );
    const refreshed = await readConfirmedReleasePin(db, winner);
    const refreshedBasis = await readSpaceReviewBasis(
      db,
      operator,
      winner.spaceId,
      winner.initiativeId,
    );

    expect(refreshed?.pinDigest).not.toBe(installed?.pinDigest);
    expect(refreshed?.observations.map(({ proof }) => proof.id)).toEqual(
      installed?.observations.map(({ proof }) => proof.id),
    );
    expect(refreshedBasis).toMatchObject({ eligibleToDecide: true });
    expect(refreshedBasis?.reviewBasisId).not.toBe(ready!.reviewBasisId);
    expect(
      await decideSpaceReview(
        db,
        operator,
        winner.spaceId,
        winner.initiativeId,
        { reviewBasisId: refreshedBasis!.reviewBasisId, decision: "accept" },
        "installed-outcome",
      ),
    ).toMatchObject({ decision: "accept", replayed: false });
    await expect(
      database.pool.query(
        "UPDATE space_release_observations SET summary='changed' WHERE id=$1",
        [proof.observationId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    const contender = winner === first ? second : first;

    deployed = previous;
    const reserved = await claimSpaceReleaseStep(
      db,
      operator,
      contender.releaseId,
      contender.stepId,
      { revision: 1, ttlSeconds: 60, key: "lost-before-dispatch" },
    );

    await db
      .update(schema.spaceReleaseClaims)
      .set({ leaseExpiresAt: new Date(0) })
      .where(eq(schema.spaceReleaseClaims.releaseStepId, contender.stepId));
    expect(await recoverExpiredReleaseClaims(db)).toEqual({
      scanned: 1,
      errors: [],
    });
    const recoveredBeforeDispatch = (
      await getSpaceReleaseSet(db, operator, contender.releaseId)
    ).steps[0]!;

    expect(recoveredBeforeDispatch).toMatchObject({ status: "ready" });
    await expect(
      dispatchSpaceReleaseStep(
        db,
        operator,
        contender.releaseId,
        contender.stepId,
        {
          revision: reserved.revision,
          leaseEpoch: reserved.leaseEpoch!,
          key: "expired-dispatch",
        },
      ),
    ).rejects.toMatchObject({ details: { reason: "lease_fenced" } });
    const restoreClaim = await claimSpaceReleaseStep(
      db,
      operator,
      contender.releaseId,
      contender.stepId,
      {
        revision: recoveredBeforeDispatch.revision,
        ttlSeconds: 60,
        key: "claim-for-restore",
      },
    );
    const beforeRestore = await dispatchSpaceReleaseStep(
      db,
      operator,
      contender.releaseId,
      contender.stepId,
      {
        leaseEpoch: restoreClaim.leaseEpoch!,
        revision: restoreClaim.revision,
        key: "dispatch-before-restore",
      },
    );

    expect(
      await listViewerRestoreTargets(db, contender.releaseId, operator.id),
    ).toEqual(new Map([[contender.stepId, baseline]]));
    expect(
      (await listViewerRestoreTargets(db, contender.releaseId, observer.id))
        .size,
    ).toBe(0);

    await db
      .update(schema.spaceReleaseClaims)
      .set({ leaseExpiresAt: new Date(0) })
      .where(eq(schema.spaceReleaseClaims.releaseStepId, contender.stepId));
    deployed = { ref: candidate, digest };
    const awaitingRestore = await recoverSpaceReleaseStep(
      db,
      operator,
      contender.releaseId,
      contender.stepId,
      {
        revision: beforeRestore.revision,
        mode: "restore",
        targetRef: baseline,
        key: "request-prior-tuple",
      },
    );

    expect(awaitingRestore).toMatchObject({
      status: "unknown",
      failureReason: "restore_pending",
    });
    const stillAwaiting = await recoverSpaceReleaseStep(
      db,
      operator,
      contender.releaseId,
      contender.stepId,
      {
        revision: awaitingRestore.revision,
        mode: "reconcile",
        key: "recovery-sweep-must-not-advance",
      },
    );

    expect(stillAwaiting).toMatchObject({
      status: "unknown",
      failureReason: "restore_pending",
    });
    const beforeRepeat = await database.pool.query<{ total: number }>(
      "SELECT count(*)::int AS total FROM space_release_observations WHERE release_step_id=$1",
      [contender.stepId],
    );

    expect(await recoverExpiredReleaseClaims(db)).toEqual({
      scanned: 1,
      errors: [],
    });
    expect(await recoverExpiredReleaseClaims(db)).toEqual({
      scanned: 0,
      errors: [],
    });
    expect(
      await database.pool.query(
        "SELECT count(*)::int AS total FROM space_release_observations WHERE release_step_id=$1",
        [contender.stepId],
      ),
    ).toMatchObject({ rows: beforeRepeat.rows });
    deployed = previous;
    expect(
      await recoverSpaceReleaseStep(
        db,
        operator,
        contender.releaseId,
        contender.stepId,
        {
          revision: stillAwaiting.revision,
          mode: "reconcile",
          key: "verify-restored-tuple",
        },
      ),
    ).toMatchObject({ status: "skipped", failureReason: null });
    expect(
      await getSpaceReleaseSet(db, operator, contender.releaseId),
    ).toMatchObject({ status: "held" });
    const replacementInput = {
      expectedAgreementRevision: 1,
      environmentTier: "dev" as const,
      contractVersion: "v1",
      baselineTuple,
      candidateTuple: {
        pins: [{ projectId, commitSha: "4".repeat(40) }, unchangedPackage],
      },
      steps: [
        {
          targetId: contender.targetId,
          stepKind: "external_deploy" as const,
          expectedRef: "4".repeat(40),
          expectedDigest: digest,
        },
      ],
    };

    await expect(
      createSpaceReleaseSet(
        db,
        operator,
        contender.spaceId,
        contender.initiativeId,
        {
          ...replacementInput,
          baselineTuple: {
            pins: [
              ...replacementInput.baselineTuple.pins,
              { projectId: randomUUID(), commitSha: "5".repeat(40) },
            ],
          },
        },
        "unsupported-platform-graph",
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });
    const replacement = await createSpaceReleaseSet(
      db,
      operator,
      contender.spaceId,
      contender.initiativeId,
      replacementInput,
      "candidate-replacement",
    );

    expect(replacement.result).toMatchObject({
      status: "pending",
      matrixCells: expect.arrayContaining([
        expect.objectContaining({ cellRole: "baseline", outcome: "pending" }),
        expect.objectContaining({ cellRole: "target", outcome: "pending" }),
      ]),
    });
    expect(
      await getSpaceReleaseSet(db, operator, contender.releaseId),
    ).toMatchObject({ status: "stale" });
    expect(
      await createSpaceReleaseSet(
        db,
        operator,
        contender.spaceId,
        contender.initiativeId,
        replacementInput,
        "candidate-replacement",
      ),
    ).toMatchObject({
      replayed: true,
      result: { releaseSetId: replacement.result.releaseSetId },
    });
    await actOnReleaseSet(
      db,
      operator,
      replacement.result.releaseSetId,
      "hold",
      "hold-exact-tuple",
    );
    const repinned = await createSpaceReleaseSet(
      db,
      operator,
      contender.spaceId,
      contender.initiativeId,
      replacementInput,
      "repin-held-tuple",
    );

    expect(repinned.result.releaseSetId).not.toBe(
      replacement.result.releaseSetId,
    );
    expect(repinned.result.status).toBe("pending");
    for (const cause of [
      "amended",
      "retired",
      "withdrawn",
      "failed",
    ] as const) {
      const frozen = await readyRelease(cause);

      deployed = previous;
      const admitted = await claimSpaceReleaseStep(
        db,
        operator,
        frozen.releaseId,
        frozen.stepId,
        { revision: 1, ttlSeconds: 60, key: `claim-${cause}` },
      );

      await dispatchSpaceReleaseStep(
        db,
        operator,
        frozen.releaseId,
        frozen.stepId,
        {
          revision: admitted.revision,
          leaseEpoch: admitted.leaseEpoch!,
          key: `dispatch-${cause}`,
        },
      );
      if (cause === "amended") {
        const [oldAgreement] = await db
          .select()
          .from(schema.spaceAgreementRevisions)
          .where(
            eq(
              schema.spaceAgreementRevisions.initiativeId,
              frozen.initiativeId,
            ),
          );

        await db.insert(schema.spaceAgreementRevisions).values({
          ...oldAgreement!,
          id: randomUUID(),
          agreementRevision: 2,
        });
        await db
          .update(schema.spaceInitiatives)
          .set({ currentAgreementRevision: 2 })
          .where(eq(schema.spaceInitiatives.id, frozen.initiativeId));
      } else if (cause === "retired") {
        await db
          .update(schema.spaces)
          .set({ status: "retired", retiredAt: new Date() })
          .where(eq(schema.spaces.id, frozen.spaceId));
      } else if (cause === "withdrawn") {
        await db
          .update(schema.spaceProjects)
          .set({ status: "withdrawn", withdrawnAt: new Date() })
          .where(eq(schema.spaceProjects.spaceId, frozen.spaceId));
      } else {
        const failedTarget = observedChecks(
          baselineTuple,
          candidateTuple,
          new Date(Date.now() + 1),
        ).find(({ cell }) => cell.cellRole === "target")!;

        await recordReleaseCheck(
          db,
          operator,
          frozen.releaseId,
          failedTarget.cell.cellKey,
          { ...failedTarget.check, outcome: "failed" },
        );
      }
      await db
        .update(schema.spaceReleaseClaims)
        .set({ leaseExpiresAt: new Date(0) })
        .where(eq(schema.spaceReleaseClaims.releaseStepId, frozen.stepId));
      deployed = { ref: candidate, digest };
      expect(await recoverExpiredReleaseClaims(db)).toEqual({
        scanned: 1,
        errors: [],
      });
      const frozenResult = await getSpaceReleaseSet(
        db,
        operator,
        frozen.releaseId,
      );

      expect(frozenResult.steps.map(({ status }) => status)).toEqual([
        "verified",
        "pending",
      ]);
      expect(await readConfirmedReleasePin(db, frozen)).toBeNull();
    }
    deployed = previous;
    const unenrolled = await readyRelease("unenrolled");

    delete process.env.MAISTER_SPACE_RELEASE_OBSERVERS;
    expect(
      await claimSpaceReleaseStep(
        db,
        operator,
        unenrolled.releaseId,
        unenrolled.stepId,
        {
          revision: 1,
          ttlSeconds: 60,
          key: "target-without-observer",
        },
      ),
    ).toMatchObject({
      status: "held",
      failureReason: "missing_target_observer",
    });
    await expect(
      database.pool.query("DELETE FROM space_release_targets WHERE id=$1", [
        winner.targetId,
      ]),
    ).rejects.toMatchObject({ code: "23503" });
    await database.pool.query("DELETE FROM spaces WHERE id=$1", [
      winner.spaceId,
    ]);
    expect(
      await database.pool.query(
        "SELECT id FROM space_release_observations WHERE id=$1",
        [proof.observationId],
      ),
    ).toMatchObject({ rowCount: 0 });
    const { appendFile, cp, mkdtemp, rm } = await import("node:fs/promises");
    const { default: os } = await import("node:os");
    const { join, resolve } = await import("node:path");
    const { initRepo } = await import("@/test-support/git-fixture");
    const { attachPackage, installPackageRevision, trustPackageRevision } =
      await import("@/lib/packages/attach");
    const nativeAdapter = await import("../release-adapters/native-package");
    const { adoptNativeRelease, readNativeReleaseState } = nativeAdapter;
    const packageRoot = await mkdtemp(
      join(os.tmpdir(), "space-native-adoption-"),
    );
    const sandboxHome = vi.spyOn(os, "homedir").mockReturnValue(packageRoot);
    const priorRuntimeRoot = process.env.MAISTER_RUNTIME_ROOT;

    process.env.MAISTER_RUNTIME_ROOT = packageRoot;
    try {
      const repoPath = await initRepo(join(packageRoot, "project"));

      await db
        .update(schema.projects)
        .set({ repoPath, maisterYamlPath: join(repoPath, "maister.yaml") })
        .where(eq(schema.projects.id, projectId));
      await db.insert(schema.projectMembers).values(
        [projectId, packageProjectId].map((projectId) => ({
          projectId,
          userId: operator.id,
          role: "owner" as const,
        })),
      );
      await db
        .update(schema.users)
        .set({ role: "member" })
        .where(eq(schema.users.id, operator.id));
      const contributor = { ...operator, role: "member" as const };
      const fixture = resolve("test-fixtures/rah-native");
      const nextSource = join(packageRoot, "candidate");

      await cp(fixture, nextSource, { recursive: true });
      await appendFile(
        join(nextSource, "maister-package.yaml"),
        "\n# Candidate publication for release adoption.\n",
      );
      const prior = await installPackageRevision({
        source: fixture,
        version: "rah/frozen-prior",
        db,
      });
      const next = await installPackageRevision({
        source: nextSource,
        version: "rah/frozen-candidate",
        db,
      });

      await trustPackageRevision({ packageInstallId: prior.id, db });
      await trustPackageRevision({ packageInstallId: next.id, db });
      await attachPackage({
        projectId,
        projectSlug: "shared-deployment",
        packageInstallId: prior.id,
        workspaceRoot: packageRoot,
        db,
      });
      const native = await readyRelease("native");
      const [target] = await db
        .update(schema.spaceReleaseTargets)
        .set({
          targetKind: "native_project_package",
          packageName: "rah",
          canonicalTargetRef: null,
          deploymentScopeKey: `native:${projectId}:rah`,
          observerPrincipalId: null,
        })
        .where(eq(schema.spaceReleaseTargets.id, native.targetId))
        .returning();
      const current = await readNativeReleaseState(db, target);
      const candidateDigest = (next.manifest as { contentWitness?: string })
        .contentWitness;
      const candidateRef = next.resolvedRevision;

      expect(current?.state.installId).toBe(prior.id);
      expect(candidateDigest).toMatch(/^[a-f0-9]{64}$/);
      const priorTuple: ReleaseTuple = {
        pins: [
          { projectId, commitSha: baseline },
          {
            projectId: packageProjectId,
            packageName: "rah",
            packageTag: "rah/frozen-prior",
            commitSha: current!.state.ref,
            peeledSha: current!.state.ref,
            materialDigest: current!.state.digest,
          },
        ],
      };
      const nextTuple: ReleaseTuple = {
        pins: [
          { projectId, commitSha: baseline },
          {
            projectId: packageProjectId,
            packageName: "rah",
            packageTag: "rah/frozen-candidate",
            commitSha: candidateRef,
            peeledSha: candidateRef,
            materialDigest: candidateDigest,
          },
        ],
      };

      await db
        .update(schema.spaceReleaseSets)
        .set({
          baselineTuple: priorTuple,
          candidateTuple: nextTuple,
          selectedOrder: [packageProjectId],
        })
        .where(eq(schema.spaceReleaseSets.id, native.releaseId));
      await db
        .delete(schema.spaceReleaseMatrixCells)
        .where(
          eq(schema.spaceReleaseMatrixCells.releaseSetId, native.releaseId),
        );
      await seedQualifiedMatrix(native.releaseId, priorTuple, nextTuple);
      await db
        .update(schema.spaceReleaseSteps)
        .set({
          stepKind: "native_package_adopt",
          expectedRef: candidateRef,
          expectedDigest: candidateDigest,
          expectedPackageInstallId: next.id,
        })
        .where(eq(schema.spaceReleaseSteps.id, native.stepId));
      const originalClaim = await claimSpaceReleaseStep(
        db,
        contributor,
        native.releaseId,
        native.stepId,
        {
          revision: 1,
          ttlSeconds: 60,
          key: "native-claim-on-reviewed-install",
        },
      );

      await db
        .update(schema.spaceMembers)
        .set({ role: "owner" })
        .where(
          and(
            eq(schema.spaceMembers.spaceId, native.spaceId),
            eq(schema.spaceMembers.userId, observer.id),
          ),
        );
      const revokeWhileStaged = vi
        .spyOn(nativeAdapter, "adoptNativeRelease")
        .mockImplementationOnce(async (...args) => {
          await db
            .update(schema.spaceMembers)
            .set({ role: "reader" })
            .where(
              and(
                eq(schema.spaceMembers.spaceId, native.spaceId),
                eq(schema.spaceMembers.userId, contributor.id),
              ),
            );

          return adoptNativeRelease(...args);
        });

      try {
        await expect(
          dispatchSpaceReleaseStep(
            db,
            contributor,
            native.releaseId,
            native.stepId,
            {
              revision: originalClaim.revision,
              leaseEpoch: originalClaim.leaseEpoch!,
              key: "native-withdrawn-operator",
            },
          ),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
        expect(revokeWhileStaged).toHaveBeenCalledOnce();
        expect(await readNativeReleaseState(db, target)).toMatchObject({
          state: { installId: prior.id },
        });
      } finally {
        revokeWhileStaged.mockRestore();
        await db
          .update(schema.spaceMembers)
          .set({ role: "owner" })
          .where(
            and(
              eq(schema.spaceMembers.spaceId, native.spaceId),
              eq(schema.spaceMembers.userId, contributor.id),
            ),
          );
      }
      await db
        .update(schema.spaceReleaseClaims)
        .set({ leaseExpiresAt: new Date(0) })
        .where(eq(schema.spaceReleaseClaims.releaseStepId, native.stepId));
      expect(await recoverExpiredReleaseClaims(db)).toEqual({
        scanned: 1,
        errors: [],
      });
      const settled = (
        await getSpaceReleaseSet(db, contributor, native.releaseId)
      ).steps.find(({ stepId }) => stepId === native.stepId)!;

      expect(settled.status).toBe("ready");
      const claim = await claimSpaceReleaseStep(
        db,
        contributor,
        native.releaseId,
        native.stepId,
        {
          revision: settled.revision,
          ttlSeconds: 60,
          key: "native-retry-after-recovery",
        },
      );
      const dispatch = {
        revision: claim.revision,
        leaseEpoch: claim.leaseEpoch!,
        key: "native-adoption-once",
      };

      expect(
        await dispatchSpaceReleaseStep(
          db,
          contributor,
          native.releaseId,
          native.stepId,
          dispatch,
        ),
      ).toMatchObject({ status: "verified" });
      const installedState = {
        installId: next.id,
        attachmentId: current!.state.attachmentId,
        digest: candidateDigest,
        effectiveGeneration: current!.state.effectiveGeneration! + 1,
      };

      expect(await readNativeReleaseState(db, target)).toMatchObject({
        state: installedState,
      });
      expect(
        await dispatchSpaceReleaseStep(
          db,
          contributor,
          native.releaseId,
          native.stepId,
          dispatch,
        ),
      ).toMatchObject({ status: "verified" });
      expect(await readNativeReleaseState(db, target)).toMatchObject({
        state: installedState,
      });
    } finally {
      sandboxHome.mockRestore();
      if (priorRuntimeRoot === undefined)
        delete process.env.MAISTER_RUNTIME_ROOT;
      else process.env.MAISTER_RUNTIME_ROOT = priorRuntimeRoot;
      await rm(packageRoot, { recursive: true, force: true });
    }
  } finally {
    if (original === undefined)
      delete process.env.MAISTER_SPACE_RELEASE_OBSERVERS;
    else process.env.MAISTER_SPACE_RELEASE_OBSERVERS = original;
    await new Promise<void>((resolve, reject) =>
      independent.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
