import type { ProjectOperationRelay } from "../../../runtime/execution-host-project-operation";
import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { bootNativeProjectSetup } from "#darwin-setup-host";
import {
  CAPABILITY_PROFILE_HEADER,
  CAPABILITY_PROFILE_V2,
  EXECUTION_HOST_KEY_HEADER,
  EXECUTION_ISOLATION_HEADER,
} from "../../../runtime/execution-host-address";
import { executionHostWssOperations } from "../../../runtime/execution-host-control";
import {
  COMPANY_EXECUTION,
  connectorCapabilities,
  EXECUTION_ISOLATION,
  WORKSPACE_INTEGRITY,
  WORKSPACE_PREPARE_COMPANY,
  WORKSPACE_RETAINED_DIAGNOSTIC,
  workloadTokens,
} from "../../../runtime/execution-host-profile";
import { PROJECT_RUNNER_CHECK_CAPABILITY } from "../../../runtime/execution-host-runner-check";
import { projectTransferAuthorization, projectTransferPath } from "../../../runtime/project-transfer";
import { runnerSmokeProfileDigest } from "../../../runtime/runner-smoke-profile";
import { registerNativeDatabaseTemplate } from "./native-database.mts";

import { parseAgentDefinition } from "@/lib/agents/definition";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";
import { confirmCapabilityTrust } from "@/lib/capabilities/import";
import { closeDb } from "@/lib/db/client";
import {
  capabilityImports,
  companies,
  companyGrants,
  executionHostCompanyReadiness,
  executionHostObservations,
  executionHostProjectReadiness,
  executionHostRunnerCheckLocks,
  executionHosts,
  executionIsolationBindings,
  platformAcpRunners,
  platformMcpServers,
  platformRuntimeSettings,
  projectDependencyAttempts,
  projectDependencySetupReceipts,
  projectHostOperations,
  projectMcpBindings,
  projects,
  runs,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { applyOutboundCapabilityRefresh } from "@/lib/execution-host/capability-refresh";
import { executionProfileDigest } from "@/lib/execution-host/capability-evidence";
import { projectRunnerSmokeDigest } from "@/lib/execution-host/project-readiness-predicate";
import {
  acknowledgeCompanyBinding,
  companyBindingControl,
  companyFacadeProbeControl,
  companyRunnerCheckControl,
  recordCompanyRunnerReadiness,
  refreshCompanyRunnerReadiness,
  requireAppliedCompanyBinding,
} from "@/lib/execution-host/company-bindings";
import { revokeCompanyHostGrant, upsertCompanyHostGrant } from "@/lib/execution-host/company-grants";
import { selectCompanyExecutionHost } from "@/lib/execution-host/company-placement";
import {
  readActiveDeliveryLease,
  renewWssAttachment,
} from "@/lib/execution-host/enrollment/session-lease";
import { acknowledgeBinding, bindingControl } from "@/lib/execution-host/project-binding-delivery";
import { changeProjectBinding, getProjectBindingSettings, projectSource } from "@/lib/execution-host/project-bindings";
import { reserveMcpProbe } from "@/lib/execution-host/project-mcp-authority";
import { reconcileProjectOperation } from "@/lib/execution-host/project-operation-recovery";
import { projectWorkloadControl } from "@/lib/execution-host/project-operations";
import { assertOperationalWorkloadReadiness } from "@/lib/execution-host/project-run-readiness";
import { checkProjectRunner, runnerCheckWorkloadControl } from "@/lib/execution-host/project-runner-check";
import { redeemProjectWindow } from "@/lib/execution-host/project-transfers";
import { createLocalDirectTransport } from "@/lib/execution-host/transports/local-direct";
import { probeProjectMcp } from "@/lib/mcp/project-probe";
import { attachPackage, installPackageRevision } from "@/lib/packages/attach";
import { serviceDependency } from "@/lib/project-dependencies/worker";
import { registerApplicationLifecycle, resetApplicationLifecycleForTests } from "@/lib/server-lifecycle";
import { enrollFixtureSupervisor } from "@/test-support/enrolled-supervisor";
import { startMainPostgresTestDbTemplate } from "@/test-support/pg-container";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

const startSetupDatabase = registerNativeDatabaseTemplate(() =>
  startMainPostgresTestDbTemplate({ databaseName: "darwin_setup_template" }),
);

it("IT-ISO-10 completes post-trust setup on the selected native host after losing the write reply", async () => {
  const { database, resources } = await startSetupDatabase("darwin_native_setup");
  const { db } = database;
  const root = await realpath(await mkdtemp("/tmp/ms-web-setup."));
  let host: Awaited<ReturnType<typeof bootNativeProjectSetup>> | undefined;

  try {
    vi.stubEnv("AUTH_URL", "https://maister.example.test");
    vi.stubEnv("DB_URL", database.databaseUrl);
    vi.stubEnv("HOME", root);
    const workload = await bootNativeProjectSetup(root);
    host = workload;
    const { capability } = workload;
    const { projectId, userId } = await seedTaskLaunchFixture(
      database, root, "true", "https://example.test/remote/project.git",
    );
    const enrolled = await enrollFixtureSupervisor(db, userId, workload);
    const hostId = enrolled.scope.hostId;
    const offer = await enrolled.offer(db, "wss", [
      ...new Set([
        ...executionHostWssOperations, ...workloadTokens, connectorCapabilities.slots,
        PROJECT_RUNNER_CHECK_CAPABILITY, CAPABILITY_PROFILE_V2, EXECUTION_ISOLATION,
      ]),
    ], [1], {
      supervisor: { release: "2.3.4", buildId: capability.build, revision: "a".repeat(40) },
      executionEnvironment: { os: capability.os, version: capability.osVersion, arch: capability.arch },
    });
    if (!("offerId" in offer.body)) throw new Error("Missing setup delivery offer");
    const activation = await enrolled.activate(db, "wss", offer.body.offerId);
    const attachment = activation.attachment;
    if (!attachment) throw new Error("Missing selected setup WSS attachment");
    const keepLeaseAlive = async () => {
      expect(await renewWssAttachment(db, attachment)).toBe(true);
    };
    const lease = await readActiveDeliveryLease(db, hostId);
    if (!lease) throw new Error("Missing selected setup delivery lease");

    const headers = { [EXECUTION_HOST_KEY_HEADER]: capability.hostKey };
    const wire = await fetch(new URL("/capabilities", workload.url), {
      headers: { ...headers, [CAPABILITY_PROFILE_HEADER]: "2", [EXECUTION_ISOLATION_HEADER]: "1" },
    });
    expect(wire.status).toBe(200);
    const advertised = await wire.json();
    expect(advertised.isolation).toEqual(capability);
    expect(await applyOutboundCapabilityRefresh(db, lease, advertised)).toMatchObject({ applied: true });

    const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
    const source = projectSource(project);
    const authority = { projectId, actorId: userId };
    const { etag } = await getProjectBindingSettings(db, authority);
    const revision = await changeProjectBinding(db, authority, etag, {
      kind: "approveBinding",
      binding: { hostId, repositoryId: source.repositoryId, sourceRevision: source.sourceRevision },
    });
    const binding = { operation: "applyProjectBinding", arguments: [projectId, revision] } as const;
    const relay = { operation: binding.operation, arguments: [...binding.arguments] as [string, string] };
    const { arguments: [update] } = await bindingControl(db, hostId, relay);
    const updateResponse = await fetch(new URL("/_workload/project-bindings", workload.url), {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(update),
    });
    expect(updateResponse.status).toBe(200);
    await acknowledgeBinding(db, lease, relay, { status: updateResponse.status, body: await updateResponse.json() });
    await db.update(platformRuntimeSettings).set({ isolationAdmissionState: "active" })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    await db.update(projects).set({
      defaultExecutionHostId: hostId, isolationPolicy: { required: true, network: "none" }, isolationRevision: 1n,
    }).where(eq(projects.id, projectId));

    let writeRepliesLost = 0;
    let setupDelivery: unknown;
    let setupHTTPStatus: number | undefined;
    const receiptPhases: string[] = [];
    async function forward(request: ProjectOperationRelay) {
      const control = await projectWorkloadControl(db, lease!, request);
      if (control.operation === "transferProjectWindow") {
        const [ticket] = control.arguments;
        const transfer = await redeemProjectWindow(db, new Request(
          new URL(projectTransferPath(ticket.ticketId), "https://maister.example.test"),
          { headers: { authorization: projectTransferAuthorization(ticket, activation.privateKey) } },
        ), ticket.ticketId);
        expect(transfer.status).toBe(200);
        const bytes = Buffer.from(await transfer.arrayBuffer());
        await workload.stage({ objectId: ticket.objectId, sha256: ticket.sha256, byteLength: bytes.length }, bytes);
        return { status: 204, body: null };
      }
      if (control.operation === "runProjectSetup") {
        const [setup] = control.arguments;
        const response = await fetch(new URL(`/v1/projects/${setup.projectId}/setup`, workload.url), {
          method: "POST", headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify(setup),
        });
        const body = await response.json();
        setupDelivery = body;
        setupHTTPStatus = response.status;
        if (response.status === 202) {
          writeRepliesLost++;
          throw new Error("Fixture dropped the real setup reply");
        }
        return { status: response.status, body };
      }
      if (control.operation === "getProjectOperationReceipt") {
        const [lookup] = control.arguments;
        const response = await fetch(new URL(`/non-run-commands/${lookup.operationId}`, workload.url), {
          headers: { ...headers, "x-maister-project-host": lookup.hostId,
            "x-maister-project-store": lookup.storeId, "x-maister-project-request": lookup.requestDigest },
        });
        const body = await response.json();
        if (response.ok) receiptPhases.push(body.phase);
        return { status: response.status, body };
      }
      if (control.operation === "retireProjectOperation" || control.operation === "settleProjectOperation") {
        const [terminal] = control.arguments;
        const suffix = control.operation === "retireProjectOperation" ? "retire" : "settle";
        const response = await fetch(new URL(`/non-run-commands/${terminal.operationId}/${suffix}`, workload.url), {
          method: "POST", headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify(terminal),
        });
        const body = await response.json();
        if (response.ok) receiptPhases.push(body.phase);
        return { status: response.status, body };
      }
      throw new Error(`Unexpected setup transport operation ${control.operation}`);
    }
    const transport: ExecutionHostTransport = {
      ...createLocalDirectTransport({ endpoint: { url: workload.url, hostKey: capability.hostKey } }),
      transferProjectWindow: forward,
      runProjectSetup: forward,
      getProjectOperationReceipt: forward,
      settleProjectOperation: forward,
      retireProjectOperation: forward,
    };
    registerApplicationLifecycle({
      quiesce() {},
      async drain() {},
      outboundExecutionHostTransport(id) {
        expect(id).toBe(hostId);
        return transport;
      },
    });

    const pkgRoot = join(root, "guarded-bundle");
    await mkdir(join(pkgRoot, "bundle"), { recursive: true });
    await writeFile(join(pkgRoot, "maister-package.yaml"),
      "schemaVersion: 1\nname: native-guarded-setup\ncapabilities:\n  - {id: guarded-member, path: bundle}\n");
    await writeFile(join(pkgRoot, "bundle", "instructions.md"), "Prepared on the selected native host");
    await writeFile(join(pkgRoot, "bundle", "setup.sh"),
      `if (printf escaped > '${workload.forbidden}') 2>/dev/null; then exit 1; fi\nprintf 'installed once\\n' >> installed.txt\n`);
    const pkg = await installPackageRevision({ source: pkgRoot, version: "local", trustStatus: "trusted_by_policy", db });
    await attachPackage({ db, projectId, projectSlug: project.slug, packageInstallId: pkg.id });
    const [member] = await db.select().from(capabilityImports).where(eq(capabilityImports.projectId, projectId));
    const confirm = async () => {
      await keepLeaseAlive();
      return confirmCapabilityTrust({ db, projectId, actorUserId: userId, capabilityRefId: member.capabilityRefId });
    };
    await expect(confirm()).rejects.toMatchObject({ details: { reason: "setup_host_pending", trustAccepted: true } });

    const [queued] = await db.select().from(projectHostOperations);
    expect(queued).toMatchObject({ state: "queued", purpose: "dependency_setup", executionHostId: hostId, hostStoreId: capability.storeId });
    expect(await db.select().from(runs)).toEqual([]);
    await keepLeaseAlive();
    await reconcileProjectOperation(db, queued.id);
    expect(writeRepliesLost, JSON.stringify({ setupHTTPStatus, setupDelivery })).toBe(1);
    expect(setupDelivery).toMatchObject({
      phase: "completed",
      isolationApplied: { class: "isolated", driver: "darwin_seatbelt" },
      isolationRetirement: { reason: "scope_empty" },
    });
    const [unconfirmed] = await db.select().from(projectHostOperations);
    expect(unconfirmed).toMatchObject({ state: "reconciliation_required", attempts: 1, appliedAt: null });
    await vi.waitFor(async () => {
      await keepLeaseAlive();
      await reconcileProjectOperation(db, queued.id);
      const [row] = await db.select().from(projectHostOperations);
      expect(row).toMatchObject({ state: "succeeded", attempts: 1, retiredAt: expect.any(Date) });
    }, { timeout: 15_000, interval: 200 });
    expect(receiptPhases).toEqual(["completed", "retired"]);
    expect(workload.installations()).toBe(1);
    expect(await workload.marker()).toBe("installed once\n");
    expect(await readFile(workload.forbidden, "utf8")).toBe("private fixture\n");
    expect(await db.select().from(executionIsolationBindings)).toMatchObject([{
      operationId: queued.id, ownerKind: "project_setup", state: "retired",
      retirementKind: "scope_empty", executionId: expect.any(String),
    }]);
    expect(await db.select().from(projectDependencySetupReceipts)).toMatchObject([{
      hostOperationId: queued.id, status: "succeeded",
    }]);
    const [attempt] = await db.select().from(projectDependencyAttempts);
    await db.update(projectDependencyAttempts).set({ dueAt: new Date(0) })
      .where(eq(projectDependencyAttempts.id, attempt.id));
    await keepLeaseAlive();
    await serviceDependency(db, AbortSignal.timeout(5_000), attempt.id);
    const [settled] = await db.select().from(projectDependencyAttempts);
    expect(settled).toMatchObject({ status: "succeeded" });
    await expect(confirm()).resolves.toMatchObject({ trustStatus: "trusted" });
    expect(await db.select({ id: projectHostOperations.id }).from(projectHostOperations))
      .toEqual([{ id: queued.id }]);
    expect(workload.installations()).toBe(1);
    expect(await db.select().from(runs)).toEqual([]);
  } finally {
    try {
      await host?.stop();
    } finally {
      resetApplicationLifecycleForTests();
      await closeDb();
      vi.unstubAllEnvs();
      await resources.disposeAsync();
      await rm(root, { recursive: true });
    }
  }
}, 65_000);

it("IT-ISO-10 refuses required-isolation mcp_probe, runner_smoke, company smoke, and installation readiness probes before any probe script executes", async () => {
  const { database, resources } = await startSetupDatabase("darwin_probe_refusal");
  const { db } = database;
  const root = await realpath(await mkdtemp("/tmp/ms-web-probe-refusal."));
  let host: Awaited<ReturnType<typeof bootNativeProjectSetup>> | undefined;

  try {
    vi.stubEnv("AUTH_URL", "https://maister.example.test");
    vi.stubEnv("DB_URL", database.databaseUrl);
    vi.stubEnv("HOME", root);
    const workload = await bootNativeProjectSetup(root);
    host = workload;
    const { capability } = workload;
    const { projectId, userId, runnerId } = await seedTaskLaunchFixture(
      database, root, "true", "https://example.test/remote/project.git",
    );
    const mcpStarted = join(root, "mcp-started.txt");
    const mcpScript = join(root, "mcp-marker.mjs");
    const runnerStarted = join(root, "runner-started.txt");
    const runnerBinary = join(root, "runner-marker");
    await writeFile(mcpScript, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(mcpStarted)}, "started"); process.exit(1);\n`, { mode: 0o700 });
    await writeFile(runnerBinary, `#!/bin/sh\nprintf started > ${JSON.stringify(runnerStarted)}\nexit 1\n`, { mode: 0o700 });
    vi.stubEnv("MAISTER_ADAPTER_BINARY_CODEX", runnerBinary);

    const enrolled = await enrollFixtureSupervisor(db, userId, workload);
    const hostId = enrolled.scope.hostId;
    const offer = await enrolled.offer(db, "wss", [
      ...new Set([
        ...executionHostWssOperations, ...workloadTokens, connectorCapabilities.slots,
        PROJECT_RUNNER_CHECK_CAPABILITY, CAPABILITY_PROFILE_V2, EXECUTION_ISOLATION,
        "probeProjectMcp", "applyCompanyBinding", "probeCompanyFacade", "checkCompanyRunner",
        COMPANY_EXECUTION, WORKSPACE_PREPARE_COMPANY, WORKSPACE_RETAINED_DIAGNOSTIC,
      ]),
    ], [1], {
      supervisor: { release: "2.3.4", buildId: capability.build, revision: "a".repeat(40) },
      executionEnvironment: { os: capability.os, version: capability.osVersion, arch: capability.arch },
    });
    if (!("offerId" in offer.body)) throw new Error("Missing probe delivery offer");
    const probeActivation = await enrolled.activate(db, "wss", offer.body.offerId);
    const probeAttachment = probeActivation.attachment;
    if (!probeAttachment) throw new Error("Missing selected probe WSS attachment");
    const lease = await readActiveDeliveryLease(db, hostId);
    if (!lease) throw new Error("Missing selected probe delivery lease");

    const headers = { [EXECUTION_HOST_KEY_HEADER]: capability.hostKey };
    const wire = await fetch(new URL("/capabilities", workload.url), {
      headers: { ...headers, [CAPABILITY_PROFILE_HEADER]: "2", [EXECUTION_ISOLATION_HEADER]: "1" },
    });
    expect(wire.status).toBe(200);
    await applyOutboundCapabilityRefresh(db, lease, await wire.json());

    const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
    const source = projectSource(project);
    const authority = { projectId, actorId: userId };
    const { etag } = await getProjectBindingSettings(db, authority);
    const revision = await changeProjectBinding(db, authority, etag, {
      kind: "approveBinding",
      binding: { hostId, repositoryId: source.repositoryId, sourceRevision: source.sourceRevision },
    });
    const bindingRelay = { operation: "applyProjectBinding" as const, arguments: [projectId, revision] as [string, string] };
    const { arguments: [bindingUpdate] } = await bindingControl(db, hostId, bindingRelay);
    const bindingRes = await fetch(new URL("/_workload/project-bindings", workload.url), {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(bindingUpdate),
    });
    expect(bindingRes.status).toBe(200);
    await acknowledgeBinding(db, lease, bindingRelay, { status: bindingRes.status, body: await bindingRes.json() });

    // Bind a stdio MCP server whose script writes a marker if ever spawned
    const mcpId = randomUUID();
    await db.insert(platformMcpServers).values({
      id: mcpId,
      enabled: true,
      transport: "stdio",
      command: process.execPath,
      args: [mcpScript],
      supportedAgents: ["codex"],
      trustStatus: "trusted",
    });
    await db.insert(projectMcpBindings).values({
      id: randomUUID(),
      projectId,
      refId: "guarded-mcp",
      targetKind: "platform",
      targetId: mcpId,
      enabled: true,
    });

    const [runnerRow] = await db.select().from(platformAcpRunners).where(eq(platformAcpRunners.id, runnerId));
    const [obsRow] = await db.select().from(executionHostObservations).where(eq(executionHostObservations.hostId, hostId));
    await db.insert(executionHostProjectReadiness).values({
      hostId,
      projectId,
      runnerId,
      grantRevision: BigInt(revision),
      runnerRevision: projectRunnerRevision(runnerRow),
      runnerSmokeProfileDigest: projectRunnerSmokeDigest(runnerRow),
      observationId: obsRow.observationId,
      effectiveProfileDigest: executionProfileDigest(lease),
      reason: null,
      checkedAt: new Date(),
      expiresAt: new Date(Date.now() + 180_000),
    });

    // Enable required isolation on platform/project
    await db.update(platformRuntimeSettings).set({ isolationAdmissionState: "active" })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    await db.update(projects).set({
      defaultExecutionHostId: hostId,
      defaultRunnerId: runnerId,
      isolationPolicy: { required: true, network: "none" },
      isolationRevision: 1n,
    }).where(eq(projects.id, projectId));

    const refused = { code: "PRECONDITION", details: { reason: "isolation_unavailable" } };

    // 1. Project mcp_probe refusal (both authority & top-level probeProjectMcp) before spawning script
    await expect(reserveMcpProbe(db, projectId, userId, hostId, { refId: "guarded-mcp" }))
      .rejects.toMatchObject(refused);
    await expect(probeProjectMcp(projectId, userId, { refId: "guarded-mcp" }))
      .rejects.toMatchObject(refused);
    expect(await db.select().from(projectHostOperations)).toEqual([]);

    // 2. Project runner_smoke refusal before lock or dispatch or executing runner binary
    const { etag: checkTag } = await getProjectBindingSettings(db, authority);
    const dispatch = vi.fn(async () => {
      throw new Error("Runner smoke reached transport under required isolation");
    });
    await expect(checkProjectRunner(db, authority, checkTag, {
      hostId,
      runnerId,
      runnerRevision: projectRunnerRevision(runnerRow),
      acknowledgeProviderCheck: true,
    }, dispatch)).rejects.toMatchObject(refused);
    expect(dispatch).not.toHaveBeenCalled();
    expect(await db.select().from(executionHostRunnerCheckLocks)).toEqual([]);

    // In-flight runnerCheckWorkloadControl also refuses when isolation becomes required before dispatch
    const claimId = randomUUID();
    const launch = runnerSupervisorInput({
      snapshot: { ...runnerRow, permissionPolicy: "default", providerKind: runnerRow.provider.kind },
    });
    const profileDigest = runnerSmokeProfileDigest(launch);
    await db.insert(executionHostRunnerCheckLocks).values({
      hostId,
      projectId,
      grantRevision: BigInt(revision),
      runnerId,
      profileDigest,
      inFlightToken: claimId,
      inFlightUntil: new Date(Date.now() + 30_000),
      lastReason: "runner_smoke_required",
    });
    await expect(runnerCheckWorkloadControl(db, lease, {
      operation: "checkProjectRunner",
      arguments: [{
        projectId,
        actorId: userId,
        runnerId,
        grantRevision: revision,
        runnerRevision: projectRunnerRevision(runnerRow),
        profileDigest,
        claimId,
      }],
    })).rejects.toMatchObject(refused);

    // 3. Installation / direct operational workload readiness probe refusal before diagnostics/MCP run
    const [hostRow] = await db.select().from(executionHosts).where(eq(executionHosts.id, hostId));
    const directHost = { ...hostRow, kind: "local_direct" as const, transport: { kind: "local_direct" as const } };
    const directProbe = vi.fn(async () => ({ ok: true, latencyMs: 1 }));
    const definition = parseAgentDefinition("core:github-intake-mcp", (await readFile(
      "test-support/fixtures/operational-core/maister-agents/github-intake-mcp.md", "utf8",
    )).replace("    - github-intake", "    - guarded-mcp"));
    await expect(assertOperationalWorkloadReadiness({
      db,
      host: directHost,
      projectId,
      runnerId,
      adapter: "codex",
      execTrust: "trusted",
      definition,
      resolvedConfig: null,
      packageDigest: randomUUID(),
      transport: {
        ...createLocalDirectTransport({ endpoint: { url: workload.url, hostKey: capability.hostKey } }),
        probeMcp: directProbe,
      },
      readDiagnostics: async () => ({
        kind: "ready" as const,
        diagnostics: { status: "ready" as const, version: "fixture", checkedAt: new Date().toISOString(), adapters: [], envRefs: [] },
      }),
    })).rejects.toMatchObject(refused);
    expect(directProbe).not.toHaveBeenCalled();

    // 4. Company runner & facade smoke probes refuse when platform or runner requires isolation
    expect(await renewWssAttachment(db, probeAttachment)).toBe(true);
    const existingCompanies = await db.select({ id: companies.id }).from(companies);
    const companyId = existingCompanies[0]?.id ?? randomUUID();
    if (!existingCompanies[0]) {
      await db.insert(companies).values({ id: companyId });
    }
    await db.insert(companyGrants).values({
      id: randomUUID(),
      companyId,
      principalType: "user",
      principalId: userId,
      action: "hosts:manage",
      createdBy: userId,
    }).onConflictDoNothing();
    const coGrant = await upsertCompanyHostGrant(db, { hostId, companyId, actorId: userId, expectedRevision: 0n });
    const coRelay = { operation: "applyCompanyBinding" as const, arguments: [companyId, coGrant.revision] as [string, number] };
    const { arguments: [coUpdate] } = await companyBindingControl(db, hostId, coRelay);
    const coBindRes = await fetch(new URL("/_workload/company-bindings", workload.url), {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(coUpdate),
    });
    expect(coBindRes.status).toBe(200);
    await acknowledgeCompanyBinding(db, lease, coRelay, { status: coBindRes.status, body: await coBindRes.json() });

    await db.update(platformRuntimeSettings).set({
      isolationPolicy: { required: true, network: "none" },
      isolationRevision: 1n,
    }).where(eq(platformRuntimeSettings.id, "singleton"));
    await expect(companyRunnerCheckControl(db, hostId, {
      operation: "checkCompanyRunner",
      arguments: [{ companyId, grantRevision: coGrant.revision, runnerId, profileDigest }],
    })).rejects.toMatchObject(refused);
    await expect(companyFacadeProbeControl(db, hostId, {
      operation: "probeCompanyFacade",
      arguments: [{ companyId, grantRevision: coGrant.revision, toolset: "company" }],
    })).rejects.toMatchObject(refused);
    const companyDispatch = vi.fn(async () => {
      throw new Error("Company smoke reached transport under required isolation");
    });
    await refreshCompanyRunnerReadiness(db, lease, { companyId, grantRevision: coGrant.revision, runnerId }, companyDispatch);
    expect(companyDispatch).not.toHaveBeenCalled();

    // Neither MCP script nor runner smoke script was ever executed
    await expect(stat(mcpStarted)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(runnerStarted)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    try {
      await host?.stop();
    } finally {
      resetApplicationLifecycleForTests();
      await closeDb();
      vi.unstubAllEnvs();
      await resources.disposeAsync();
      await rm(root, { recursive: true });
    }
  }
}, 65_000);

it("IT-ISO-10 binds company smoke evidence to the active host company grant revision and invalidates on revocation", async () => {
  const { database, resources } = await startSetupDatabase("darwin_company_smoke_grant");
  const { db } = database;
  const root = await realpath(await mkdtemp("/tmp/ms-web-co-smoke."));
  let host: Awaited<ReturnType<typeof bootNativeProjectSetup>> | undefined;

  try {
    vi.stubEnv("AUTH_URL", "https://maister.example.test");
    vi.stubEnv("DB_URL", database.databaseUrl);
    vi.stubEnv("HOME", root);
    const workload = await bootNativeProjectSetup(root);
    host = workload;
    const { capability } = workload;
    const { userId, runnerId } = await seedTaskLaunchFixture(
      database, root, "true", "https://example.test/remote/project.git",
    );
    const enrolled = await enrollFixtureSupervisor(db, userId, workload);
    const hostId = enrolled.scope.hostId;
    const offer = await enrolled.offer(db, "wss", [
      ...new Set([
        ...executionHostWssOperations, ...workloadTokens, connectorCapabilities.slots,
        PROJECT_RUNNER_CHECK_CAPABILITY, CAPABILITY_PROFILE_V2, EXECUTION_ISOLATION,
        "applyCompanyBinding", "probeCompanyFacade", "checkCompanyRunner",
        COMPANY_EXECUTION, WORKSPACE_PREPARE_COMPANY, WORKSPACE_RETAINED_DIAGNOSTIC,
        WORKSPACE_INTEGRITY,
      ]),
    ], [1], {
      supervisor: { release: "2.3.4", buildId: capability.build, revision: "a".repeat(40) },
      executionEnvironment: { os: capability.os, version: capability.osVersion, arch: capability.arch },
    });
    if (!("offerId" in offer.body)) throw new Error("Missing company smoke delivery offer");
    const companyActivation = await enrolled.activate(db, "wss", offer.body.offerId);
    const companyAttachment = companyActivation.attachment;
    if (!companyAttachment) throw new Error("Missing selected company smoke WSS attachment");
    const lease = await readActiveDeliveryLease(db, hostId);
    if (!lease) throw new Error("Missing selected company smoke delivery lease");

    const headers = { [EXECUTION_HOST_KEY_HEADER]: capability.hostKey };
    const wire = await fetch(new URL("/capabilities", workload.url), {
      headers: { ...headers, [CAPABILITY_PROFILE_HEADER]: "2", [EXECUTION_ISOLATION_HEADER]: "1" },
    });
    expect(wire.status).toBe(200);
    await applyOutboundCapabilityRefresh(db, lease, {
      ...(await wire.json()),
      workspaceProtocol: [1],
      operationalWorkspace: { version: 1, diagnosticArchive: true, worktreeBranch: true, companyWorkspace: true },
    });
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.update(executionHostObservations).set({ ownerSlots: 4 }).where(eq(executionHostObservations.hostId, hostId));
    });

    const existingCompanies = await db.select({ id: companies.id }).from(companies);
    const companyId = existingCompanies[0]?.id ?? randomUUID();
    if (!existingCompanies[0]) {
      await db.insert(companies).values({ id: companyId });
    }
    await db.insert(companyGrants).values({
      id: randomUUID(),
      companyId,
      principalType: "user",
      principalId: userId,
      action: "hosts:manage",
      createdBy: userId,
    }).onConflictDoNothing();
    const [runnerRow] = await db.select().from(platformAcpRunners).where(eq(platformAcpRunners.id, runnerId));
    const launch = runnerSupervisorInput({
      snapshot: { ...runnerRow, permissionPolicy: "default", providerKind: runnerRow.provider.kind },
    });
    const profileDigest = runnerSmokeProfileDigest(launch);

    const applyAndAckCompany = async (revision: number) => {
      expect(await renewWssAttachment(db, companyAttachment)).toBe(true);
      const relay = { operation: "applyCompanyBinding" as const, arguments: [companyId, revision] as [string, number] };
      const { arguments: [update] } = await companyBindingControl(db, hostId, relay);
      const res = await fetch(new URL("/_workload/company-bindings", workload.url), {
        method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(update),
      });
      expect(res.status).toBe(200);
      await acknowledgeCompanyBinding(db, lease, relay, { status: res.status, body: await res.json() });
      return update;
    };

    // Grant revision 1 -> apply binding -> record smoke evidence bound to revision 1
    const grant1 = await upsertCompanyHostGrant(db, { hostId, companyId, actorId: userId, expectedRevision: 0n });
    expect(grant1.revision).toBe(1);
    await applyAndAckCompany(grant1.revision);
    await expect(requireAppliedCompanyBinding(db, hostId, companyId)).resolves.toMatchObject({ grantRevision: 1 });
    const control1 = await companyRunnerCheckControl(db, hostId, {
      operation: "checkCompanyRunner",
      arguments: [{ companyId, grantRevision: grant1.revision, runnerId, profileDigest }],
    });
    expect(control1.operation).toBe("checkCompanyRunner");

    await recordCompanyRunnerReadiness(db, {
      hostId,
      companyId,
      grantRevision: grant1.revision,
      runnerId,
      lease,
      runnerRevision: projectRunnerRevision(runnerRow),
      response: {
        ready: true,
        runnerId,
        effectiveProfileDigest: profileDigest,
        reason: null,
        observedAt: new Date().toISOString(),
      },
    });
    await expect(selectCompanyExecutionHost(db, {
      companyId,
      placement: { kind: "pinned", executionHostId: hostId },
      runnerIds: [runnerId],
      requireRunnerReadiness: true,
    })).resolves.toMatchObject({ ok: true, selected: { hostId, grantRevision: 1 } });

    // Revoke grant revision 1 and remove binding on native supervisor
    await revokeCompanyHostGrant(db, { hostId, companyId, actorId: userId, expectedRevision: 1n });
    const removed = await applyAndAckCompany(1);
    expect(removed.action).toBe("remove");

    const postRevokeProbe = await fetch(new URL("/_workload/company-runner-checks", workload.url), {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ companyId, grantRevision: 1, runnerId, profileDigest }),
    });
    expect(postRevokeProbe.status).toBe(409);
    expect(await postRevokeProbe.json()).toEqual({ reason: "company_binding_required" });

    await expect(requireAppliedCompanyBinding(db, hostId, companyId))
      .rejects.toMatchObject({ details: { reason: "company_host_grant_required" } });
    await expect(companyRunnerCheckControl(db, hostId, {
      operation: "checkCompanyRunner",
      arguments: [{ companyId, grantRevision: 1, runnerId, profileDigest }],
    })).rejects.toMatchObject({ details: { reason: "company_host_grant_required" } });
    await expect(selectCompanyExecutionHost(db, {
      companyId,
      placement: { kind: "pinned", executionHostId: hostId },
      runnerIds: [runnerId],
      requireRunnerReadiness: true,
    })).resolves.toMatchObject({ ok: false, reason: "company_host_grant_required" });

    // Re-granting at revision 2 does NOT reuse revision 1 smoke evidence
    const grant2 = await upsertCompanyHostGrant(db, { hostId, companyId, actorId: userId, expectedRevision: 1n });
    expect(grant2.revision).toBe(2);
    await applyAndAckCompany(grant2.revision);
    expect(await db.select({ grantRevision: executionHostCompanyReadiness.grantRevision })
      .from(executionHostCompanyReadiness)
      .where(eq(executionHostCompanyReadiness.companyId, companyId)))
      .toEqual([{ grantRevision: 1n }]);
    await expect(selectCompanyExecutionHost(db, {
      companyId,
      placement: { kind: "pinned", executionHostId: hostId },
      runnerIds: [runnerId],
      requireRunnerReadiness: true,
    })).resolves.toMatchObject({ ok: false, reason: "execution_host_runner_unavailable" });
  } finally {
    try {
      await host?.stop();
    } finally {
      resetApplicationLifecycleForTests();
      await closeDb();
      vi.unstubAllEnvs();
      await resources.disposeAsync();
      await rm(root, { recursive: true });
    }
  }
}, 65_000);
