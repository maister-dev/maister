import type { ReleaseTuple } from "@/lib/spaces/release-matrix";
import type { SpaceDb } from "@/lib/spaces/access";

import { randomUUID } from "node:crypto";

import * as schema from "@/lib/db/schema";
import {
  nativeCompatibilityPins,
  planReleaseMatrix,
} from "@/lib/spaces/release-matrix";

export function releaseObservationFixture(
  db: SpaceDb,
  input: {
    observer: { id: string };
    operator: { id: string };
    projectId: string;
    packageProjectId: string;
    baselineTuple: ReleaseTuple;
    candidateTuple: ReleaseTuple;
    scopeKey: string;
    candidate: string;
    digest: string;
  },
) {
  const {
    observer,
    operator,
    projectId,
    packageProjectId,
    baselineTuple,
    candidateTuple,
    scopeKey,
    candidate,
    digest,
  } = input;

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

  return { readyRelease, observedChecks, seedQualifiedMatrix };
}
