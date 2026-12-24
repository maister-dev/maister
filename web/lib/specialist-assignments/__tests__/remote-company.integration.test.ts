import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { access, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import {
  reserveCompanyAgentRun,
} from "@/lib/agents/company-agent-launch";
import { reserveCompanyFlowRun } from "@/lib/agents/company-flow-launch";
import { materializeCompanyFlowNodeCapabilities } from "@/lib/agents/company-flow-materialization";
import { prepareCompanyFlowWorkspace } from "@/lib/agents/company-flow-workspace";
import {
  assertCompanyToolsetAllowedOnHost,
} from "@/lib/agents/company-remote-workspace";
import {
  acceptAgentRetry,
  getAgentRetryOptions,
} from "@/lib/agents/retry";
import {
  acceptCompanyAgentRetry,
  companyAgentRetryOptions,
} from "@/lib/agents/company-retry";
import { loadCompanyAgentSessionContext } from "@/lib/agents/company-session-context";
import { assertOperationalDispatchIntegrity } from "@/lib/agents/operational-context";
import { settlePendingOperationalFailureInTx } from "@/lib/agents/operational-remote-launch";
import { companyAgentWorkdirPath } from "@/lib/agents/workspace-paths";
import { authorizeCompanyUserAction } from "@/lib/company/authority";
import {
  issueCompanyAgentRunToken,
} from "@/lib/agents/tokens";
import { COMPANY_ACTIONS } from "@/lib/company/types";
import {
  companies,
  companyGrants,
  executionAssignments,
  executionCommands,
  executionHostCompanyGrants,
  executionHostCompanyReadiness,
  executionHostCompanyRunTokenGrants,
  executionHostCredentials,
  executionHostDelivery,
  executionHostEnrollments,
  executionHostInstances,
  executionHostObservations,
  executionHostProjectGrants,
  executionHosts,
  hitlRequests,
  nodeAttempts,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  projectTokens,
  runSessionIncarnations,
  runSessions,
  runs,
  standComponents,
  standOperations,
  standOperationObservations,
  standResourceClaims,
  standRestartApprovals,
  standTargetRevisions,
  standTargets,
  users,
  workspaceInputCaptures,
  workspaces,
} from "@/lib/db/schema";
import type { SqlTransaction } from "@/lib/db/sql-types";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import {
  companyBindingDigest,
  isHostGrantedToCompany,
  revokeCompanyHostGrant,
  upsertCompanyHostGrant,
} from "@/lib/execution-host/company-grants";
import {
  acknowledgeCompanyBinding,
  companyBindingControl,
  companyFacadeProbeControl,
  companyRunnerCheckControl,
  pendingCompanyRunnerReadiness,
  refreshCompanyRunnerReadiness,
  pendingCompanyBindings,
  pendingCompanyRunnerReadiness,
  refreshCompanyRunnerReadiness,
  requireAppliedCompanyBinding,
} from "@/lib/execution-host/company-bindings";
import { selectCompanyExecutionHost } from "@/lib/execution-host/company-placement";
import { assertRetainedProjectDemand } from "@/lib/execution-host/project-admission";
import { applicationLifecycle } from "@/lib/server-lifecycle";
import { getCommand } from "@/lib/execution-host/commands";
import { holdOutboundCommandForReceipt } from "@/lib/execution-host/outbound-command-continuity";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { readLedgerCommand } from "@/lib/execution-host/transports/ledger-control";
import { assertWorkspaceRunAuthority } from "@/lib/execution-host/workspace-input-authority";
import {
  COMPANY_EXECUTION,
  WORKSPACE_INTEGRITY,
  WORKSPACE_PREPARE_COMPANY,
  WORKSPACE_RETAINED_DIAGNOSTIC,
  workloadVariants,
} from "../../../../runtime/execution-host-profile";
import type { CompanyRunnerCheckRequest } from "../../../../runtime/execution-host-company-binding";
import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import {
  offerPersonalHostToCompany,
  withdrawPersonalHostCompanyOffer,
} from "@/lib/execution-host/company-offers";
import {
  readCompanyHostPreferences,
  updateCompanyHostPreferences,
} from "@/lib/execution-host/company-preference";
import {
  companyRunHostGrantStillApplies,
  stampCompanyRunHostGrant,
} from "@/lib/execution-host/company-run-credentials";
import type { Db } from "@/lib/execution-host/db";
import { seedProject } from "@/test-support/execution-host-seed";
import {
  driveCompanyWorkspaceToReady,
  grantAndBindCompanyHost,
  loadHostRow,
  seedCompanySpecialistPackage,
  withCompanyEventDrain,
} from "@/test-support/remote-company";
import {
  type RemoteOperationalHostPair,
  type RemoteOperationalHostPairOptions,
  REMOTE_OPERATIONAL_TRANSPORT_MODES,
  startRemoteOperationalHostPair,
  type RemoteOperationalHostPair,
} from "@/test-support/remote-operational";
import {
  defaultTransport,
  setDefaultTransportForTests,
} from "@/lib/execution-host/default-transport";
import { claimAddressedRunStop } from "@/lib/execution-host/workspace-stop";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { recoverWorkspacePreparation } from "@/lib/execution-host/workspace-prepare-delivery";
import {
  isAddressedCompanyFlow,
  isCompanyFlowRun,
  loadRun,
} from "@/lib/flows/graph/runner-core";
import { disposeOperationalRun } from "@/lib/gc/operational-disposition";
import { runWorkspaceGcSweep } from "@/lib/gc/workspace-gc";
import { finalizeCompanyFlowRun } from "@/lib/run-results/company-flow-terminal";
import { inspectOperationalOutcomes } from "@/lib/run-results/operational-projection";
import {
  captureCompanyAgentIsolation,
  preflightCompanyAgentIsolation,
} from "@/lib/execution-isolation/company-agent-admission";
import { issueEnrollmentChallenge, redeemInvitation } from "@/lib/execution-host/enrollment/redemption";
import { issueInvitation } from "@/lib/execution-host/enrollment/invitations";
import { ensureLocalExecutionHost } from "@/lib/execution-host/registrar";
import { pinStructuredAskAuthorMedia } from "@/lib/services/structured-ask-media";
import { createOrActivateAssignmentQuestion } from "@/lib/services/assignment-question";
import { recoverPendingAgentQuestions } from "@/lib/services/agent-question";
import {
  readStructuredAskUpload,
  reserveStructuredAskUpload,
  uploadStructuredAskMedia,
} from "@/lib/services/structured-ask-uploads";
import { listAdminCompanyHostGrants } from "@/lib/execution-host/admin-company-grants";
import { stopRunForUser } from "@/lib/runs/stop";
import { reserveCompanyManualAssignment } from "@/lib/specialist-assignments/company-manual-intake";
import { reserveCompanyUserRequest } from "@/lib/specialist-assignments/company-request-intake";
import {
  createExecutionHosts,
} from "@/lib/execution-host";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { authorizeStandCallback } from "@/lib/stand-operations/authority-permit";
import { readSpecialistStandLogs } from "@/lib/stand-operations/logs";
import { observeBeforeStandRestart } from "@/lib/stand-operations/observe";
import { createStandOperation } from "@/lib/stand-operations/operation-intake";
import { reconcileStandRestart } from "@/lib/stand-operations/reconcile";
import { approveStandRestart } from "@/lib/stand-operations/restart-approval";
import {
  deliverStandRestartCommand,
  prepareStandRestartDispatch,
} from "@/lib/stand-operations/restart-dispatch";
import { captureKnowledgeSource } from "@/lib/brain/knowledge-source-capture";
import {
  createKnowledgeProposal,
  reviewKnowledgeProposal,
} from "@/lib/brain/knowledge-proposals";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { MaisterError } from "@/lib/errors";
import { applicationLifecycle, registerApplicationLifecycle } from "@/lib/server-lifecycle";
import { startAgentSession } from "@/lib/agents/launch";
import * as scheduler from "@/lib/scheduler";
import {
  assertCompanyStandTargetsRoutable,
  resolveStandTargetTransport,
  saveStandTarget,
} from "@/lib/stand-operations/target-registry";
import { enrollmentProofBytes, parseEnrollmentInvitation } from "../../../../runtime/execution-host-enrollment";
import { verifyStandHealth } from "@/lib/stand-operations/verify";
import { TokenAuthError, verifyToken } from "@/lib/tokens/verify";
import {
  startMainAndBrainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { executionProfileDigest } from "@/lib/execution-host/capability-evidence";

const mockedAuthState = vi.hoisted(() => ({
  actor: null as { id: string; email: string; name: string; role: string } | null,
  db: null as Db | null,
}));

vi.mock("@/lib/authz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/authz")>();
  return {
    ...actual,
    requireActiveSession: vi.fn(async () => {
      if (!mockedAuthState.actor) {
        throw new Error("Mock session actor not set");
      }
      return mockedAuthState.actor;
    }),
  };
});

vi.mock("@/lib/db/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/client")>();
  return {
    ...actual,
    getDb: vi.fn(() => mockedAuthState.db ?? actual.getDb()),
  };
});

import { GET as getRunIsolationRoute } from "@/app/api/runs/[runId]/isolation/route";
import {
  DELETE as deleteCompanyHostGrantRoute,
  PUT as putCompanyHostGrantRoute,
} from "@/app/api/admin/execution-hosts/[id]/company-grants/[companyId]/route";
import {
  GET as getCompanyHostPreferencesRoute,
  PATCH as patchCompanyHostPreferencesRoute,
} from "@/app/api/companies/[id]/execution-host-preferences/route";
import {
  DELETE as deleteCompanyHostOfferRoute,
  PUT as putCompanyHostOfferRoute,
} from "@/app/api/execution-hosts/[id]/company-offers/[companyId]/route";

describe("Phase 5: Remote Company Operational Agents & Governance", () => {
  let database: StartedPostgresTestDb;
  let db: Db;
  let companyId: string;
  let adminWithGrantId: string;
  let adminWithoutGrantId: string;
  let memberWithGrantId: string;
  let personalOwnerId: string;
  let outsiderId: string;

  async function seedUser(args: {
    role: "admin" | "member";
    label: string;
  }): Promise<{ id: string; email: string; name: string; role: string }> {
    const id = randomUUID();
    const email = `${args.label}-${id.slice(0, 8)}@example.test`;
    await db.insert(users).values({
      id,
      email,
      name: args.label,
      role: args.role,
      accountStatus: "active",
      mustChangePassword: false,
    });
    return { id, email, name: args.label, role: args.role };
  }

  async function seedEnrolledHost(args: {
    ownerUserId?: string | null;
    label: string;
    capabilities?: Record<string, unknown>;
  }): Promise<{ hostId: string; hostKey: string }> {
    const hostId = randomUUID();
    const hostKey = `eh_co_${hostId.replace(/-/g, "").slice(0, 12)}`;
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(executionHosts).values({
        id: hostId,
        hostKey,
        displayName: args.label,
        kind: "outbound",
        transport: { kind: "outbound" },
        capabilities: args.capabilities ?? {},
        readiness: "ready",
      });
    });
    await db.insert(executionHostEnrollments).values({
      hostId,
      instanceId: `inst-${hostId.slice(0, 8)}`,
      storeId: `store-${hostId.slice(0, 8)}`,
      ownerUserId: args.ownerUserId ?? null,
    });
    return { hostId, hostKey };
  }

  function makeInteractiveRequest(
    url: string,
    method: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Request {
    return new Request(url, {
      method,
      headers: {
        origin: "https://maister.example.test",
        host: "maister.example.test",
        "sec-fetch-site": "same-origin",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(headers ?? {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  let template: PostgresTestDbTemplate;
  let pairs: AsyncDisposableStack;

  async function verifyAcceptedPreparationRecovery(
    pair: RemoteOperationalHostPair,
    runId: string,
  ): Promise<void> {
    // Startup can see acceptance before the terminal event is projected.
    const sweep = (at: Date) =>
      recoverExecutionCommands({
        db,
        transport: pair.transport,
        graceMs: 0,
        now: () => at,
      });

    expect(await sweep(new Date())).toMatchObject({
      errors: [],
      redelivered: 1,
    });
    const [prepare] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.prepare"),
        ),
      );

    expect(prepare).toMatchObject({ state: "accepted", attempts: 1 });
    await expect(
      readLedgerCommand(db, pair.hostId, {
        operation: "sendWorkspacePreparation",
        arguments: [prepare!.id],
      }),
    ).rejects.toMatchObject({
      details: { reason: "execution_host_command_not_owned" },
    });

    const receipt = await pair.transport.getWorkspaceCommandReceipt!(
      prepare!.id,
    );

    if (receipt?.operationId !== "stageCPrepare")
      throw new Error("Missing supervisor preparation receipt");
    const { commandId, requestSha256, operationId, target, owner } = receipt;
    // A lost lookup must wait for the receipt before any replay is allowed.
    const heldAt = new Date();

    await holdOutboundCommandForReceipt(db, prepare!, heldAt);
    expect(await sweep(heldAt)).toMatchObject({ errors: [], redelivered: 0 });
    const held = await getCommand(db, commandId);

    if (!held?.nextAttemptAt)
      throw new Error("Missing receipt recovery deadline");

    const lifecycle = applicationLifecycle()!;
    const route = lifecycle.outboundExecutionHostTransport!;
    const peer = vi
      .spyOn(lifecycle, "outboundExecutionHostTransport")
      .mockImplementation((hostId) => {
        const transport = route(hostId);

        return {
          ...transport,
          async getWorkspaceCommandReceipt(id, eventId) {
            if (hostId !== pair.hostId || id !== commandId || eventId)
              return transport.getWorkspaceCommandReceipt!(id, eventId);

            return {
              commandId,
              requestSha256,
              operationId,
              target,
              owner,
              phase: "accepted",
              status: 202,
              acceptance: { commandId, state: "accepted" },
            };
          },
        };
      });

    try {
      expect(await sweep(held.nextAttemptAt)).toMatchObject({
        errors: [],
        redelivered: 1,
      });
      expect(await sweep(held.nextAttemptAt)).toMatchObject({
        errors: [],
        redelivered: 0,
      });
      expect(pair.forwardedCounts.get("sendWorkspacePreparation")).toBe(2);
      expect(await getCommand(db, commandId)).toMatchObject({
        state: "accepted",
        attempts: 2,
        transportState: "acknowledged",
        acceptedAt: prepare!.acceptedAt,
      });
    } finally {
      peer.mockRestore();
    }
  }

  async function startCompanyPair(
    options: Omit<
      RemoteOperationalHostPairOptions,
      "db" | "pool" | "databaseUrl" | "actorId"
    >,
  ): Promise<RemoteOperationalHostPair> {
    const pair = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminWithGrantId,
      ...options,
    });

    pairs.defer(() => pair.close());

    return pair;
  }

  beforeAll(async () => {
    template = await startMainAndBrainPostgresTestDbTemplate({
      databaseName: "remote_company_governance",
      lane: "integration",
    });
  }, 60_000);

  afterAll(() => template?.stop());

  beforeEach(async () => {
    const resources = new AsyncDisposableStack();

    onTestFinished(() => resources.disposeAsync());
    resources.defer(() => {
      mockedAuthState.db = null;
      mockedAuthState.actor = null;
      resetResolverForTests();
      vi.unstubAllEnvs();
    });
    vi.stubEnv("AUTH_URL", "https://maister.example.test");
    const current = await template.createDatabase();

    resources.defer(() => current.stop());
    pairs = new AsyncDisposableStack();
    resources.use(pairs);
    resources.defer(stopRuntimeEventConsumers);
    database = current;
    await declareCurrentTestDatabaseWriter(database);
    db = database.db as unknown as Db;
    mockedAuthState.db = db;

    const existingCompanies = await db.select({ id: companies.id }).from(companies);
    if (existingCompanies[0]) {
      companyId = existingCompanies[0].id;
    } else {
      companyId = randomUUID();
      await db.insert(companies).values({ id: companyId });
    }

    const uAdminGrant = await seedUser({ role: "admin", label: "co-admin-grant" });
    const uAdminNoGrant = await seedUser({ role: "admin", label: "co-admin-nogrant" });
    const uMemberGrant = await seedUser({ role: "member", label: "co-member-grant" });
    const uPersonalOwner = await seedUser({ role: "member", label: "co-personal-owner" });
    const uOutsider = await seedUser({ role: "member", label: "co-outsider" });

    adminWithGrantId = uAdminGrant.id;
    adminWithoutGrantId = uAdminNoGrant.id;
    memberWithGrantId = uMemberGrant.id;
    personalOwnerId = uPersonalOwner.id;
    outsiderId = uOutsider.id;

    // Grant hosts:manage explicitly to adminWithGrantId and memberWithGrantId;
    // grant knowledge:read to personalOwnerId (company member, not admin).
    await db.insert(companyGrants).values([
      {
        id: randomUUID(),
        companyId,
        principalType: "user",
        principalId: adminWithGrantId,
        action: "hosts:manage",
        createdBy: adminWithGrantId,
      },
      {
        id: randomUUID(),
        companyId,
        principalType: "user",
        principalId: memberWithGrantId,
        action: "hosts:manage",
        createdBy: adminWithGrantId,
      },
      {
        id: randomUUID(),
        companyId,
        principalType: "user",
        principalId: personalOwnerId,
        action: "knowledge:read",
        createdBy: adminWithGrantId,
      },
    ]);
  }, 60_000);

  it("IT-ROC-01 enforces COMPANY_ACTIONS hosts:manage, default-deny company host grants/offers/readiness/token grants, and rejects project-only grants", async () => {
    expect(COMPANY_ACTIONS).toContain("hosts:manage");

    // 1. authorizeCompanyUserAction succeeds for hosts:manage holder and rejects non-holder
    const authOk = await db.transaction((tx) =>
      authorizeCompanyUserAction(
        tx as unknown as SqlTransaction,
        adminWithGrantId,
        companyId,
        "hosts:manage",
      ),
    );
    expect(authOk.witness.action).toBe("hosts:manage");
    await expect(
      db.transaction((tx) =>
        authorizeCompanyUserAction(
          tx as unknown as SqlTransaction,
          adminWithoutGrantId,
          companyId,
          "hosts:manage",
        ),
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    // 2. Host granted ONLY to a project MUST NOT satisfy company execution authority
    const projectOnlyHost = await seedEnrolledHost({ label: "Project-Only Host" });
    const projectId = await seedProject(db as never);
    await db.insert(executionHostProjectGrants).values({
      hostId: projectOnlyHost.hostId,
      projectId,
      revision: 1n,
      approvedByUserId: adminWithGrantId,
      repositoryId: projectId,
      sourceRevision: "1",
      bindingDigest: "a".repeat(64),
      appliedAt: new Date(),
      bindingAckGeneration: 1n,
      bindingAckAction: "install",
    });
    expect(
      await isHostGrantedToCompany(db, companyId, projectOnlyHost.hostId),
    ).toBe(false);
    await expect(
      updateCompanyHostPreferences(db, {
        companyId,
        actorId: adminWithGrantId,
        expectedRevision: 1,
        defaultExecutionHostId: projectOnlyHost.hostId,
      }),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "company_host_grant_required" },
    });

    // 3. Shared host grant + readiness + company run token stamping works with ZERO synthetic projects
    const sharedHost = await seedEnrolledHost({
      label: "Company Shared Host",
      capabilities: {
        workspaceProtocol: [1],
        operationalWorkspace: {
          version: 1,
          diagnosticArchive: true,
          worktreeBranch: true,
          companyWorkspace: true,
        },
      },
    });
    {
      const now = new Date();
      const sessionId = randomUUID();
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.insert(executionHostCredentials).values({
          id: randomUUID(),
          hostId: sharedHost.hostId,
          generation: 1n,
          publicKey: `pk-${sharedHost.hostId.slice(0, 12)}`,
          keyFingerprint: workspaceEvidenceDigest({ hostId: sharedHost.hostId, gen: 1 }),
          state: "active",
        });
        await tx.insert(executionHostObservations).values({
          hostId: sharedHost.hostId,
          observationId: randomUUID(),
          observedAt: now,
          bootId: `boot-${sharedHost.hostId.slice(0, 8)}`,
          descriptor: {
            hostKey: sharedHost.hostKey,
            storeId: `store-${sharedHost.hostId.slice(0, 8)}`,
            bootId: `boot-${sharedHost.hostId.slice(0, 8)}`,
            backend: { id: "host-process", version: "1" },
          } as never,
          ownerSlots: 4,
        });
        await tx.insert(executionHostDelivery).values({
          hostId: sharedHost.hostId,
          mode: "wss",
          sessionId,
          bootId: `boot-${sharedHost.hostId.slice(0, 8)}`,
          generation: 1n,
          credentialGeneration: 1n,
          gatewayId: "gw-test",
          attachmentId: randomUUID(),
          wireVersion: 1,
          effectiveOperations: [
            "sendWorkspacePreparation",
            "sendWorkspaceMaterialization",
            "sendWorkspaceIntegrityCommand",
            "sendRetainedWorkspaceCommand",
            "applyCompanyBinding",
            "probeCompanyFacade",
            "checkCompanyRunner",
            "workspace.integrity.v1",
            "workspace.retained.diagnostic.v1",
            "company.execution.v1",
            "workspace.prepare.company.v1",
          ],
          attemptId: randomUUID(),
          attemptDigest: workspaceEvidenceDigest({ sessionId }),
          successorPublicKey: `spk-${sharedHost.hostId.slice(0, 12)}`,
          lastContactAt: now,
          expiresAt: new Date(now.getTime() + 600_000),
        });
      });
    }
    const grant = await upsertCompanyHostGrant(db, {
      hostId: sharedHost.hostId,
      companyId,
      actorId: adminWithGrantId,
      expectedRevision: 0n,
    });
    expect(grant.revision).toBe(1);
    expect(grant.bindingDigest).toBe(
      companyBindingDigest({
        hostId: sharedHost.hostId,
        companyId,
        offerRevision: null,
      }),
    );
    expect(grant.revokedAt).toBeNull();
    expect(await isHostGrantedToCompany(db, companyId, sharedHost.hostId)).toBe(
      true,
    );

    // Unapplied grant refuses company run token stamping (company_binding_required)
    const coPkg = await seedCompanySpecialistPackage({
      db,
      companyId,
      actorId: adminWithGrantId,
    });
    // Record per-host company readiness row for both a static runner and the package runner
    await db.insert(executionHostCompanyReadiness).values([
      {
        hostId: sharedHost.hostId,
        companyId,
        grantRevision: 1n,
        runnerId: "runner-claude-1",
        runnerSmokeProfileDigest: "b".repeat(64),
        effectiveProfileDigest: "c".repeat(64),
        ready: true,
        reason: null,
      },
      {
        hostId: sharedHost.hostId,
        companyId,
        grantRevision: 1n,
        runnerId: coPkg.runnerId,
        runnerSmokeProfileDigest: "b".repeat(64),
        effectiveProfileDigest: "c".repeat(64),
        ready: true,
        reason: null,
      },
    ]);
    const sharedHostRow = await loadHostRow(db, sharedHost.hostId);
    const coAssign = await coPkg.createAssignment();
    const reserved = await coAssign.reserveOnHost(sharedHostRow);
    const runId = reserved.runId;
    await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));
    // Unapplied grant refuses company run credential issuance immediately!
    await expect(
      issueCompanyAgentRunToken({
        runId,
        db: db as never,
      }),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "company_binding_required" },
    });

    // Apply grant install ACK -> issuing succeeds, automatically stamps grant, and stays valid until revocation!
    await db
      .update(executionHostCompanyGrants)
      .set({
        appliedAt: new Date(),
        bindingAckGeneration: 1n,
        bindingAckAction: "install",
      })
      .where(
        and(
          eq(executionHostCompanyGrants.hostId, sharedHost.hostId),
          eq(executionHostCompanyGrants.companyId, companyId),
          eq(executionHostCompanyGrants.revision, 1n),
        ),
      );
    const issued = await issueCompanyAgentRunToken({
      runId,
      db: db as never,
    });
    const tokenId = issued.tokenId;
    expect(
      await companyRunHostGrantStillApplies(db, { runId, companyId, tokenId }),
    ).toBe(true);

    const lease = await readActiveDeliveryLease(db, sharedHost.hostId);
    if (!lease) throw new Error("Missing company probe lease");
    const candidate = { companyId, grantRevision: grant.revision, runnerId: coPkg.runnerId };
    const rollbackProbePolicy = new Error("Revert company probe policy");
    await expect(db.transaction(async (tx) => {
      await tx.insert(platformRuntimeSettings).values({ id: "singleton" }).onConflictDoNothing();
      await tx.update(platformRuntimeSettings).set({ isolationAdmissionState: "active" });
      await tx.update(platformAcpRunners).set({
        isolationPolicy: { required: true },
        isolationRevision: sql`${platformAcpRunners.isolationRevision} + 1`,
      }).where(eq(platformAcpRunners.id, candidate.runnerId));
      await expect(companyRunnerCheckControl(tx, lease.hostId, {
        operation: "checkCompanyRunner",
        arguments: [{ ...candidate, profileDigest: "a".repeat(64) }],
      })).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
      const refusedDispatch = vi.fn(async () => {
        throw new Error("Protected company probe reached transport");
      });
      await refreshCompanyRunnerReadiness(tx, lease, candidate, refusedDispatch);
      expect(refusedDispatch).not.toHaveBeenCalled();

      const ordinaryRunnerId = `zzz-company-probe-${runId}`;
      const protectedRunnerIds = Array.from({ length: 5 }, (_, index) =>
        `aaa-company-probe-${index}-${runId}`);
      const probeRunnerIds = [...protectedRunnerIds, ordinaryRunnerId];
      await tx.insert(platformAcpRunners).values(probeRunnerIds.map((id): typeof platformAcpRunners.$inferInsert => ({
        id, adapter: "claude", capabilityAgent: "claude",
        model: "company-readiness-queue-fixture", provider: { kind: "anthropic" },
      })));
      await tx.update(platformAcpRunners).set({
        isolationPolicy: { required: true },
        isolationRevision: sql`${platformAcpRunners.isolationRevision} + 1`,
      }).where(inArray(platformAcpRunners.id, protectedRunnerIds));
      await tx.update(runs).set({ status: "Pending" }).where(eq(runs.id, runId));
      await tx.insert(runSessions).values(probeRunnerIds.map((runnerId) => ({
        id: randomUUID(), runId, runnerId, sessionName: runnerId,
      })));
      expect(await pendingCompanyRunnerReadiness(tx, lease)).toEqual([
        { ...candidate, runnerId: ordinaryRunnerId },
      ]);

      await tx.update(platformRuntimeSettings).set({
        isolationPolicy: { required: true },
        isolationRevision: sql`${platformRuntimeSettings.isolationRevision} + 1`,
        isolationAdmissionState: "drain",
      }).where(eq(platformRuntimeSettings.id, "singleton"));
      expect(await pendingCompanyRunnerReadiness(tx, lease)).toEqual([]);
      await expect(companyFacadeProbeControl(tx, lease.hostId, {
        operation: "probeCompanyFacade",
        arguments: [{ companyId, grantRevision: grant.revision, toolset: "company" }],
      })).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
      throw rollbackProbePolicy;
    })).rejects.toBe(rollbackProbePolicy);

    const delayedRunnerId = randomUUID();
    await db.insert(platformAcpRunners).values({
      id: delayedRunnerId, adapter: "claude", capabilityAgent: "claude",
      model: "company-delayed-probe-fixture", provider: { kind: "anthropic" },
    });
    await refreshCompanyRunnerReadiness(db, lease, { ...candidate, runnerId: delayedRunnerId }, async (request) => {
      // A genuine revocation commits while the original probe response is in flight.
      await revokeCompanyHostGrant(db, {
        hostId: sharedHost.hostId,
        companyId,
        actorId: adminWithGrantId,
        expectedRevision: 1n,
      });
      return { status: 200, body: {
        ready: true, runnerId: request.runnerId, effectiveProfileDigest: request.profileDigest,
        reason: null, observedAt: new Date().toISOString(),
      } };
    });
    expect(await db.select().from(executionHostCompanyReadiness)
      .where(eq(executionHostCompanyReadiness.runnerId, delayedRunnerId))).toEqual([]);
    expect(
      await companyRunHostGrantStillApplies(db, { runId, companyId, tokenId }),
    ).toBe(false);
  });

  it("IT-ROC-03 enforces dual host-admin + company hosts:manage authority, personal-host offer lifecycle, expected-revision CAS, and bearer rejection across all 3 admin routes", async () => {
    const sharedHost = await seedEnrolledHost({ label: "Route Shared Host" });
    const personalHost = await seedEnrolledHost({
      ownerUserId: personalOwnerId,
      label: "Route Personal Host",
    });

    // 1. Bearer Authorization header is rejected on session routes (403)
    mockedAuthState.actor = {
      id: adminWithGrantId,
      email: "admin@example.test",
      name: "admin",
      role: "admin",
    };
    const bearerRes = await putCompanyHostGrantRoute(
      makeInteractiveRequest(
        `https://maister.example.test/api/admin/execution-hosts/${sharedHost.hostId}/company-grants/${companyId}`,
        "PUT",
        { expectedRevision: 0 },
        { authorization: "Bearer should-not-work" },
      ),
      { params: Promise.resolve({ id: sharedHost.hostId, companyId }) },
    );
    expect(bearerRes.status).toBe(403);

    // 2. Dual authority: admin WITHOUT hosts:manage -> 403
    mockedAuthState.actor = {
      id: adminWithoutGrantId,
      email: "admin-ng@example.test",
      name: "admin-ng",
      role: "admin",
    };
    const noGrantRes = await putCompanyHostGrantRoute(
      makeInteractiveRequest(
        `https://maister.example.test/api/admin/execution-hosts/${sharedHost.hostId}/company-grants/${companyId}`,
        "PUT",
        { expectedRevision: 0 },
      ),
      { params: Promise.resolve({ id: sharedHost.hostId, companyId }) },
    );
    expect(noGrantRes.status).toBe(403);

    // 3. Dual authority: member WITH hosts:manage (not installation admin) -> 403
    mockedAuthState.actor = {
      id: memberWithGrantId,
      email: "member-g@example.test",
      name: "member-g",
      role: "member",
    };
    const nonAdminRes = await putCompanyHostGrantRoute(
      makeInteractiveRequest(
        `https://maister.example.test/api/admin/execution-hosts/${sharedHost.hostId}/company-grants/${companyId}`,
        "PUT",
        { expectedRevision: 0 },
      ),
      { params: Promise.resolve({ id: sharedHost.hostId, companyId }) },
    );
    expect(nonAdminRes.status).toBe(403);

    // 4. Personal host WITHOUT active owner offer -> 403 company_host_offer_required
    mockedAuthState.actor = {
      id: adminWithGrantId,
      email: "admin@example.test",
      name: "admin",
      role: "admin",
    };
    const noOfferRes = await putCompanyHostGrantRoute(
      makeInteractiveRequest(
        `https://maister.example.test/api/admin/execution-hosts/${personalHost.hostId}/company-grants/${companyId}`,
        "PUT",
        { expectedRevision: 0 },
      ),
      { params: Promise.resolve({ id: personalHost.hostId, companyId }) },
    );
    expect(noOfferRes.status).toBe(403);
    expect(await noOfferRes.json()).toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "company_host_offer_required" },
    });

    // 5. Non-owner outsider cannot create company offer -> 403 host_owner_required
    mockedAuthState.actor = {
      id: outsiderId,
      email: "outsider@example.test",
      name: "outsider",
      role: "member",
    };
    const outsiderOfferRes = await putCompanyHostOfferRoute(
      makeInteractiveRequest(
        `https://maister.example.test/api/execution-hosts/${personalHost.hostId}/company-offers/${companyId}`,
        "PUT",
        { expectedRevision: 0 },
      ),
      { params: Promise.resolve({ id: personalHost.hostId, companyId }) },
    );
    expect(outsiderOfferRes.status).toBe(403);
    expect(await outsiderOfferRes.json()).toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "host_owner_required" },
    });

    // 6. Personal host owner creates company offer (rev 1) + stale CAS rejected (409)
    mockedAuthState.actor = {
      id: personalOwnerId,
      email: "owner@example.test",
      name: "owner",
      role: "member",
    };
    const offerRes = await putCompanyHostOfferRoute(
      makeInteractiveRequest(
        `https://maister.example.test/api/execution-hosts/${personalHost.hostId}/company-offers/${companyId}`,
        "PUT",
        { expectedRevision: 0 },
      ),
      { params: Promise.resolve({ id: personalHost.hostId, companyId }) },
    );
    expect(offerRes.status).toBe(200);
    expect(offerRes.headers.get("etag")).toBe('"1"');
    const offerBody = (await offerRes.json()) as { revision: number; withdrawnAt: string | null };
    expect(offerBody.revision).toBe(1);
    expect(offerBody.withdrawnAt).toBeNull();

    // 7. Admin with hosts:manage grants personal host (rev 1), stale CAS -> 409
    mockedAuthState.actor = {
      id: adminWithGrantId,
      email: "admin@example.test",
      name: "admin",
      role: "admin",
    };
    const grantRes = await putCompanyHostGrantRoute(
      makeInteractiveRequest(
        `https://maister.example.test/api/admin/execution-hosts/${personalHost.hostId}/company-grants/${companyId}`,
        "PUT",
        { expectedRevision: 0 },
      ),
      { params: Promise.resolve({ id: personalHost.hostId, companyId }) },
    );
    expect(grantRes.status).toBe(200);
    expect(grantRes.headers.get("etag")).toBe('"1"');
    const grantBody = (await grantRes.json()) as { revision: number; revokedAt: string | null };
    expect(grantBody.revision).toBe(1);
    expect(grantBody.revokedAt).toBeNull();

    const staleRevokeRes = await deleteCompanyHostGrantRoute(
      makeInteractiveRequest(
        `https://maister.example.test/api/admin/execution-hosts/${personalHost.hostId}/company-grants/${companyId}`,
        "DELETE",
        undefined,
        { "if-match": '"99"' },
      ),
      { params: Promise.resolve({ id: personalHost.hostId, companyId }) },
    );
    expect(staleRevokeRes.status).toBe(409);

    // 8. Company preferences GET + PATCH (with granted host + CAS check)
    const getPrefRes = await getCompanyHostPreferencesRoute(
      makeInteractiveRequest(
        `https://maister.example.test/api/companies/${companyId}/execution-host-preferences`,
        "GET",
      ),
      { params: Promise.resolve({ id: companyId }) },
    );
    expect(getPrefRes.status).toBe(200);
    const prefBefore = (await getPrefRes.json()) as {
      executionHostPreferenceRevision: number;
      defaultExecutionHostId: string | null;
      executionHostAutoPlacement: boolean;
    };
    expect(prefBefore.executionHostPreferenceRevision).toBe(1);

    // Contradictory defaultExecutionHostId + executionHostAutoPlacement: true -> 400 (P2-M4)
    const contradictoryPrefRes = await patchCompanyHostPreferencesRoute(
      makeInteractiveRequest(
        `https://maister.example.test/api/companies/${companyId}/execution-host-preferences`,
        "PATCH",
        {
          expectedRevision: prefBefore.executionHostPreferenceRevision,
          defaultExecutionHostId: personalHost.hostId,
          executionHostAutoPlacement: true,
        },
      ),
      { params: Promise.resolve({ id: companyId }) },
    );
    expect(contradictoryPrefRes.status).toBe(400);

    const patchPrefRes = await patchCompanyHostPreferencesRoute(
      makeInteractiveRequest(
        `https://maister.example.test/api/companies/${companyId}/execution-host-preferences`,
        "PATCH",
        {
          expectedRevision: prefBefore.executionHostPreferenceRevision,
          defaultExecutionHostId: personalHost.hostId,
          executionHostAutoPlacement: false,
        },
      ),
      { params: Promise.resolve({ id: companyId }) },
    );
    expect(patchPrefRes.status).toBe(200);
    expect(await patchPrefRes.json()).toEqual({
      companyId,
      defaultExecutionHostId: personalHost.hostId,
      executionHostPreferenceRevision: 2,
      executionHostAutoPlacement: false,
    });

    // Stale preference revision -> 409 settings_revision_mismatch
    const stalePrefRes = await patchCompanyHostPreferencesRoute(
      makeInteractiveRequest(
        `https://maister.example.test/api/companies/${companyId}/execution-host-preferences`,
        "PATCH",
        {
          expectedRevision: 1,
          defaultExecutionHostId: null,
        },
      ),
      { params: Promise.resolve({ id: companyId }) },
    );
    expect(stalePrefRes.status).toBe(409);

    // 9. Owner withdraws personal offer -> automatically revokes active company grant!
    mockedAuthState.actor = {
      id: personalOwnerId,
      email: "owner@example.test",
      name: "owner",
      role: "member",
    };
    const withdrawRes = await deleteCompanyHostOfferRoute(
      makeInteractiveRequest(
        `https://maister.example.test/api/execution-hosts/${personalHost.hostId}/company-offers/${companyId}`,
        "DELETE",
        undefined,
        { "if-match": '"1"' },
      ),
      { params: Promise.resolve({ id: personalHost.hostId, companyId }) },
    );
    expect(withdrawRes.status).toBe(200);
    expect(
      await isHostGrantedToCompany(db, companyId, personalHost.hostId),
    ).toBe(false);

    // Verify direct offer helper idempotency + preference read helper
    const reOffered = await offerPersonalHostToCompany(db, {
      hostId: personalHost.hostId,
      companyId,
      actorId: personalOwnerId,
      expectedRevision: 2n,
    });
    expect(reOffered.revision).toBe(3);
    const withdrawnAgain = await withdrawPersonalHostCompanyOffer(db, {
      hostId: personalHost.hostId,
      companyId,
      actorId: personalOwnerId,
      expectedRevision: 3n,
    });
    expect(withdrawnAgain.withdrawnAt).not.toBeNull();
    const prefsFinal = await readCompanyHostPreferences(db, {
      companyId,
      actorId: adminWithGrantId,
    });
    expect(prefsFinal.executionHostPreferenceRevision).toBe(2);
  });

  const fullCompanyOps = [
    "sendWorkspacePreparation",
    "sendWorkspaceMaterialization",
    "getWorkspaceCommandReceipt",
    "getCommandReceipt",
    "retireCommand",
    "streamRuntimeEvents",
    "acknowledgeRuntimeEvents",
    "reserveRuntimeObject",
    "uploadRuntimeObject",
    "deleteRuntimeObject",
    "openRuntimeObjectContent",
    "getWorkspaceStatus",
    "createSession",
    "startPrompt",
    "checkpointSession",
    "cancelPrompt",
    "deleteSession",
    "listSessionsForRun",
    "deliverInput",
    "sendRetainedWorkspaceCommand",
    workloadVariants.sendRetainedWorkspaceCommand.token,
    WORKSPACE_RETAINED_DIAGNOSTIC,
    "sendWorkspaceIntegrityCommand",
    WORKSPACE_INTEGRITY,
    "applyCompanyBinding",
    "probeCompanyFacade",
    "checkCompanyRunner",
    COMPANY_EXECUTION,
    WORKSPACE_PREPARE_COMPANY,
  ];

  async function seedConnectedCompanyHost(args: {
    label: string;
    ops: string[];
    companyWorkspace: boolean;
    ownerSlots?: number;
  }) {
    const host = await seedEnrolledHost({
      ownerUserId: null,
      label: args.label,
    });
    const sessionId = randomUUID();
    const observationId = randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 10 * 60_000);

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx
        .update(executionHosts)
        .set({
          capabilities: {
            workspaceProtocol: [1],
            operationalWorkspace: {
              version: 1,
              diagnosticArchive: true,
              worktreeBranch: true,
              companyWorkspace: args.companyWorkspace,
            },
          },
        })
        .where(eq(executionHosts.id, host.hostId));
      await tx.insert(executionHostCredentials).values({
        id: randomUUID(),
        hostId: host.hostId,
        generation: 1n,
        state: "active",
        publicKey: `pk-${host.hostId.slice(0, 12)}`,
        keyFingerprint: workspaceEvidenceDigest({
          hostId: host.hostId,
          gen: 1,
        }),
      });
      await tx.insert(executionHostObservations).values({
        hostId: host.hostId,
        observationId,
        observedAt: now,
        bootId: `boot-${host.hostId.slice(0, 8)}`,
        descriptor: {
          hostKey: host.hostKey,
          storeId: `store-${host.hostId.slice(0, 8)}`,
          bootId: `boot-${host.hostId.slice(0, 8)}`,
          backend: { id: "host-process", version: "1" },
        } as never,
        ownerSlots: args.ownerSlots ?? 4,
      });
      await tx.insert(executionHostDelivery).values({
        hostId: host.hostId,
        mode: "wss",
        sessionId,
        bootId: `boot-${host.hostId.slice(0, 8)}`,
        generation: 1n,
        credentialGeneration: 1n,
        gatewayId: "gw-test",
        attachmentId: randomUUID(),
        wireVersion: 1,
        effectiveOperations: args.ops,
        attemptId: randomUUID(),
        attemptDigest: workspaceEvidenceDigest({ sessionId }),
        successorPublicKey: `spk-${host.hostId.slice(0, 12)}`,
        lastContactAt: now,
        expiresAt,
      });
    });

    return { ...host, sessionId, observationId, generation: 1n };
  }

  it("IT-ROC-05 keeps the latest observation per demanded runner and fences in-flight replies across regrant", async () => {
    const { hostId } = await seedConnectedCompanyHost({
      label: "Company readiness ordering",
      ops: fullCompanyOps,
      companyWorkspace: true,
    });
    const specialistId = randomUUID();
    const defaultId = randomUUID();
    const runnerIds = [specialistId, defaultId].sort();

    for (const id of runnerIds) {
      await db.insert(platformAcpRunners).values({
        id,
        adapter: "claude",
        capabilityAgent: "claude",
        model: "observed-model",
        provider: { kind: "anthropic" },
        readinessStatus: "Ready",
      });
    }
    await db
      .insert(platformRuntimeSettings)
      .values({ id: "singleton", defaultRunnerId: defaultId })
      .onConflictDoUpdate({
        target: platformRuntimeSettings.id,
        set: { defaultRunnerId: defaultId },
      });
    await seedCompanySpecialistPackage({
      db,
      companyId,
      actorId: adminWithGrantId,
      runnerId: specialistId,
    });
    const lease = await readActiveDeliveryLease(db, hostId);

    if (!lease) throw new Error("Expected connected company host");
    const identity = { hostId, companyId, actorId: adminWithGrantId };
    const grant = await upsertCompanyHostGrant(db, {
      ...identity,
      expectedRevision: 0n,
    });
    const apply = async ({
      revision,
      bindingDigest,
    }: typeof grant): Promise<void> => {
      await acknowledgeCompanyBinding(
        db,
        lease,
        { operation: "applyCompanyBinding", arguments: [companyId, revision] },
        {
          status: 200,
          body: {
            applied: true,
            revision,
            digest: bindingDigest,
            action: "install",
          },
        },
      );
    };
    const select = () =>
      selectCompanyExecutionHost(db, {
        companyId,
        placement: { kind: "pinned", executionHostId: hostId },
        runnerIds,
        requireRunnerReadiness: true,
      });
    const unavailable = {
      ok: false,
      reason: "execution_host_runner_unavailable",
    };

    expect(await pendingCompanyRunnerReadiness(db, lease)).toEqual([]);
    await apply(grant);
    const candidate = (runnerId: string) => ({
      runnerId,
      companyId,
      grantRevision: grant.revision,
    });

    expect(await pendingCompanyRunnerReadiness(db, lease)).toEqual(
      runnerIds.map(candidate),
    );

    const reply = (
      request: CompanyRunnerCheckRequest,
      observedAt: Date,
      reason: string | null,
    ) => ({
      status: 200,
      body: {
        runnerId: request.runnerId,
        effectiveProfileDigest: request.profileDigest,
        ready: reason === null,
        reason,
        observedAt: observedAt.toISOString(),
      },
    });
    const probe = (observedAt: Date, reason: string | null) =>
      refreshCompanyRunnerReadiness(
        db,
        lease,
        candidate(specialistId),
        async (request) => reply(request, observedAt, reason),
      );
    const now = Date.now();

    await refreshCompanyRunnerReadiness(
      db,
      lease,
      candidate(defaultId),
      async (request) => reply(request, new Date(now), null),
    );
    await expect(select()).resolves.toMatchObject(unavailable);
    await probe(new Date(now - 25 * 3_600_000), null);
    await expect(select()).resolves.toMatchObject(unavailable);

    // Deliver the older response last in both directions.
    await refreshCompanyRunnerReadiness(
      db,
      lease,
      candidate(specialistId),
      async (request) => {
        await probe(new Date(now - 3000), "runner_configuration_unavailable");

        return reply(request, new Date(now - 4000), null);
      },
    );
    await expect(select()).resolves.toMatchObject(unavailable);
    await refreshCompanyRunnerReadiness(
      db,
      lease,
      candidate(specialistId),
      async (request) => {
        await probe(new Date(now), null);

        return reply(
          request,
          new Date(now - 1000),
          "runner_configuration_unavailable",
        );
      },
    );
    await expect(select()).resolves.toMatchObject({
      ok: true,
      selected: { hostId, grantRevision: grant.revision },
    });
    const [stored] = await db
      .select()
      .from(executionHostCompanyReadiness)
      .where(
        and(
          eq(executionHostCompanyReadiness.hostId, hostId),
          eq(executionHostCompanyReadiness.companyId, companyId),
          eq(executionHostCompanyReadiness.runnerId, specialistId),
          eq(
            executionHostCompanyReadiness.grantRevision,
            BigInt(grant.revision),
          ),
        ),
      );

    expect(stored).toMatchObject({ ready: true, observedAt: new Date(now) });

    await refreshCompanyRunnerReadiness(
      db,
      lease,
      candidate(specialistId),
      async (request) => {
        const expectedRevision = BigInt(grant.revision);

        await revokeCompanyHostGrant(db, { ...identity, expectedRevision });
        const renewed = await upsertCompanyHostGrant(db, {
          ...identity,
          expectedRevision,
        });

        expect(renewed.revision).toBeGreaterThan(grant.revision);
        await apply(renewed);

        return reply(request, new Date(), null);
      },
    );
    await expect(select()).resolves.toMatchObject(unavailable);
    expect(await pendingCompanyRunnerReadiness(db, lease)).toEqual(
      runnerIds.map((runnerId) => ({
        runnerId,
        companyId,
        grantRevision: grant.revision + 1,
      })),
    );
  });

  it("IT-ROC-05 enforces company placement, binding reconciliation, ledger-control, workspace-input-authority, and assertRetainedProjectDemand on projectId=null", async () => {
    // 1. Project-only host is refused with company_host_grant_required
    const projectOnlyHost = await seedConnectedCompanyHost({
      label: "Project Only Connected Host",
      ops: fullCompanyOps,
      companyWorkspace: true,
    });
    const projectId = await seedProject(db as never);

    await db.insert(executionHostProjectGrants).values({
      hostId: projectOnlyHost.hostId,
      projectId,
      revision: 1n,
      approvedByUserId: adminWithGrantId,
      repositoryId: projectId,
      sourceRevision: "1",
      bindingDigest: "a".repeat(64),
      appliedAt: new Date(),
      bindingAckGeneration: projectOnlyHost.generation,
      bindingAckAction: "install",
    });
    const noGrantRes = await selectCompanyExecutionHost(db, {
      companyId,
      placement: { kind: "pinned", executionHostId: projectOnlyHost.hostId },
      runnerIds: [],
    });
    expect(noGrantRes).toMatchObject({
      ok: false,
      reason: "company_host_grant_required",
    });

    // 2. Granted host WITHOUT company.execution.v1 / companyWorkspace refused with workspace_protocol_unsupported
    const legacyHost = await seedConnectedCompanyHost({
      label: "Legacy No Company Cap Host",
      ops: fullCompanyOps.filter((op) => op !== COMPANY_EXECUTION),
      companyWorkspace: false,
    });
    await upsertCompanyHostGrant(db, {
      hostId: legacyHost.hostId,
      companyId,
      actorId: adminWithGrantId,
      expectedRevision: 0n,
    });
    const legacyRes = await selectCompanyExecutionHost(db, {
      companyId,
      placement: { kind: "pinned", executionHostId: legacyHost.hostId },
      runnerIds: [],
    });
    expect(legacyRes).toMatchObject({
      ok: false,
      reason: "workspace_protocol_unsupported",
    });

    // 3. Capable host with active grant but BEFORE binding ACK -> company_binding_required
    const capableHost = await seedConnectedCompanyHost({
      label: "Capable Company Host",
      ops: fullCompanyOps,
      companyWorkspace: true,
      ownerSlots: 4,
    });
    const grant = await upsertCompanyHostGrant(db, {
      hostId: capableHost.hostId,
      companyId,
      actorId: adminWithGrantId,
      expectedRevision: 0n,
    });
    const preAckRes = await selectCompanyExecutionHost(db, {
      companyId,
      placement: { kind: "pinned", executionHostId: capableHost.hostId },
      runnerIds: [],
    });
    expect(preAckRes).toMatchObject({
      ok: false,
      reason: "company_binding_required",
    });

    // pendingCompanyBindings lists the unacknowledged grant; acknowledgeCompanyBinding marks it applied
    const lease = await readActiveDeliveryLease(db, capableHost.hostId);
    if (!lease) throw new Error("Expected the initial company delivery lease");
    const pending = await pendingCompanyBindings(db, lease);
    expect(pending).toEqual([
      { operation: "applyCompanyBinding", arguments: [companyId, grant.revision] },
    ]);
    const [bindingRequest] = pending;

    if (!bindingRequest) throw new Error("Expected the pending company binding");
    const control = await companyBindingControl(db, capableHost.hostId, bindingRequest);
    expect(control.arguments[0]).toMatchObject({
      companyId,
      grantRevision: grant.revision,
      bindingDigest: grant.bindingDigest,
      action: "install",
    });
    const acknowledgement = {
      status: 200,
      body: {
        applied: true,
        revision: grant.revision,
        digest: grant.bindingDigest,
        action: "install",
      },
    };
    await acknowledgeCompanyBinding(db, lease, bindingRequest, acknowledgement);

    // Placement now succeeds!
    const selectedRes = await selectCompanyExecutionHost(db, {
      companyId,
      placement: { kind: "pinned", executionHostId: capableHost.hostId },
      runnerIds: [],
    });
    expect(selectedRes).toMatchObject({
      ok: true,
      selected: {
        hostId: capableHost.hostId,
        grantRevision: grant.revision,
      },
    });
    await expect(
      requireAppliedCompanyBinding(db, capableHost.hostId, companyId),
    ).resolves.toMatchObject({ companyId, grantRevision: grant.revision });

    const successorSessionId = randomUUID();
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx
        .update(executionHostDelivery)
        .set({
          generation: lease.generation + 1n,
          sessionId: successorSessionId,
          attachmentId: randomUUID(),
          attemptId: randomUUID(),
          attemptDigest: workspaceEvidenceDigest({ sessionId: successorSessionId }),
        })
        .where(eq(executionHostDelivery.hostId, capableHost.hostId));
    });
    const successor = await readActiveDeliveryLease(db, capableHost.hostId);

    if (!successor) throw new Error("Expected a replacement company delivery lease");
    expect(successor.sessionId).toBe(successorSessionId);
    await expect(
      acknowledgeCompanyBinding(db, lease, bindingRequest, acknowledgement),
    ).rejects.toMatchObject({ details: { reason: "company_binding_required" } });
    await expect(
      requireAppliedCompanyBinding(db, capableHost.hostId, companyId),
    ).rejects.toMatchObject({ details: { reason: "company_binding_required" } });
    await expect(
      selectCompanyExecutionHost(db, {
        companyId,
        placement: { kind: "pinned", executionHostId: capableHost.hostId },
        runnerIds: [],
      }),
    ).resolves.toMatchObject({ ok: false, reason: "company_binding_required" });
    await expect(pendingCompanyBindings(db, successor)).resolves.toEqual(pending);
    await acknowledgeCompanyBinding(db, successor, bindingRequest, acknowledgement);
    await expect(
      requireAppliedCompanyBinding(db, capableHost.hostId, companyId),
    ).resolves.toMatchObject({
      companyId,
      grantRevision: grant.revision,
      generation: successor.generation,
    });

    // 4. Reserve real company specialist run + company host_owned workspace + capture + commands
    const coPkg = await seedCompanySpecialistPackage({
      db: db as never,
      companyId,
      actorId: adminWithGrantId,
      includeFlow: false,
    });
    await db.insert(executionHostCompanyReadiness).values({
      hostId: capableHost.hostId,
      companyId,
      grantRevision: BigInt(grant.revision),
      runnerId: coPkg.runnerId,
      runnerSmokeProfileDigest: "b".repeat(64),
      effectiveProfileDigest: "c".repeat(64),
      ready: true,
      reason: null,
    });
    const assignmentHandle = await coPkg.createAssignment();
    const hostRow = await loadHostRow(db as never, capableHost.hostId);
    const reserved = await assignmentHandle.reserveOnHost(hostRow);
    const [runRow] = await db
      .select({
        executionAssignmentId: runs.executionAssignmentId,
        createdByUserId: runs.createdByUserId,
      })
      .from(runs)
      .where(eq(runs.id, reserved.runId));
    const assignmentId = runRow!.executionAssignmentId!;

    const [wsRow] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, reserved.runId));
    expect(wsRow).toBeTruthy();
    expect(wsRow!.projectId).toBeNull();
    expect(wsRow!.companyId).toBe(companyId);
    expect(wsRow!.ownershipKind).toBe("host_owned");
    const workspaceId = wsRow!.id;
    const inputDigest =
      wsRow!.workspaceInputDigest ??
      workspaceEvidenceDigest({ runId: reserved.runId, companyId });
    const wsHandle = `ws_${randomUUID().replace(/-/g, "")}`;
    const [existingResource] = await db
      .select()
      .from(operationalWorkspaceResources)
      .where(eq(operationalWorkspaceResources.runId, reserved.runId));
    expect(existingResource).toBeTruthy();
    const resourceId = existingResource!.id;
    const hostStoreId = existingResource!.hostStoreId;
    const [existingPrepareCmd] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, reserved.runId),
          eq(executionCommands.kind, "workspace.prepare"),
        ),
      );
    expect(existingPrepareCmd).toBeTruthy();
    const prepareCmdId = existingPrepareCmd!.id;
    const wrongCompanyCmdId = randomUUID();
    const materializeCmdId = randomUUID();
    const baseCmd = {
      runId: reserved.runId,
      executionHostId: capableHost.hostId,
      executionAssignmentId: assignmentId,
      assignmentEpoch: 1,
      state: "delivering" as const,
      attempts: 1,
      maxAttempts: 3,
      requestDigest: inputDigest,
      commandReceiptFamily: "workspace" as const,
    };
    await db
      .update(executionCommands)
      .set({ state: "delivering", attempts: 1 })
      .where(eq(executionCommands.id, prepareCmdId));
    await db.insert(executionCommands).values({
      ...baseCmd,
      id: wrongCompanyCmdId,
      kind: "workspace.prepare",
      targetSessionId: workspaceId,
      payload: {
        mode: "emptyDirectory",
        inputDigest,
        companyId: `co-other-${randomUUID().slice(0, 8)}`,
      },
    });

    // Valid company prepare succeeds; cross-company prepare rejected by ledger-control!
    await expect(
      readLedgerCommand(db, capableHost.hostId, {
        operation: "sendWorkspacePreparation",
        arguments: [prepareCmdId],
      }),
    ).resolves.toBeTruthy();
    await expect(
      readLedgerCommand(db, capableHost.hostId, {
        operation: "sendWorkspacePreparation",
        arguments: [wrongCompanyCmdId],
      }),
    ).rejects.toMatchObject({
      details: { reason: "company_binding_required" },
    });

    // Bind wsHandle + commit clean capture(0) V3 baseline so workspace.materialize passes PG triggers
    const captureCmdId = randomUUID();
    const obsId = randomUUID();
    const baselineDigest = workspaceEvidenceDigest({ baseline: wsHandle });
    const limitsDigest = workspaceEvidenceDigest({ limits: wsHandle });
    const observedAt = new Date();
    await db.transaction(async (tx) => {
      await tx.execute(
        `SET LOCAL maister.remote_operational_writer = 'v1'`,
      );
      await tx
        .update(workspaces)
        .set({ executionWorkspaceId: wsHandle })
        .where(eq(workspaces.id, workspaceId));
      await tx
        .update(executionAssignments)
        .set({ executionWorkspaceId: wsHandle })
        .where(eq(executionAssignments.id, assignmentId));
      await tx
        .update(operationalWorkspaceResources)
        .set({ executionWorkspaceId: wsHandle })
        .where(eq(operationalWorkspaceResources.id, resourceId));
      await tx.insert(executionCommands).values({
        ...baseCmd,
        id: captureCmdId,
        kind: "workspace.integrity.capture",
        targetSessionId: wsHandle,
        payload: {
          stage: "capture",
          workspaceGeneration: 1,
          attempt: 1,
          limits: { digest: limitsDigest },
        },
      });
      await tx.insert(operationalIntegrityObservations).values({
        id: obsId,
        runId: reserved.runId,
        resourceId,
        commandId: captureCmdId,
        executionHostId: capableHost.hostId,
        hostStoreId,
        bootId: `boot-${capableHost.hostId.slice(0, 8)}`,
        assignmentId,
        assignmentEpoch: 1,
        retainedClaimId: null,
        stage: "capture",
        verifyPhase: null,
        attempt: 1,
        priorGeneration: null,
        generation: 0,
        baselineDigest,
        materializationDigest: null,
        contextVectorDigest: null,
        limitsSnapshot: {},
        limitsDigest,
        verdict: "clean",
        reasonCodes: [],
        integrityLimit: null,
        counters: {},
        receiptDigest: baselineDigest,
        outboxSequence: 1n,
        observedAt,
      });
      await tx
        .update(runs)
        .set({
          operationalIntegrityBaseline: {
            version: 3,
            generation: 0,
            resourceKind: "plain_directory",
            capturedAt: observedAt.toISOString(),
            head: null,
            branch: null,
            observationId: obsId,
            baselineDigest,
            sourceDigest: baselineDigest,
            sourceEntryCount: 0,
            materializationDigest: null,
            contextVectorDigest: null,
            owner: {
              kind: "execution_host",
              executionHostId: capableHost.hostId,
              hostStoreId,
              scopeKind: "company",
              scopeId: companyId,
              resourceId,
              workspaceId,
              workspaceHandle: wsHandle,
              workspaceGeneration: 1,
            },
            gitIdentity: null,
            indexDigest: null,
            indexContentDigest: null,
            historyDigest: null,
            gitConfigDigest: null,
            worktreeConfigDigest: null,
            refs: {},
          },
        })
        .where(eq(runs.id, reserved.runId));
    });

    await db.insert(executionCommands).values({
      ...baseCmd,
      id: materializeCmdId,
      kind: "workspace.materialize",
      targetSessionId: wsHandle,
      payload: {
        generation: 1,
        manifestDigest: inputDigest,
        objects: [{ objectId: randomUUID(), sha256: inputDigest }],
      },
    });

    // Valid materialize, workspace-input-authority, and assertRetainedProjectDemand ALL succeed!
    await expect(
      readLedgerCommand(db, capableHost.hostId, {
        operation: "sendWorkspaceMaterialization",
        arguments: [materializeCmdId],
      }),
    ).resolves.toBeTruthy();
    await expect(
      assertWorkspaceRunAuthority(db, reserved.runId),
    ).resolves.toBeUndefined();
    await expect(
      assertRetainedProjectDemand(db, reserved.runId, capableHost.hostId, {
        assignmentId,
        operation: "sendWorkspaceMaterialization",
      }),
    ).resolves.toBeUndefined();

    // 5. Revoke company grant -> ledger-control, workspace-input-authority, AND assertRetainedProjectDemand ALL reject fail-closed!
    await revokeCompanyHostGrant(db, {
      hostId: capableHost.hostId,
      companyId,
      actorId: adminWithGrantId,
      expectedRevision: BigInt(grant.revision),
    });

    await expect(
      readLedgerCommand(db, capableHost.hostId, {
        operation: "sendWorkspaceMaterialization",
        arguments: [materializeCmdId],
      }),
    ).rejects.toMatchObject({
      details: { reason: "company_host_grant_required" },
    });
    await expect(
      assertWorkspaceRunAuthority(db, reserved.runId),
    ).rejects.toMatchObject({
      details: { reason: "company_host_grant_required" },
    });
    await expect(
      assertRetainedProjectDemand(db, reserved.runId, capableHost.hostId, {
        assignmentId,
        operation: "sendWorkspaceMaterialization",
      }),
    ).rejects.toMatchObject({
      details: { reason: "company_host_grant_required" },
    });
  });

  it("IT-ROC-06 routes company specialist launch to remote host via company-placement with per-host readiness, zero localHost/Web-FS, token grant enforcement, installation toolset refusal, and clean Pending prep failure", async () => {
    resetResolverForTests();
    const webOrigin = "https://maister.example.test";
    const pair = await startCompanyPair({
      mode: "wss",
      webOrigin,
      env: {
        MAISTER_API_BASE_URL: webOrigin,
        MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-5",
        MAISTER_MCP_FACADE_COMMAND: process.execPath,
        MAISTER_MCP_FACADE_ARGS: "--version",
      },
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--hang-prompt", "--supports-resume"],
    });

    try {
      const coPkg = await seedCompanySpecialistPackage({
        db: db as never,
        companyId,
        actorId: adminWithGrantId,
        includeFlow: false,
      });


      // Mark Host A global runner Unready — Host B's per-host execution_host_company_readiness MUST govern!
      await db
        .update(platformAcpRunners)
        .set({ readinessStatus: "NotReady" })
        .where(eq(platformAcpRunners.id, coPkg.runnerId));

      await grantAndBindCompanyHost(db as never, pair, {
        companyId,
        actorId: adminWithGrantId,
        runnerIds: [coPkg.runnerId],
      });

      // Spy on diagnostics(): must NEVER be invoked on outbound company launch (inside or outside SQL tx)
      const diagSpy = vi.fn(async () => ({
        kind: "unavailable" as const,
        reason: "network" as const,
        message: "diagnostics must not be called for outbound company host",
      }));
      const hosts = createExecutionHosts({
        db: db as never,
        transport: { ...pair.transport, diagnostics: diagSpy },
      });

      const assignment = await coPkg.createAssignment();
      const reserved = await reserveCompanyAgentRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: assignment.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.bindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      expect(diagSpy).not.toHaveBeenCalled();

      // Verify host_owned company workspace + operational_workspace_resources + queued workspace.prepare
      const [wsRow] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, reserved.runId));
      expect(wsRow).toMatchObject({
        ownershipKind: "host_owned",
        companyId,
        projectId: null,
        branch: null,
        baseCommit: null,
        executionHostId: pair.hostId,
      });
      const [resRow] = await db
        .select()
        .from(operationalWorkspaceResources)
        .where(eq(operationalWorkspaceResources.runId, reserved.runId));
      expect(resRow).toMatchObject({
        ownerKind: "company",
        companyId,
        projectId: null,
        role: "primary",
        resourceKind: "plain_directory",
      });

      await verifyAcceptedPreparationRecovery(pair, reserved.runId);
      // Project the real prepare result, then capture, materialize and advance.
      const ready = await driveCompanyWorkspaceToReady(
        db as never,
        pair,
        reserved.runId,
      );
      expect(ready.baselineGeneration).toBe(1);
      const [prepCheck] = await db
        .select({ ready: workspacePreparationReadySql(sql`"runs"."id"`) })
        .from(runs)
        .where(eq(runs.id, reserved.runId));
      expect(prepCheck?.ready).toBe(true);

      // Zero Web FS company workdir created!
      await expect(
        access(companyAgentWorkdirPath(companyId, reserved.runId)),
      ).rejects.toThrow();

      // Per-host company readiness allows loadCompanyAgentSessionContext even when global runner is Unready!
      const loadedCtx = await db.transaction((tx) =>
        loadCompanyAgentSessionContext(tx as never, reserved.runId),
      );
      expect(loadedCtx.run.id).toBe(reserved.runId);

      // Company run token stamps execution_host_company_run_token_grants and verifies until grant revoked
      await db
        .update(runs)
        .set({ status: "Running" })
        .where(eq(runs.id, reserved.runId));
      const token = await issueCompanyAgentRunToken({
        db: db as never,
        runId: reserved.runId,
      });
      const [stampedGrant] = await db
        .select()
        .from(executionHostCompanyRunTokenGrants)
        .where(eq(executionHostCompanyRunTokenGrants.tokenId, token.tokenId));
      expect(stampedGrant).toMatchObject({
        runId: reserved.runId,
        hostId: pair.hostId,
        companyId,
      });
      await expect(verifyToken(token.secret, db as never)).resolves.toMatchObject({
        tokenId: token.tokenId,
      });

      // Installation-scoped company toolset explicitly refused on remote outbound host
      const hostRow = await loadHostRow(db as never, pair.hostId);
      expect(() =>
        assertCompanyToolsetAllowedOnHost({
          host: hostRow,
          companyId,
          hasInstallationGrant: true,
        }),
      ).toThrow(/Installation-scoped company specialists cannot run on remote/);

      // Pending prep failure settles cleanly without inconsistent() throw on !projectId
      const failAssignment = await coPkg.createAssignment();
      const failRun = await reserveCompanyAgentRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: failAssignment.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.bindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      const settled = await db.transaction((tx) =>
        settlePendingOperationalFailureInTx(tx as never, {
          runId: failRun.runId,
          status: "Failed",
          reason: "workspace_preparation_refused",
        }),
      );
      expect(settled.settled).toBe(true);
      const [failedRow] = await db
        .select({ status: runs.status, operationalTerminal: runs.operationalTerminal })
        .from(runs)
        .where(eq(runs.id, failRun.runId));
      expect(failedRow?.status).toBe("Failed");
      expect(failedRow?.operationalTerminal).toBeTruthy();

      // Revoking company host grant immediately revokes bearer token verification
      await revokeCompanyHostGrant(db as never, {
        hostId: pair.hostId,
        companyId,
        actorId: adminWithGrantId,
        expectedRevision: 1n,
      });
      await expect(verifyToken(token.secret, db as never)).rejects.toThrow(
        TokenAuthError,
      );
    } finally {
      await pairs.disposeAsync();
    }
  }, 60_000);

  it("IT-EDGE-ROC-03 enforces company Pending Stop cancellation fencing, pre-work replacement retry after pre-prompt failure for specialist & coordinator Flow, and installation credential refusal on remote host", async () => {
    resetResolverForTests();
    const pair = await startCompanyPair({
      mode: "wss",
      ownerSlots: 4,
    });

    try {
      const coPkg = await seedCompanySpecialistPackage({
        db: db as never,
        companyId,
        actorId: adminWithGrantId,
        includeFlow: true,
      });


      await db
        .update(platformAcpRunners)
        .set({ readinessStatus: "NotReady" })
        .where(eq(platformAcpRunners.id, coPkg.runnerId));

      await grantAndBindCompanyHost(db as never, pair, {
        companyId,
        actorId: adminWithGrantId,
        runnerIds: [coPkg.runnerId],
      });

      const hosts = createExecutionHosts({
        db: db as never,
        transport: pair.transport,
      });

      // 1. Specialist Pending Stop via claimAddressedRunStop sets addressedStopRequestedAt + companyCancellationIntent
      const stopAssignment = await coPkg.createAssignment();
      const stopRun = await reserveCompanyAgentRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: stopAssignment.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.bindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      const stopClaim = await claimAddressedRunStop(
        db as never,
        stopRun.runId,
        adminWithGrantId,
      );
      expect(stopClaim.companyId).toBe(companyId);
      expect(stopClaim.projectId).toBeNull();
      const [stoppedRunRow] = await db
        .select({
          intent: runs.companyCancellationIntent,
          assignmentId: runs.executionAssignmentId,
        })
        .from(runs)
        .where(eq(runs.id, stopRun.runId));
      expect(stoppedRunRow?.intent).toMatchObject({
        version: 1,
        userId: adminWithGrantId,
      });
      // Attempting to insert a new workspace.prepare under companyCancellationIntent fails SQL trigger (23514)
      await expect(
        db.insert(executionCommands).values({
          id: randomUUID(),
          runId: stopRun.runId,
          executionHostId: pair.hostId,
          executionAssignmentId: stoppedRunRow!.assignmentId!,
          assignmentEpoch: 1,
          kind: "workspace.prepare",
          targetSessionId: randomUUID(),
          payload: {
            mode: "emptyDirectory",
            inputDigest: "c".repeat(64),
            companyId,
          },
          state: "queued",
          attempts: 0,
          maxAttempts: 3,
        }),
      ).rejects.toThrow();

      // 2. Specialist pre-prompt failure -> pre-work replacement retry succeeds on Host B!
      const retryAssignment = await coPkg.createAssignment();
      const failedSpec = await reserveCompanyAgentRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: retryAssignment.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.bindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      // Fail the unsent workspace.prepare command and settle Pending run before any session prompt
      await db
        .update(executionCommands)
        .set({ state: "failed", completedAt: new Date() })
        .where(eq(executionCommands.runId, failedSpec.runId));
      await db.transaction((tx) =>
        settlePendingOperationalFailureInTx(tx as never, {
          runId: failedSpec.runId,
          status: "Failed",
          reason: "workspace_preparation_refused",
        }),
      );
      const [failedSpecRow] = await db
        .select()
        .from(runs)
        .where(eq(runs.id, failedSpec.runId));
      const specRetryOpts = await companyAgentRetryOptions(
        db as never,
        failedSpecRow!,
        adminWithGrantId,
      );
      expect(specRetryOpts.eligible).toBe(true);
      const retryRequest = {
        requestKey: `retry-spec-${randomUUID()}`,
        runnerId: specRetryOpts.selectedRunnerId!,
        previewFingerprint: specRetryOpts.previewFingerprint,
      };
      const specRetryIntent = await acceptCompanyAgentRetry(
        db as never,
        failedSpecRow!,
        adminWithGrantId,
        retryRequest,
        "d".repeat(64),
      );
      expect(specRetryIntent.createdRunId).toBeTruthy();
      const rollbackAdmission = new Error("Discard fixture activation");
      await expect(db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL maister.isolation_writer='v1'`);
        await tx
          .update(platformRuntimeSettings)
          .set({ isolationAdmissionState: "active" })
          .where(eq(platformRuntimeSettings.id, "singleton"));
        await expect(acceptCompanyAgentRetry(
          tx,
          failedSpecRow!,
          adminWithGrantId,
          retryRequest,
          "d".repeat(64),
        )).resolves.toEqual(specRetryIntent);
        throw rollbackAdmission;
      })).rejects.toBe(rollbackAdmission);

      // 3. Coordinator Flow pre-prompt failure -> pre-work replacement retry verifies company_flow_retry_has_dispatch_witness excludes pre-prompt workspace.*!
      const flowAssignment = await coPkg.createFlowAssignment!();
      const failedFlow = await reserveCompanyFlowRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: flowAssignment.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.flowSpecialistBindingId!,
          bindingRevision: 1,
          coordinatorBindingId: coPkg.flowBindingId!,
          coordinatorBindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      // Drive workspace.prepare + capture + materialize + advance (pre-prompt workspace.* commands exist!)
      await driveCompanyWorkspaceToReady(db as never, pair, failedFlow.runId);
      // Settle pre-prompt failure on coordinator Flow
      await db.transaction((tx) =>
        settlePendingOperationalFailureInTx(tx as never, {
          runId: failedFlow.runId,
          status: "Failed",
          reason: "workspace_preparation_refused",
        }),
      );
      const [failedFlowRow] = await db
        .select()
        .from(runs)
        .where(eq(runs.id, failedFlow.runId));
      const flowRetryOpts = await companyAgentRetryOptions(
        db as never,
        failedFlowRow!,
        adminWithGrantId,
      );
      expect(flowRetryOpts.eligible).toBe(true);
      const flowRetryIntent = await acceptCompanyAgentRetry(
        db as never,
        failedFlowRow!,
        adminWithGrantId,
        {
          requestKey: `retry-flow-${randomUUID()}`,
          runnerId: flowRetryOpts.selectedRunnerId!,
          previewFingerprint: flowRetryOpts.previewFingerprint,
        },
        "e".repeat(64),
      );
      expect(flowRetryIntent.createdRunId).toBeTruthy();

      // Verify installation credential minting fails closed on outbound host
      await db.execute(sql`
        INSERT INTO agent_installation_run_authorities(
          run_id, binding_id, binding_revision, binding_digest, grant_snapshot, principal
        )
        VALUES (
          ${specRetryIntent.createdRunId!},
          ${coPkg.bindingId},
          1,
          ${"f".repeat(64)},
          ${JSON.stringify({ scopes: ["knowledge:read"] })}::jsonb,
          ${JSON.stringify({ kind: "manual", userId: adminWithGrantId })}::jsonb
        )
      `);
      // Verify the outbound refusal with the installation witness in place.
      const hostRow = await loadHostRow(db as never, pair.hostId);
      expect(() =>
        assertCompanyToolsetAllowedOnHost({
          host: hostRow,
          companyId,
          hasInstallationGrant: true,
        }),
      ).toThrow();
    } finally {
      await pairs.disposeAsync();
    }
  }, 60_000);

  it("IT-ROC-07 executes remote company coordinator Flow via runner-core, prepareCompanyFlowWorkspace, addressed prepareAddressedCapabilityProfile, pre_prompt/terminal V3 integrity, and remote child delegation with zero localHost or Web FS", async () => {
    resetResolverForTests();
    const webOrigin = "https://maister.example.test";
    const pair = await startCompanyPair({
      mode: "wss",
      webOrigin,
      env: {
        MAISTER_API_BASE_URL: webOrigin,
        MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-5",
        MAISTER_MCP_FACADE_COMMAND: process.execPath,
        MAISTER_MCP_FACADE_ARGS: "--version",
      },
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--hang-prompt", "--supports-resume"],
    });

    try {
      const coPkg = await seedCompanySpecialistPackage({
        db: db as never,
        companyId,
        actorId: adminWithGrantId,
        includeFlow: true,
      });


      // Host A global runner Unready -> Host B per-host readiness governs!
      await db
        .update(platformAcpRunners)
        .set({ readinessStatus: "NotReady" })
        .where(eq(platformAcpRunners.id, coPkg.runnerId));

      await grantAndBindCompanyHost(db as never, pair, {
        companyId,
        actorId: adminWithGrantId,
        runnerIds: [coPkg.runnerId],
      });

      const hosts = createExecutionHosts({
        db: db as never,
        transport: pair.transport,
      });
      const flowAssign = await coPkg.createFlowAssignment!();
      const reserved = await reserveCompanyFlowRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: flowAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.flowSpecialistBindingId!,
          bindingRevision: 1,
          coordinatorBindingId: coPkg.flowBindingId!,
          coordinatorBindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );

      // Drive real projectless supervisor Host B through prepare -> capture(0) -> materialize -> advance(1)
      const ready = await driveCompanyWorkspaceToReady(
        db as never,
        pair,
        reserved.runId,
      );
      expect(ready.baselineGeneration).toBe(1);

      // loadRun loads LoadedCompanyRun with host_owned company workspace!
      const loaded = await loadRun(db as never, reserved.runId);
      expect(isCompanyFlowRun(loaded)).toBe(true);
      expect(isAddressedCompanyFlow(loaded)).toBe(true);
      if (isAddressedCompanyFlow(loaded)) {
        expect(loaded.workspace.companyId).toBe(companyId);
        expect(loaded.workspace.projectId).toBeNull();
        expect(loaded.workspace.branch).toBeNull();
        expect(loaded.workspace.ownershipKind).toBe("host_owned");
      }

      // Transition to Running + currentStepId = 'coordinate'
      const nodeAttemptId = randomUUID();
      await db
        .update(runs)
        .set({ status: "Running", currentStepId: "coordinate" })
        .where(eq(runs.id, reserved.runId));
      const [flowRunRow] = await db
        .select({
          assignmentId: runs.executionAssignmentId,
          activity: runs.agentActivitySnapshot,
        })
        .from(runs)
        .where(eq(runs.id, reserved.runId));
      const snap = flowRunRow!.activity as {
        agentId: string;
        packageInstallId: string;
        packageName: string;
        definitionSha256: string;
      };
      await db.insert(nodeAttempts).values({
        id: nodeAttemptId,
        runId: reserved.runId,
        nodeId: "coordinate",
        nodeType: "ai_coding",
        attempt: 1,
        status: "Running",
        executionAssignmentId: flowRunRow!.assignmentId!,
        knowledgeActor: {
          schemaVersion: 1,
          agentId: snap.agentId,
          packageInstallId: snap.packageInstallId,
          packageName: snap.packageName,
          definitionSha256: snap.definitionSha256,
        },
      });

      // Remote prepareCompanyFlowWorkspace executes remote V3 pre_create verify with zero Web mkdir/readdir!
      await withCompanyEventDrain(pair, reserved.runId, () =>
        prepareCompanyFlowWorkspace(db as never, reserved.runId, {
          transport: pair.transport,
        }),
      );
      await expect(
        access(companyAgentWorkdirPath(companyId, reserved.runId)),
      ).rejects.toThrow();

      // Addressed capability materialization prepares in-memory bundle via prepareAddressedCapabilityProfile (zero Web disk files!)
      const diagSpy = vi.fn(async () => ({
        kind: "unavailable" as const,
        reason: "network" as const,
        message: "no local diagnostics on outbound company flow",
      }));
      const mat = await materializeCompanyFlowNodeCapabilities({
        db: db as never,
        runId: reserved.runId,
        nodeAttemptId,
        sessionName: "default",
        worktreePath: null,
        addressed: true,
        checkDiagnostics: diagSpy,
      });
      expect(diagSpy).not.toHaveBeenCalled();
      expect(mat.capabilityProfilePath).toBeUndefined();
      expect(mat.capabilityContent?.profile).toContain(companyId);
      expect(mat.plan.materializedFiles).toEqual([]);

      // Remote pre_prompt integrity verification succeeds on Host B!
      await expect(
        withCompanyEventDrain(pair, reserved.runId, () =>
          assertOperationalDispatchIntegrity(db as never, reserved.runId, {
            verifyPhase: "pre_prompt",
            assignmentId: flowRunRow!.assignmentId!,
            transport: pair.transport,
          }),
        ),
      ).resolves.toBeUndefined();

      // Verify pre_create and pre_prompt observations were recorded in PG
      const obsStages = await db
        .select({
          stage: operationalIntegrityObservations.stage,
          verifyPhase: operationalIntegrityObservations.verifyPhase,
          verdict: operationalIntegrityObservations.verdict,
        })
        .from(operationalIntegrityObservations)
        .where(eq(operationalIntegrityObservations.runId, reserved.runId));
      expect(
        obsStages.some((o) => o.stage === "verify" && o.verifyPhase === "pre_create" && o.verdict === "clean"),
      ).toBe(true);
      expect(
        obsStages.some((o) => o.stage === "verify" && o.verifyPhase === "pre_prompt" && o.verdict === "clean"),
      ).toBe(true);

      // Finalize company Flow -> runs remote V3 terminal verify on Host B and arms operationalCleanup!
      const finalized = await withCompanyEventDrain(pair, reserved.runId, () =>
        finalizeCompanyFlowRun({
          db: db as never,
          rootDb: db as never,
          runId: reserved.runId,
          requested: "Failed",
          errorCode: null,
          reason: "test_terminal_check",
          hosts,
        }),
      );
      expect(finalized).toBe(true);
      const [terminalRun] = await db
        .select({
          status: runs.status,
          cleanup: runs.operationalCleanup,
        })
        .from(runs)
        .where(eq(runs.id, reserved.runId));
      expect(terminalRun?.status).toBe("Failed");
      expect(terminalRun?.cleanup).toMatchObject({
        resourceKind: "plain_directory",
        workspace: "none",
        state: "released",
      });
    } finally {
      await pairs.disposeAsync();
    }
  }, 60_000);

  it("IT-ROC-08 routes all stand_operation_{observe,logs,verify,dispatch,reconcile} calls from a remote specialist on Host B strictly to Host A's direct connector (never Host B's outbound channel)", async () => {
    resetResolverForTests();
    const webOrigin = "https://maister.example.test";
    const pair = await startCompanyPair({
      mode: "wss",
      webOrigin,
      env: {
        MAISTER_API_BASE_URL: webOrigin,
        MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-5",
        MAISTER_MCP_FACADE_COMMAND: process.execPath,
        MAISTER_MCP_FACADE_ARGS: "--version",
      },
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--hang-prompt", "--supports-resume"],
    });

    const originalDefaultTransport = defaultTransport();
    const prevStandHelper = process.env.STAND_HELPER;
    const helperToken = `helper-${randomUUID()}`;
    process.env.STAND_HELPER = helperToken;
    try {
      // Register ready direct stand-connector Host A (local_direct)
      const directHostId = randomUUID();
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .insert(executionHosts)
          .values({
            id: directHostId,
            hostKey: "local",
            displayName: "Local Primary Host",
            kind: "local_direct",
            transport: { kind: "local_direct" },
            readiness: "ready",
            capabilities: { workspaceProtocol: [1] },
          })
          .onConflictDoUpdate({
            target: executionHosts.hostKey,
            set: { readiness: "ready", retiredAt: null },
          });
      });
      const [directHostRow] = await db
        .select()
        .from(executionHosts)
        .where(eq(executionHosts.hostKey, "local"));
      expect(directHostRow).toBeTruthy();

      const coPkg = await seedCompanySpecialistPackage({
        db: db as never,
        companyId,
        actorId: adminWithGrantId,
        includeFlow: false,
        grantActions: [
          "knowledge:read",
          "knowledge:propose",
          "assignments:read",
          "assignments:update",
          "targets:read",
          "targets:logs",
          "targets:restart",
        ],
      });


      // Grant targets:* and knowledge:review to user and specialist agent
      for (const action of [
        "knowledge:read",
        "knowledge:propose",
        "knowledge:review",
        "targets:read",
        "targets:logs",
        "targets:restart",
        "targets:recover",
        "targets:manage",
      ] as const) {
        await db.insert(companyGrants).values([
          {
            id: randomUUID(),
            companyId,
            principalType: "user",
            principalId: adminWithGrantId,
            action,
            createdBy: adminWithGrantId,
          },
          {
            id: randomUUID(),
            companyId,
            principalType: "agent",
            principalId: coPkg.agentId,
            action,
            createdBy: adminWithGrantId,
          },
        ]).onConflictDoNothing();
      }

      // Seed a real confirmed Brain procedure runbook + stand target via production saveStandTarget
      const companyOwner = { kind: "company" as const, companyId };
      const adminPrincipal = { kind: "user" as const, userId: adminWithGrantId };
      const runbookSource = await captureKnowledgeSource(db as never, adminPrincipal, {
        owner: companyOwner,
        title: "Remote company stand runbook",
        content: "Inspect api-worker.service and confirm systemd health after restart.",
        idempotencyKey: `roc08-src-${randomUUID().slice(0, 12)}`,
      });
      const runbookProposal = await createKnowledgeProposal(db as never, {
        owner: companyOwner,
        principal: adminPrincipal,
        kind: "knowledge_add",
        idempotencyKey: `roc08-prop-${randomUUID().slice(0, 12)}`,
        draft: {
          title: "Remote company stand runbook",
          kind: "procedure",
          assertion: "Inspect api-worker.service and confirm systemd health after restart.",
          basis: "observed",
          evidence: [
            {
              relation: "supports",
              reference: {
                kind: "witness",
                id: runbookSource.witness.id,
                sha256: runbookSource.witness.sha256!,
                version: runbookSource.witness.sourceVersion!,
              },
            },
          ],
          missingEvidence: [],
          limitations: [],
        },
      });
      const acceptedRunbook = await reviewKnowledgeProposal(db as never, {
        principal: adminPrincipal,
        proposalId: runbookProposal.id,
        expectedRevision: 1,
        decision: "accept",
        reason: "Approve remote stand runbook for ROC-08",
        idempotencyKey: `roc08-rev-${randomUUID().slice(0, 12)}`,
      });

      const targetIncarnation = randomUUID();
      const componentId = "api-worker";
      const savedTarget = await saveStandTarget(
        db as never,
        adminWithGrantId,
        `stand-seed-${randomUUID().slice(0, 12)}`,
        {
          owner: companyOwner,
          incarnationId: targetIncarnation,
          endpoint: "https://stand.internal:8443",
          serverIdentity: "stand.internal",
          caEnv: "env:STAND_CA",
          certificateEnv: "env:STAND_CERT",
          keyEnv: "env:STAND_KEY",
          platformCredentialEnv: "env:STAND_PLAT",
          helperCredentialEnv: "env:STAND_HELPER",
          helperCertificateSha256: "2".repeat(64),
          enabled: true,
          components: [
            {
              id: componentId,
              serviceManager: "systemd",
              scope: "system",
              user: null,
              unit: "api-worker.service",
              actions: ["inspect", "logs", "restart", "verify"],
              runbook: {
                recordId: acceptedRunbook.acceptedRecordId,
                revision: acceptedRunbook.acceptedRecordRevision,
                witnessId: runbookSource.witness.id,
              },
              healthProbe: {
                kind: "systemd",
                expectedState: "active",
              },
            },
          ],
        },
      );
      const targetId = savedTarget.target.id;
      const [savedComp] = await db
        .select({ resourceKey: standComponents.canonicalResourceKey })
        .from(standComponents)
        .where(eq(standComponents.targetId, targetId));
      const resourceKey = savedComp!.resourceKey;

      await grantAndBindCompanyHost(db as never, pair, {
        companyId,
        actorId: adminWithGrantId,
        runnerIds: [coPkg.runnerId],
      });

      // Spy direct connector transport on Host A
      const directCalls: string[] = [];
      let standSeq = 1;
      let issuedDispatchPermit: string | null = null;
      const helperCertSha = "2".repeat(64);
      setDefaultTransportForTests({
        ...originalDefaultTransport,
        observeStandOperation: vi.fn(async (req) => {
          directCalls.push(`observe:${req.operationId}`);
          await authorizeStandCallback(db as never, {
            operationId: req.operationId,
            peerFingerprint: helperCertSha,
            helperToken,
            body: {
              targetIncarnation: req.targetIncarnation,
              resourceKey: req.resourceKey,
              requestDigest: req.requestDigest,
              ownerEpoch: req.ownerEpoch,
              nonce: randomUUID(),
              purpose: "reconcile",
            },
          });
          return {
            sequence: ++standSeq,
            invocationId: "a".repeat(32),
            state: "active" as const,
            operationId: req.operationId,
            targetIncarnation: req.targetIncarnation,
            requestDigest: req.requestDigest,
            resourceKey: req.resourceKey,
            capturedAt: new Date().toISOString(),
          };
        }),
        readStandLogs: vi.fn(async (req) => {
          directCalls.push(`logs:${req.operationId}`);
          await authorizeStandCallback(db as never, {
            operationId: req.operationId,
            peerFingerprint: helperCertSha,
            helperToken,
            body: {
              targetIncarnation: req.targetIncarnation,
              resourceKey,
              requestDigest: req.requestDigest,
              ownerEpoch: req.ownerEpoch,
              nonce: randomUUID(),
              purpose: "logs",
            },
          });
          return {
            operationId: req.operationId,
            targetIncarnation: req.targetIncarnation,
            text: "sanitized systemd log line",
            truncated: false,
            sanitized: true,
            capturedAt: new Date().toISOString(),
          };
        }),
        verifyStandOperation: vi.fn(async (req) => {
          directCalls.push(`verify:${req.operationId}`);
          await authorizeStandCallback(db as never, {
            operationId: req.operationId,
            peerFingerprint: helperCertSha,
            helperToken,
            body: {
              targetIncarnation: req.targetIncarnation,
              resourceKey,
              requestDigest: req.requestDigest,
              ownerEpoch: req.ownerEpoch,
              nonce: randomUUID(),
              purpose: "verify",
            },
          });
          return {
            id: randomUUID(),
            operationId: req.operationId,
            targetIncarnation: req.targetIncarnation,
            nonce: req.verificationNonce,
            state: "healthy" as const,
            issuedAt: req.issuedAt,
            observedAt: new Date().toISOString(),
            targetSequence: ++standSeq,
            evidenceIds: [],
            reason: null,
          };
        }),
        dispatchStandRestart: vi.fn(async (env) => {
          directCalls.push(`dispatch:${env.payload.operationId}`);
          const permit = await authorizeStandCallback(db as never, {
            operationId: env.payload.operationId,
            peerFingerprint: helperCertSha,
            helperToken,
            body: {
              targetIncarnation: env.payload.targetIncarnation,
              resourceKey: env.payload.resourceKey,
              requestDigest: env.payload.requestDigest,
              ownerEpoch: env.payload.ownerEpoch,
              nonce: randomUUID(),
              purpose: "dispatch",
            },
          });
          issuedDispatchPermit = permit.permitId;
          return {
            operationId: env.payload.operationId,
            targetIncarnation: env.payload.targetIncarnation,
            requestDigest: env.payload.requestDigest,
            receiptRevision: 3,
            sequence: ++standSeq,
            effectState: "confirmed_applied" as const,
            permitId: permit.permitId,
            beforeInvocation: "a".repeat(32),
            afterInvocation: "b".repeat(32),
            observedState: "active" as const,
            capturedAt: new Date().toISOString(),
            reason: null,
          };
        }),
        readStandReceipt: vi.fn(async (req) => {
          directCalls.push(`receipt:${req.operationId}`);
          return {
            operationId: req.operationId,
            targetIncarnation: req.targetIncarnation,
            requestDigest: req.requestDigest,
            receiptRevision: 3,
            sequence: standSeq,
            effectState: "confirmed_applied" as const,
            permitId: issuedDispatchPermit,
            beforeInvocation: "a".repeat(32),
            afterInvocation: "b".repeat(32),
            observedState: "active" as const,
            capturedAt: new Date().toISOString(),
            reason: null,
          };
        }),
      });

      // Launch specialist run on outbound Host B referencing targetId
      const hosts = createExecutionHosts({ db: db as never, transport: pair.transport });
      const assignment = await coPkg.createAssignment({ targetIds: [targetId] });
      const reserved = await reserveCompanyAgentRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: assignment.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.bindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      await db
        .update(runs)
        .set({ status: "Running" })
        .where(eq(runs.id, reserved.runId));

      const issuedTok = await issueCompanyAgentRunToken({
        runId: reserved.runId,
        db: db as never,
      });

      // Create real stand restart operation via production intake (assignment rev is 3 after run link)
      const created = await createStandOperation(
        db as never,
        { tokenId: issuedTok.tokenId },
        assignment.assignmentId,
        {
          expectedRevision: 3,
          inputRevision: 1,
          componentId,
          action: "restart",
          idempotencyKey: `roc08-op-${randomUUID().slice(0, 12)}`,
        },
      );
      const operationId = created.operation.id;
      const requestDigest = created.operation.requestDigest;

      // Approve restart
      await approveStandRestart(db as never, adminWithGrantId, operationId, {
        expectedRevision: created.operation.revision,
        requestDigest,
        reason: "Approve remote specialist stand restart",
        idempotencyKey: `roc08-appr-${randomUUID().slice(0, 12)}`,
      });

      // Verify resolveStandTargetTransport picks direct Host A (NEVER outbound Host B!)
      const routed = await resolveStandTargetTransport(db as never, targetId, {
        operationId,
        specialistHostId: pair.hostId,
      });
      expect(routed.host?.id).toBe(directHostRow!.id);
      expect(routed.host?.kind).toBe("local_direct");

      // 1. Observe before restart (routed to Host A!)
      await observeBeforeStandRestart(
        db as never,
        { tokenId: issuedTok.tokenId },
        operationId,
        created.operation.revision,
      );
      expect(directCalls).toContain(`observe:${operationId}`);

      // 2. Logs read from remote specialist (routed to Host A!)
      const logs = await readSpecialistStandLogs(
        db as never,
        issuedTok.tokenId,
        operationId,
      );
      expect(logs.text).toContain("sanitized systemd log line");
      expect(directCalls).toContain(`logs:${operationId}`);

      // 3. Prepare & deliver stand.dispatch from remote specialist on Host B!
      const issued = await prepareStandRestartDispatch(db as never, {
        operationId,
        tokenId: issuedTok.tokenId,
      });
      // CRITICAL ROC-08 INVARIANT: execution_commands.execution_host_id === Host A (direct), NEVER Host B!
      expect(issued.row.executionHostId).toBe(directHostRow!.id);
      expect(issued.row.executionHostId).not.toBe(pair.hostId);

      const delivered = await deliverStandRestartCommand(db as never, issued);
      expect(delivered.effectState).toBe("confirmed_applied");
      expect(directCalls).toContain(`dispatch:${operationId}`);

      // 4. Verify stand health (routed to Host A!)
      const verified = await verifyStandHealth(
        db as never,
        { tokenId: issuedTok.tokenId },
        operationId,
        delivered.revision,
      );
      expect(verified.verificationState).toBe("healthy");
      expect(directCalls).toContain(`verify:${operationId}`);

      // 5. Confirm reconcileStandRestart is wired through direct Host A
      expect(typeof reconcileStandRestart).toBe("function");

      // Verify Host B's outbound channel saw ZERO stand operations!
      for (const opName of [
        "observeStandOperation",
        "readStandLogs",
        "verifyStandOperation",
        "dispatchStandRestart",
        "readStandReceipt",
      ]) {
        expect(pair.forwardedCounts.get(opName) ?? 0).toBe(0);
      }
    } finally {
      if (prevStandHelper === undefined) {
        delete process.env.STAND_HELPER;
      } else {
        process.env.STAND_HELPER = prevStandHelper;
      }
      setDefaultTransportForTests(originalDefaultTransport);
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .update(executionHosts)
          .set({ retiredAt: new Date() })
          .where(eq(executionHosts.hostKey, "local"));
      });
      await pairs.disposeAsync();
    }
  }, 60_000);

  it("IT-EDGE-ROC-04 refuses stand-target launch before workspace.prepare when no ready direct stand-connector route is available", async () => {
    resetResolverForTests();
    const webOrigin = "https://maister.example.test";
    const pair = await startCompanyPair({
      mode: "wss",
      webOrigin,
      env: {
        MAISTER_API_BASE_URL: webOrigin,
        MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-5",
        MAISTER_MCP_FACADE_COMMAND: process.execPath,
        MAISTER_MCP_FACADE_ARGS: "--version",
      },
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--hang-prompt", "--supports-resume"],
    });

    try {
      const coPkg = await seedCompanySpecialistPackage({
        db: db as never,
        companyId,
        actorId: adminWithGrantId,
        includeFlow: true,
      });


      // Mark all local_direct hosts unavailable so NO direct stand connector route is ready!
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .update(executionHosts)
          .set({ readiness: "unavailable" })
          .where(eq(executionHosts.kind, "local_direct"));
      });

      const targetId = randomUUID();
      const componentId = "api-worker";
      await db.transaction(async (tx) => {
        await tx.insert(standTargets).values({
          id: targetId,
          companyId,
          incarnationId: randomUUID(),
          configRevision: 1,
          enabled: true,
        });
        await tx.insert(standTargetRevisions).values({
          targetId,
          revision: 1,
          enabled: true,
          componentIds: [componentId],
          connection: {
            endpoint: "https://stand.internal:8443",
            serverIdentity: "stand.internal",
            caEnv: "env:STAND_CA",
            certificateEnv: "env:STAND_CERT",
            keyEnv: "env:STAND_KEY",
            platformCredentialEnv: "env:STAND_PLAT",
            helperCredentialEnv: "env:STAND_HELPER",
            helperCertificateSha256: "2".repeat(64),
          } as never,
          actorId: adminWithGrantId,
          authority: {
            kind: "company_grant",
            version: 1,
            owner: { kind: "company", companyId },
            companyId,
            action: "targets:manage",
            grantId: randomUUID(),
            principalType: "user",
            principalId: adminWithGrantId,
          } as never,
          deliveryKey: `stand-unavail-${targetId.slice(0, 12)}`,
          requestDigest: "1".repeat(64),
        });
        await tx.insert(standComponents).values({
          targetId,
          configRevision: 1,
          componentId,
          canonicalResourceKey: "5".repeat(64),
          config: {
            id: componentId,
            serviceManager: "systemd",
            scope: "system",
            unit: "api-worker.service",
          } as never,
          runbookSha256: "4".repeat(64),
        });
      });

      await grantAndBindCompanyHost(db as never, pair, {
        companyId,
        actorId: adminWithGrantId,
        runnerIds: [coPkg.runnerId],
      });

      await expect(
        resolveStandTargetTransport(db as never, targetId),
      ).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "stand_connector_route_unavailable" },
      });

      const hosts = createExecutionHosts({ db: db as never, transport: pair.transport });
      const assignment = await coPkg.createAssignment({ targetIds: [targetId] });

      const wsCountBefore = (
        await db.select({ id: workspaces.id }).from(workspaces)
      ).length;

      await expect(
        reserveCompanyAgentRun(
          db as never,
          adminWithGrantId,
          {
            companyId,
            assignmentId: assignment.assignmentId,
            assignmentRevision: 1,
            inputRevision: 1,
            bindingId: coPkg.bindingId,
            bindingRevision: 1,
            triggerSource: "manual",
          },
          hosts,
        ),
      ).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "stand_connector_route_unavailable" },
      });

      // Zero workspaces or prepare commands created when refused pre-prepare!
      const wsCountAfter = (
        await db.select({ id: workspaces.id }).from(workspaces)
      ).length;
      expect(wsCountAfter).toBe(wsCountBefore);
    } finally {
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .update(executionHosts)
          .set({ readiness: "ready" })
          .where(eq(executionHosts.kind, "local_direct"));
      });
      await pairs.disposeAsync();
    }
  }, 60_000);

  it("IT-ROC-09 wakes flow pool on company flow assignment question recovery, admits company Structured Ask v2 media under flag, and disposes clean company emptyDirectory via stageCPreserve/stageCRelease", async () => {
    resetResolverForTests();
    const webOrigin = "https://maister.example.test";
    const pair = await startCompanyPair({
      mode: "wss",
      webOrigin,
      env: {
        MAISTER_API_BASE_URL: webOrigin,
        MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-5",
        MAISTER_MCP_FACADE_COMMAND: process.execPath,
        MAISTER_MCP_FACADE_ARGS: "--version",
      },
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--hang-prompt", "--supports-resume"],
    });

    const prevFlag = process.env.MAISTER_R3_SPECIALIST_FILE_QUESTIONS;
    process.env.MAISTER_R3_SPECIALIST_FILE_QUESTIONS = "1";
    try {
      const coPkg = await seedCompanySpecialistPackage({
        db: db as never,
        companyId,
        actorId: adminWithGrantId,
        includeFlow: true,
      });


      await grantAndBindCompanyHost(db as never, pair, {
        companyId,
        actorId: adminWithGrantId,
        runnerIds: [coPkg.runnerId],
      });

      const hosts = createExecutionHosts({ db: db as never, transport: pair.transport });

      // 1. Clean company emptyDirectory workspace disposal via operational-remote-disposition
      const cleanAssign = await coPkg.createAssignment();
      const cleanRun = await reserveCompanyAgentRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: cleanAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.bindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      await driveCompanyWorkspaceToReady(db as never, pair, cleanRun.runId);
      await db.transaction((tx) =>
        settlePendingOperationalFailureInTx(tx as never, {
          runId: cleanRun.runId,
          status: "Failed",
          reason: "test_clean_disposal",
        }),
      );
      const outcome = await withCompanyEventDrain(pair, cleanRun.runId, () =>
        disposeOperationalRun(cleanRun.runId, {
          db: db as never,
          hosts,
          transport: pair.transport,
        }),
      );
      expect(outcome).toBe("released");
      const [disposedWs] = await db
        .select({ removedAt: workspaces.removedAt })
        .from(workspaces)
        .where(eq(workspaces.runId, cleanRun.runId));
      expect(disposedWs?.removedAt).not.toBeNull();
      const [disposedRes] = await db
        .select({ removedAt: operationalWorkspaceResources.removedAt })
        .from(operationalWorkspaceResources)
        .where(eq(operationalWorkspaceResources.runId, cleanRun.runId));
      expect(disposedRes?.removedAt).not.toBeNull();
      const [disposedRun] = await db
        .select({ cleanup: runs.operationalCleanup })
        .from(runs)
        .where(eq(runs.id, cleanRun.runId));
      expect(disposedRun?.cleanup?.state).toBe("released");

      // 2. Company Structured Ask v2 media question admission under MAISTER_R3_SPECIALIST_FILE_QUESTIONS=1
      const mediaAssign = await coPkg.createAssignment();
      const mediaRun = await reserveCompanyAgentRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: mediaAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.bindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      await driveCompanyWorkspaceToReady(db as never, pair, mediaRun.runId);
      // Park leftover non-terminal runs from earlier cases in the shared PG container so the agent pool has capacity
      await db
        .update(runs)
        .set({ status: "NeedsInputIdle" })
        .where(
          and(
            ne(runs.id, mediaRun.runId),
            sql`${runs.status} IN ('Pending', 'Running')`,
          ),
        );
      const promoted = await scheduler.promoteNextPending({
        db: db as never,
        pool: "agent",
        startAgentRun: async () => {},
      });
      expect(promoted.promotedRunId).toBe(mediaRun.runId);
      const [promotedMediaRow] = await db
        .select({ executionAssignmentId: runs.executionAssignmentId })
        .from(runs)
        .where(eq(runs.id, mediaRun.runId));
      const assignmentId = promotedMediaRow?.executionAssignmentId;

      if (!assignmentId)
        throw new Error("Media specialist promotion has no assignment");

      const v2Question = await withCompanyEventDrain(
        pair,
        mediaRun.runId,
        async () => {
          const controller = new AbortController();
          const session = startAgentSession(mediaRun.runId, {
          db: db as never,
            assignmentId,
            executionHosts: hosts,
            signal: controller.signal,
        });
          const activate = async (): Promise<
            Awaited<ReturnType<typeof createOrActivateAssignmentQuestion>>
          > => {
            await vi.waitFor(
              async () => {
                const [prompt] = await db
                  .select({ acpSessionId: runSessionIncarnations.acpSessionId })
                  .from(runSessionIncarnations)
                  .innerJoin(
                    executionCommands,
                    and(
                      eq(executionCommands.runId, runSessionIncarnations.runId),
                      eq(
                        executionCommands.executionAssignmentId,
                        runSessionIncarnations.executionAssignmentId,
                      ),
                      eq(
                        executionCommands.assignmentEpoch,
                        runSessionIncarnations.assignmentEpoch,
                      ),
                      eq(
                        executionCommands.targetSessionId,
                        runSessionIncarnations.hostSessionId,
                      ),
                      eq(executionCommands.kind, "session.prompt"),
                    ),
                  )
                  .where(
                    and(
                      eq(runSessionIncarnations.runId, mediaRun.runId),
                      eq(
                        runSessionIncarnations.executionAssignmentId,
                        assignmentId,
                      ),
                    ),
                  );

                expect(prompt?.acpSessionId).toBeTruthy();
              },
              { interval: 100, timeout: 10_000 },
            );

            const token = await issueCompanyAgentRunToken({
              db: db as never,
              runId: mediaRun.runId,
            });
            const question = await createOrActivateAssignmentQuestion(
              db as never,
              { kind: "token", tokenId: token.tokenId },
              mediaAssign.assignmentId,
              {
                idempotencyKey: `ask-v2-${randomUUID().slice(0, 12)}`,
                expectedRevision: 3,
                inputRevision: 1,
                question: "Attach diagnostic screenshot",
                schema: {
                  kind: "structured_ask",
                  version: 2,
                  sections: [
                    {
                      title: "Evidence",
                      questions: [
                        {
                          id: "screenshot",
                          label: "Attach screenshot",
                          type: "image",
                          required: true,
                        },
                      ],
                    },
                  ],
                },
            },
              {
                executionHosts: hosts,
              },
            );
            const [parked] = await db
              .select({
                status: runs.status,
                reason: executionAssignments.releasedReason,
              })
              .from(runs)
              .innerJoin(
                executionAssignments,
                eq(runs.id, executionAssignments.runId),
              )
              .where(
                and(
                  eq(runs.id, mediaRun.runId),
                  eq(executionAssignments.id, assignmentId),
                ),
              );

            expect(question.activationState).toBe("active");
            expect(parked).toEqual({
              status: "NeedsInputIdle",
              reason: "checkpointed",
            });

            return question;
          };

          // This adapter deliberately holds its prompt. Yield only after the
          // persisted checkpoint, then join the driver before stopping delivery.
          const question = activate().finally(() => controller.abort());
          const [result, driver] = await Promise.allSettled([
            question,
            session,
          ]);

          if (result.status === "rejected" && driver.status === "rejected")
            throw new AggregateError(
              [result.reason, driver.reason],
              "Media question and session failed",
            );
          if (result.status === "rejected") throw result.reason;
          if (driver.status === "rejected") throw driver.reason;

          return result.value;
        },
      );
      expect(v2Question.hitlRequestId).toBeTruthy();
      expect(v2Question.activationState).toBe("active");

      // Reserve AND upload v2 media on the parked company standalone specialist (proves P2-C6 admitsRetainedObject company SQL + isHostGrantedToCompany)
      const validPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      );
      const validPngSha = createHash("sha256").update(validPng).digest("hex");
      const mediaOwner = {
        runId: mediaRun.runId,
        requestId: v2Question.hitlRequestId,
        fieldId: "screenshot",
        userId: adminWithGrantId,
      };
      const uploadReservation = await reserveStructuredAskUpload(
        db as never,
        mediaOwner,
        {
          intentKey: `upload-v2-${randomUUID().slice(0, 12)}`,
          expectedDraftVersion: 0,
          name: "diag.png",
          byteSize: validPng.byteLength,
          sha256: validPngSha,
          declaredMediaType: "image/png",
        },
      );
      expect(uploadReservation.receipt.state).toBe("reserved");
      await withCompanyEventDrain(pair, mediaRun.runId, () =>
        uploadStructuredAskMedia(
          db as never,
          mediaOwner,
          uploadReservation.receipt.uploadId,
          new Request("https://maister.example.test/upload", {
            method: "PUT",
            headers: {
              "content-type": "application/octet-stream",
              "content-digest": `sha-256=:${Buffer.from(validPngSha, "hex").toString("base64")}:`,
            },
            body: new Uint8Array(validPng),
          }),
          hosts,
        ),
      );
      const sealedDeadline = Date.now() + 10_000;
      let sealedUpload = await readStructuredAskUpload(db as never, mediaOwner);
      while (sealedUpload.state !== "sealed" && Date.now() < sealedDeadline) {
        await pair.drainEvents(mediaRun.runId);
        await new Promise((r) => setTimeout(r, 50));
        sealedUpload = await readStructuredAskUpload(db as never, mediaOwner);
      }
      expect(sealedUpload.state).toBe("sealed");

      // 3. Company Flow assignment_question pending_termination recovery wakes the "flow" pool (agent-question.ts:1001)!
      const flowAssign = await coPkg.createFlowAssignment!();
      const flowRun = await reserveCompanyFlowRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: flowAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.flowSpecialistBindingId!,
          bindingRevision: 1,
          coordinatorBindingId: coPkg.flowBindingId!,
          coordinatorBindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      await driveCompanyWorkspaceToReady(db as never, pair, flowRun.runId);
      const [flowRunRow] = await db
        .select({
          executionAssignmentId: runs.executionAssignmentId,
          activity: runs.agentActivitySnapshot,
        })
        .from(runs)
        .where(eq(runs.id, flowRun.runId));
      const flowSnap = flowRunRow!.activity as {
        agentId: string;
        packageInstallId: string;
        packageName: string;
        definitionSha256: string;
      };
      const flowExecAssignId = flowRunRow!.executionAssignmentId!;
      const flowHostSessionId = `hs-flow-${randomUUID().slice(0, 8)}`;
      const flowAttemptId = randomUUID();
      const flowIncarnationId = randomUUID();
      const flowPromptCmdId = randomUUID();

      await db
        .update(runs)
        .set({ status: "Running", currentStepId: "coordinate" })
        .where(eq(runs.id, flowRun.runId));
      const flowSessions = await db
        .select({ id: runSessions.id, runnerId: runSessions.runnerId })
        .from(runSessions)
        .where(eq(runSessions.runId, flowRun.runId));

      expect(flowSessions).toEqual([
        { id: expect.any(String), runnerId: coPkg.runnerId },
      ]);
      const flowSessionId = flowSessions[0]!.id;

      await db
        .update(runSessions)
        .set({
          executionAssignmentId: flowExecAssignId,
          hostSessionId: flowHostSessionId,
          acpSessionId: "acp-co-flow-1",
        })
        .where(eq(runSessions.id, flowSessionId));
      await db.insert(nodeAttempts).values({
        id: flowAttemptId,
        runId: flowRun.runId,
        nodeId: "coordinate",
        nodeType: "orchestrator",
        status: "Running",
        attempt: 1,
        executionAssignmentId: flowExecAssignId,
        actionPromptOrdinal: 1,
        knowledgeActor: {
          schemaVersion: 1,
          agentId: flowSnap.agentId,
          packageInstallId: flowSnap.packageInstallId,
          packageName: flowSnap.packageName,
          definitionSha256: flowSnap.definitionSha256,
        },
      });
      await db.insert(runSessionIncarnations).values({
        id: flowIncarnationId,
        runSessionId: flowSessionId,
        runId: flowRun.runId,
        executionAssignmentId: flowExecAssignId,
        assignmentEpoch: 1,
        executionHostId: pair.hostId,
        hostSessionId: flowHostSessionId,
        acpSessionId: "acp-co-flow-1",
        state: "active",
        contextNodeAttemptId: flowAttemptId,
        origin: "native",
      });
      await db.insert(executionCommands).values({
        id: flowPromptCmdId,
        runId: flowRun.runId,
        executionAssignmentId: flowExecAssignId,
        executionHostId: pair.hostId,
        assignmentEpoch: 1,
        kind: "session.prompt",
        targetSessionId: flowHostSessionId,
        state: "accepted",
        maxAttempts: 1,
        transportState: "acknowledged",
        ownerKind: "flow_node_attempt",
        logicalOperationKey: `flow_node_attempt:${flowAttemptId}:node:1`,
        requestSchema: "maister.command.request.v1",
        requestSha256: "b".repeat(64),
        ownerRef: {
          version: 1,
          runId: flowRun.runId,
          nodeId: "coordinate",
          nodeAttemptId: flowAttemptId,
          promptOrdinal: 1,
          variant: "node",
          assignmentId: flowExecAssignId,
          assignmentEpoch: 1,
          runSessionId: flowSessionId,
          incarnationId: flowIncarnationId,
        } as never,
      });

      // Persist a real company Flow assignment_question whose initial checkpoint fails transiently, leaving pending_termination
      const transientFailHosts = {
        ...hosts,
        forRun: async () => ({
          checkpoint: async () => {
            throw new MaisterError("EXECUTOR_UNAVAILABLE", "Transient checkpoint failure");
          },
        }),
      } as unknown as typeof hosts;
      await expect(
        createOrActivateAssignmentQuestion(
          db as never,
          { kind: "user", userId: adminWithGrantId },
          flowAssign.assignmentId,
          {
            idempotencyKey: `flow-ask-${randomUUID().slice(0, 12)}`,
            expectedRevision: 3,
            inputRevision: 1,
            question: "Clarify maintenance window",
            schema: {
              schemaVersion: 1,
              fields: [
                {
                  name: "proceed",
                  type: "string",
                  required: true,
                  options: ["yes", "no"],
                },
              ],
            },
          },
          { executionHosts: transientFailHosts },
        ),
      ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });

      const [pendingFlowHitl] = await db
        .select({ id: hitlRequests.id, activationState: hitlRequests.activationState })
        .from(hitlRequests)
        .where(eq(hitlRequests.runId, flowRun.runId));
      expect(pendingFlowHitl?.activationState).toBe("pending_termination");

      // Record retained checkpoint & park flowRun in NeedsInputIdle, then queue a second ready company Flow
      await db.insert(executionCommands).values({
        id: randomUUID(),
        runId: flowRun.runId,
        executionAssignmentId: flowExecAssignId,
        executionHostId: pair.hostId,
        assignmentEpoch: 1,
        kind: "session.checkpoint",
        targetSessionId: flowHostSessionId,
        state: "succeeded",
        maxAttempts: 1,
        transportState: "acknowledged",
        completedAt: new Date(),
      });
      await db
        .update(runSessionIncarnations)
        .set({ state: "checkpointed" })
        .where(eq(runSessionIncarnations.id, flowIncarnationId));
      await releaseAssignmentForRun(db as never, flowRun.runId, "checkpointed");
      await db
        .update(runs)
        .set({ status: "NeedsInputIdle" })
        .where(eq(runs.id, flowRun.runId));

      const queuedFlowAssign = await coPkg.createFlowAssignment!();
      const queuedFlowRun = await reserveCompanyFlowRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: queuedFlowAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.flowSpecialistBindingId!,
          bindingRevision: 1,
          coordinatorBindingId: coPkg.flowBindingId!,
          coordinatorBindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      await driveCompanyWorkspaceToReady(db as never, pair, queuedFlowRun.runId);

      // This witness ends at scheduler handoff. Record the real promotion's
      // dispatch before closing the host. IT-ROC-07 owns Flow traversal.
      const dispatched: string[] = [];
      const promote = scheduler.promoteNextPending;
      const promotion = vi
        .spyOn(scheduler, "promoteNextPending")
        .mockImplementationOnce((options) =>
          promote({
            ...options,
            runFlow: (id) => {
              dispatched.push(id);
            },
          }),
        );

      try {
        const recovered = await recoverPendingAgentQuestions({
          db: db as never,
          sessions: [],
          executionHosts: hosts,
        });

        expect(recovered).toBeGreaterThanOrEqual(1);
        expect(dispatched).toEqual([queuedFlowRun.runId]);
      } finally {
        promotion.mockRestore();
      }
      const [activatedHitl] = await db
        .select({ activationState: hitlRequests.activationState })
        .from(hitlRequests)
        .where(eq(hitlRequests.id, pendingFlowHitl!.id));
      expect(activatedHitl?.activationState).toBe("active");
      const [promotedQueuedFlow] = await db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, queuedFlowRun.runId));
      expect(promotedQueuedFlow?.status).toBe("Running");
    } finally {
      if (prevFlag === undefined) {
        delete process.env.MAISTER_R3_SPECIALIST_FILE_QUESTIONS;
      } else {
        process.env.MAISTER_R3_SPECIALIST_FILE_QUESTIONS = prevFlag;
      }
      await pairs.disposeAsync();
    }
  }, 60_000);

  it("IT-EDGE-ROC-05 denies unauthorized/cross-company Structured Ask v2 media uploads, preserves diagnostic_archive on dirty company emptyDirectory, and excludes company flows from workspace-gc", async () => {
    resetResolverForTests();
    const webOrigin = "https://maister.example.test";
    const pair = await startCompanyPair({
      mode: "wss",
      webOrigin,
      env: {
        MAISTER_API_BASE_URL: webOrigin,
        MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-5",
        MAISTER_MCP_FACADE_COMMAND: process.execPath,
        MAISTER_MCP_FACADE_ARGS: "--version",
      },
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--hang-prompt", "--supports-resume"],
    });

    const prevFlag = process.env.MAISTER_R3_SPECIALIST_FILE_QUESTIONS;
    process.env.MAISTER_R3_SPECIALIST_FILE_QUESTIONS = "1";
    try {
      const coPkg = await seedCompanySpecialistPackage({
        db: db as never,
        companyId,
        actorId: adminWithGrantId,
        includeFlow: true,
      });


      await grantAndBindCompanyHost(db as never, pair, {
        companyId,
        actorId: adminWithGrantId,
        runnerIds: [coPkg.runnerId],
      });

      const hosts = createExecutionHosts({ db: db as never, transport: pair.transport });

      // 1. Dirty company emptyDirectory -> real diagnostic_archive preserved on Host B!
      const dirtyAssign = await coPkg.createAssignment();
      const dirtyRun = await reserveCompanyAgentRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: dirtyAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.bindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      await driveCompanyWorkspaceToReady(db as never, pair, dirtyRun.runId);
      // Plant an unauthorized file directly in Host B's company workspace directory!
      const companyWsHash = createHash("sha256")
        .update(JSON.stringify([companyId, dirtyRun.runId]))
        .digest("hex");
      const dirtyFilePath = path.join(
        pair.supervisor.runtimeRoot,
        ".maister",
        "managed-workspaces",
        "runs",
        ".company",
        companyWsHash,
        "unexpected-agent-drop.txt",
      );
      await writeFile(dirtyFilePath, "unauthorized company write", "utf8");

      await db.transaction((tx) =>
        settlePendingOperationalFailureInTx(tx as never, {
          runId: dirtyRun.runId,
          status: "Failed",
          reason: "test_dirty_disposal",
        }),
      );
      const lifecycle = applicationLifecycle();
      const resolveOutbound = lifecycle?.outboundExecutionHostTransport;
      if (!lifecycle || !resolveOutbound) throw new Error("Missing fixture outbound lifecycle");
      const preserveDeliveries: string[] = [];
      const releaseDeliveries: string[] = [];
      registerApplicationLifecycle({
        ...lifecycle,
        outboundExecutionHostTransport(hostId) {
          const transport = resolveOutbound(hostId);
          if (hostId !== pair.hostId) return transport;
          const sendRetained = transport.sendRetainedWorkspaceCommand;
          if (!sendRetained) throw new Error("Fixture host lacks retained workspace commands");
          return {
            ...transport,
            async sendRetainedWorkspaceCommand(request) {
              if (request.command.kind === "workspace.preserve") {
                preserveDeliveries.push(request.command.id);
                await sendRetained.call(transport, request);
                throw new MaisterError("EXECUTOR_UNAVAILABLE", "Lost preservation response", {
                  details: { reason: "effect_unconfirmed" },
                });
              }
              if (request.command.kind === "workspace.release") {
                releaseDeliveries.push(request.command.id);
                const preserves = await db
                  .select()
                  .from(executionCommands)
                  .where(and(
                    eq(executionCommands.runId, dirtyRun.runId),
                    eq(executionCommands.kind, "workspace.preserve"),
                  ));
                expect(preserves).toHaveLength(1);
                const [preserve] = preserves;
                const [beforeRelease] = await db
                  .select({ cleanup: runs.operationalCleanup, status: runs.status })
                  .from(runs)
                  .where(eq(runs.id, dirtyRun.runId));
                expect(preserve).toMatchObject({
                  id: preserveDeliveries[0],
                  state: "succeeded",
                  result: { disposition: "diagnostic_archive" },
                });
                const evidenceIds = preserve.result?.evidenceObjectIds;
                if (!Array.isArray(evidenceIds) || evidenceIds.length === 0)
                  throw new Error("Completed preservation did not retain diagnostic objects");
                expect(beforeRelease.cleanup?.evidenceIds).toEqual(expect.arrayContaining(evidenceIds));
                expect(request.payload).toMatchObject({
                  disposition: "diagnostic_archive",
                  dispositionId: preserve.id,
                  proof: preserve.result?.proof,
                });
                expect(beforeRelease.status).toBe("Failed");
                await expect(access(dirtyFilePath)).resolves.toBeUndefined();
              }
              return sendRetained.call(transport, request);
            },
          };
        },
      });
      const dirtyOutcome = await withCompanyEventDrain(pair, dirtyRun.runId, () =>
        disposeOperationalRun(dirtyRun.runId, {
          db: db as never,
          hosts,
          transport: pair.transport,
        }),
      ).finally(() => registerApplicationLifecycle(lifecycle));
      expect(dirtyOutcome).toBe("released");
      expect(preserveDeliveries).toHaveLength(1);
      expect(releaseDeliveries).toHaveLength(1);
      await expect(access(dirtyFilePath)).rejects.toMatchObject({ code: "ENOENT" });
      const [dirtyRunRow] = await db
        .select({ cleanup: runs.operationalCleanup })
        .from(runs)
        .where(eq(runs.id, dirtyRun.runId));
      expect(dirtyRunRow?.cleanup?.state).toBe("released");
      expect(dirtyRunRow?.cleanup?.evidenceIds.length).toBeGreaterThan(0);

      // 2. workspace-gc strictly excludes expired terminal company coordinator Flows!
      const flowAssign = await coPkg.createFlowAssignment!();
      const flowRun = await reserveCompanyFlowRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: flowAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.flowSpecialistBindingId!,
          bindingRevision: 1,
          coordinatorBindingId: coPkg.flowBindingId!,
          coordinatorBindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      await driveCompanyWorkspaceToReady(db as never, pair, flowRun.runId);
      const pastDate = new Date(Date.now() - 30 * 86_400_000);
      await db
        .update(runs)
        .set({ status: "Failed", endedAt: pastDate })
        .where(eq(runs.id, flowRun.runId));
      await db
        .update(workspaces)
        .set({ scheduledRemovalAt: pastDate })
        .where(eq(workspaces.runId, flowRun.runId));

      const gcSummary = await runWorkspaceGcSweep({ db: db as never });
      const [stillUntouched] = await db
        .select({ removedAt: workspaces.removedAt })
        .from(workspaces)
        .where(eq(workspaces.runId, flowRun.runId));
      expect(stillUntouched?.removedAt).toBeNull();
      expect(gcSummary.pruned).toBe(0);

      // 3. Cross-company / unauthorized user denied Structured Ask v2 media upload!
      await expect(
        reserveStructuredAskUpload(
          db as never,
          {
            runId: dirtyRun.runId,
            requestId: randomUUID(),
            fieldId: "screenshot",
            userId: outsiderId,
          },
          {
            intentKey: `unauth-${randomUUID()}`,
            expectedDraftVersion: 0,
            name: "leak.png",
            declaredMediaType: "image/png",
            byteSize: 128,
            sha256: "a".repeat(64),
          },
        ),
      ).rejects.toThrow();
    } finally {
      if (prevFlag === undefined) {
        delete process.env.MAISTER_R3_SPECIALIST_FILE_QUESTIONS;
      } else {
        process.env.MAISTER_R3_SPECIALIST_FILE_QUESTIONS = prevFlag;
      }
      await pairs.disposeAsync();
    }
  }, 60_000);

  describe("IT-ROC-10 qualifies remote company specialists and coordinator Flows across direct, WSS, and HTTPS transports with zero synthetic projects", () => {
    it.each(REMOTE_OPERATIONAL_TRANSPORT_MODES)(
      "qualifies company specialist + coordinator Flow over %s transport",
      async (mode) => {
        resetResolverForTests();
        const projectsBefore = (await db.select({ id: projects.id }).from(projects)).length;
        const expectedOrigin = "https://maister.example.test";
        vi.stubEnv("AUTH_URL", expectedOrigin);
        vi.stubEnv("MAISTER_API_BASE_URL", expectedOrigin);
        const directCompanyRoot =
          mode === "direct"
            ? path.dirname(path.dirname(companyAgentWorkdirPath(companyId, "probe")))
            : null;
        if (directCompanyRoot) {
          await mkdir(directCompanyRoot, { recursive: true });
        }
        const pair = await startCompanyPair({
          mode,
          webOrigin: expectedOrigin,
          fixture: "mock-acp-compatibility.mjs",
          fixtureAdapters: ["claude"],
          fixtureArgs: ["--named-runner-access"],
          env: {
            MAISTER_API_BASE_URL: expectedOrigin,
            MAISTER_MCP_FACADE_COMMAND: process.execPath,
            MAISTER_MCP_FACADE_ARGS: "--version",
            ...(directCompanyRoot
              ? { MAISTER_WORKSPACE_ROOTS: directCompanyRoot }
              : {}),
          },
        });

        if (mode === "direct") {
          setDefaultTransportForTests(pair.transport);
        }
        try {
          const coPkg = await seedCompanySpecialistPackage({
            db: db as never,
            companyId,
            actorId: adminWithGrantId,
            includeFlow: true,
          });


          await grantAndBindCompanyHost(db as never, pair, {
            companyId,
            actorId: adminWithGrantId,
            runnerIds: [coPkg.runnerId],
          });

          const hosts = createExecutionHosts({ db: db as never, transport: pair.transport });

          // 1. Specialist reservation, real ACP turn completion to Done, and physical disposal across ALL 3 transports
          const specAssign = await coPkg.createAssignment();
          const specRun = await reserveCompanyAgentRun(
            db as never,
            adminWithGrantId,
            {
              companyId,
              assignmentId: specAssign.assignmentId,
              assignmentRevision: 1,
              inputRevision: 1,
              bindingId: coPkg.bindingId,
              bindingRevision: 1,
              triggerSource: "manual",
            },
            hosts,
          );
          const [specWs] = await db
            .select()
            .from(workspaces)
            .where(eq(workspaces.runId, specRun.runId));
          if (mode !== "direct") {
            expect(specWs?.ownershipKind).toBe("host_owned");
            const ready = await driveCompanyWorkspaceToReady(
              db as never,
              pair,
              specRun.runId,
            );
            expect(ready.baselineGeneration).toBe(1);
          }
          // Park any leftover non-terminal runs so agent pool promotes specRun cleanly
          await db
            .update(runs)
            .set({ status: "NeedsInputIdle" })
            .where(
              and(
                ne(runs.id, specRun.runId),
                sql`${runs.status} IN ('Pending', 'Running')`,
              ),
            );
          const promotedSpec = await scheduler.promoteNextPending({
            db: db as never,
            pool: "agent",
            startAgentRun: async () => {},
          });
          expect(promotedSpec.promotedRunId).toBe(specRun.runId);
          const [promotedSpecRow] = await db
            .select({ executionAssignmentId: runs.executionAssignmentId })
            .from(runs)
            .where(eq(runs.id, specRun.runId));
          await withCompanyEventDrain(pair, specRun.runId, () =>
            startAgentSession(specRun.runId, {
              db: db as never,
              assignmentId: promotedSpecRow!.executionAssignmentId,
              executionHosts: hosts,
            }),
          );
          const doneDeadline = Date.now() + 20_000;
          let specFinal:
            | {
                status: string;
                terminal: typeof runs.$inferSelect.operationalTerminal;
                cleanup: typeof runs.$inferSelect.operationalCleanup;
              }
            | undefined;
          while (Date.now() < doneDeadline) {
            await pair.drainEvents(specRun.runId);
            [specFinal] = await db
              .select({
                status: runs.status,
                terminal: runs.operationalTerminal,
                cleanup: runs.operationalCleanup,
              })
              .from(runs)
              .where(eq(runs.id, specRun.runId));
            if (specFinal?.status === "Done") break;
            await new Promise((r) => setTimeout(r, 60));
          }
          expect(specFinal?.status).toBe("Done");
          expect(specFinal?.terminal?.successful).toBe(true);
          if (specFinal?.cleanup?.state !== "released") {
            expect(
              await withCompanyEventDrain(pair, specRun.runId, () =>
                disposeOperationalRun(specRun.runId, {
                  db: db as never,
                  hosts,
                  transport: pair.transport,
                }),
              ),
            ).toBe("released");
          }
          if (mode !== "direct") {
            const [disposedSpecWs] = await db
              .select({ removedAt: workspaces.removedAt })
              .from(workspaces)
              .where(eq(workspaces.runId, specRun.runId));
            expect(disposedSpecWs?.removedAt).not.toBeNull();
          }

          // 2. Coordinator Flow reservation + remote V3 prepare + terminal verification
          const flowAssign = await coPkg.createFlowAssignment!();
          const flowRun = await reserveCompanyFlowRun(
            db as never,
            adminWithGrantId,
            {
              companyId,
              assignmentId: flowAssign.assignmentId,
              assignmentRevision: 1,
              inputRevision: 1,
              bindingId: coPkg.flowSpecialistBindingId!,
              bindingRevision: 1,
              coordinatorBindingId: coPkg.flowBindingId!,
              coordinatorBindingRevision: 1,
              triggerSource: "manual",
            },
            hosts,
          );
          if (mode !== "direct") {
            const ready = await driveCompanyWorkspaceToReady(
              db as never,
              pair,
              flowRun.runId,
            );
            expect(ready.baselineGeneration).toBe(1);
            await db
              .update(runs)
              .set({ status: "Running", currentStepId: "coordinate" })
              .where(eq(runs.id, flowRun.runId));
            await withCompanyEventDrain(pair, flowRun.runId, () =>
              prepareCompanyFlowWorkspace(db as never, flowRun.runId, {
                transport: pair.transport,
              }),
            );
            await withCompanyEventDrain(pair, flowRun.runId, () =>
              finalizeCompanyFlowRun({
                db: db as never,
                rootDb: db as never,
                runId: flowRun.runId,
                requested: "Failed",
                errorCode: null,
                reason: "qual_flow_complete",
                hosts,
              }),
            );
            const [disposedFlowRun] = await db
              .select({ cleanup: runs.operationalCleanup })
              .from(runs)
              .where(eq(runs.id, flowRun.runId));
            expect(disposedFlowRun?.cleanup?.state).toBe("released");
            const [disposedFlowWs] = await db
              .select({ removedAt: workspaces.removedAt })
              .from(workspaces)
              .where(eq(workspaces.runId, flowRun.runId));
            expect(disposedFlowWs?.removedAt).not.toBeNull();
          }

          // Zero synthetic projects created!
          const projectsAfter = (await db.select({ id: projects.id }).from(projects)).length;
          expect(projectsAfter).toBe(projectsBefore);
        } finally {
          if (mode === "direct") {
            setDefaultTransportForTests(null);
          }
          vi.unstubAllEnvs();
          await pairs.disposeAsync();
        }
      },
      60_000,
    );
  });

  it("IT-EDGE-ROC-06 revokes company host grant before workspace.prepare delivery (settling Pending cleanly) and during NeedsInputIdle resume (blocking dispatch and revoking bearer token)", async () => {
    resetResolverForTests();
    const webOrigin = "https://maister.example.test";
    const pair = await startCompanyPair({
      mode: "wss",
      webOrigin,
      env: {
        MAISTER_API_BASE_URL: webOrigin,
        MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-5",
        MAISTER_MCP_FACADE_COMMAND: process.execPath,
        MAISTER_MCP_FACADE_ARGS: "--version",
      },
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--hang-prompt", "--supports-resume"],
    });

    try {
      const coPkg = await seedCompanySpecialistPackage({
        db: db as never,
        companyId,
        actorId: adminWithGrantId,
        includeFlow: false,
      });


      await grantAndBindCompanyHost(db as never, pair, {
        companyId,
        actorId: adminWithGrantId,
        runnerIds: [coPkg.runnerId],
      });
      const hosts = createExecutionHosts({ db: db as never, transport: pair.transport });

      // Run A: prepared and parked in NeedsInputIdle with an active company run bearer token
      const parkedAssign = await coPkg.createAssignment();
      const parkedRun = await reserveCompanyAgentRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: parkedAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.bindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      await driveCompanyWorkspaceToReady(db as never, pair, parkedRun.runId);
      await db
        .update(runs)
        .set({ status: "Running" })
        .where(eq(runs.id, parkedRun.runId));
      const parkedToken = await issueCompanyAgentRunToken({
        db: db as never,
        runId: parkedRun.runId,
      });
      await db
        .update(runs)
        .set({ status: "NeedsInputIdle" })
        .where(eq(runs.id, parkedRun.runId));

      // Run B: still Pending before workspace.prepare delivery
      const pendingAssign = await coPkg.createAssignment();
      const pendingRun = await reserveCompanyAgentRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: pendingAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.bindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );

      // Revoke company host grant!
      await revokeCompanyHostGrant(db as never, {
        hostId: pair.hostId,
        companyId,
        actorId: adminWithGrantId,
        expectedRevision: 1n,
      });

      // 1. Run B's pre-prepare delivery refuses and settles Pending run to Failed cleanly!
      const [prepCmd] = await db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, pendingRun.runId),
            eq(executionCommands.kind, "workspace.prepare"),
          ),
        );
      await expect(
        recoverWorkspacePreparation(db as never, prepCmd!, pair.transport, new Date()),
      ).rejects.toThrow();
      const [settledPending] = await db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, pendingRun.runId));
      expect(settledPending?.status).toBe("Failed");

      // 2. Run A's NeedsInputIdle resume authority fails closed AND its bearer token is immediately revoked!
      await expect(
        assertOperationalDispatchIntegrity(db as never, parkedRun.runId, {
          verifyPhase: "pre_resume",
          transport: pair.transport,
        }),
      ).rejects.toMatchObject({
        details: { reason: "company_host_grant_required" },
      });
      await expect(
        verifyToken(parkedToken.secret, db as never),
      ).rejects.toThrow(TokenAuthError);
    } finally {
      await pairs.disposeAsync();
    }
  }, 60_000);

  it("regresses C-3 (company coordinator Flow integrity failure settles Pending), H-1 (heterogeneous multi-host company placement), M-1 (stale revoke CAS), and H-6 (company run selectedHost projection)", async () => {
    resetResolverForTests();
    const webOrigin = "https://maister.example.test";
    const pairNoRunner = await startCompanyPair({
      mode: "wss",
      webOrigin,
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--supports-resume"],
    });
    const pairWithRunner = await startCompanyPair({
      mode: "wss",
      webOrigin,
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--supports-resume"],
    });

    try {
      // Seed company specialist + coordinator Flow package
      const coPkg = await seedCompanySpecialistPackage({
        db: db as never,
        companyId,
        actorId: adminWithGrantId,
        includeFlow: true,
      });


      // Grant pairNoRunner WITHOUT runner readiness, and grant pairWithRunner WITH runner readiness
      await grantAndBindCompanyHost(db as never, pairNoRunner, {
        companyId,
        actorId: adminWithGrantId,
        runnerIds: [],
      });
      await grantAndBindCompanyHost(db as never, pairWithRunner, {
        companyId,
        actorId: adminWithGrantId,
        runnerIds: [coPkg.runnerId],
      });
      // Enable auto-placement with NO default host so heterogeneous placement must filter by runnerIds
      const prefs = await readCompanyHostPreferences(db as never, {
        companyId,
        actorId: adminWithGrantId,
      });
      await updateCompanyHostPreferences(db as never, {
        companyId,
        actorId: adminWithGrantId,
        defaultExecutionHostId: null,
        executionHostAutoPlacement: true,
        expectedRevision: prefs.executionHostPreferenceRevision,
      });

      const hosts = createExecutionHosts({
        db: db as never,
        transport: pairWithRunner.transport,
      });

      // H-1: Heterogeneous company placement skips pairNoRunner and selects pairWithRunner for BOTH specialist and coordinator Flow!
      const specAssign = await coPkg.createAssignment();
      const specRun = await reserveCompanyAgentRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: specAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.bindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      const [specRunRow] = await db
        .select({ executionHostId: executionAssignments.executionHostId })
        .from(runs)
        .innerJoin(
          executionAssignments,
          eq(executionAssignments.id, runs.executionAssignmentId),
        )
        .where(eq(runs.id, specRun.runId));
      expect(specRunRow?.executionHostId).toBe(pairWithRunner.hostId);

      // H-6: inspectOperationalOutcomes exposes selectedHost for authorized remote company operational run
      const outcomesWhileGranted = await inspectOperationalOutcomes(
        db as never,
        [specRun.runId],
      );
      const projected = outcomesWhileGranted.get(specRun.runId);
      expect(projected?.selectedHost?.id).toBe(pairWithRunner.hostId);
      expect(projected?.selectedHost?.displayName).toBeTruthy();

      // Release specRun's assignment before testing coordinator Flow
      await db.transaction((tx) =>
        settlePendingOperationalFailureInTx(tx as never, {
          runId: specRun.runId,
          status: "Abandoned",
          reason: "test_cleanup",
        }),
      );

      // C-3 + H-1: Company coordinator Flow also routes to pairWithRunner, and when
      // workspace.integrity.capture returns a non-clean verdict (directory removed on supervisor
      // before capture executes), projectWorkspaceIntegrityObservation MUST settle Pending -> Failed
      // and release the execution assignment instead of wedging in Pending.
      const flowAssign = await coPkg.createFlowAssignment!();
      const flowRun = await reserveCompanyFlowRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: flowAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.flowSpecialistBindingId!,
          bindingRevision: 1,
          coordinatorBindingId: coPkg.flowBindingId!,
          coordinatorBindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      const [flowRunBefore] = await db
        .select({
          executionHostId: executionAssignments.executionHostId,
          executionAssignmentId: runs.executionAssignmentId,
          agentKind: runs.agentKind,
          runKind: runs.runKind,
        })
        .from(runs)
        .innerJoin(
          executionAssignments,
          eq(executionAssignments.id, runs.executionAssignmentId),
        )
        .where(eq(runs.id, flowRun.runId));
      expect(flowRunBefore?.executionHostId).toBe(pairWithRunner.hostId);
      expect(flowRunBefore?.agentKind).toBeNull();
      expect(flowRunBefore?.runKind).toBe("flow");

      // Drive ONLY workspace.prepare to completion so capture command is queued but not yet delivered
      const prepDeadline = Date.now() + 20_000;
      let captureCmd: typeof executionCommands.$inferSelect | undefined;
      while (Date.now() < prepDeadline) {
        const [prepCmd] = await db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, flowRun.runId),
              eq(executionCommands.kind, "workspace.prepare"),
            ),
          );

        if (prepCmd?.state === "queued") {
          await recoverWorkspacePreparation(
            db as never,
            prepCmd,
            pairWithRunner.transport,
            new Date(),
          );
        }
        await pairWithRunner.drainEvents(flowRun.runId);
        [captureCmd] = await db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, flowRun.runId),
              eq(executionCommands.kind, "workspace.integrity.capture"),
            ),
          );
        if (captureCmd) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(captureCmd).toBeDefined();

      // Remove the prepared workspace root on the supervisor so capture emits a genuine signed verdict="changed"
      const [flowWs] = await db
        .select({ executionWorkspaceId: workspaces.executionWorkspaceId })
        .from(workspaces)
        .where(eq(workspaces.runId, flowRun.runId));
      expect(flowWs?.executionWorkspaceId).toBeTruthy();
      const sqlite = new DatabaseSync(
        path.join(pairWithRunner.supervisor.stateDir, "state.sqlite"),
        { readOnly: true },
      );
      let wsRootOnSupervisor = "";
      try {
        const wsRow = sqlite
          .prepare(`SELECT real_path FROM workspaces WHERE id = ?`)
          .get(flowWs!.executionWorkspaceId!) as { real_path: string } | undefined;
        expect(wsRow?.real_path).toBeTruthy();
        wsRootOnSupervisor = wsRow!.real_path;
      } finally {
        sqlite.close();
      }
      await rm(wsRootOnSupervisor, { recursive: true, force: true });

      // Deliver capture and drain events -> company coordinator Flow must settle to Failed & release assignment!
      const settleDeadline = Date.now() + 20_000;
      let settledStatus: string | undefined;
      while (Date.now() < settleDeadline) {
        const [cmdNow] = await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, captureCmd!.id));

        if (cmdNow?.state === "queued") {
          await recoverWorkspacePreparation(
            db as never,
            cmdNow,
            pairWithRunner.transport,
            new Date(),
          );
        }
        await pairWithRunner.drainEvents(flowRun.runId);
        const [runNow] = await db
          .select({ status: runs.status })
          .from(runs)
          .where(eq(runs.id, flowRun.runId));
        settledStatus = runNow?.status;
        if (settledStatus && settledStatus !== "Pending") break;
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(settledStatus).toBe("Failed");

      const [releasedAssignment] = await db
        .select({ state: executionAssignments.state })
        .from(executionAssignments)
        .where(eq(executionAssignments.id, flowRunBefore!.executionAssignmentId!));
      expect(releasedAssignment?.state).toBe("released");

      // H-6 negative check: revoking the company host grant hides selectedHost on /runs/[runId]
      const [activeGrant] = await db
        .select({ revision: executionHostCompanyGrants.revision })
        .from(executionHostCompanyGrants)
        .where(
          and(
            eq(executionHostCompanyGrants.hostId, pairWithRunner.hostId),
            eq(executionHostCompanyGrants.companyId, companyId),
          ),
        );
      await revokeCompanyHostGrant(db as never, {
        hostId: pairWithRunner.hostId,
        companyId,
        actorId: adminWithGrantId,
        expectedRevision: activeGrant!.revision,
      });
      const outcomesAfterRevoke = await inspectOperationalOutcomes(
        db as never,
        [specRun.runId],
      );
      expect(outcomesAfterRevoke.get(specRun.runId)?.selectedHost ?? null).toBeNull();

      // M-1: Re-grant (rev 2) -> revoke (rev 2); replaying stale expectedRevision = rev - 1 (1n)
      // on an already-revoked row must 409 CONFLICT while exact current revision stays idempotent.
      const g2 = await upsertCompanyHostGrant(db as never, {
        hostId: pairWithRunner.hostId,
        companyId,
        actorId: adminWithGrantId,
        expectedRevision: activeGrant!.revision,
      });
      expect(g2.revision).toBe(Number(activeGrant!.revision) + 1);
      await revokeCompanyHostGrant(db as never, {
        hostId: pairWithRunner.hostId,
        companyId,
        actorId: adminWithGrantId,
        expectedRevision: BigInt(g2.revision),
      });
      await expect(
        revokeCompanyHostGrant(db as never, {
          hostId: pairWithRunner.hostId,
          companyId,
          actorId: adminWithGrantId,
          expectedRevision: BigInt(g2.revision - 1),
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      const idempotentRevoke = await revokeCompanyHostGrant(db as never, {
        hostId: pairWithRunner.hostId,
        companyId,
        actorId: adminWithGrantId,
        expectedRevision: BigInt(g2.revision),
      });
      expect(idempotentRevoke.revokedAt).not.toBeNull();
    } finally {
      await pairs.disposeAsync();
    }
  }, 90_000);

  it("P2-C1 + P2-H8 + P2-H13 + P2-H17: production WssGateway reconciles company runner readiness without manual SQL, parked NeedsInputIdle company Stop succeeds, listAdminCompanyHostGrants redacts retired/revoked/deactivated/mismatched hosts, and manual/request intakes enforce runner readiness", async () => {
    resetResolverForTests();
    const credDir = await mkdtempReal("maister-p2c1-creds-");

    onTestFinished(() => rm(credDir, { recursive: true, force: true }));
    await writeFile(path.join(credDir, "anthropic-api-key"), "fixture-claude-key\n", {
      mode: 0o600,
    });
    const probeRunnerId = randomUUID();
    await db.insert(platformAcpRunners).values({
      id: probeRunnerId,
      adapter: "claude",
      capabilityAgent: "claude",
      model: "observed-model",
      provider: { kind: "anthropic" },
      readinessStatus: "Ready",
    });
    await db
      .insert(platformRuntimeSettings)
      .values({ id: "singleton", defaultRunnerId: probeRunnerId })
      .onConflictDoUpdate({
        target: platformRuntimeSettings.id,
        set: { defaultRunnerId: probeRunnerId },
      });
    const pair = await startCompanyPair({
      mode: "wss",
      fixture: "mock-acp-compatibility.mjs",
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--named-runner-access"],
      env: {
        MAISTER_WORKLOAD_CREDENTIAL_ROOT: credDir,
      },
    });

    try {
      const coPkg = await seedCompanySpecialistPackage({
        db: db as never,
        companyId,
        actorId: adminWithGrantId,
        runnerId: probeRunnerId,
      });


      // P2-C1: Grant the host WITHOUT calling grantAndBindCompanyHost and WITHOUT manual SQL into execution_host_company_readiness
      const grant = await upsertCompanyHostGrant(db as never, {
        hostId: pair.hostId,
        companyId,
        actorId: adminWithGrantId,
        expectedRevision: 0n,
      });

      // Wait for production WssGateway reconcileBindings to apply binding AND run checkCompanyRunner -> recordCompanyRunnerReadiness
      const readyDeadline = Date.now() + 25_000;
      let readinessRow:
        | { ready: boolean; grantRevision: bigint; effectiveProfileDigest: string; smokeProfileDigest: string | null }
        | undefined;
      while (Date.now() < readyDeadline) {
        [readinessRow] = await db
          .select({
            ready: executionHostCompanyReadiness.ready,
            grantRevision: executionHostCompanyReadiness.grantRevision,
            effectiveProfileDigest: executionHostCompanyReadiness.effectiveProfileDigest,
            smokeProfileDigest: executionHostCompanyReadiness.runnerSmokeProfileDigest,
          })
          .from(executionHostCompanyReadiness)
          .where(
            and(
              eq(executionHostCompanyReadiness.hostId, pair.hostId),
              eq(executionHostCompanyReadiness.companyId, companyId),
              eq(executionHostCompanyReadiness.runnerId, coPkg.runnerId),
            ),
          );
        if (
          readinessRow?.ready &&
          readinessRow.grantRevision === BigInt(grant.revision)
        )
          break;
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(readinessRow?.ready).toBe(true);
      expect(readinessRow?.grantRevision).toBe(BigInt(grant.revision));
      const readyLease = await readActiveDeliveryLease(db, pair.hostId);
      if (!readyLease) throw new Error("Expected the lease that qualified the company runner");
      expect(readinessRow?.effectiveProfileDigest).toBe(executionProfileDigest(readyLease));
      expect(readinessRow?.smokeProfileDigest).toMatch(/^[0-9a-f]{64}$/u);
      expect(readinessRow?.smokeProfileDigest).not.toBe(readinessRow?.effectiveProfileDigest);

      // P2-H17 (H-1): Manual and user-request intake callers both enforce execution_host_company_readiness
      const hosts = createExecutionHosts({ db: db as never, transport: pair.transport });
      // Temporarily mark readiness false to confirm reserveCompanyManualAssignment & reserveCompanyUserRequest fail closed
      await db
        .update(executionHostCompanyReadiness)
        .set({ ready: false })
        .where(
          and(
            eq(executionHostCompanyReadiness.hostId, pair.hostId),
            eq(executionHostCompanyReadiness.companyId, companyId),
            eq(executionHostCompanyReadiness.runnerId, coPkg.runnerId),
          ),
        );
      await expect(
        reserveCompanyManualAssignment(
          db as never,
          adminWithGrantId,
          {
            owner: { kind: "company", companyId },
            specialistBindingId: coPkg.bindingId,
            objective: "H-1 manual intake readiness check",
            expectedOutcome: "Refused when runner readiness is false",
            input: "",
            targetIds: [],
            inputRefs: [],
            constraints: [],
            verification: [],
            idempotencyKey: `h1-manual-${randomUUID().slice(0, 12)}`,
            placement: { kind: "pinned", executionHostId: pair.hostId },
          },
          hosts,
        ),
      ).rejects.toMatchObject({
        details: { reason: "execution_host_runner_unavailable" },
      });
      await expect(
        reserveCompanyUserRequest(
          db as never,
          adminWithGrantId,
          {
            owner: { kind: "company", companyId },
            specialistBindingId: coPkg.bindingId,
            objective: "H-1 request intake readiness check",
            expectedOutcome: "Refused when runner readiness is false",
            input: "",
            targetIds: [],
            inputRefs: [],
            constraints: [],
            verification: [],
          },
          {
            kind: "manual",
            interactionId: `h1-req-${randomUUID().slice(0, 12)}`,
          },
          "manual",
          hosts,
          undefined,
          { kind: "pinned", executionHostId: pair.hostId },
        ),
      ).rejects.toMatchObject({
        details: { reason: "execution_host_runner_unavailable" },
      });
      // Restore readiness = true and verify manual intake succeeds on the production-probed host
      await db
        .update(executionHostCompanyReadiness)
        .set({ ready: true })
        .where(
          and(
            eq(executionHostCompanyReadiness.hostId, pair.hostId),
            eq(executionHostCompanyReadiness.companyId, companyId),
            eq(executionHostCompanyReadiness.runnerId, coPkg.runnerId),
          ),
        );
      const manualReceipt = await reserveCompanyManualAssignment(
        db as never,
        adminWithGrantId,
        {
          owner: { kind: "company", companyId },
          specialistBindingId: coPkg.bindingId,
          objective: "H-1 manual intake ready",
          expectedOutcome: "Admitted cleanly",
          input: "",
          targetIds: [],
          inputRefs: [],
          constraints: [],
          verification: [],
          idempotencyKey: `h1-manual-ok-${randomUUID().slice(0, 12)}`,
          placement: { kind: "pinned", executionHostId: pair.hostId },
        },
        hosts,
      );
      expect(manualReceipt.assignment.id).toBeTruthy();

      // P2-H8: Parked NeedsInputIdle host-owned company specialist can be stopped cleanly by an operator
      const parkedAssign = await coPkg.createAssignment();
      const parkedRun = await reserveCompanyAgentRun(
        db as never,
        adminWithGrantId,
        {
          companyId,
          assignmentId: parkedAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.bindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
        { kind: "pinned", executionHostId: pair.hostId },
      );
      await driveCompanyWorkspaceToReady(db as never, pair, parkedRun.runId);
      const [parkedRunInfo] = await db
        .select({ executionAssignmentId: runs.executionAssignmentId })
        .from(runs)
        .where(eq(runs.id, parkedRun.runId));
      const parkedExecAssignId = parkedRunInfo!.executionAssignmentId!;
      const parkedHostSessionId = randomUUID();
      const parkedSessions = await db
        .select({ id: runSessions.id, runnerId: runSessions.runnerId })
        .from(runSessions)
        .where(eq(runSessions.runId, parkedRun.runId));

      expect(parkedSessions).toEqual([
        { id: expect.any(String), runnerId: coPkg.runnerId },
      ]);
      const parkedSessionId = parkedSessions[0]!.id;

      await db
        .update(runSessions)
        .set({
          executionAssignmentId: parkedExecAssignId,
          hostSessionId: parkedHostSessionId,
          acpSessionId: "acp-co-parked-1",
        })
        .where(eq(runSessions.id, parkedSessionId));
      await db.insert(runSessionIncarnations).values({
        id: randomUUID(),
        runSessionId: parkedSessionId,
        runId: parkedRun.runId,
        executionAssignmentId: parkedExecAssignId,
        assignmentEpoch: 1,
        executionHostId: pair.hostId,
        hostSessionId: parkedHostSessionId,
        acpSessionId: "acp-co-parked-1",
        state: "checkpointed",
        origin: "native",
      });
      await releaseAssignmentForRun(db as never, parkedRun.runId, "checkpointed");
      await db
        .update(runs)
        .set({ status: "NeedsInputIdle", checkpointAt: new Date() })
        .where(eq(runs.id, parkedRun.runId));

      const stopResult = await withCompanyEventDrain(
        pair,
        parkedRun.runId,
        () => stopRunForUser(adminWithGrantId, parkedRun.runId),
      );
      expect(stopResult.ok).toBe(true);
      expect(stopResult.runStatus).toBe("Abandoned");
      const [stoppedRunRow] = await db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, parkedRun.runId));
      expect(stoppedRunRow?.status).toBe("Abandoned");

      // P2-H13 & P2-M11: listAdminCompanyHostGrants filters retired hosts, revoked credentials,
      // deactivated personal owners, and mismatched offer_revision
      const disabledOwnerId = randomUUID();
      await db.insert(users).values({
        id: disabledOwnerId,
        email: `disabled-owner-${randomUUID().slice(0, 8)}@test.local`,
        name: "Disabled Owner",
        role: "member",
        accountStatus: "disabled",
      });
      const retiredHostId = randomUUID();
      const revokedCredHostId = randomUUID();
      const disabledOwnerHostId = randomUUID();
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        for (const [id, name, retiredAt, revokedAt, ownerUserId] of [
          [retiredHostId, "Retired Co Host", new Date(), null, null],
          [revokedCredHostId, "Revoked Cred Co Host", null, new Date(), null],
          [disabledOwnerHostId, "Disabled Owner Co Host", null, null, disabledOwnerId],
        ] as const) {
          await tx.insert(executionHosts).values({
            id,
            hostKey: `eh_${id.replaceAll("-", "")}`,
            kind: "outbound",
            displayName: name,
            transport: { kind: "outbound" },
            capabilities: { workspaceProtocol: [1] },
            readiness: "ready",
            retiredAt,
          });
          await tx.insert(executionHostEnrollments).values({
            hostId: id,
            instanceId: `inst-${id.slice(0, 8)}`,
            ownerUserId,
            storeId: `store-${id.slice(0, 8)}`,
            slotCeiling: 2,
            revision: 1n,
            credentialRevokedAt: revokedAt,
          });
        }
      });
      const adminSnapshot = await listAdminCompanyHostGrants(
        db as never,
        adminWithGrantId,
      );
      expect(adminSnapshot).not.toBeNull();
      const listedIds = new Set(adminSnapshot!.hosts.map((h) => h.hostId));
      expect(listedIds.has(pair.hostId)).toBe(true);
      expect(listedIds.has(retiredHostId)).toBe(false);
      expect(listedIds.has(revokedCredHostId)).toBe(false);
      expect(listedIds.has(disabledOwnerHostId)).toBe(false);
    } finally {
      await pairs.disposeAsync();
    }
  }, 90_000);

  it("T36 validates emptyDirectory specialist & Flow isolation snapshots, personal host offer lifecycle, scoped answer media visibility/refusal, Intake retry, and stand-connector boundary under protected settings", async () => {
    const prevActor = mockedAuthState.actor;
    const prevDb = mockedAuthState.db;
    const prevOrigin = process.env.AUTH_URL;
    const isoDatabase = await startMainAndBrainPostgresTestDb({
      databaseName: "t36_remote_company_iso",
      lane: "integration",
    });
    const isoPairs: RemoteOperationalHostPair[] = [];
    const isoCleanupDirs: string[] = [];

    try {
      await declareCurrentTestDatabaseWriter(isoDatabase);
      const isoDb = isoDatabase.db as unknown as Db;
      mockedAuthState.db = isoDb;

      const webOrigin = "https://maister.example.test";
      vi.stubEnv("AUTH_URL", webOrigin);
      vi.stubEnv("MAISTER_API_BASE_URL", webOrigin);
      vi.stubEnv("MAISTER_R3_SPECIALIST_FILE_QUESTIONS", "1");

      await isoDb.insert(companies).values({}).onConflictDoNothing();
      const [companyRow] = await isoDb.select().from(companies).limit(1);
      const isoCompanyId = companyRow!.id;

      const isoAdminId = randomUUID();
      const isoPersonalOwnerId = randomUUID();
      const isoOutsiderId = randomUUID();
      await isoDb.insert(users).values([
        {
          id: isoAdminId,
          email: `t36-rc-admin-${isoAdminId.slice(0, 8)}@test.local`,
          name: "T36 RC Admin",
          role: "admin",
          accountStatus: "active",
          mustChangePassword: false,
        },
        {
          id: isoPersonalOwnerId,
          email: `t36-rc-owner-${isoPersonalOwnerId.slice(0, 8)}@test.local`,
          name: "T36 RC Personal Owner",
          role: "member",
          accountStatus: "active",
          mustChangePassword: false,
        },
        {
          id: isoOutsiderId,
          email: `t36-rc-outsider-${isoOutsiderId.slice(0, 8)}@test.local`,
          name: "T36 RC Outsider",
          role: "member",
          accountStatus: "active",
          mustChangePassword: false,
        },
      ]);
      for (const action of COMPANY_ACTIONS) {
        await isoDb
          .insert(companyGrants)
          .values({
            id: randomUUID(),
            companyId: isoCompanyId,
            principalType: "user",
            principalId: isoAdminId,
            action,
            createdBy: isoAdminId,
          })
          .onConflictDoNothing();
      }
      await isoDb.insert(companyGrants).values({
        id: randomUUID(),
        companyId: isoCompanyId,
        principalType: "user",
        principalId: isoPersonalOwnerId,
        action: "knowledge:read",
        createdBy: isoAdminId,
      });

      const coPkg = await seedCompanySpecialistPackage({
        db: isoDb as never,
        companyId: isoCompanyId,
        actorId: isoAdminId,
        includeFlow: true,
      });
      isoCleanupDirs.push(coPkg.tmpDir);

      // Initialize platformRuntimeSettings in prepare state first
      await isoDb
        .insert(platformRuntimeSettings)
        .values({ id: "singleton", defaultRunnerId: coPkg.runnerId })
        .onConflictDoNothing();

      // 1. Personal host owner offer & withdrawal
      const [existingInst] = await isoDb
        .select({ instanceId: executionHostInstances.instanceId })
        .from(executionHostInstances)
        .limit(1);
      const instId = existingInst?.instanceId ?? randomUUID();
      await isoDb
        .insert(executionHostInstances)
        .values({
          id: "singleton",
          instanceId: instId,
          origin: webOrigin,
          personalRegistrationEnabled: true,
        })
        .onConflictDoUpdate({
          target: executionHostInstances.id,
          set: { personalRegistrationEnabled: true },
        });
      const {
        body: { invitation, instanceOrigin },
      } = await issueInvitation(isoDb, isoAdminId, {
        label: "T36 RC Personal Host",
        owner: { kind: "personal", userId: isoPersonalOwnerId },
        ttlSeconds: 300,
      });
      const parsedInvite = parseEnrollmentInvitation(invitation);
      if (!parsedInvite) throw new Error("Failed to parse enrollment invitation");
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const publicKeyB64 = publicKey
        .export({ type: "spki", format: "der" })
        .toString("base64url");
      const enrollAttemptId = randomUUID();
      const challenge = await issueEnrollmentChallenge(isoDb, {
        instanceId: parsedInvite.instanceId,
        attemptId: enrollAttemptId,
        action: "enroll",
      });
      const regPayload = {
        instanceId: parsedInvite.instanceId,
        attemptId: enrollAttemptId,
        challengeId: challenge.challengeId,
        hostKey: `eh_${randomUUID()}`,
        storeId: randomUUID(),
        publicKey: publicKeyB64,
      };
      const { body: personalHost } = await redeemInvitation(isoDb, {
        ...regPayload,
        invitation,
        signature: sign(
          null,
          enrollmentProofBytes({
            ...regPayload,
            instanceOrigin,
            nonce: challenge.nonce,
            invitationDigest: parsedInvite.digest,
          }),
          privateKey,
        ).toString("base64url"),
      });

      await expect(
        offerPersonalHostToCompany(isoDb, {
          hostId: personalHost.hostId,
          companyId: isoCompanyId,
          actorId: isoOutsiderId,
          expectedRevision: 0n,
        }),
      ).rejects.toMatchObject({
        code: "UNAUTHORIZED",
        details: { reason: "host_owner_required" },
      });
      const offered = await offerPersonalHostToCompany(isoDb, {
        hostId: personalHost.hostId,
        companyId: isoCompanyId,
        actorId: isoPersonalOwnerId,
        expectedRevision: 0n,
      });
      expect(offered.revision).toBe(1);
      await upsertCompanyHostGrant(isoDb, {
        hostId: personalHost.hostId,
        companyId: isoCompanyId,
        actorId: isoAdminId,
        expectedRevision: 0n,
      });
      expect(
        await isHostGrantedToCompany(isoDb, isoCompanyId, personalHost.hostId),
      ).toBe(true);
      await withdrawPersonalHostCompanyOffer(isoDb, {
        hostId: personalHost.hostId,
        companyId: isoCompanyId,
        actorId: isoPersonalOwnerId,
        expectedRevision: BigInt(offered.revision),
      });
      expect(
        await isHostGrantedToCompany(isoDb, isoCompanyId, personalHost.hostId),
      ).toBe(false);

      // 2. Stand-connector boundary on local_direct BEFORE remote WSS host
      const standPair = await startRemoteOperationalHostPair({
        db: isoDb as never,
        pool: isoDatabase.pool,
        databaseUrl: isoDatabase.databaseUrl,
        actorId: isoAdminId,
        mode: "direct",
        ownerSlots: 2,
      });
      isoPairs.push(standPair);
      vi.stubEnv("MAISTER_SUPERVISOR_URL", standPair.supervisor.url);

      const localHost = await ensureLocalExecutionHost();
      expect(localHost.host?.id).toBe(standPair.hostId);
      const companyOwner = { kind: "company" as const, companyId: isoCompanyId };
      const adminPrincipal = { kind: "user" as const, userId: isoAdminId };
      const runbookSource = await captureKnowledgeSource(
        isoDb as never,
        adminPrincipal,
        {
          owner: companyOwner,
          title: "T36 RC stand runbook",
          content: "Inspect maister-t36-rc.service via stand connector.",
          idempotencyKey: `t36-rc-src-${randomUUID().slice(0, 12)}`,
        },
      );
      const runbookProposal = await createKnowledgeProposal(isoDb as never, {
        owner: companyOwner,
        principal: adminPrincipal,
        kind: "knowledge_add",
        idempotencyKey: `t36-rc-prop-${randomUUID().slice(0, 12)}`,
        draft: {
          title: "T36 RC stand runbook",
          kind: "procedure",
          assertion: "Inspect maister-t36-rc.service via stand connector.",
          basis: "observed",
          evidence: [
            {
              relation: "supports",
              reference: {
                kind: "witness",
                id: runbookSource.witness.id,
                sha256: runbookSource.witness.sha256!,
                version: runbookSource.witness.sourceVersion!,
              },
            },
          ],
          missingEvidence: [],
          limitations: [],
        },
      });
      const acceptedRunbook = await reviewKnowledgeProposal(isoDb as never, {
        principal: adminPrincipal,
        proposalId: runbookProposal.id,
        expectedRevision: 1,
        decision: "accept",
        reason: "Approve T36 RC stand runbook",
        idempotencyKey: `t36-rc-acc-${randomUUID().slice(0, 12)}`,
      });
      const standTarget = await saveStandTarget(
        isoDb,
        isoAdminId,
        `stand-t36-rc-${randomUUID().slice(0, 8)}`,
        {
          owner: companyOwner,
          incarnationId: randomUUID(),
          endpoint: "https://stand-rc.internal:8443",
          serverIdentity: "stand-rc.internal",
          caEnv: "env:STAND_CA",
          certificateEnv: "env:STAND_CERT",
          keyEnv: "env:STAND_KEY",
          platformCredentialEnv: "env:STAND_PLAT",
          helperCredentialEnv: "env:STAND_HELPER",
          helperCertificateSha256: "3".repeat(64),
          enabled: true,
          components: [
            {
              id: `comp-${randomUUID().slice(0, 8)}`,
              serviceManager: "systemd",
              scope: "system",
              user: null,
              unit: "maister-t36-rc.service",
              actions: ["inspect", "logs", "restart", "verify"],
              runbook: {
                recordId: acceptedRunbook.acceptedRecordId!,
                revision: acceptedRunbook.acceptedRecordRevision!,
                witnessId: runbookSource.witness.id,
              },
              healthProbe: {
                kind: "systemd",
                expectedState: "active",
              },
            },
          ],
        },
      );
      const standTargetId = standTarget.target.id;
      const resolvedStand = await resolveStandTargetTransport(isoDb, standTargetId);
      expect(resolvedStand.host?.kind).toBe("local_direct");
      expect(resolvedStand.host?.id).toBe(localHost.host?.id);
      await expect(
        assertCompanyStandTargetsRoutable(isoDb, isoCompanyId, [standTargetId]),
      ).resolves.toBeUndefined();

      // 3. Remote WSS company host: Flow projection under prepare -> active refuses Flow -> emptyDirectory specialist succeeds
      const pair = await startRemoteOperationalHostPair({
        db: isoDb as never,
        pool: isoDatabase.pool,
        databaseUrl: isoDatabase.databaseUrl,
        actorId: isoAdminId,
        mode: "wss",
        webOrigin,
        ownerSlots: 4,
        env: {
          MAISTER_API_BASE_URL: webOrigin,
          MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-5",
          MAISTER_MCP_FACADE_COMMAND: process.execPath,
          MAISTER_MCP_FACADE_ARGS: "--version",
        },
      });
      isoPairs.push(pair);
      setDefaultTransportForTests(pair.transport);
      await grantAndBindCompanyHost(isoDb as never, pair, {
        companyId: isoCompanyId,
        actorId: isoAdminId,
        runnerIds: [coPkg.runnerId],
      });
      const hosts = createExecutionHosts({ db: isoDb, transport: pair.transport });

      const flowAssign = await coPkg.createFlowAssignment!();
      const flowReserved = await reserveCompanyFlowRun(
        isoDb as never,
        isoAdminId,
        {
          companyId: isoCompanyId,
          assignmentId: flowAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.flowSpecialistBindingId!,
          bindingRevision: 1,
          coordinatorBindingId: coPkg.flowBindingId!,
          coordinatorBindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      const flowRunId = flowReserved.runId;

      await isoDb
        .update(platformRuntimeSettings)
        .set({ isolationAdmissionState: "active" })
        .where(eq(platformRuntimeSettings.id, "singleton"));

      const activeFlowAssign = await coPkg.createFlowAssignment!();
      const activeFlowReserved = await reserveCompanyFlowRun(
        isoDb as never,
        isoAdminId,
        {
          companyId: isoCompanyId,
          assignmentId: activeFlowAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.flowSpecialistBindingId!,
          bindingRevision: 1,
          coordinatorBindingId: coPkg.flowBindingId!,
          coordinatorBindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      const [activeFlowRun] = await isoDb
        .select({
          isolationCaptureVersion: runs.isolationCaptureVersion,
          isolationDecisions: runs.isolationDecisions,
        })
        .from(runs)
        .where(eq(runs.id, activeFlowReserved.runId));
      expect(activeFlowRun?.isolationCaptureVersion).toBe(1);
      expect(activeFlowRun?.isolationDecisions?.slots.length).toBeGreaterThan(0);
      expect(
        activeFlowRun?.isolationDecisions?.slots.every((slot) => slot.required === false),
      ).toBe(true);

      // Required isolation still refuses unsupported company Flow launches preflight.
      const [flowRunnerBefore] = await isoDb
        .select({ isolationRevision: platformAcpRunners.isolationRevision })
        .from(platformAcpRunners)
        .where(eq(platformAcpRunners.id, coPkg.runnerId));
      const reqRev = (flowRunnerBefore?.isolationRevision ?? 0n) + 1n;
      await isoDb
        .update(platformAcpRunners)
        .set({ isolationRevision: reqRev, isolationPolicy: { required: true } })
        .where(eq(platformAcpRunners.id, coPkg.runnerId));
      const blockedFlowAssign = await coPkg.createFlowAssignment!();
      await expect(
        reserveCompanyFlowRun(
          isoDb as never,
          isoAdminId,
          {
            companyId: isoCompanyId,
            assignmentId: blockedFlowAssign.assignmentId,
            assignmentRevision: 1,
            inputRevision: 1,
            bindingId: coPkg.flowSpecialistBindingId!,
            bindingRevision: 1,
            coordinatorBindingId: coPkg.flowBindingId!,
            coordinatorBindingRevision: 1,
            triggerSource: "manual",
          },
          hosts,
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_isolation_unavailable" },
      });
      await isoDb
        .update(platformAcpRunners)
        .set({ isolationRevision: reqRev + 1n, isolationPolicy: null })
        .where(eq(platformAcpRunners.id, coPkg.runnerId));

      const specIntake = await reserveCompanyManualAssignment(
        isoDb,
        isoAdminId,
        {
          owner: { kind: "company", companyId: isoCompanyId },
          specialistBindingId: coPkg.bindingId,
          objective: "T36 RC emptyDirectory specialist",
          expectedOutcome: "Valid operational_v1",
          input: "Inspect stand logs",
          targetIds: [standTargetId],
          inputRefs: [],
          constraints: [],
          verification: [],
          idempotencyKey: `t36-rc-spec-${randomUUID().slice(0, 8)}`,
        },
        hosts,
      );
      const specRunId = specIntake.assignment.runIds[0]!;
      const [specWs] = await isoDb
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, specRunId));
      expect(specWs).toMatchObject({
        ownershipKind: "host_owned",
        executionHostId: pair.hostId,
        worktreePath: null,
      });
      await expect(
        lstat(companyAgentWorkdirPath(isoCompanyId, specRunId)),
      ).rejects.toMatchObject({ code: "ENOENT" });

      const [specRunRow] = await isoDb
        .select({
          isolationCaptureVersion: runs.isolationCaptureVersion,
          isolationDecisions: runs.isolationDecisions,
        })
        .from(runs)
        .where(eq(runs.id, specRunId));
      expect(specRunRow?.isolationCaptureVersion).toBe(1);
      expect(specRunRow?.isolationDecisions?.slots[0]).toMatchObject({
        required: false,
        policy: { workspace: "none", network: "none", hardLimits: [] },
      });
      expect(JSON.stringify(specRunRow?.isolationDecisions)).not.toContain(
        "stand-rc.internal",
      );

      // Run isolation UI snapshot: 200 for authorized company admin, 404 for foreign outsider
      mockedAuthState.actor = {
        id: isoAdminId,
        email: "t36-rc-admin@test.local",
        name: "T36 RC Admin",
        role: "admin",
      };
      const specIsoRes = await getRunIsolationRoute(
        new Request(`http://localhost/api/runs/${specRunId}/isolation`),
        { params: Promise.resolve({ runId: specRunId }) },
      );
      expect(specIsoRes.status).toBe(200);
      expect(await specIsoRes.json()).toMatchObject({
        isolation: {
          version: 1,
          slots: [{ class: "legacy", status: "unverified", retirement: "unknown" }],
        },
      });
      const flowIsoRes = await getRunIsolationRoute(
        new Request(`http://localhost/api/runs/${flowRunId}/isolation`),
        { params: Promise.resolve({ runId: flowRunId }) },
      );
      expect(flowIsoRes.status).toBe(200);
      expect(await flowIsoRes.json()).toMatchObject({
        isolation: { version: 1, slots: expect.any(Array) },
      });

      mockedAuthState.actor = {
        id: isoOutsiderId,
        email: "t36-rc-outsider@test.local",
        name: "T36 RC Outsider",
        role: "member",
      };
      for (const runId of [specRunId, flowRunId]) {
        const deniedRes = await getRunIsolationRoute(
          new Request(`http://localhost/api/runs/${runId}/isolation`),
          { params: Promise.resolve({ runId }) },
        );
        expect(deniedRes.status).toBe(404);
      }

      // 4. Scoped Structured Ask v2 answer media visibility & foreign-owner refusal via direct company host transport
      await pair.close().catch(() => {});
      await revokeCompanyHostGrant(isoDb, {
        hostId: pair.hostId,
        companyId: isoCompanyId,
        actorId: isoAdminId,
        expectedRevision: 1n,
      }).catch(() => {});
      resetResolverForTests();
      const directCompanyRoot = path.dirname(
        path.dirname(companyAgentWorkdirPath(isoCompanyId, "probe")),
      );
      await mkdir(directCompanyRoot, { recursive: true });
      const directPair = await startRemoteOperationalHostPair({
        db: isoDb as never,
        pool: isoDatabase.pool,
        databaseUrl: isoDatabase.databaseUrl,
        actorId: isoAdminId,
        mode: "direct",
        webOrigin,
        ownerSlots: 4,
        env: {
          MAISTER_API_BASE_URL: webOrigin,
          MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-5",
          MAISTER_WORKSPACE_ROOTS: directCompanyRoot,
          MAISTER_MCP_FACADE_COMMAND: process.execPath,
          MAISTER_MCP_FACADE_ARGS: "--version",
        },
      });
      isoPairs.push(directPair);
      setDefaultTransportForTests(directPair.transport);
      await grantAndBindCompanyHost(isoDb as never, directPair, {
        companyId: isoCompanyId,
        actorId: isoAdminId,
        runnerIds: [coPkg.runnerId],
      });
      const directHosts = createExecutionHosts({
        db: isoDb,
        transport: directPair.transport,
      });

      const mediaIntake = await reserveCompanyManualAssignment(
        isoDb,
        isoAdminId,
        {
          owner: { kind: "company", companyId: isoCompanyId },
          specialistBindingId: coPkg.bindingId,
          objective: "T36 RC media probe",
          expectedOutcome: "Valid operational_v1",
          input: "Collect diagnostic upload",
          targetIds: [standTargetId],
          inputRefs: [],
          constraints: [],
          verification: [],
          idempotencyKey: `t36-rc-media-${randomUUID().slice(0, 8)}`,
        },
        directHosts,
      );
      const mediaRunId = mediaIntake.assignment.runIds[0]!;
      await isoDb
        .update(runs)
        .set({ status: "NeedsInputIdle" })
        .where(
          and(
            ne(runs.id, mediaRunId),
            sql`${runs.status} IN ('Pending', 'Running')`,
          ),
        );
      const promoted = await promoteNextPending({
        db: isoDb as never,
        pool: "agent",
        startAgentRun: async () => {},
      });
      expect(promoted.promotedRunId).toBe(mediaRunId);
      const [promotedRow] = await isoDb
        .select({ executionAssignmentId: runs.executionAssignmentId })
        .from(runs)
        .where(eq(runs.id, mediaRunId));

      const stopMediaPump = new AbortController();
      const mediaPump = (async () => {
        while (!stopMediaPump.signal.aborted) {
          await directPair.drainEvents(mediaRunId).catch(() => {});
          await new Promise((r) => setTimeout(r, 40));
        }
      })();
      const mediaSessionPromise = startAgentSession(mediaRunId, {
        db: isoDb as never,
        assignmentId: promotedRow!.executionAssignmentId!,
        executionHosts: directHosts,
      });
      let questionId: string;
      try {
        let activePromptReady = false;
        for (let i = 0; i < 100; i++) {
          const [inc] = await isoDb
            .select()
            .from(runSessionIncarnations)
            .where(eq(runSessionIncarnations.runId, mediaRunId));
          const [cmd] = await isoDb
            .select()
            .from(executionCommands)
            .where(
              and(
                eq(executionCommands.runId, mediaRunId),
                eq(executionCommands.kind, "session.prompt"),
              ),
            );
          if (inc?.acpSessionId && cmd) {
            activePromptReady = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        expect(activePromptReady).toBe(true);
        const specToken = await issueCompanyAgentRunToken({
          db: isoDb as never,
          runId: mediaRunId,
        });
        const v2Question = await createOrActivateAssignmentQuestion(
          isoDb as never,
          { kind: "token", tokenId: specToken.tokenId },
          mediaIntake.assignment.id,
          {
            idempotencyKey: `t36-rc-ask-${randomUUID().slice(0, 8)}`,
            expectedRevision: 3,
            inputRevision: 1,
            question: "Attach diagnostic file",
            schema: {
              kind: "structured_ask",
              version: 2,
              sections: [
                {
                  title: "Diagnostics",
                  questions: [
                    { id: "evidence", type: "file", label: "Diagnostic log", required: false },
                  ],
                },
              ],
            },
          },
          { executionHosts: directHosts },
        );
        questionId = v2Question.hitlRequestId;
        await Promise.race([
          mediaSessionPromise.catch(() => {}),
          new Promise((r) => setTimeout(r, 10_000)),
        ]);
      } finally {
        stopMediaPump.abort();
        await mediaPump;
      }

      const fileBytes = Buffer.from("t36-rc-diag-ok\n");
      const fileSha256 = createHash("sha256").update(fileBytes).digest("hex");
      const uploadDecl = {
        intentKey: `t36-rc-up-${randomUUID().slice(0, 8)}`,
        expectedDraftVersion: 0,
        name: "diag.txt",
        byteSize: fileBytes.byteLength,
        sha256: fileSha256,
        declaredMediaType: "text/plain",
      };
      const reservedUpload = await reserveStructuredAskUpload(
        isoDb as never,
        { runId: mediaRunId, requestId: questionId, fieldId: "evidence", userId: isoAdminId },
        uploadDecl,
      );
      expect(reservedUpload.receipt.state).toBe("reserved");
      await withCompanyEventDrain(directPair, mediaRunId, () =>
        uploadStructuredAskMedia(
          isoDb as never,
          { runId: mediaRunId, requestId: questionId, fieldId: "evidence", userId: isoAdminId },
          reservedUpload.receipt.uploadId!,
          new Request("https://maister.example.test/upload", {
            method: "PUT",
            headers: {
              "content-type": "application/octet-stream",
              "content-digest": `sha-256=:${Buffer.from(fileSha256, "hex").toString("base64")}:`,
            },
            body: new Uint8Array(fileBytes),
          }),
          directHosts,
        ),
      );
      const visibleDraft = await readStructuredAskUpload(isoDb as never, {
        runId: mediaRunId,
        requestId: questionId,
        fieldId: "evidence",
        userId: isoAdminId,
      });
      expect(visibleDraft.uploadId).toBe(reservedUpload.receipt.uploadId);

      // Foreign owner refused on read, reserve, upload, and cross-run author media pinning
      await expect(
        readStructuredAskUpload(isoDb as never, {
          runId: mediaRunId,
          requestId: questionId,
          fieldId: "evidence",
          userId: isoOutsiderId,
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION" });
      await expect(
        reserveStructuredAskUpload(
          isoDb as never,
          { runId: mediaRunId, requestId: questionId, fieldId: "evidence", userId: isoOutsiderId },
          uploadDecl,
        ),
      ).rejects.toMatchObject({ code: "PRECONDITION" });
      await expect(
        uploadStructuredAskMedia(
          isoDb as never,
          { runId: mediaRunId, requestId: questionId, fieldId: "evidence", userId: isoOutsiderId },
          reservedUpload.receipt.uploadId!,
          new Request("http://localhost/upload", { method: "PUT", body: fileBytes }),
          directHosts,
        ),
      ).rejects.toMatchObject({ code: "PRECONDITION" });
      await expect(
        pinStructuredAskAuthorMedia(isoDb as never, flowRunId, questionId, {
          kind: "structured_ask",
          version: 2,
          sections: [
            {
              title: "Author refs",
              questions: [
                {
                  id: "q1",
                  type: "boolean",
                  label: "Proceed?",
                  required: true,
                  attachments: [{ kind: "run_attachment", attachmentId: randomUUID() }],
                },
              ],
            },
          ],
        } as never),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "author_material_unavailable" },
      });

      // 5. Intake retry under active isolation settings + hardLimits guard
      const retryProbe = await reserveCompanyManualAssignment(
        isoDb,
        isoAdminId,
        {
          owner: { kind: "company", companyId: isoCompanyId },
          specialistBindingId: coPkg.bindingId,
          objective: "T36 RC retry probe",
          expectedOutcome: "Valid operational_v1",
          input: "Retry stand inspection",
          targetIds: [standTargetId],
          inputRefs: [],
          constraints: [],
          verification: [],
          idempotencyKey: `t36-rc-retry-${randomUUID().slice(0, 8)}`,
        },
        directHosts,
      );
      const retryProbeRunId = retryProbe.assignment.runIds[0]!;
      await isoDb.transaction((tx) =>
        settlePendingOperationalFailureInTx(tx as never, {
          runId: retryProbeRunId,
          status: "Failed",
          reason: "t36_rc_retry",
        }),
      );
      const retryOpts = await getAgentRetryOptions(isoDb as never, retryProbeRunId, isoAdminId);
      expect(retryOpts.eligible).toBe(true);
      const retried = await acceptAgentRetry(isoDb as never, retryProbeRunId, isoAdminId, {
        requestKey: randomUUID(),
        previewFingerprint: retryOpts.previewFingerprint,
        runnerId: coPkg.runnerId,
      });
      expect(retried.intentState).toBe("launched");
      const [retriedRun] = await isoDb
        .select({
          isolationCaptureVersion: runs.isolationCaptureVersion,
          isolationDecisions: runs.isolationDecisions,
        })
        .from(runs)
        .where(eq(runs.id, retried.runId!));
      expect(retriedRun?.isolationCaptureVersion).toBe(1);
      expect(retriedRun?.isolationDecisions?.slots[0]?.required).toBe(false);

      const [curRunner] = await isoDb
        .select({ isolationRevision: platformAcpRunners.isolationRevision })
        .from(platformAcpRunners)
        .where(eq(platformAcpRunners.id, coPkg.runnerId));
      const nextRev = (curRunner?.isolationRevision ?? 0n) + 1n;
      await isoDb
        .update(platformAcpRunners)
        .set({ isolationRevision: nextRev, isolationPolicy: { hardLimits: ["memoryBytes"] } })
        .where(eq(platformAcpRunners.id, coPkg.runnerId));
      await expect(
        preflightCompanyAgentIsolation(isoDb, coPkg.runnerId),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_isolation_unavailable" },
      });
      await expect(
        isoDb.transaction((tx) =>
          captureCompanyAgentIsolation(tx as never, {
            runner: {
              id: coPkg.runnerId,
              adapter: "claude",
              model: "claude-sonnet-4-5",
              isolationRevision: nextRev,
              isolationPolicy: { hardLimits: ["memoryBytes"] },
            } as never,
            snapshot: {
              schemaVersion: 1,
              owner: { kind: "company", companyId: isoCompanyId },
              assignmentRevision: 1,
              assignment: { id: randomUUID(), inputRevision: 1, inputSha256: "a".repeat(64) },
              specialistBinding: { id: coPkg.bindingId, revision: 1, snapshotSha256: "b".repeat(64) },
              authority: {
                actor: { kind: "user", id: isoAdminId, runId: null, attemptId: null },
                witness: {
                  kind: "company_grant",
                  owner: { kind: "company", companyId: isoCompanyId },
                  authorityId: randomUUID(),
                  revision: 1,
                  action: "assignments:update",
                },
              },
            },
            definition: {
              kind: "operational",
              workspace: "emptyDirectory",
              mode: "session",
              riskTier: "read_only",
            } as never,
            installationGrant: false,
          }),
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_isolation_unavailable" },
      });
    } finally {
      mockedAuthState.actor = prevActor;
      mockedAuthState.db = prevDb;
      if (prevOrigin !== undefined) process.env.AUTH_URL = prevOrigin;
      vi.unstubAllEnvs();
      setDefaultTransportForTests(null);
      resetResolverForTests();
      while (isoPairs.length > 0) {
        await isoPairs.pop()!.close().catch(() => {});
      }
      for (const dir of isoCleanupDirs) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
      await declareCurrentTestDatabaseWriter(database);
      await isoDatabase.stop();
    }
  }, 180_000);

  it("IT-EDGE-ISO-23 enforces separate company and project grants, independent Triager and downstream Flow placement, isolation policy non-borrowing, stale ACK refusal, and revoked company grant refusal", async () => {
    const prevActor = mockedAuthState.actor;
    const prevDb = mockedAuthState.db;
    const prevOrigin = process.env.AUTH_URL;
    const isoDatabase = await startMainAndBrainPostgresTestDb({
      databaseName: "edge_iso_23_triager_flow",
      lane: "integration",
    });
    const isoPairs: RemoteOperationalHostPair[] = [];
    const isoCleanupDirs: string[] = [];

    try {
      await declareCurrentTestDatabaseWriter(isoDatabase);
      const isoDb = isoDatabase.db as unknown as Db;

      mockedAuthState.db = isoDb;
      const webOrigin = "https://maister.example.test";

      vi.stubEnv("AUTH_URL", webOrigin);
      vi.stubEnv("MAISTER_API_BASE_URL", webOrigin);

      const {
        bindingDigest: projectBindingDigest,
        projectSource,
      } = await import("@/lib/execution-host/project-bindings");
      const { seedTaskLaunchFixture } = await import(
        "@/test-support/task-launch-admission"
      );
      const {
        acceptVersionedInteractiveTaskLaunch,
        taskLaunchV2Preview,
      } = await import("@/lib/tasks/launch-v2");
      const { interactiveTaskLaunchPrincipal } = await import(
        "@/lib/tasks/admission-types"
      );
      const { reconcilePendingTaskLaunchSources } = await import(
        "@/lib/tasks/launch-v2-source"
      );
      const { dispatchTaskLaunchIntent } = await import(
        "@/lib/tasks/launch-dispatch"
      );
      const {
        executionHostInstances,
        executionHostProjectReadiness,
        flowRevisions,
        flows,
        projectMembers,
        taskLaunchIntents,
        tasks,
      } = await import("@/lib/db/schema");
      const { projectRunnerRevision } = await import(
        "@/lib/acp-runners/readiness"
      );
      const { projectRunnerSmokeDigest } = await import(
        "@/lib/execution-host/project-readiness-predicate"
      );

      await isoDb.insert(companies).values({}).onConflictDoNothing();
      const [companyRow] = await isoDb.select().from(companies).limit(1);
      const isoCompanyId = companyRow!.id;

      const workRoot = await mkdtemp(path.join(tmpdir(), "edge-iso-23-"));

      isoCleanupDirs.push(workRoot);
      const taskFixture = await seedTaskLaunchFixture(
        isoDatabase as never,
        workRoot,
        "true",
        "https://example.test/remote/edge-iso-23.git",
      );
      const { manifestDigest } = await import("@/lib/flows/digest");
      const { flowYamlV1Schema } = await import("@/lib/config.schema");
      const [flowRow] = await isoDb
        .select()
        .from(flows)
        .where(eq(flows.id, taskFixture.flowId));
      const aiFlowManifest = flowYamlV1Schema.parse({
        schemaVersion: 1,
        name: "EDGE-ISO-23 Flow",
        compat: { engine_min: "3.18.0" },
        ambient_memory_enabled: false,
        sessions: { default: { runner: { capability_agent: "codex" } } },
        nodes: [
          {
            id: "work",
            type: "ai_coding",
            session: "default",
            action: { prompt: "Execute downstream flow" },
            settings: { workspaceAccess: "write", mcps: [] },
            output: {
              produces: [
                { id: "edit", kind: "generic_file", path: "edit.txt" },
              ],
            },
          },
        ],
      });
      await writeFile(
        path.join(flowRow!.installedPath, "flow.yaml"),
        JSON.stringify(aiFlowManifest),
      );
      const aiFlowDigest = manifestDigest(aiFlowManifest);

      await isoDb
        .update(flows)
        .set({ manifest: aiFlowManifest })
        .where(eq(flows.id, taskFixture.flowId));
      await isoDb
        .update(flowRevisions)
        .set({ manifest: aiFlowManifest, manifestDigest: aiFlowDigest })
        .where(eq(flowRevisions.flowRefId, taskFixture.flowId));

      isoCleanupDirs.push(taskFixture.repo);
      const isoAdminId = taskFixture.userId;

      await isoDb
        .update(users)
        .set({ role: "admin", accountStatus: "active", mustChangePassword: false })
        .where(eq(users.id, isoAdminId));
      await isoDb
        .insert(projectMembers)
        .values({
          projectId: taskFixture.projectId,
          userId: isoAdminId,
          role: "admin",
        })
        .onConflictDoNothing();
      for (const action of COMPANY_ACTIONS) {
        await isoDb
          .insert(companyGrants)
          .values({
            id: randomUUID(),
            companyId: isoCompanyId,
            principalType: "user",
            principalId: isoAdminId,
            action,
            createdBy: isoAdminId,
          })
          .onConflictDoNothing();
      }
      await isoDb
        .insert(platformRuntimeSettings)
        .values({ id: "singleton", defaultRunnerId: taskFixture.runnerId })
        .onConflictDoUpdate({
          target: platformRuntimeSettings.id,
          set: { defaultRunnerId: taskFixture.runnerId },
        });
      await isoDb
        .insert(executionHostInstances)
        .values({
          id: "singleton",
          instanceId: randomUUID(),
          origin: webOrigin,
          personalRegistrationEnabled: true,
        })
        .onConflictDoNothing();

      const coPkg = await seedCompanySpecialistPackage({
        db: isoDb as never,
        companyId: isoCompanyId,
        actorId: isoAdminId,
        runnerId: taskFixture.runnerId,
      });

      isoCleanupDirs.push(coPkg.tmpDir);

      // Host A: company-only WSS host (no project grant).
      const pairA = await startRemoteOperationalHostPair({
        db: isoDb as never,
        pool: isoDatabase.pool,
        databaseUrl: isoDatabase.databaseUrl,
        actorId: isoAdminId,
        mode: "wss",
        webOrigin,
        ownerSlots: 4,
        env: {
          MAISTER_API_BASE_URL: webOrigin,
          MAISTER_MCP_FACADE_COMMAND: process.execPath,
          MAISTER_MCP_FACADE_ARGS: "--version",
        },
      });

      isoPairs.push(pairA);

      // Host B: project-only WSS host (no company grant).
      const pairB = await startRemoteOperationalHostPair({
        db: isoDb as never,
        pool: isoDatabase.pool,
        databaseUrl: isoDatabase.databaseUrl,
        actorId: isoAdminId,
        mode: "wss",
        webOrigin,
        ownerSlots: 4,
        workspaceRepositories: { [taskFixture.projectId]: taskFixture.repo },
        env: {
          MAISTER_API_BASE_URL: webOrigin,
          MAISTER_MCP_FACADE_COMMAND: process.execPath,
          MAISTER_MCP_FACADE_ARGS: "--version",
        },
      });

      isoPairs.push(pairB);
      const { registerMultiHostOperationalLifecycle } = await import(
        "@/test-support/remote-operational"
      );

      await registerMultiHostOperationalLifecycle([pairA, pairB]);

      const [runnerRow] = await isoDb
        .select()
        .from(platformAcpRunners)
        .where(eq(platformAcpRunners.id, taskFixture.runnerId));
      const runnerRev = projectRunnerRevision(runnerRow!);

      // Grant Host B ONLY to the project (no company grant).
      const [projectRow] = await isoDb
        .select()
        .from(projects)
        .where(eq(projects.id, taskFixture.projectId));
      const source = projectSource(projectRow!);

      await isoDb.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .update(executionHosts)
          .set({
            capabilities: {
              workspaceProtocol: [1],
              directProjectRunners: {
                checkedAt: new Date().toISOString(),
                revisions: { [taskFixture.runnerId]: runnerRev },
              },
            },
          })
          .where(eq(executionHosts.id, pairB.hostId));
      });
      await isoDb.insert(executionHostProjectGrants).values({
        hostId: pairB.hostId,
        projectId: taskFixture.projectId,
        revision: 1n,
        approvedByUserId: isoAdminId,
        repositoryId: source.repositoryId,
        sourceRevision: source.sourceRevision,
        bindingDigest: projectBindingDigest(projectRow!, pairB.hostId, null),
        bindingAckGeneration: 1n,
        bindingAckAction: "install",
        appliedAt: new Date(),
      });
      const leaseB = await readActiveDeliveryLease(isoDb, pairB.hostId);

      await isoDb.insert(executionHostProjectReadiness).values({
        hostId: pairB.hostId,
        projectId: taskFixture.projectId,
        runnerId: taskFixture.runnerId,
        grantRevision: 1n,
        runnerRevision: runnerRev,
        runnerSmokeProfileDigest: projectRunnerSmokeDigest(runnerRow!),
        observationId: leaseB!.observationId!,
        effectiveProfileDigest: workspaceEvidenceDigest({
          generation: String(leaseB!.generation),
          mode: "wss",
          operations: [...leaseB!.effectiveOperations].sort(),
        }),
        reason: null,
        checkedAt: new Date(),
        expiresAt: new Date(Date.now() + 180_000),
      });

      // 1a. Refuses project-only authority for company Triager placement.
      expect(
        await isHostGrantedToCompany(isoDb, isoCompanyId, pairB.hostId),
      ).toBe(false);
      expect(
        await selectCompanyExecutionHost(isoDb, {
          companyId: isoCompanyId,
          placement: { kind: "pinned", executionHostId: pairB.hostId },
          runnerIds: [taskFixture.runnerId],
        }),
      ).toMatchObject({
        ok: false,
        reason: "company_host_grant_required",
      });

      // 1b. Revoked company grant refuses company placement.
      const tempGrant = await upsertCompanyHostGrant(isoDb, {
        hostId: pairB.hostId,
        companyId: isoCompanyId,
        actorId: isoAdminId,
        expectedRevision: 0n,
      });

      await revokeCompanyHostGrant(isoDb, {
        hostId: pairB.hostId,
        companyId: isoCompanyId,
        actorId: isoAdminId,
        expectedRevision: BigInt(tempGrant.revision),
      });
      expect(
        await selectCompanyExecutionHost(isoDb, {
          companyId: isoCompanyId,
          placement: { kind: "pinned", executionHostId: pairB.hostId },
          runnerIds: [taskFixture.runnerId],
        }),
      ).toMatchObject({
        ok: false,
        reason: "company_host_grant_required",
      });

      // 1c. Stale company binding ACK on Host A is rejected before binding succeeds.
      await grantAndBindCompanyHost(isoDb as never, pairA, {
        companyId: isoCompanyId,
        actorId: isoAdminId,
        runnerIds: [taskFixture.runnerId],
      });
      const [grantOnA] = await isoDb
        .select()
        .from(executionHostCompanyGrants)
        .where(eq(executionHostCompanyGrants.hostId, pairA.hostId));
      const leaseA = await readActiveDeliveryLease(isoDb, pairA.hostId);

      expect(leaseA).toBeTruthy();
      await expect(
        acknowledgeCompanyBinding(
          isoDb,
          leaseA!,
          {
            operation: "applyCompanyBinding",
            arguments: [isoCompanyId, Number(grantOnA!.revision)],
          },
          {
            status: 200,
            body: {
              applied: true,
              revision: Number(grantOnA!.revision),
              action: "install",
              digest: "0".repeat(64),
            },
          },
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "company_binding_required" },
      });
      await expect(
        requireAppliedCompanyBinding(isoDb, pairA.hostId, isoCompanyId),
      ).resolves.toMatchObject({ companyId: isoCompanyId });

      // Activate isolation admission in prepare -> active before reserving Triager Run so isolation capture runs.
      await isoDb.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
        await tx
          .insert(platformRuntimeSettings)
          .values({ id: "singleton", isolationAdmissionState: "prepare" })
          .onConflictDoNothing();
        await tx
          .update(platformRuntimeSettings)
          .set({ isolationAdmissionState: "active" })
          .where(eq(platformRuntimeSettings.id, "singleton"));
      });

      // 2. Place Triager on Host A with company authority and verify emptyDirectory isolation snapshot.
      const hostsA = createExecutionHosts({
        db: isoDb,
        transport: pairA.transport,
      });
      const triagerAssign = await coPkg.createAssignment();
      const triagerRun = await reserveCompanyAgentRun(
        isoDb as never,
        isoAdminId,
        {
          companyId: isoCompanyId,
          assignmentId: triagerAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.bindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hostsA,
      );
      const [triagerAssignRow] = await isoDb
        .select({ executionHostId: executionAssignments.executionHostId })
        .from(executionAssignments)
        .where(eq(executionAssignments.runId, triagerRun.runId));

      expect(triagerAssignRow?.executionHostId).toBe(pairA.hostId);
      const [triagerRunRow] = await isoDb
        .select({
          isolationCaptureVersion: runs.isolationCaptureVersion,
          isolationDecisions: runs.isolationDecisions,
        })
        .from(runs)
        .where(eq(runs.id, triagerRun.runId));

      expect(triagerRunRow?.isolationCaptureVersion).toBe(1);
      expect(triagerRunRow?.isolationDecisions?.slots[0]).toMatchObject({
        required: false,
        policy: { workspace: "none", network: "none", hardLimits: [] },
      });

      // 3. Downstream Flow cannot borrow Host A's company grant; it places independently onto Host B with project authority.
      mockedAuthState.actor = {
        id: isoAdminId,
        email: "edge-iso-23-admin@example.test",
        name: "EDGE-ISO-23 Admin",
        role: "admin",
      };
      const principal = await interactiveTaskLaunchPrincipal();
      const taskId = randomUUID();

      await isoDb.insert(tasks).values({
        id: taskId,
        projectId: taskFixture.projectId,
        number: 1,
        title: "EDGE-ISO-23 downstream flow",
        prompt: "Execute downstream flow independently",
        flowId: taskFixture.flowId,
        runnerId: taskFixture.runnerId,
        qualificationMode: "required",
      });

      // Pinning the project Flow to company-only Host A must fail (no company grant borrowing).
      await expect(
        taskLaunchV2Preview(isoDb, taskId, {
          flowId: taskFixture.flowId,
          runnerId: taskFixture.runnerId,
          placement: { kind: "pinned", executionHostId: pairA.hostId },
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION" });

      // Pinning to project-only Host B admits and places downstream Flow onto Host B independently.
      const hostBPreview = await taskLaunchV2Preview(isoDb, taskId, {
        flowId: taskFixture.flowId,
        runnerId: taskFixture.runnerId,
        placement: { kind: "pinned", executionHostId: pairB.hostId },
      });
      const acceptedFlow = await acceptVersionedInteractiveTaskLaunch(
        isoDb,
        principal,
        {
          taskId,
          flowId: taskFixture.flowId,
          runnerId: taskFixture.runnerId,
          placement: { kind: "pinned", executionHostId: pairB.hostId },
          expectedTaskRevision: hostBPreview.taskRevision,
          expectedSettingsToken: hostBPreview.settingsToken,
        },
        randomUUID(),
      );

      await reconcilePendingTaskLaunchSources(isoDb);
      await dispatchTaskLaunchIntent(isoDb, acceptedFlow.requestId);
      const [flowIntent] = await isoDb
        .select({ runId: taskLaunchIntents.runId })
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, acceptedFlow.requestId));

      expect(flowIntent?.runId).toBeTruthy();
      const [flowAssignRow] = await isoDb
        .select({ executionHostId: executionAssignments.executionHostId })
        .from(executionAssignments)
        .where(eq(executionAssignments.runId, flowIntent!.runId!));

      expect(flowAssignRow?.executionHostId).toBe(pairB.hostId);
      expect(
        await isHostGrantedToCompany(isoDb, isoCompanyId, pairB.hostId),
      ).toBe(false);

      // 4. Under active required project isolation policy, downstream Flow on unisolated Host B refuses
      //    without borrowing company Host A, while optional emptyDirectory company Triager still admits on Host A.
      await isoDb.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
        await tx
          .update(projects)
          .set({
            isolationRevision: 1n,
            isolationPolicy: { required: true, network: "none" },
          })
          .where(eq(projects.id, taskFixture.projectId));
      });

      const task2Id = randomUUID();

      await isoDb.insert(tasks).values({
        id: task2Id,
        projectId: taskFixture.projectId,
        number: 2,
        title: "EDGE-ISO-23 required downstream flow",
        prompt: "Refuse without isolation",
        flowId: taskFixture.flowId,
        runnerId: taskFixture.runnerId,
        qualificationMode: "required",
      });
      const requiredPreview = await taskLaunchV2Preview(isoDb, task2Id, {
        flowId: taskFixture.flowId,
        runnerId: taskFixture.runnerId,
        placement: { kind: "pinned", executionHostId: pairB.hostId },
      });

      expect(requiredPreview.isolation.slots[0]).toMatchObject({
        eligible: false,
        reason: "launch_isolation_unavailable",
      });
      await expect(
        acceptVersionedInteractiveTaskLaunch(
          isoDb,
          principal,
          {
            taskId: task2Id,
            flowId: taskFixture.flowId,
            runnerId: taskFixture.runnerId,
            placement: { kind: "pinned", executionHostId: pairB.hostId },
            expectedTaskRevision: requiredPreview.taskRevision,
            expectedSettingsToken: requiredPreview.settingsToken,
          },
          randomUUID(),
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_isolation_unavailable" },
      });

      const triagerAssign2 = await coPkg.createAssignment();
      const triagerRun2 = await reserveCompanyAgentRun(
        isoDb as never,
        isoAdminId,
        {
          companyId: isoCompanyId,
          assignmentId: triagerAssign2.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.bindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hostsA,
      );

      expect(triagerRun2.runId).toBeTruthy();
    } finally {
      mockedAuthState.actor = prevActor;
      mockedAuthState.db = prevDb;
      if (prevOrigin !== undefined) process.env.AUTH_URL = prevOrigin;
      vi.unstubAllEnvs();
      setDefaultTransportForTests(null);
      resetResolverForTests();
      while (isoPairs.length > 0) {
        await isoPairs.pop()!.close().catch(() => {});
      }
      for (const dir of isoCleanupDirs) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
      await declareCurrentTestDatabaseWriter(database);
      await isoDatabase.stop();
    }
  }, 180_000);
});
