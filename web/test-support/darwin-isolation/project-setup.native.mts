import type { ProjectOperationRelay } from "../../../runtime/execution-host-project-operation";
import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { bootNativeProjectSetup } from "#darwin-setup-host";
import {
  CAPABILITY_PROFILE_HEADER,
  CAPABILITY_PROFILE_V2,
  EXECUTION_HOST_KEY_HEADER,
  EXECUTION_ISOLATION_HEADER,
} from "../../../runtime/execution-host-address";
import { executionHostWssOperations } from "../../../runtime/execution-host-control";
import { connectorCapabilities, EXECUTION_ISOLATION, workloadTokens } from "../../../runtime/execution-host-profile";
import { PROJECT_RUNNER_CHECK_CAPABILITY } from "../../../runtime/execution-host-runner-check";
import { projectTransferAuthorization, projectTransferPath } from "../../../runtime/project-transfer";

import { confirmCapabilityTrust } from "@/lib/capabilities/import";
import { closeDb } from "@/lib/db/client";
import {
  capabilityImports,
  executionIsolationBindings,
  platformRuntimeSettings,
  projectDependencyAttempts,
  projectDependencySetupReceipts,
  projectHostOperations,
  projects,
  runs,
} from "@/lib/db/schema";
import { applyOutboundCapabilityRefresh } from "@/lib/execution-host/capability-refresh";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { acknowledgeBinding, bindingControl } from "@/lib/execution-host/project-binding-delivery";
import { changeProjectBinding, getProjectBindingSettings, projectSource } from "@/lib/execution-host/project-bindings";
import { reconcileProjectOperation } from "@/lib/execution-host/project-operation-recovery";
import { projectWorkloadControl } from "@/lib/execution-host/project-operations";
import { redeemProjectWindow } from "@/lib/execution-host/project-transfers";
import { createLocalDirectTransport } from "@/lib/execution-host/transports/local-direct";
import { attachPackage, installPackageRevision } from "@/lib/packages/attach";
import { serviceDependency } from "@/lib/project-dependencies/worker";
import { registerApplicationLifecycle, resetApplicationLifecycleForTests } from "@/lib/server-lifecycle";
import { enrollFixtureSupervisor } from "@/test-support/enrolled-supervisor";
import { declareCurrentTestDatabaseWriter, startMainPostgresTestDb } from "@/test-support/pg-container";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

it("IT-ISO-10 completes post-trust setup on the selected native host after losing the write reply", async () => {
  const database = await startMainPostgresTestDb({ databaseName: "darwin_native_setup" });
  const { db } = database;
  const root = await realpath(await mkdtemp("/tmp/ms-web-setup."));
  let host: Awaited<ReturnType<typeof bootNativeProjectSetup>> | undefined;

  try {
    await declareCurrentTestDatabaseWriter(database);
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
    const confirm = () => confirmCapabilityTrust({ db, projectId, actorUserId: userId, capabilityRefId: member.capabilityRefId });
    await expect(confirm()).rejects.toMatchObject({ details: { reason: "setup_host_pending", trustAccepted: true } });

    const [queued] = await db.select().from(projectHostOperations);
    expect(queued).toMatchObject({ state: "queued", purpose: "dependency_setup", executionHostId: hostId, hostStoreId: capability.storeId });
    expect(await db.select().from(runs)).toEqual([]);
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
      await database.stop();
      await rm(root, { recursive: true });
    }
  }
}, 65_000);
