import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { companyBindingDigest } from "@/lib/execution-host/company-bindings";
import { readAssignmentExecutionSummary } from "@/lib/specialist-assignments/detail-page-view";
import { loadCompanySpecialistsSettingsView } from "@/lib/specialist-assignments/settings-view";
import * as schema from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import { seedActiveUser } from "@/test-support/librarian-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDb: StartedPostgresTestDb;

beforeAll(async () => {
  testDb = await startMainPostgresTestDb({
    databaseName: "r4_grant_eligibility_test",
  });
}, 180_000);

afterAll(async () => {
  await testDb?.stop();
});

async function ensureCompanyId(): Promise<string> {
  const existing = await testDb.db
    .select({ id: schema.companies.id })
    .from(schema.companies)
    .limit(1);

  if (existing[0]) return existing[0].id;
  const [inserted] = await testDb.db
    .insert(schema.companies)
    .values({ installationSingleton: true })
    .returning({ id: schema.companies.id });

  return inserted.id;
}

async function seedOutboundHost(input: {
  displayName: string;
  ownerUserId: string | null;
  retiredAt?: Date | null;
  credentialRevokedAt?: Date | null;
}): Promise<string> {
  const hostId = randomUUID();

  await testDb.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(schema.executionHosts).values({
      id: hostId,
      hostKey: `eh_${randomUUID()}`,
      kind: "outbound",
      displayName: input.displayName,
      transport: { kind: "outbound" },
      readiness: "ready",
      retiredAt: input.retiredAt ?? null,
    });
    await tx.insert(schema.executionHostEnrollments).values({
      hostId,
      instanceId: "inst-test",
      ownerUserId: input.ownerUserId,
      storeId: `store-${randomUUID()}`,
      credentialRevokedAt: input.credentialRevokedAt ?? null,
    });
  });

  return hostId;
}

async function seedAssignedRun(input: {
  projectId: string;
  hostId: string;
}): Promise<string> {
  const runId = await seedRun(testDb.db, {
    projectId: input.projectId,
    runKind: "agent",
    status: "Done",
    agentWorkspace: "none",
  });

  const assignmentId = randomUUID();

  await testDb.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(schema.executionAssignments).values({
      id: assignmentId,
      runId,
      executionHostId: input.hostId,
      epoch: 1,
      state: "released",
      placementReason: "launch",
      endedAt: new Date(),
    });
    await tx.execute(
      sql`UPDATE runs SET execution_assignment_id = ${assignmentId} WHERE id = ${runId}`,
    );
  });

  return runId;
}

describe("Phase 3a grant-eligibility SQL & specialist settings views (R4)", () => {
  it("masks ineligible hosts and requires the exact personal offer revision for company and project grants", async () => {
    const companyId = await ensureCompanyId();
    const project = await seedProjectRow(testDb.db);
    const adminId = await seedActiveUser(testDb.db, { role: "admin" });
    const ownerActive = await seedActiveUser(testDb.db, { role: "member" });
    const ownerDisabled = await seedActiveUser(testDb.db, { role: "member" });

    await testDb.db
      .update(schema.users)
      .set({ accountStatus: "disabled" })
      .where(eq(schema.users.id, ownerDisabled));

    // 1. Active personal company grant + matching active offer -> host visible & active
    const hostActive = await seedOutboundHost({
      displayName: "Active Company Host",
      ownerUserId: ownerActive,
    });

    await testDb.db.insert(schema.executionHostCompanyOffers).values({
      hostId: hostActive,
      companyId,
      revision: 1n,
      offeredByUserId: ownerActive,
    });
    await testDb.db.insert(schema.executionHostCompanyGrants).values({
      hostId: hostActive,
      companyId,
      revision: 1n,
      offerRevision: 1n,
      approvedByUserId: adminId,
      bindingDigest: companyBindingDigest({
        hostId: hostActive,
        companyId,
        offerRevision: "1",
      }),
    });

    const runActive = await seedAssignedRun({
      projectId: project.id,
      hostId: hostActive,
    });

    expect(
      await readAssignmentExecutionSummary(testDb.db, {
        runId: runActive,
        owner: { kind: "company", companyId },
      }),
    ).toMatchObject({
      hostDisplayName: "Active Company Host",
      companyGrantStatus: "active",
    });

    // 2. Revoked company grant -> masked host & revoked
    const hostRevoked = await seedOutboundHost({
      displayName: "Revoked Company Host",
      ownerUserId: null,
    });

    await testDb.db.insert(schema.executionHostCompanyGrants).values({
      hostId: hostRevoked,
      companyId,
      revision: 1n,
      offerRevision: null,
      approvedByUserId: adminId,
      bindingDigest: companyBindingDigest({
        hostId: hostRevoked,
        companyId,
        offerRevision: null,
      }),
      revokedAt: new Date(),
      revokedByUserId: adminId,
    });

    const runRevoked = await seedAssignedRun({
      projectId: project.id,
      hostId: hostRevoked,
    });

    expect(
      await readAssignmentExecutionSummary(testDb.db, {
        runId: runRevoked,
        owner: { kind: "company", companyId },
      }),
    ).toMatchObject({
      hostDisplayName: null,
      companyGrantStatus: "revoked",
    });

    // 3. Missing company grant -> masked host & missing
    const hostMissing = await seedOutboundHost({
      displayName: "Ungranted Host",
      ownerUserId: null,
    });
    const runMissing = await seedAssignedRun({
      projectId: project.id,
      hostId: hostMissing,
    });

    expect(
      await readAssignmentExecutionSummary(testDb.db, {
        runId: runMissing,
        owner: { kind: "company", companyId },
      }),
    ).toMatchObject({
      hostDisplayName: null,
      companyGrantStatus: "missing",
    });

    // 4. Withdrawn company offer -> masked host & revoked (historical grant row exists)
    const hostWithdrawn = await seedOutboundHost({
      displayName: "Withdrawn Offer Host",
      ownerUserId: ownerActive,
    });

    await testDb.db.insert(schema.executionHostCompanyOffers).values({
      hostId: hostWithdrawn,
      companyId,
      revision: 1n,
      offeredByUserId: ownerActive,
      withdrawnAt: new Date(),
    });
    await testDb.db.insert(schema.executionHostCompanyGrants).values({
      hostId: hostWithdrawn,
      companyId,
      revision: 1n,
      offerRevision: 1n,
      approvedByUserId: adminId,
      bindingDigest: companyBindingDigest({
        hostId: hostWithdrawn,
        companyId,
        offerRevision: "1",
      }),
    });
    const runWithdrawn = await seedAssignedRun({
      projectId: project.id,
      hostId: hostWithdrawn,
    });

    expect(
      await readAssignmentExecutionSummary(testDb.db, {
        runId: runWithdrawn,
        owner: { kind: "company", companyId },
      }),
    ).toMatchObject({
      hostDisplayName: null,
      companyGrantStatus: "revoked",
    });

    // A fresh offer cannot reactivate the grant pinned to withdrawn revision 1.
    await testDb.db.insert(schema.executionHostCompanyOffers).values({
      hostId: hostWithdrawn,
      companyId,
      revision: 2n,
      offeredByUserId: ownerActive,
    });
    expect(
      await readAssignmentExecutionSummary(testDb.db, {
        runId: runWithdrawn,
        owner: { kind: "company", companyId },
      }),
    ).toMatchObject({
      hostDisplayName: null,
      companyGrantStatus: "revoked",
    });

    // 5. Disabled owner user -> masked host & revoked
    const hostDisabledOwner = await seedOutboundHost({
      displayName: "Disabled Owner Host",
      ownerUserId: ownerDisabled,
    });

    await testDb.db.insert(schema.executionHostCompanyOffers).values({
      hostId: hostDisabledOwner,
      companyId,
      revision: 1n,
      offeredByUserId: ownerDisabled,
    });
    await testDb.db.insert(schema.executionHostCompanyGrants).values({
      hostId: hostDisabledOwner,
      companyId,
      revision: 1n,
      offerRevision: 1n,
      approvedByUserId: adminId,
      bindingDigest: companyBindingDigest({
        hostId: hostDisabledOwner,
        companyId,
        offerRevision: "1",
      }),
    });
    const runDisabledOwner = await seedAssignedRun({
      projectId: project.id,
      hostId: hostDisabledOwner,
    });

    expect(
      await readAssignmentExecutionSummary(testDb.db, {
        runId: runDisabledOwner,
        owner: { kind: "company", companyId },
      }),
    ).toMatchObject({
      hostDisplayName: null,
      companyGrantStatus: "revoked",
    });

    // 6. Retired host -> masked host & revoked
    const hostRetired = await seedOutboundHost({
      displayName: "Retired Host",
      ownerUserId: null,
      retiredAt: new Date(),
    });

    await testDb.db.insert(schema.executionHostCompanyGrants).values({
      hostId: hostRetired,
      companyId,
      revision: 1n,
      offerRevision: null,
      approvedByUserId: adminId,
      bindingDigest: companyBindingDigest({
        hostId: hostRetired,
        companyId,
        offerRevision: null,
      }),
    });
    const runRetired = await seedAssignedRun({
      projectId: project.id,
      hostId: hostRetired,
    });

    expect(
      await readAssignmentExecutionSummary(testDb.db, {
        runId: runRetired,
        owner: { kind: "company", companyId },
      }),
    ).toMatchObject({
      hostDisplayName: null,
      companyGrantStatus: "revoked",
    });

    // 7a. local_direct host -> visible hostDisplayName & companyGrantStatus: null
    const localHostId = randomUUID();

    await testDb.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(schema.executionHosts).values({
        id: localHostId,
        hostKey: `eh_${randomUUID()}`,
        kind: "local_direct",
        displayName: "Local Host",
        transport: { kind: "local_direct", role: "secondary" },
        readiness: "ready",
      });
    });
    const runLocal = await seedAssignedRun({
      projectId: project.id,
      hostId: localHostId,
    });

    expect(
      await readAssignmentExecutionSummary(testDb.db, {
        runId: runLocal,
        owner: { kind: "company", companyId },
      }),
    ).toMatchObject({
      hostDisplayName: "Local Host",
      companyGrantStatus: null,
    });

    // 7b. Project-owned host with active project grant -> visible host & companyGrantStatus: null
    const hostProject = await seedOutboundHost({
      displayName: "Active Project Host",
      ownerUserId: null,
    });
    const digestHex = "a".repeat(64);

    await testDb.db.execute(sql`
      INSERT INTO execution_host_project_grants
        (host_id, project_id, revision, repository_id, source_revision, approved_by_user_id, binding_digest)
      VALUES (${hostProject}, ${project.id}, 1, 'repo-1', '1', ${adminId}, ${digestHex})
    `);
    const runProject = await seedAssignedRun({
      projectId: project.id,
      hostId: hostProject,
    });

    expect(
      await readAssignmentExecutionSummary(testDb.db, {
        runId: runProject,
        owner: { kind: "project", projectId: project.id },
      }),
    ).toMatchObject({
      hostDisplayName: "Active Project Host",
      companyGrantStatus: null,
    });
  });

  it("masks a personal project host when the offer is replaced after approval", async () => {
    const project = await seedProjectRow(testDb.db);
    const adminId = await seedActiveUser(testDb.db, { role: "admin" });
    const ownerUserId = await seedActiveUser(testDb.db, { role: "member" });
    const hostId = await seedOutboundHost({
      displayName: "Personal Project Host",
      ownerUserId,
    });
    const offer = {
      hostId,
      projectId: project.id,
      revision: 1n,
      offeredAt: new Date(),
    };

    await testDb.db.insert(schema.executionHostProjectOffers).values(offer);
    await testDb.db.insert(schema.executionHostProjectGrants).values({
      hostId,
      projectId: project.id,
      revision: 1n,
      offerRevision: offer.revision,
      approvedByUserId: adminId,
      repositoryId: "repo-1",
      sourceRevision: "1",
      bindingDigest: "a".repeat(64),
    });
    const runId = await seedAssignedRun({ projectId: project.id, hostId });
    const summary = () =>
      readAssignmentExecutionSummary(testDb.db, {
        runId,
        owner: { kind: "project", projectId: project.id },
      });

    expect(await summary()).toMatchObject({
      hostDisplayName: "Personal Project Host",
      companyGrantStatus: null,
    });
    await testDb.db
      .update(schema.executionHostProjectOffers)
      .set({ withdrawnAt: new Date() })
      .where(eq(schema.executionHostProjectOffers.hostId, hostId));
    await testDb.db.insert(schema.executionHostProjectOffers).values({
      ...offer,
      revision: 2n,
      offeredAt: new Date(),
    });
    expect(await summary()).toMatchObject({
      hostDisplayName: null,
      companyGrantStatus: null,
    });
  });

  it("rejects settings access without specialists:read", async () => {
    const unauthorizedUser = await seedActiveUser(testDb.db, {
      role: "member",
    });

    await expect(
      loadCompanySpecialistsSettingsView(unauthorizedUser, {}, testDb.db),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});
