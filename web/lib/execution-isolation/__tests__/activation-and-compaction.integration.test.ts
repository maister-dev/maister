import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  isolationPolicyDigest,
  parseIsolationRestriction,
  resolveIsolationPolicy,
} from "../../../../runtime/isolation-access-policy";
import {
  projectMcpProbeDigest,
  setupMaterialKey,
  setupOperationDigest,
  setupResourceKey,
} from "../../../../runtime/execution-host-project-operation";

import * as authz from "@/lib/authz";
import { reserveCompanyAgentRun } from "@/lib/agents/company-agent-launch";
import {
  resolveCompanyBindingPlacementDemand,
  resolveCompanyExecutionHost,
} from "@/lib/agents/company-remote-workspace";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { setDefaultTransportForTests } from "@/lib/execution-host/default-transport";
import { primeResolverForTests, resetResolverForTests } from "@/lib/execution-host/resolver";
import { localBranchHead } from "@/lib/worktree";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import {
  companies,
  executionHostEnrollments,
  executionHostProjectGrants,
  executionHosts,
  executionIsolationBindings,
  flows,
  platformAcpRunners,
  platformRuntimeSettings,
  projectHostOperations,
  projects,
  runs,
  taskLaunchIntents,
  taskLaunchRequests,
  tasks,
  users,
} from "@/lib/db/schema";
import { activeMcpProbe } from "@/lib/execution-host/project-mcp-authority";
import {
  readOwnedSetup,
  readOwnedSetupRecord,
} from "@/lib/execution-host/project-setup-isolation";
import {
  captureOptionalProjectOperationIsolation,
  captureOptionalRunIsolation,
  isProtectedSetupOperation,
} from "@/lib/execution-isolation/optional-capture";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  acceptInteractiveTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { tokenTaskLaunchPrincipal } from "@/lib/tasks/launch-token";
import {
  acceptVersionedInteractiveTaskLaunch,
  acceptVersionedTokenTaskLaunch,
  taskLaunchV2Preview,
} from "@/lib/tasks/launch-v2";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import { issueToken } from "@/lib/tokens/issue";
import { createFakeExecutionHost } from "@/test-support/fake-execution-host";
import { activePrincipal } from "@/test-support/active-principal";
import { insertExistingTask } from "@/test-support/existing-task";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import { seedCompanySpecialistPackage } from "@/test-support/remote-company";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { qualificationFixture } from "@/test-support/task-qualification";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { startIsolationDatabaseCase } from "@/test-support/isolation-case";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let template: PostgresTestDbTemplate;
let database: StartedPostgresTestDb;
let db: Db;
const userId = randomUUID();
const projectId = randomUUID();
const runnerId = "runner-opt-1";
const hostId = randomUUID();
const hostKey = "host_" + "a".repeat(32);
const storeId = "store-" + randomUUID();
const bootId = randomUUID();
const capabilityDigest = "c".repeat(64);

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "isolation_activation_compaction",
  });
}, 120_000);

beforeEach(async () => {
  const current = await startIsolationDatabaseCase(template);

  database = current.database;
  db = database.db;
  await db.insert(users).values(
    activePrincipal({
      id: userId,
      email: "activation-admin@example.test",
      name: "Activation administrator",
      role: "admin",
    }),
  );
  await db.insert(platformAcpRunners).values({
    id: runnerId,
    adapter: "codex",
    capabilityAgent: "codex",
    model: "gpt-5-codex",
    provider: { kind: "openai" },
    enabled: true,
    readinessStatus: "Ready",
  });
  await db.insert(projects).values({
    id: projectId,
    slug: `proj-act-${randomUUID().slice(0, 8)}`,
    name: "Activation Project",
    taskKey: "ACT",
    repoPath: "/tmp/activation-project",
    executionHostSourceRevision: 1n,
  });
  await db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(executionHosts).values({
      id: hostId,
      hostKey,
      kind: "outbound",
      displayName: "Activation Host",
      transport: { kind: "outbound" },
      lastBootId: bootId,
      capabilities: {
        isolation: {
          version: 1,
          driver: "darwin_seatbelt",
          hostKey,
          storeId,
          bootId,
          releaseId: "rel-1",
          profiles: [
            {
              workloadClass: "project_setup",
              workspace: "none",
              network: "none",
              hardLimits: [],
            },
          ],
        },
      },
    });
    await tx.insert(executionHostEnrollments).values({
      hostId,
      storeId,
      instanceId: randomUUID(),
    });
    await tx.insert(executionHostProjectGrants).values({
      hostId,
      projectId,
      repositoryId: projectId,
      revision: 1n,
      approvedByUserId: userId,
      sourceRevision: "1",
      bindingDigest: "f".repeat(64),
      appliedAt: new Date(),
      bindingAckGeneration: 1n,
      bindingAckAction: "install",
    });
  });
});

afterAll(() => template?.stop());

async function setAdmissionState(state: "prepare" | "active" | "drain") {
  await database.pool.query(
    `INSERT INTO platform_runtime_settings (id, isolation_admission_state, isolation_revision)
     VALUES ('singleton', 'prepare', 0)
     ON CONFLICT (id) DO NOTHING`,
  );
  if (state === "active") {
    await database.pool.query(
      `UPDATE platform_runtime_settings SET isolation_admission_state = 'active' WHERE id = 'singleton'`,
    );
  } else if (state === "drain") {
    await database.pool.query(
      `UPDATE platform_runtime_settings SET isolation_admission_state = 'drain' WHERE id = 'singleton'`,
    );
  }
}

describe("P1-06 activation/drain optional capture & Spec-Retention protected operation compaction", () => {
  it("writes version-1 required:false captures for runs and project operations across prepare, active, and drain", async () => {
    const authorityDigest = "a".repeat(64);
    const now = new Date();
    const deadline = new Date(now.getTime() + 120_000);

    // 1. In prepare: optional capture returns {} (NULL columns permitted).
    const prepRunCapture = await captureOptionalRunIsolation(db, {
      projectId: null,
      slots: [{ slotKey: "default", runnerId }],
      authoritySource: ["librarian", "prepare"],
    });
    expect(prepRunCapture).toEqual({});

    // 2. Activate: both active and drain accept version-1 required:false captures.
    for (const mode of ["active", "drain"] as const) {
      await setAdmissionState(mode);

      // Run writers (librarian / company_flow / space_librarian / scratch)
      for (const [runKind, proj] of [
        ["librarian", null],
        ["space_librarian", null],
        ["scratch", projectId],
      ] as const) {
        const runCapture = await captureOptionalRunIsolation(db, {
          projectId: proj,
          slots: [{ slotKey: "default", runnerId }],
          authoritySource: [runKind, mode],
        });

        expect(runCapture.isolationCaptureVersion).toBe(1);
        expect(runCapture.isolationDecisions?.slots[0]?.required).toBe(false);

        const runId = randomUUID();

        await db.insert(runs).values({
          id: runId,
          runKind,
          projectId: proj,
          flowVersion: runKind,
          flowRevision: "manual",
          status: "Pending",
          persistent: runKind === "librarian",
          createdByUserId: userId,
          agentWorkspace: "none",
          ...runCapture,
        });
      }

      // Optional dependency_setup operation (required: false)
      const setupOpId = randomUUID();
      const memberRef = `pkg:${mode}:member`;
      const physicalKey = setupResourceKey(projectId, memberRef);
      const setupBase = {
        operationId: setupOpId,
        hostId,
        storeId,
        authorityDigest,
        deadline: deadline.toISOString(),
        projectId,
        sourceRevision: "1",
        grantRevision: "1",
        installGeneration: 1,
        trustRevision: 1,
        physicalKey,
        scriptDigest: "2".repeat(64),
        packageId: randomUUID(),
        memberId: randomUUID(),
        memberRef,
        runnerDigest: "3".repeat(64),
        projection: {
          objectId: setupOpId,
          byteLength: 10,
          sha256: "4".repeat(64),
        },
      };
      const setupUnsigned = {
        ...setupBase,
        materialKey: setupMaterialKey(setupBase),
      };
      const setupCommand = {
        ...setupUnsigned,
        requestDigest: setupOperationDigest(setupUnsigned),
      };
      const setupCapture = await captureOptionalProjectOperationIsolation(db, {
        projectId,
        purpose: "dependency_setup",
        runnerId: null,
        authorityDigest,
      });

      expect(setupCapture.isolationCaptureVersion).toBe(1);
      expect(setupCapture.isolationDecision?.required).toBe(false);

      const [setupRow] = await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL maister.remote_project_ops_writer = 'v1'`);
        return tx
          .insert(projectHostOperations)
          .values({
            id: setupOpId,
            projectId,
            executionHostId: hostId,
            hostStoreId: storeId,
            scopedKey: setupOpId,
            purpose: "dependency_setup",
            serviceOwnerRef: randomUUID(),
            sourceRevision: 1n,
            grantRevision: 1n,
            requestDigest: setupCommand.requestDigest,
            requestPayload: setupCommand,
            state: "queued",
            maxAttempts: 3,
            nextAttemptAt: now,
            deadlineAt: deadline,
            ...setupCapture,
          })
          .returning();
      });

      expect(isProtectedSetupOperation(setupRow)).toBe(false);
      expect(readOwnedSetup(setupRow).operationId).toBe(setupOpId);

      // Optional mcp_probe operation (required: false)
      const probeOpId = randomUUID();
      const probeUnsigned = {
        operationId: probeOpId,
        hostId,
        storeId,
        authorityDigest,
        deadline: deadline.toISOString(),
        projectId,
        sourceRevision: "1",
        grantRevision: "1",
        runnerId,
        runnerRevision: "5".repeat(64),
        approvedProfile: "5".repeat(64),
        bindingId: randomUUID(),
        serverId: randomUUID(),
        transport: "stdio" as const,
        projection: {
          objectId: probeOpId,
          byteLength: 10,
          sha256: "6".repeat(64),
        },
      };
      const probeCommand = {
        ...probeUnsigned,
        requestDigest: projectMcpProbeDigest(probeUnsigned),
      };
      const probeCapture = await captureOptionalProjectOperationIsolation(db, {
        projectId,
        purpose: "mcp_probe",
        runnerId,
        authorityDigest,
      });

      expect(probeCapture.isolationCaptureVersion).toBe(1);
      expect(probeCapture.isolationDecision?.required).toBe(false);

      const [probeRow] = await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL maister.remote_project_ops_writer = 'v1'`);
        return tx
          .insert(projectHostOperations)
          .values({
            id: probeOpId,
            projectId,
            actorUserId: userId,
            executionHostId: hostId,
            hostStoreId: storeId,
            scopedKey: probeOpId,
            purpose: "mcp_probe",
            sourceRevision: 1n,
            grantRevision: 1n,
            requestDigest: probeCommand.requestDigest,
            requestPayload: probeCommand,
            state: "queued",
            maxAttempts: 3,
            nextAttemptAt: now,
            deadlineAt: deadline,
            ...probeCapture,
          })
          .returning();
      });

      // Test-1: activeMcpProbe passes the isolation gate for optional (required: false) v1 capture
      // and reaches the expected post-gate binding check (`project_binding_required`).
      await expect(activeMcpProbe(db, probeRow)).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "project_binding_required" },
      });

      // Negative control: a required: true capture on the ordinary activeMcpProbe path MUST refuse
      // with `isolation_unavailable` at the isolation gate.
      const requiredProbeRow = {
        ...probeRow,
        isolationDecision: {
          ...probeRow.isolationDecision!,
          required: true,
        },
      };
      await expect(activeMcpProbe(db, requiredProbeRow)).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "isolation_unavailable" },
      });
    }
  });

  it("Spec-Retention: protected project_host_operations compaction atomically strips isolationIntent and receipt_ref", async () => {
    await setAdmissionState("active");
    // Require isolation on the project so we can seed a protected dependency_setup operation.
    await database.pool.query(
      `UPDATE projects
         SET isolation_revision = isolation_revision + 1,
             isolation_policy = '{"required":true,"workspace":"none","network":"none"}'::jsonb
       WHERE id = $1`,
      [projectId],
    );
    const [proj] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId));
    const [plat] = await db
      .select()
      .from(platformRuntimeSettings)
      .where(eq(platformRuntimeSettings.id, "singleton"));
    const resolved = resolveIsolationPolicy({
      platform: null,
      restrictions: [
        {
          layer: "project",
          restriction: parseIsolationRestriction(proj.isolationPolicy!),
        },
      ],
      assignedGrants: {},
      demand: { required: true, workspace: "none", network: "none" },
    });

    expect(resolved.allowed).toBe(true);
    if (!resolved.allowed) return;

    const authorityDigest = "7".repeat(64);
    const policyDigest = isolationPolicyDigest(resolved.policy);
    const opId = randomUUID();
    const now = new Date();
    const deadline = new Date(now.getTime() + 120_000);
    const intent = {
      version: 1 as const,
      owner: {
        kind: "project_setup" as const,
        operationId: opId,
        scope: { kind: "project" as const, projectId },
      },
      target: {
        hostKey,
        storeId,
        bootId,
        capabilityDigest,
        workspace: null,
      },
      policy: resolved.policy,
      policyDigest,
      authorityDigest,
      expiresAt: deadline.toISOString(),
    };
    const memberRef = `pkg:compact:${opId}`;
    const physicalKey = setupResourceKey(projectId, memberRef);
    const setupBase = {
      operationId: opId,
      hostId,
      storeId,
      authorityDigest,
      deadline: deadline.toISOString(),
      projectId,
      sourceRevision: "1",
      grantRevision: "1",
      installGeneration: 1,
      trustRevision: 1,
      physicalKey,
      scriptDigest: "9".repeat(64),
      packageId: randomUUID(),
      memberId: randomUUID(),
      memberRef,
      runnerDigest: "a".repeat(64),
      projection: {
        objectId: opId,
        byteLength: 10,
        sha256: "b".repeat(64),
      },
    };
    const unsigned = {
      ...setupBase,
      materialKey: setupMaterialKey(setupBase),
      isolationIntent: intent,
    };
    const requestPayload = {
      ...unsigned,
      requestDigest: setupOperationDigest(unsigned),
    };
    const decision = {
      version: 1 as const,
      slot: "dependency_setup",
      runnerId: null,
      required: true,
      policy: resolved.policy,
      policyDigest,
      sourceRevisions: {
        platform: Number(plat.isolationRevision),
        project: { id: projectId, revision: Number(proj.isolationRevision) },
        runner: null,
        authorityDigest,
      },
    };

    const bindingId = randomUUID();

    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL maister.remote_project_ops_writer = 'v1'`);
      await tx.insert(projectHostOperations).values({
        id: opId,
        projectId,
        executionHostId: hostId,
        hostStoreId: storeId,
        scopedKey: opId,
        purpose: "dependency_setup",
        serviceOwnerRef: randomUUID(),
        sourceRevision: 1n,
        grantRevision: 1n,
        requestDigest: requestPayload.requestDigest,
        requestPayload,
        state: "queued",
        maxAttempts: 3,
        nextAttemptAt: now,
        deadlineAt: deadline,
        isolationCaptureVersion: 1,
        isolationDecision: decision,
      });
      await tx.insert(executionIsolationBindings).values({
        id: bindingId,
        ownerKind: "project_setup",
        operationId: opId,
        executionHostId: hostId,
        hostKey,
        hostStoreId: storeId,
        hostBootId: bootId,
        capabilityDigest,
        policyDigest,
        authorityDigest,
        requestDigest: requestPayload.requestDigest,
        isolationIntent: intent,
        state: "pending",
        retryDeadlineAt: deadline,
      });
    });

    // Advance operation to succeeded with receipt_ref and retire the binding.
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL maister.remote_project_ops_writer = 'v1'`);
      await tx
        .update(projectHostOperations)
        .set({
          state: "delivering",
          attempts: 1,
          claimToken: randomUUID(),
          leaseExpiresAt: deadline,
        })
        .where(eq(projectHostOperations.id, opId));
      await tx
        .update(projectHostOperations)
        .set({
          state: "succeeded",
          acceptedAt: now,
          completedAt: now,
          appliedAt: now,
          receiptDigest: "d".repeat(64),
          receiptRef: { phase: "completed", operationId: opId },
          claimToken: null,
          leaseExpiresAt: null,
        })
        .where(eq(projectHostOperations.id, opId));
    });
    await db
      .update(executionIsolationBindings)
      .set({
        state: "retired",
        executionId: randomUUID(),
        retirementKind: "scope_empty",
        retirementDigest: "e".repeat(64),
        physicalRetiredAt: now,
        nextRetryAt: null,
      })
      .where(eq(executionIsolationBindings.id, bindingId));

    // Trying to set retired_at WITHOUT stripping isolationIntent & receipt_ref must fail the DB guard.
    const retiredAt = new Date();

    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL maister.remote_project_ops_writer = 'v1'`);
        await tx
          .update(projectHostOperations)
          .set({ retiredAt, updatedAt: retiredAt })
          .where(eq(projectHostOperations.id, opId));
      }),
    ).rejects.toThrow();

    // Atomic compaction succeeds and leaves zero private intent or receipt body on either row.
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL maister.remote_project_ops_writer = 'v1'`);
      await tx
        .update(projectHostOperations)
        .set({
          retiredAt,
          updatedAt: retiredAt,
          requestPayload: sql`${projectHostOperations.requestPayload} - 'isolationIntent'`,
          receiptRef: null,
        })
        .where(eq(projectHostOperations.id, opId));
      await tx
        .update(executionIsolationBindings)
        .set({ compactedAt: retiredAt, isolationIntent: null })
        .where(eq(executionIsolationBindings.id, bindingId));
    });

    const [compactedOp] = await db
      .select()
      .from(projectHostOperations)
      .where(eq(projectHostOperations.id, opId));
    const [compactedBinding] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, bindingId));

    expect(compactedOp.retiredAt).not.toBeNull();
    expect(compactedOp.receiptRef).toBeNull();
    expect(compactedOp.receiptDigest).toBe("d".repeat(64));
    expect("isolationIntent" in compactedOp.requestPayload).toBe(false);
    expect(compactedBinding.compactedAt).not.toBeNull();
    expect(compactedBinding.isolationIntent).toBeNull();

    // R2-03 + Test-5: compacted terminal recovery reader succeeds with verified
    // ownership & digests while live `readOwnedSetup` stays strictly closed.
    const owned = readOwnedSetupRecord(compactedOp);
    expect(owned.compacted).toBe(true);
    expect(owned.isolationIntent).toBeUndefined();
    expect(owned.setup.operationId).toBe(opId);
    expect(owned.setup.memberId).toBe(setupBase.memberId);
    expect(owned.setup.materialKey).toBe(unsigned.materialKey);
    expect(owned.setup.requestDigest).toBe(requestPayload.requestDigest);

    // Live/unretired reader refuses compacted payloads without isolationIntent.
    expect(() => readOwnedSetup(compactedOp)).toThrow();

    // Tampered compacted authority digest or leaked receiptRef is refused.
    expect(() =>
      readOwnedSetupRecord({
        ...compactedOp,
        receiptRef: { leaked: true },
      }),
    ).toThrow();
    expect(() =>
      readOwnedSetupRecord({
        ...compactedOp,
        requestPayload: {
          ...(compactedOp.requestPayload as Record<string, unknown>),
          authorityDigest: "0".repeat(64),
        },
      }),
    ).toThrow();

    // R3-09: cancelled queued protected setup compacts atomically in
    // retireUnsentProtectedSetup and can be deleted after its deadline passes.
    const { retireUnsentProtectedSetup } = await import(
      "@/lib/execution-host/project-setup-isolation"
    );
    const { parseIsolationIntent } = await import(
      "../../../../runtime/execution-isolation"
    );
    const cancelOpId = randomUUID();
    const cancelBindingId = randomUUID();
    const cancelDeadline = new Date(Date.now() + 80);
    const cancelMemberRef = `ref-cancel-${cancelOpId.slice(0, 8)}`;
    const cancelBase = {
      ...setupBase,
      operationId: cancelOpId,
      memberId: randomUUID(),
      memberRef: cancelMemberRef,
      physicalKey: setupResourceKey(projectId, cancelMemberRef),
      deadline: cancelDeadline.toISOString(),
      projection: {
        ...setupBase.projection,
        objectId: cancelOpId,
      },
    };
    const cancelIntent = parseIsolationIntent({
      ...intent,
      owner: {
        kind: "project_setup",
        operationId: cancelOpId,
        scope: { kind: "project", projectId },
      },
      expiresAt: cancelDeadline.toISOString(),
    });
    const cancelUnsigned = {
      ...cancelBase,
      materialKey: setupMaterialKey(cancelBase),
      isolationIntent: cancelIntent,
    };
    const cancelPayload = {
      ...cancelUnsigned,
      requestDigest: setupOperationDigest(cancelUnsigned),
    };

    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL maister.remote_project_ops_writer = 'v1'`);
      await tx.insert(projectHostOperations).values({
        id: cancelOpId,
        projectId,
        executionHostId: hostId,
        hostStoreId: storeId,
        scopedKey: cancelOpId,
        purpose: "dependency_setup",
        serviceOwnerRef: randomUUID(),
        sourceRevision: 1n,
        grantRevision: 1n,
        requestDigest: cancelPayload.requestDigest,
        requestPayload: cancelPayload,
        state: "queued",
        maxAttempts: 3,
        nextAttemptAt: now,
        deadlineAt: cancelDeadline,
        isolationCaptureVersion: 1,
        isolationDecision: decision,
      });
      await tx.insert(executionIsolationBindings).values({
        id: cancelBindingId,
        ownerKind: "project_setup",
        operationId: cancelOpId,
        executionHostId: hostId,
        hostKey,
        hostStoreId: storeId,
        hostBootId: bootId,
        capabilityDigest,
        policyDigest,
        authorityDigest,
        requestDigest: cancelPayload.requestDigest,
        isolationIntent: cancelIntent as typeof executionIsolationBindings.$inferInsert["isolationIntent"],
        state: "pending",
        retryDeadlineAt: cancelDeadline,
      });
    });

    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL maister.remote_project_ops_writer = 'v1'`);
      const [cancelled] = await tx
        .update(projectHostOperations)
        .set({
          state: "cancelled",
          nextAttemptAt: null,
          errorReason: "project_operation_expired",
          updatedAt: now,
        })
        .where(eq(projectHostOperations.id, cancelOpId))
        .returning();

      await retireUnsentProtectedSetup(tx, cancelled!, now);
    });

    const [cancelledOp] = await db
      .select()
      .from(projectHostOperations)
      .where(eq(projectHostOperations.id, cancelOpId));
    const [cancelledBinding] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, cancelBindingId));

    expect(cancelledOp.retiredAt).not.toBeNull();
    expect("isolationIntent" in cancelledOp.requestPayload).toBe(false);
    expect(cancelledBinding).toMatchObject({
      state: "retired",
      retirementKind: "no_start",
      isolationIntent: null,
    });
    expect(cancelledBinding.compactedAt).not.toBeNull();

    // Wait past the 80 ms deadline and verify GC DELETE succeeds without deadlock.
    await new Promise((resolve) => setTimeout(resolve, 110));
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL maister.remote_project_ops_writer = 'v1'`);
      await tx
        .delete(projectHostOperations)
        .where(eq(projectHostOperations.id, cancelOpId));
      await tx
        .delete(executionIsolationBindings)
        .where(eq(executionIsolationBindings.id, cancelBindingId));
    });
    const remaining = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, cancelBindingId));

    expect(remaining).toHaveLength(0);
  });

  it("R2-08 admits optional (required:false) external V2 token tasks, board tasks in drain, and company intake/coordinator/specialist across active and drain", async () => {
    await using resources = new AsyncDisposableStack();
    const tmpRoot = await mkdtempReal("r208-optional-admission-");

    resources.defer(() => rm(tmpRoot, { recursive: true, force: true }));

    try {
      const taskFixture = await seedTaskLaunchFixture(database, tmpRoot);
      const headSha = await localBranchHead({
        projectRepoPath: taskFixture.repo,
        branch: "main",
      });
      if (!headSha) throw new Error("Expected seeded repo HEAD sha");
      const localBootId = randomUUID();
      const localStoreId = randomUUID();
      const seededLocal = await seedLocalHost(database.db, {
        hostKey: "eh_" + "d".repeat(32),
        bootId: localBootId,
      });
      const [localDirectHost] = await db
        .update(executionHosts)
        .set({
          capabilities: {
            capabilityEvidence: {
              evidenceVersion: 1,
              sourceMode: "direct",
              storeId: localStoreId,
              bootId: localBootId,
              observedAt: new Date().toISOString(),
            },
            dataPlane: {
              version: "execution-host-data-plane.v1",
              eventStream: true,
              asyncPrompt: true,
              runtimeObjects: true,
            },
            workspaceProtocol: [1],
            operationalWorkspace: {
              version: 1,
              diagnosticArchive: true,
              worktreeBranch: false,
              companyWorkspace: true,
            },
          },
        })
        .where(eq(executionHosts.id, seededLocal.id))
        .returning();
      if (!localDirectHost) throw new Error("Expected seeded local host row");
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", localDirectHost.hostKey);
      vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:4311");
      primeResolverForTests(localDirectHost);

      const token = await issueToken(
        {
          projectId: taskFixture.projectId,
          name: "R2-08 optional V2 launch token",
          scopes: ["runs:launch", "runs:read"],
        },
        database.db,
      );
      const tokenPrincipal = await tokenTaskLaunchPrincipal(db, token.secret);

      const createQualifiedTask = async (num: number) => {
        const taskId = randomUUID();
        await insertExistingTask(database.db, {
          id: taskId,
          attemptNumber: 1,
          projectId: taskFixture.projectId,
          number: num,
          title: `R2-08 optional task ${num}`,
          prompt: "Verify optional isolation admission",
          flowId: taskFixture.flowId,
          runnerId: taskFixture.runnerId,
        });
        const prepared = await prepareTaskQualification(db, {
          projectId: taskFixture.projectId,
          taskId,
          author: {
            kind: "user",
            identity: taskFixture.userId,
            userId: taskFixture.userId,
          },
          request: {
            requestKey: randomUUID(),
            expectedInputRevision: 1,
            expectedQualificationRevision: null,
            qualification: qualificationFixture(),
            enqueue: false,
          },
        });
        await db.transaction(prepared.apply);
        await db
          .update(tasks)
          .set({ launchIntent: "triage_then_launch", launchMode: "auto" })
          .where(eq(tasks.id, taskId));
        return taskId;
      };

      const existingCompanies = await db.select().from(companies).limit(1);
      const company =
        existingCompanies[0] ??
        (await db.insert(companies).values({}).returning())[0]!;
      const companyPkg = await seedCompanySpecialistPackage({
        db,
        companyId: company.id,
        actorId: userId,
        runnerId,
        includeFlow: true,
      });
      resources.defer(() => rm(companyPkg.tmpDir, { recursive: true, force: true }));

      const fake = createFakeExecutionHost({
        hostKey: localDirectHost.hostKey,
        bootId: localBootId,
        storeId: randomUUID(),
      });
      const readyHosts = createExecutionHosts({
        db,
        transport: {
          ...fake.transport,
          capabilities: async () => ({
            hostKey: localDirectHost.hostKey,
            bootId: localBootId,
            storeId: randomUUID(),
            dataPlaneVersion: "execution-host-data-plane.v1" as const,
            eventStream: true,
            asyncPrompt: true,
            runtimeObjects: true,
            workspaceProtocol: [1] as const,
            limits: {
              maxEventBytes: 1_048_576,
              maxObjectBytes: 26_214_400,
              maxReplayBatch: 500,
            },
          }),
          resolveWorkspaceRevision: async (
            repositoryId: string,
            ref: string,
            pinnedCommit?: string,
          ) => ({
            repositoryId,
            ref,
            commit: headSha,
            ...(pinnedCommit !== undefined ? { pinnedCommit } : {}),
          }),
          diagnostics: async () => ({
            kind: "ready" as const,
            diagnostics: {
              ok: true,
              hostKey: localDirectHost.hostKey,
              adapters: {
                codex: { available: true, version: "1.0.0" },
              },
              readOnlyProcess: { available: true, mechanism: "sandbox-exec" },
            } as never,
          }),
        } as never,
      });
      setDefaultTransportForTests(readyHosts.transport);

      let seq = 100;
      for (const mode of ["active", "drain"] as const) {
        await setAdmissionState(mode);

        // 1. External V2 project_token Flow launch with required:false succeeds and promotes cleanly.
        const extTaskId = await createQualifiedTask(++seq);
        const extPreview = await taskLaunchV2Preview(db, extTaskId, {
          placement: { kind: "pinned", executionHostId: localDirectHost.id },
        });
        expect(extPreview.isolation.slots[0]).toMatchObject({
          class: "legacy",
          eligible: true,
          reason: null,
        });
        const extReceipt = await acceptVersionedTokenTaskLaunch(
          db,
          tokenPrincipal,
          {
            taskId: extTaskId,
            placement: extPreview.placement,
            expectedTaskRevision: extPreview.taskRevision,
            expectedSettingsToken: extPreview.settingsToken,
          },
          randomUUID(),
          async () => {},
        );
        const [extReq] = await db
          .select()
          .from(taskLaunchRequests)
          .where(eq(taskLaunchRequests.id, extReceipt.requestId));
        expect(extReq?.isolationCaptureVersion).toBe(1);

        await reconcilePendingTaskLaunchSources(db);
        const [extIntent] = await db
          .select()
          .from(taskLaunchIntents)
          .where(eq(taskLaunchIntents.id, extReceipt.requestId));
        expect(extIntent?.isolationCaptureVersion).toBe(1);
        expect(
          extIntent?.settingsSnapshot.sessions[0]?.isolationDecision?.required,
        ).toBe(false);

        // 1b. R3-10 Part A: v1 optional task launch succeeds in both active & drain
        // via mirrored policy_version = 1 task_launch_requests capture.
        vi.spyOn(authz, "requireActiveSession").mockResolvedValueOnce({
          id: taskFixture.userId,
          accountStatus: "active",
          role: "admin",
          mustChangePassword: false,
        });
        const v1InteractivePrincipal = await interactiveTaskLaunchPrincipal();
        const v1TaskId = await createQualifiedTask(++seq);
        const v1SettingsToken = await taskLaunchSettingsToken(db, v1TaskId, {});
        const [v1TaskRow] = await db
          .select({ revision: tasks.revision })
          .from(tasks)
          .where(eq(tasks.id, v1TaskId));
        const v1Receipt = await acceptInteractiveTaskLaunch(
          db,
          v1InteractivePrincipal,
          {
            taskId: v1TaskId,
            expectedTaskRevision: v1TaskRow!.revision,
            expectedSettingsToken: v1SettingsToken,
          },
          randomUUID(),
        );
        const [v1MirrorReq] = await db
          .select()
          .from(taskLaunchRequests)
          .where(eq(taskLaunchRequests.id, v1Receipt.intentId));
        expect(v1MirrorReq?.policyVersion).toBe(1);
        expect(v1MirrorReq?.isolationCaptureVersion).toBe(1);
        const [v1Intent] = await db
          .select()
          .from(taskLaunchIntents)
          .where(eq(taskLaunchIntents.id, v1Receipt.intentId));
        expect(v1Intent?.isolationCaptureVersion).toBe(1);
        expect(
          v1Intent?.settingsSnapshot.sessions[0]?.isolationDecision?.required,
        ).toBe(false);

        // 2. Ordinary interactive board task V2 preview & launch succeed in both active and drain.
        vi.spyOn(authz, "requireActiveSession").mockResolvedValueOnce({
          id: taskFixture.userId,
          accountStatus: "active",
          role: "admin",
          mustChangePassword: false,
        });
        const interactivePrincipal = await interactiveTaskLaunchPrincipal();
        const boardTaskId = await createQualifiedTask(++seq);
        const boardPreview = await taskLaunchV2Preview(db, boardTaskId, {
          placement: { kind: "pinned", executionHostId: localDirectHost.id },
        });
        expect(boardPreview.isolation.slots[0]).toMatchObject({
          class: "legacy",
          eligible: true,
          reason: null,
        });
        const boardReceipt = await acceptVersionedInteractiveTaskLaunch(
          db,
          interactivePrincipal,
          {
            taskId: boardTaskId,
            placement: boardPreview.placement,
            expectedTaskRevision: boardPreview.taskRevision,
            expectedSettingsToken: boardPreview.settingsToken,
          },
          randomUUID(),
        );
        await reconcilePendingTaskLaunchSources(db);
        const [boardIntent] = await db
          .select()
          .from(taskLaunchIntents)
          .where(eq(taskLaunchIntents.id, boardReceipt.requestId));
        expect(boardIntent?.isolationCaptureVersion).toBe(1);
        expect(
          boardIntent?.settingsSnapshot.sessions[0]?.isolationDecision?.required,
        ).toBe(false);

        // 2b. R3-10 Part B: V2 flowRunnerDraft preview, accept & promote match token cleanly.
        const [flowRow] = await db
          .select({ enabledRevisionId: flows.enabledRevisionId })
          .from(flows)
          .where(eq(flows.id, taskFixture.flowId));
        const draftTaskId = await createQualifiedTask(++seq);
        const flowRunnerDraft = {
          flowRevisionId: flowRow!.enabledRevisionId!,
          primaryRunnerId: taskFixture.runnerId,
        };
        const draftPreview = await taskLaunchV2Preview(db, draftTaskId, {
          placement: { kind: "pinned", executionHostId: localDirectHost.id },
          flowRunnerDraft,
        });
        const draftReceipt = await acceptVersionedInteractiveTaskLaunch(
          db,
          interactivePrincipal,
          {
            taskId: draftTaskId,
            placement: draftPreview.placement,
            flowRunnerDraft,
            expectedTaskRevision: draftPreview.taskRevision,
            expectedSettingsToken: draftPreview.settingsToken,
          },
          randomUUID(),
        );
        await reconcilePendingTaskLaunchSources(db);
        const [draftIntent] = await db
          .select()
          .from(taskLaunchIntents)
          .where(eq(taskLaunchIntents.id, draftReceipt.requestId));
        expect(draftIntent?.isolationCaptureVersion).toBe(1);
        expect(
          draftIntent?.settingsSnapshot.sessions[0]?.isolationDecision?.required,
        ).toBe(false);

        // 3. Company standalone specialist & company coordinator Flow optional admission succeed.
        const specAssignment = await companyPkg.createAssignment();
        const specReserved = await reserveCompanyAgentRun(
          db,
          userId,
          {
            companyId: company.id,
            assignmentId: specAssignment.assignmentId,
            assignmentRevision: 1,
            inputRevision: 1,
            bindingId: companyPkg.bindingId,
            bindingRevision: 1,
            triggerSource: "manual",
          },
          readyHosts,
        );
        const [specRun] = await db
          .select({
            isolationCaptureVersion: runs.isolationCaptureVersion,
            isolationDecisions: runs.isolationDecisions,
          })
          .from(runs)
          .where(eq(runs.id, specReserved.runId));
        expect(specRun?.isolationCaptureVersion).toBe(1);
        expect(specRun?.isolationDecisions?.slots[0]?.required).toBe(false);

        const flowDemand = await resolveCompanyBindingPlacementDemand(db, {
          companyId: company.id,
          bindingId: companyPkg.flowSpecialistBindingId!,
        });
        const resolvedFlowHost = await resolveCompanyExecutionHost(db, {
          companyId: company.id,
          runnerIds: flowDemand.runnerIds,
          standaloneRunnerId: flowDemand.standaloneRunnerId,
          hasInstallationGrant: flowDemand.hasInstallationGrant,
          allowOptionalCapture: true,
          requireSessionResume: flowDemand.requireSessionResume,
          transport: readyHosts.transport,
        });
        const flowAssignment = await companyPkg.createFlowAssignment!();
        const flowReserved = await flowAssignment.reserveOnHost(
          resolvedFlowHost.host,
        );
        const [flowRun] = await db
          .select({
            isolationCaptureVersion: runs.isolationCaptureVersion,
            isolationDecisions: runs.isolationDecisions,
          })
          .from(runs)
          .where(eq(runs.id, flowReserved.runId));
        expect(flowRun?.isolationCaptureVersion).toBe(1);
        expect(flowRun?.isolationDecisions?.slots[0]?.required).toBe(false);
      }

      // Negative controls: required:true MUST still refuse external token in active
      // and MUST refuse board & company launches in drain.
      await database.pool.query(
        `UPDATE projects
           SET isolation_revision = isolation_revision + 1,
               isolation_policy = '{"required":true,"workspace":"worktree","network":"none"}'::jsonb
         WHERE id = $1`,
        [taskFixture.projectId],
      );

      await setAdmissionState("active");
      const reqTaskId = await createQualifiedTask(++seq);
      const reqPreviewActive = await taskLaunchV2Preview(db, reqTaskId, {
        placement: { kind: "pinned", executionHostId: localDirectHost.id },
      });
      await expect(
        acceptVersionedTokenTaskLaunch(
          db,
          tokenPrincipal,
          {
            taskId: reqTaskId,
            placement: reqPreviewActive.placement,
            expectedTaskRevision: reqPreviewActive.taskRevision,
            expectedSettingsToken: reqPreviewActive.settingsToken,
          },
          randomUUID(),
          async () => {},
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_isolation_unavailable" },
      });

      // V1 launch path MUST still refuse required:true isolation in active mode.
      vi.spyOn(authz, "requireActiveSession").mockResolvedValueOnce({
        id: taskFixture.userId,
        accountStatus: "active",
        role: "admin",
        mustChangePassword: false,
      });
      const v1ReqPrincipal = await interactiveTaskLaunchPrincipal();
      const [reqTaskRow] = await db
        .select({ revision: tasks.revision })
        .from(tasks)
        .where(eq(tasks.id, reqTaskId));
      await expect(
        acceptInteractiveTaskLaunch(
          db,
          v1ReqPrincipal,
          {
            taskId: reqTaskId,
            expectedTaskRevision: reqTaskRow!.revision,
            expectedSettingsToken: "unused-before-preflight",
          },
          randomUUID(),
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_isolation_unavailable" },
      });

      await setAdmissionState("drain");
      const reqPreviewDrain = await taskLaunchV2Preview(db, reqTaskId, {
        placement: { kind: "pinned", executionHostId: localDirectHost.id },
      });
      expect(reqPreviewDrain.isolation.slots[0]).toMatchObject({
        class: "isolated",
        eligible: false,
        reason: "launch_isolation_unavailable",
      });
      vi.spyOn(authz, "requireActiveSession").mockResolvedValueOnce({
        id: taskFixture.userId,
        accountStatus: "active",
        role: "admin",
        mustChangePassword: false,
      });
      const drainInteractivePrincipal = await interactiveTaskLaunchPrincipal();
      await expect(
        acceptVersionedInteractiveTaskLaunch(
          db,
          drainInteractivePrincipal,
          {
            taskId: reqTaskId,
            placement: reqPreviewDrain.placement,
            expectedTaskRevision: reqPreviewDrain.taskRevision,
            expectedSettingsToken: reqPreviewDrain.settingsToken,
          },
          randomUUID(),
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_isolation_unavailable" },
      });

      await database.pool.query(
        `UPDATE platform_runtime_settings
           SET isolation_revision = isolation_revision + 1,
               isolation_policy = '{"required":true,"workspace":"none","network":"none"}'::jsonb
         WHERE id = 'singleton'`,
      );
      await expect(
        resolveCompanyExecutionHost(db, {
          companyId: company.id,
          runnerIds: [runnerId],
          standaloneRunnerId: runnerId,
          allowOptionalCapture: true,
          transport: readyHosts.transport,
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_isolation_unavailable" },
      });
    } finally {
      setDefaultTransportForTests(null);
      resetResolverForTests();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  }, 120_000);
});
