import { afterAll, beforeAll, expect, it } from "vitest";

import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "space_release_steps",
  });
});
afterAll(async () => {
  await database?.stop();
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

it("allows one overlapping deployment lease and only reconciles its exact independent readback", async () => {
  const { randomUUID } = await import("node:crypto");
  const { createServer } = await import("node:http");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const schema = await import("@/lib/db/schema");
  const { seedProject } = await import("@/test-support/execution-host-seed");
  const {
    claimSpaceReleaseStep,
    dispatchSpaceReleaseStep,
    observeSpaceReleaseStep,
  } = await import("../release-steps");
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
  await db
    .insert(schema.projectMembers)
    .values({ projectId, userId: observer.id, role: "member" });

  const baseline = "1".repeat(40);
  const candidate = "2".repeat(40);
  const digest = "3".repeat(64);
  let deployed = { ref: baseline, digest };
  const scopeKey = "external:dev:qualification-target";
  const independent = createServer((_request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify({
        deploymentScopeKey: scopeKey,
        installedRef: deployed.ref,
        materialDigest: deployed.digest,
        observedAt: new Date().toISOString(),
      }),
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

  async function readyRelease(suffix: string) {
    const spaceId = randomUUID();
    const discussionId = randomUUID();
    const proposalId = randomUUID();
    const messageId = randomUUID();
    const initiativeId = randomUUID();
    const targetId = randomUUID();
    const releaseId = randomUUID();
    const stepId = randomUUID();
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
    await db
      .insert(schema.spaceProjects)
      .values({ spaceId, projectId, addedInGeneration: 1 });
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
      participatingProjectIds: [projectId],
      criteria: [{ criterionId: "platform", summary: "Installed" }],
      confirmedByUserId: operator.id,
    });
    await db.insert(schema.spaceReleaseTargets).values({
      id: targetId,
      spaceId,
      projectId,
      targetKey: "dev-stand",
      displayName: "Dev stand",
      targetKind: "external_environment",
      environmentTier: "dev",
      canonicalTargetRef: "qualification-target",
      deploymentScopeKey: scopeKey,
      observerPrincipalId: observer.id,
    });
    const requestedStep = {
      targetId,
      stepKind: "external_deploy" as const,
      expectedRef: candidate,
      expectedDigest: digest,
    };
    await db.insert(schema.spaceReleaseSets).values({
      id: releaseId,
      spaceId,
      initiativeId,
      agreementRevision: 1,
      environmentTier: "dev",
      contractVersion: "v1",
      baselineTuple: { pins: [{ projectId, commitSha: baseline }] },
      candidateTuple: { pins: [{ projectId, commitSha: candidate }] },
      tupleDigest: digest,
      selectedOrder: [projectId],
      requiredChecks: ["native_package_compatibility"],
      requestedSteps: [requestedStep],
      status: "qualified",
    });
    await db.insert(schema.spaceReleaseSteps).values({
      id: stepId,
      releaseSetId: releaseId,
      spaceId,
      projectId,
      ...requestedStep,
      stepOrder: 1,
      status: "ready",
    });
    return { releaseId, stepId };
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
    const { leaseEpoch, revision } = claims[0]!;
    expect(leaseEpoch).toBe(1);
    await expect(
      dispatchSpaceReleaseStep(db, operator, winner.releaseId, winner.stepId, {
        leaseEpoch: leaseEpoch! + 1,
        revision,
        key: "fenced-dispatch",
      }),
    ).rejects.toMatchObject({ details: { reason: "lease_fenced" } });
    expect(
      await dispatchSpaceReleaseStep(
        db,
        operator,
        winner.releaseId,
        winner.stepId,
        { leaseEpoch: leaseEpoch!, revision, key: "dispatch-once" },
      ),
    ).toMatchObject({ status: "dispatched" });
    const callback = {
      sourceKind: "external_observer" as const,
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
    const proof = await observeSpaceReleaseStep(
      db,
      observer,
      winner.releaseId,
      winner.stepId,
      callback,
      "installed-callback",
    );
    expect(proof).toMatchObject({
      stepStatus: "verified",
      verdict: "verified",
      replayed: false,
    });
    expect(
      await observeSpaceReleaseStep(
        db,
        observer,
        winner.releaseId,
        winner.stepId,
        callback,
        "installed-callback",
      ),
    ).toMatchObject({ observationId: proof.observationId, replayed: true });
    await expect(
      database.pool.query(
        "UPDATE space_release_observations SET summary='changed' WHERE id=$1",
        [proof.observationId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  } finally {
    if (original === undefined)
      delete process.env.MAISTER_SPACE_RELEASE_OBSERVERS;
    else process.env.MAISTER_SPACE_RELEASE_OBSERVERS = original;
    await new Promise<void>((resolve, reject) =>
      independent.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
