import { readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { requiredProjectRunOperations } from "../../../../../../../../../runtime/execution-host-control";
import type { ExecutionHostRead } from "../../../../../../../../../runtime/execution-host-reads";
import { facadeHttpsProbeCapability } from "../../../../../../../../../runtime/execution-host-facade-probe";
import * as lifecycle from "@/lib/server-lifecycle";
import { parseAgentDefinition } from "@/lib/agents/definition";
import { pinnedExecutionHostTransport } from "@/lib/execution-host/default-transport";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { projectRunnerSmokeDigest } from "@/lib/execution-host/project-readiness-predicate";
import { readPersonalHostInventory } from "@/lib/execution-host/personal-inventory";
import { enrolledLaunchRunnerPreview } from "@/lib/execution-host/project-placement";
import { assertOperationalWorkloadReadiness, executionProfileDigest, noteInteractiveRunnerDemand, pendingProjectRunnerReadiness, refreshProjectRunnerReadiness } from "@/lib/execution-host/project-run-readiness";
import { closeDb, getDb } from "@/lib/db/client";
import {
  executionHostEnrollments,
  executionHostCredentials,
  executionHostDelivery,
  executionHostObservations,
  executionHostProjectReadiness,
  executionHostRunnerCheckLocks,
  platformAcpRunners,
  platformRuntimeSettings,
  executionHostProjectGrants,
  executionHosts,
  projectMembers,
  projects,
  projectMcpBindings,
  platformMcpServers,
  projectHostOperations,
  tasks,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { projectLookup } from "../../../../../../../../../runtime/execution-host-project-operation";
import { assertExecutionHostReadOwner } from "@/lib/execution-host/transports/read-authority";
import { reserveMcpProbe } from "@/lib/execution-host/project-mcp-authority";
import { claimProjectOperation,projectWorkloadControl,recordProjectReply,applyStoredResult } from "@/lib/execution-host/project-operations";
import { currentRunnerProbe,requireRunnerProbe,validateRunnerReply } from "@/lib/execution-host/project-runner-probes";
import { checkProjectRunner, runnerCheckWorkloadControl } from "@/lib/execution-host/project-runner-check";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { bindingDigest } from "@/lib/execution-host/project-bindings";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import {
  addProjectMember,
  seedActiveUser,
} from "@/test-support/librarian-seed";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { and, eq, sql } from "drizzle-orm";

const auth = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/lib/authz", async (original) => {
  const actual = await original<typeof import("@/lib/authz")>();
  return {
    ...actual,
    requireActiveSession: () => actual.requireActiveUserById(auth.userId),
  };
});

let database: StartedPostgresTestDb;
beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "stage_d_project_binding",
  });
  await declareCurrentTestDatabaseWriter(database);
  vi.stubEnv("DB_URL", database.databaseUrl);
  vi.stubEnv("AUTH_URL", "https://maister.test");
  vi.stubEnv("AUTH_SECRET", randomUUID());
});
afterAll(async () => {
  await closeDb();
  vi.unstubAllEnvs();
  await database?.stop();
});

it("IT-RPW-04 IT-EDGE-RPW-03 IT-ONB-10 IT-EDGE-ONB-08 IT-EDGE-HBA-08 authorizes only the approved project source and rechecks owner and offer authority", async () => {
  const { GET, PATCH } = await import("../route");
  const { PUT: offer, DELETE: withdraw } =
    await import("@/app/api/me/execution-hosts/[id]/offers/[projectId]/route");
  const owner = await seedActiveUser(database.db);
  const inventory = () => readPersonalHostInventory(database.db, { id: owner, role: "member" });
  const projectAdmin = await seedActiveUser(database.db);
  const projectName = "Private project visibility fixture";
  const project = await seedProjectRow(database.db, { name: projectName });
  await database.db
    .update(projects)
    .set({ repoUrl: "https://git.example.test/team/project.git" })
    .where(eq(projects.id, project.id));
  await addProjectMember(database.db, {
    projectId: project.id,
    userId: owner,
    role: "member",
  });
  await addProjectMember(database.db, {
    projectId: project.id,
    userId: projectAdmin,
    role: "owner",
  });
  const hostId = randomUUID();
  await database.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx
      .insert(executionHosts)
      .values({
        id: hostId,
        hostKey: `eh_${randomUUID()}`,
        displayName: "Personal host",
        kind: "outbound",
        transport: { kind: "outbound" },
        readiness: "unknown",
      });
    await tx
      .insert(executionHostEnrollments)
      .values({
        hostId,
        instanceId: randomUUID(),
        ownerUserId: owner,
        storeId: randomUUID(),
      });
  });
  const origin = "https://maister.test";
  const settingsUrl = `${origin}/api/projects/${project.slug}/settings/execution-host/v2`;
  const params = { params: Promise.resolve({ slug: project.slug }) };
  const offerParams = {
    params: Promise.resolve({ id: hostId, projectId: project.id }),
  };
  const offerUrl = `${origin}/api/me/execution-hosts/${hostId}/offers/${project.id}`;
  function settings() {
    return GET(new Request(settingsUrl), params);
  }
  function change(revision: string, binding: unknown) {
    return PATCH(
      new Request(settingsUrl, {
        method: "PATCH",
        headers: {
          origin,
          "if-match": revision,
          "content-type": "application/json",
        },
        body: JSON.stringify(binding),
      }),
      params,
    );
  }
  const requested = {
    kind: "approveBinding",
    binding: {
      hostId,
      repositoryId: project.id,
      sourceRevision: "1",
      offerId: "1",
    },
  };

  auth.userId = owner;
  expect((await settings()).status).toBe(403);
  auth.userId = projectAdmin;
  const beforeOffer = await settings();
  expect(beforeOffer.status).toBe(200);
  expect(await beforeOffer.json()).toMatchObject({
    placement: { kind: "inherit" },
    bindings: [],
  });
  const unofferedTag = beforeOffer.headers.get("etag");
  if (!unofferedTag) throw new Error("The settings response has no revision");
  expect((await change(unofferedTag, requested)).status).toBe(409);

  auth.userId = owner;
  expect(
    (
      await offer(
        new Request(offerUrl, {
          method: "PUT",
          headers: { origin, "if-match": '"0"' },
        }),
        offerParams,
      )
    ).status,
  ).toBe(200);
  auth.userId = projectAdmin;
  const offeredInventory = await inventory();

  expect(offeredInventory.offers).toMatchObject([{ approval: "awaitingApproval" }]);
  expect(offeredInventory.projects).toContainEqual({ id: project.id, name: projectName });
  await database.db.delete(projectMembers).where(
    and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, owner)),
  );
  const formerMember = await readPersonalHostInventory(database.db, {
    id: owner,
    role: "viewer",
  });

  expect(formerMember.projects).toEqual([]);
  expect(JSON.stringify(formerMember)).not.toContain(projectName);
  await addProjectMember(database.db, {
    projectId: project.id,
    userId: owner,
    role: "member",
  });
  const available = await settings();
  expect(await available.json()).toMatchObject({
    bindings: [{ hostId, offerId: "1", sourceRevision: "1", state: "offered" }],
  });
  const offeredTag = available.headers.get("etag");
  if (!offeredTag) throw new Error("The offer response has no revision");
  expect(offeredTag).not.toBe(unofferedTag);
  expect((await change(unofferedTag, requested)).status).toBe(409);
  expect(
    (
      await change(offeredTag, {
        ...requested,
        binding: { ...requested.binding, repositoryId: randomUUID() },
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await change(offeredTag, {
        ...requested,
        binding: { ...requested.binding, sourceRevision: "2" },
      })
    ).status,
  ).toBe(409);
  await database.db
    .update(projects)
    .set({ repoUrl: "/private/web-only/repository" })
    .where(eq(projects.id, project.id));
  const localOnly = await settings();
  const localOnlyTag = localOnly.headers.get("etag");
  if (!localOnlyTag) throw new Error("The local-only response has no revision");
  const localJson = await localOnly.json();
  expect(localJson.source).toMatchObject({ locator: null, reason: "portable_source_required" });
  expect(JSON.stringify(localJson)).not.toContain("/private/web-only/repository");
  expect((await change(localOnlyTag, {
    ...requested,
    binding: { ...requested.binding, sourceRevision: "2" },
  })).status).toBe(409);
  await database.db
    .update(projects)
    .set({ repoUrl: "https://git.example.test/team/project.git" })
    .where(eq(projects.id, project.id));
  const currentRequest = {
    ...requested, binding: { ...requested.binding, sourceRevision: "3" },
  };
  const currentOffer = (await settings()).headers.get("etag");
  if (!currentOffer) throw new Error("The restored source has no revision");
  expect((await change(offeredTag, currentRequest)).status).toBe(409);
  const approved = await change(currentOffer, currentRequest);
  expect(approved.status).toBe(200);
  expect(await approved.json()).toEqual({ revision: "1" });
  expect(await (await change(currentOffer, currentRequest)).json()).toEqual({
    revision: "1",
  });
  const pending = await settings();
  expect(await pending.json()).toMatchObject({
    bindings: [
      { hostId, state: "pendingApply", grantRevision: "1", appliedAt: null },
    ],
  });
  const { mintAssignment } = await import("@/lib/execution-host/assignments");
  const { issueOrchestratorRunToken } = await import("@/lib/agents/tokens");
  const { verifyToken } = await import("@/lib/tokens/verify");
  const runId = await seedRun(database.db, { projectId: project.id, runKind: "flow" });
  await database.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await mintAssignment(tx, { runId, hostId, reason: "launch" });
  });
  async function recordLocalBinding(revision: bigint): Promise<void> {
    await database.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.update(executionHostProjectGrants).set({
        appliedAt: new Date(),
        bindingAckGeneration: 1n,
        bindingAckAction: "install",
      }).where(and(
        eq(executionHostProjectGrants.hostId, hostId),
        eq(executionHostProjectGrants.revision, revision),
      ));
    });
  }
  await recordLocalBinding(1n);
  expect(await (await settings()).json()).toMatchObject({
    bindings: [{ hostId, state: "applied", defaultRunnerReadiness: "host_disconnected" }],
  });
  const { POST: runCheck } = await import("../runner-checks/route");
  const runnerId = randomUUID();
  const providerSecret = `fixture-provider-${randomUUID()}`;
  await database.db.insert(platformAcpRunners).values({ id: runnerId, adapter: "claude", capabilityAgent: "claude",
    provider: { kind: "anthropic" }, model: "fixture-model", env: { FIXTURE_TOKEN: providerSecret } });
  const checkUrl = `${settingsUrl}?runnerId=${runnerId}`;
  const readSelected = () => GET(new Request(checkUrl), params);
  const selected = await readSelected();
  const selectedBody = await selected.json();
  expect(selectedBody).toMatchObject({
    bindings: [{ hostId, connectionState: "disconnected", selectedRunnerReadiness: {
      runnerId, readiness: "host_disconnected", checkCapable: false,
    } }],
  });

  const input = { hostId, runnerId, runnerRevision: selectedBody.bindings[0].selectedRunnerReadiness.runnerRevision, acknowledgeProviderCheck: true as const };
  const checkRequest = (body: object, etag: string) => new Request(`${settingsUrl}/runner-checks`, {
    method: "POST", headers: { origin, "content-type": "application/json", "if-match": etag }, body: JSON.stringify(body),
  });

  const observationId = randomUUID();
  await database.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(executionHostCredentials).values({ id: randomUUID(), hostId, generation: 1n,
      state: "active", publicKey: "fixture", keyFingerprint: createHash("sha256").update(hostId).digest("hex") });
    await tx.insert(executionHostDelivery).values({ hostId, generation: 1n, credentialGeneration: 1n,
      sessionId: randomUUID(), bootId: randomUUID(), gatewayId: "gateway-fixture", mode: "httpsPoll",
      attemptId: randomUUID(), attemptDigest: "a".repeat(64), successorPublicKey: "fixture",
      effectiveOperations: [...new Set([...requiredProjectRunOperations,"probeProjectMcp","capacity.local-claims.v1","getProjectOperationReceipt","settleProjectOperation","retireProjectOperation"]), "checkpointSession", facadeHttpsProbeCapability,
        "checkProjectRunner", "project.runner.smoke-check.v1", "probeProjectEnvRefs", "resolveProjectModels", "transferProjectWindow", "project.remote-source.v1"],
      expiresAt: new Date(Date.now() + 40_000), lastContactAt: new Date() });
    await tx.insert(executionHostObservations).values({ hostId, observationId, observedAt: new Date(),
      ownerSlots: 2, descriptor: { source: "enrolled" } });
  });
  await database.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.update(executionHostProjectGrants).set({ bindingAckGeneration: null, bindingAckAction: null })
      .where(eq(executionHostProjectGrants.hostId, hostId));
  });
  expect((await inventory()).offers).toMatchObject([{ approval: "pendingApply" }]);
  await expect(enrolledLaunchRunnerPreview(database.db, project.id, hostId, [runnerId]))
    .resolves.toMatchObject({ readiness: "binding_pending" });
  await recordLocalBinding(1n);
  expect((await inventory()).offers).toMatchObject([{ approval: "approved" }]);
  const connected = await readSelected();
  const checkTag = connected.headers.get("etag");
  if (!checkTag) throw new Error("Selected runner response has no revision");
  const connectedView = await connected.json();
  expect(connectedView).toMatchObject({ bindings: [{ hostId, connectionState: "connected",
    selectedRunnerReadiness: { runnerId, readiness: "probe_pending", checkCapable: true } }] });
  expect(await (await readSelected()).text()).not.toContain(providerSecret);
  const actor = { projectId: project.id, actorId: projectAdmin };
  const rollbackProbePolicy = new Error("Revert test probe policy");
  await expect(getDb().transaction(async (tx) => {
    await tx.insert(platformRuntimeSettings).values({ id: "singleton" }).onConflictDoNothing();
    await tx.update(platformRuntimeSettings).set({ isolationAdmissionState: "active" });
    await tx.update(projects).set({
      isolationPolicy: { required: true },
      isolationRevision: sql`${projects.isolationRevision} + 1`,
    }).where(eq(projects.id, project.id));
    const refusedDispatch = vi.fn(async () => {
      throw new Error("Protected probe reached transport");
    });
    await expect(checkProjectRunner(tx, actor, checkTag, input, refusedDispatch))
      .rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
    expect(refusedDispatch).not.toHaveBeenCalled();
    throw rollbackProbePolicy;
  })).rejects.toBe(rollbackProbePolicy);
  const started = Promise.withResolvers<void>();
  const finishCheck = Promise.withResolvers<void>();
  const dispatch = vi.fn<Parameters<typeof checkProjectRunner>[4]>(async (id, relay) => {
    started.resolve();
    await finishCheck.promise;
    expect(JSON.stringify(relay)).not.toContain(providerSecret);
    const lease = await readActiveDeliveryLease(database.db, id);
    if (!lease) throw new Error("Missing fixture delivery lease");
    await expect(getDb().transaction(async (tx) => {
      await tx.insert(platformRuntimeSettings).values({ id: "singleton" }).onConflictDoNothing();
      await tx.update(platformRuntimeSettings).set({
        isolationAdmissionState: "active",
        isolationPolicy: { required: true },
        isolationRevision: sql`${platformRuntimeSettings.isolationRevision} + 1`,
      }).where(eq(platformRuntimeSettings.id, "singleton"));
      await expect(runnerCheckWorkloadControl(tx, lease, relay))
        .rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
      throw rollbackProbePolicy;
    })).rejects.toBe(rollbackProbePolicy);
    const control = await runnerCheckWorkloadControl(database.db, lease, relay);
    expect(JSON.stringify(control)).toContain(providerSecret);
    return { status: 200, body: { runnerId, readiness: "ready", checkedAt: new Date().toISOString(),
      runnerSmokeProfileDigest: relay.arguments[0].profileDigest } };
  });
  const gateway = vi.spyOn(lifecycle, "applicationLifecycle").mockReturnValue({
    checkProjectRunner: dispatch, quiesce() {}, async drain() {},
  });
  const check = () => runCheck(checkRequest(input, checkTag), params);
  expect((await runCheck(checkRequest({ ...input, acknowledgeProviderCheck: false }, checkTag), params)).status).toBe(400);
  const { GET: stream } = await import("../stream/route");
  const openStream = () => stream(new Request(settingsUrl + "/stream?runnerId=" + runnerId,
    { signal: AbortSignal.timeout(10_000) }), params);
  auth.userId = owner;
  expect((await check()).status).toBe(403);
  expect((await openStream()).status).toBe(403);
  auth.userId = projectAdmin;
  const foreign = checkRequest(input, checkTag);
  foreign.headers.set("origin", "https://other.example.test");
  expect((await runCheck(foreign, params)).status).toBe(403);
  const malformed = checkRequest(input, checkTag);
  malformed.headers.set("if-match", "*");
  expect((await runCheck(malformed, params)).status).toBe(409);
  expect((await runCheck(checkRequest({ ...input, runnerRevision: "0".repeat(64) }, checkTag), params)).status).toBe(409);
  expect((await runCheck(checkRequest({ ...input, extra: "a".repeat(65536) }, checkTag), params)).status).toBe(413);
  const feed = await openStream();
  expect(feed.status).toBe(200);
  const reader = feed.body?.getReader();
  if (!reader) throw new Error("Missing project host stream");
  const event = async () => new TextDecoder().decode((await reader.read()).value);
  expect(await event()).toContain(connectedView.viewRevision);
  expect(dispatch).not.toHaveBeenCalled();
  const probeStarted = Promise.withResolvers<void>();
  const releaseProbe = Promise.withResolvers<void>();
  const active = await readActiveDeliveryLease(database.db, hostId);
  if (!active) throw new Error("Missing lease");
  const staleProbe = refreshProjectRunnerReadiness(database.db, active, {
    project_id: project.id, runner_id: runnerId,
  }, async () => {
    probeStarted.resolve();
    await releaseProbe.promise;
    return { status: 503, body: {} };
  });
  await Promise.race([probeStarted.promise, staleProbe]);
  const otherRunner = randomUUID();
  const firstCheck = check();
  try {
    await Promise.race([started.promise, firstCheck.then((result) => {
      throw new Error("Runner check refused before dispatch with status " + result.status);
    })]);
    expect(await pendingProjectRunnerReadiness(database.db, active)).toBeUndefined();
    const inProgress = await check();
    expect(inProgress.status).toBe(202);
    expect(await inProgress.json()).toEqual({ reason: "runner_check_in_progress" });
    const checking = await (await readSelected()).json();
    expect(checking).toMatchObject({ bindings: [{ selectedRunnerReadiness: { checkInProgress: true } }] });
    expect(checking.viewRevision).not.toBe(connectedView.viewRevision);
    expect(await event()).toContain(checking.viewRevision);
    await database.db.insert(platformAcpRunners).values({ id: otherRunner, adapter: "claude", capabilityAgent: "claude",
      provider: { kind: "anthropic" }, model: "other-model", env: {} });
    await noteInteractiveRunnerDemand(database.db, project.id, [otherRunner]);
    expect(await pendingProjectRunnerReadiness(database.db, active)).toEqual({ project_id: project.id, runner_id: otherRunner });
  } finally {
    finishCheck.resolve();
    await reader.cancel();
  }
  const response = await firstCheck;
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ runnerId, readiness: "ready" });
  const cooldown = await check();
  expect(cooldown.status).toBe(429);
  expect(await cooldown.json()).toEqual({ reason: "runner_check_rate_limited" });
  expect(Number(cooldown.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(dispatch).toHaveBeenCalledTimes(1);
  releaseProbe.resolve();
  await staleProbe;
  expect(await database.db.select().from(executionHostProjectReadiness)
    .where(eq(executionHostProjectReadiness.runnerId, runnerId))).toEqual([]);
  const lease = await readActiveDeliveryLease(database.db, hostId);
  const [currentRunner] = await database.db.select().from(platformAcpRunners).where(eq(platformAcpRunners.id, runnerId));
  if (!lease || !currentRunner) throw new Error("Fixture lost its runner or delivery lease");
  const readiness = executionHostProjectReadiness;
  const now = new Date();
  await database.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(readiness).values({ hostId, projectId: project.id, grantRevision: 1n, runnerId,
      runnerRevision: projectRunnerRevision(currentRunner), observationId, effectiveProfileDigest: executionProfileDigest(lease),
      reason: "git_source_unavailable", checkedAt: now, expiresAt: new Date(now.getTime() + 40_000) });
  });
  async function expectReadiness(reason: string) {
    expect(await (await readSelected()).json()).toMatchObject({ bindings: [{
      selectedRunnerReadiness: { readiness: reason },
    }] });
    expect(await enrolledLaunchRunnerPreview(database.db, project.id, hostId, [runnerId])).toMatchObject({ readiness: reason });
  }
  await expectReadiness("git_source_unavailable");
  const [primary] = await database.db.select().from(platformAcpRunners).where(eq(platformAcpRunners.id, otherRunner));
  await database.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(readiness).values({ hostId, projectId: project.id, grantRevision: 1n, runnerId: otherRunner,
      runnerRevision: projectRunnerRevision(primary), runnerSmokeProfileDigest: projectRunnerSmokeDigest(primary),
      observationId, effectiveProfileDigest: executionProfileDigest(lease),
      reason: null, checkedAt: now, expiresAt: new Date(now.getTime() + 40_000) });
  });
  const multiRunnerPreview = () => enrolledLaunchRunnerPreview(database.db, project.id, hostId, [otherRunner, runnerId]);
  expect(await multiRunnerPreview()).toMatchObject({ runnerId, readiness: "git_source_unavailable" });
  // A failure before local cache invalidation must supersede the old positive attestation.
  const clearCooldown = () => database.db.update(executionHostRunnerCheckLocks).set({ cooldownUntil: null })
    .where(eq(executionHostRunnerCheckLocks.runnerId, runnerId));
  const {scope} = await currentRunnerProbe(database.db,hostId,project.id,runnerId);
  const discovery = {operation:"resolveProjectModels" as const, arguments:[projectAdmin,scope] as [string,typeof scope]};
  await expect(requireRunnerProbe(database.db,hostId,discovery)).resolves.toMatchObject({storeId:lease.storeId});
  await expect(requireRunnerProbe(database.db,hostId,{...discovery,arguments:[projectAdmin,{...scope,storeId:randomUUID()}]})).rejects.toThrow();
  const rollbackProbe=Error("rollback MCP probe fixture");
  await expect(getDb().transaction(async tx=>{
    const targetId=randomUUID(),bindingId=randomUUID();
    await tx.update(projects).set({defaultRunnerId:runnerId,executionHostAutoPlacement:true}).where(eq(projects.id,project.id));
    await tx.insert(platformMcpServers).values({id:targetId,enabled:true,transport:"http",url:"https://external.example.test/mcp",headers:{"X-API":"env:SECRET_REF"},trustStatus:"trusted"});
    await tx.insert(projectMcpBindings).values({id:bindingId,projectId:project.id,refId:targetId,targetKind:"platform",targetId});
    const reserve=()=>reserveMcpProbe(tx,project.id,projectAdmin,hostId,{refId:targetId});
    const id=await reserve();
    expect(await reserve()).toBe(id);
    const [owner]=await tx.select().from(projectHostOperations).where(eq(projectHostOperations.id,id));
    expect(JSON.stringify(owner.requestPayload)).not.toMatch(/SECRET_REF|external\.example/);
    const claim=await claimProjectOperation(tx,id);
    if(!claim||claim.operation!=="probeProjectMcp")throw new Error("Missing probe claim");
    expect(await claimProjectOperation(tx,id)).toBeNull();
    const control=await projectWorkloadControl(tx,lease,claim);
    if(control.operation!=="probeProjectMcp")throw new Error("Missing probe command");
    expect(await projectWorkloadControl(tx,lease,{...claim,operation:"transferProjectWindow"})).toMatchObject({operation:"transferProjectWindow"});
    const facade: Extract<ExecutionHostRead, { operation: "probeProjectFacade" }> = {
      operation: "probeProjectFacade",
      arguments: [project.id, { challenge: randomUUID(), revision: scope.grantRevision, digest: "a".repeat(64) }],
    };
    await expect(assertExecutionHostReadOwner(tx, hostId, facade)).resolves.toBeUndefined();
    for (const layer of ["platform", "project", "runner"] as const) {
      const rollback = new Error("Restore probe settings after " + layer);
      await expect(tx.transaction(async (guarded) => {
        await guarded.insert(platformRuntimeSettings).values({ id: "singleton" }).onConflictDoNothing();
        await guarded.update(platformRuntimeSettings).set({ isolationAdmissionState: "active" })
          .where(eq(platformRuntimeSettings.id, "singleton"));
        if (layer === "platform") await guarded.update(platformRuntimeSettings).set({
          isolationRevision: sql`${platformRuntimeSettings.isolationRevision} + 1`,
          isolationPolicy: { required: true },
        }).where(eq(platformRuntimeSettings.id, "singleton"));
        if (layer === "project") await guarded.update(projects).set({
          isolationRevision: sql`${projects.isolationRevision} + 1`,
          isolationPolicy: { required: true },
        }).where(eq(projects.id, project.id));
        if (layer === "runner") await guarded.update(platformAcpRunners).set({
          isolationRevision: sql`${platformAcpRunners.isolationRevision} + 1`,
          isolationPolicy: { required: true },
        }).where(eq(platformAcpRunners.id, runnerId));

        const refused = { details: { reason: "isolation_unavailable" } };
        await expect(reserveMcpProbe(guarded, project.id, projectAdmin, hostId, { refId: targetId }))
          .rejects.toMatchObject(refused);
        await expect(projectWorkloadControl(guarded, lease, claim)).rejects.toMatchObject(refused);
        await expect(projectWorkloadControl(guarded, lease, { ...claim, operation: "transferProjectWindow" }))
          .rejects.toMatchObject(refused);
        if (layer !== "runner")
          await expect(assertExecutionHostReadOwner(guarded, hostId, facade)).rejects.toMatchObject(refused);
        const read = vi.fn(async () => ({ status: 503, body: null }));
        await refreshProjectRunnerReadiness(guarded, lease, {
          project_id: project.id, runner_id: runnerId,
        }, read);
        expect(read).not.toHaveBeenCalled();
        throw rollback;
      })).rejects.toBe(rollback);
    }
    const [recordedHost] = await tx.select().from(executionHosts).where(eq(executionHosts.id, hostId));
    const directHost = { ...recordedHost, kind: "local_direct", transport: { kind: "local_direct" } } as const;
    const definition = parseAgentDefinition("core:github-intake-mcp", (await readFile(
      "test-support/fixtures/operational-core/maister-agents/github-intake-mcp.md", "utf8",
    )).replace("    - github-intake", "    - " + targetId));
    const directProbe = vi.fn(async () => ({ ok: true, latencyMs: 1 }));
    const rollbackDrift = new Error("Restore settings after diagnostics");
    await expect(tx.transaction(async (guarded) => {
      const readDiagnostics = vi.fn(async () => {
        await guarded.insert(platformRuntimeSettings).values({ id: "singleton" }).onConflictDoNothing();
        await guarded.update(platformRuntimeSettings).set({ isolationAdmissionState: "active" })
          .where(eq(platformRuntimeSettings.id, "singleton"));
        await guarded.update(platformAcpRunners).set({
          isolationRevision: sql`${platformAcpRunners.isolationRevision} + 1`,
          isolationPolicy: { required: true },
        }).where(eq(platformAcpRunners.id, runnerId));
        return {
          kind: "ready" as const,
          diagnostics: {
            status: "ready" as const,
            version: "fixture",
            checkedAt: new Date().toISOString(),
            adapters: [],
            envRefs: [],
          },
        };
      });
      await expect(assertOperationalWorkloadReadiness({
        db: guarded,
        host: directHost,
        projectId: project.id,
        runnerId,
        adapter: "claude",
        execTrust: "trusted",
        definition,
        resolvedConfig: null,
        packageDigest: randomUUID(),
        transport: {
          ...pinnedExecutionHostTransport({ url: "http://127.0.0.1:1", hostKey: directHost.hostKey }),
          probeMcp: directProbe,
        },
        readDiagnostics,
      })).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
      expect(readDiagnostics).toHaveBeenCalledOnce();
      expect(directProbe).not.toHaveBeenCalled();
      throw rollbackDrift;
    })).rejects.toBe(rollbackDrift);
    await tx.update(projectMcpBindings).set({configOverlay:{headerRemap:{"X-API":"env:OTHER"}}}).where(eq(projectMcpBindings.id,bindingId));
    await expect(projectWorkloadControl(tx,lease,claim)).rejects.toThrow();
    await tx.update(projectMcpBindings).set({configOverlay:{}}).where(eq(projectMcpBindings.id,bindingId));
    await tx.update(platformMcpServers).set({supportedAgents:["codex"]}).where(eq(platformMcpServers.id,targetId));
    await expect(projectWorkloadControl(tx,lease,claim)).rejects.toThrow();
    await tx.update(platformMcpServers).set({supportedAgents:["claude"]}).where(eq(platformMcpServers.id,targetId));
    await tx.update(projectHostOperations).set({leaseExpiresAt:new Date(Date.now()-1000),nextAttemptAt:new Date(Date.now()-1000)}).where(eq(projectHostOperations.id,id));
    const lookup=await claimProjectOperation(tx,id);
    if(lookup?.operation!=="getProjectOperationReceipt")throw Error("Must reconcile lost response without another initialize");
    await recordProjectReply(tx,lookup,{status:200,body:{...projectLookup(control.arguments[0]),phase:"completed",result:{objectId:id,byteLength:0,sha256:createHash("sha256").digest("hex")}}});
    const settle=await claimProjectOperation(tx,id);
    if(!settle)throw Error("Missing probe settlement");
    expect(await applyStoredResult(tx,settle)).toBe(true);
    throw rollbackProbe;
  })).rejects.toBe(rollbackProbe);
  const env = { ...scope,envRefNames:["HOME"] };
  const arbitrary = {operation:"probeProjectEnvRefs" as const, arguments:[project.id,env] as [string,typeof env]};
  await expect(requireRunnerProbe(database.db,hostId,arbitrary)).rejects.toThrow();
  for(const present of [{}, {HOME:true,UNKNOWN:true}, {HOME:"secret"}])
    expect(()=>validateRunnerReply(arbitrary,{status:200,body:{revision:scope.runnerRevision,present}})).toThrow();
  await clearCooldown();
  let sent = false;
  await expect(checkProjectRunner(database.db,actor,checkTag,input,async(id,relay)=>{
    const result=await dispatch(id,relay);
    sent=true;
    await database.db.update(platformAcpRunners).set({model:"replacement-model"}).where(eq(platformAcpRunners.id,runnerId));
    return result;
  })).rejects.toThrow();
  expect(sent).toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(2);
  await expect(requireRunnerProbe(database.db,hostId,discovery)).rejects.toThrow();
  await database.db.update(platformAcpRunners).set({model:currentRunner.model}).where(eq(platformAcpRunners.id,runnerId));
  await clearCooldown();
  await expect(checkProjectRunner(database.db, actor, checkTag, input, async () => ({
    status: 200, body: { runnerId, readiness: "runner_configuration_unavailable",
      checkedAt: new Date().toISOString(), runnerSmokeProfileDigest: null },
  }))).resolves.toMatchObject({ kind: "checked" });
  const probe = vi.fn(async () => ({ status: 503, body: {} }));
  const refresh = () => refreshProjectRunnerReadiness(database.db, lease, {
    project_id: project.id, runner_id: runnerId,
  }, probe);
  await refresh();
  expect(probe).not.toHaveBeenCalled();
  await expectReadiness("runner_configuration_unavailable");
  expect(await multiRunnerPreview()).toMatchObject({ runnerId, readiness: "runner_configuration_unavailable" });
  await clearCooldown();
  await expect(checkProjectRunner(database.db, actor, checkTag, input, dispatch)).resolves.toMatchObject({ kind: "checked" });
  await refresh();
  expect(probe).toHaveBeenCalledOnce();
  await expectReadiness("runner_diagnostics_unavailable");
  await clearCooldown();
  await expect(checkProjectRunner(database.db, actor, checkTag, input, async () => {
    throw new Error("delivery interrupted");
  })).rejects.toThrow("delivery interrupted");
  await refresh();
  expect(probe).toHaveBeenCalledOnce();
  await expectReadiness("runner_smoke_required");
  await database.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.update(readiness).set({ effectiveProfileDigest: "b".repeat(64) })
      .where(and(eq(readiness.hostId, hostId), eq(readiness.runnerId, runnerId)));
  });
  await expectReadiness("probe_pending");
  expect(await multiRunnerPreview()).toMatchObject({ runnerId, readiness: "probe_pending" });
  await database.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.update(readiness).set({ effectiveProfileDigest: executionProfileDigest(lease), runnerRevision: "c".repeat(64) })
      .where(and(eq(readiness.hostId, hostId), eq(readiness.runnerId, runnerId)));
  });
  await expectReadiness("probe_pending");
  await database.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.update(executionHostDelivery).set({
      effectiveOperations: lease.effectiveOperations.filter((op) => op !== "project.runner.smoke-check.v1"),
    }).where(eq(executionHostDelivery.hostId, hostId));
  });
  await expectReadiness("runner_check_unsupported");
  expect(await multiRunnerPreview()).not.toHaveProperty("runnerId");
  const unsupported = await check();
  expect(unsupported.status).toBe(426);
  expect(await unsupported.json()).toEqual({ reason: "runner_check_unsupported" });
  gateway.mockRestore();
  expect(dispatch).toHaveBeenCalledTimes(3);
  const credential = await issueOrchestratorRunToken({ projectId: project.id, runId });
  await expect(verifyToken(credential.secret)).resolves.toMatchObject({ boundRunId: runId });
  const approvedTag = (await settings()).headers.get("etag");
  if (!approvedTag) throw new Error("The approval response has no revision");
  const removal = { kind: "removeBinding", hostId, grantRevision: "1" };
  expect(await (await change(approvedTag, removal)).json()).toEqual({
    revision: "1",
  });
  await expect(verifyToken(credential.secret)).rejects.toMatchObject({ kind: "revoked" });
  expect(await (await change(approvedTag, removal)).json()).toEqual({
    revision: "1",
  });
  const removed = await settings();
  expect(await removed.json()).toMatchObject({
    bindings: [{ hostId, offerId: "1", state: "offered" }],
  });
  const removedTag = removed.headers.get("etag");
  if (!removedTag) throw new Error("The removal response has no revision");
  expect(removedTag).not.toBe(currentOffer);
  expect((await change(currentOffer, currentRequest)).status).toBe(409);
  expect(await (await change(removedTag, currentRequest)).json()).toEqual({
    revision: "2",
  });
  await recordLocalBinding(2n);
  await expect(verifyToken(credential.secret)).rejects.toMatchObject({ kind: "revoked" });

  await database.pool.query("UPDATE users SET account_status='disabled' WHERE id=$1", [owner]);
  expect(await readActiveDeliveryLease(database.db, hostId)).toBeUndefined();
  await expect(
    enrolledLaunchRunnerPreview(database.db, project.id, hostId, [runnerId]),
  ).resolves.toMatchObject({ readiness: "host_disconnected" });
  await database.pool.query("UPDATE users SET account_status='active' WHERE id=$1", [owner]);

  auth.userId = owner;
  expect(
    (
      await withdraw(
        new Request(offerUrl, {
          method: "DELETE",
          headers: { origin, "if-match": '"1"' },
        }),
        offerParams,
      )
    ).status,
  ).toBe(200);
  auth.userId = projectAdmin;
  const withdrawn = await settings();
  expect(await withdrawn.json()).toMatchObject({ bindings: [] });
  const withdrawnTag = withdrawn.headers.get("etag");
  if (!withdrawnTag) throw new Error("The withdrawal response has no revision");
  expect(withdrawnTag).not.toBe(unofferedTag);
  expect((await change(withdrawnTag, currentRequest)).status).toBe(409);
  const { GET: readLegacy, PATCH: changeLegacy } = await import("../../route");
  const legacyUrl = settingsUrl.slice(0, -3);
  const previousLegacy = await readLegacy(new Request(legacyUrl), params);
  const legacyTag = previousLegacy.headers.get("etag");
  if (!legacyTag) throw new Error("The legacy preference has no revision");

  const auto = await change(withdrawnTag, { kind: "setPolicy", placement: { kind: "anyEligible" } });
  expect(auto.status).toBe(200);
  const automatic = await settings();
  expect(await automatic.json()).toMatchObject({ placement: { kind: "anyEligible" } });
  const hiddenFromLegacy = await readLegacy(new Request(legacyUrl), params);
  expect(hiddenFromLegacy.status).toBe(409);
  expect(hiddenFromLegacy.headers.get("location")).toBe(new URL(settingsUrl).pathname);
  expect((await changeLegacy(new Request(legacyUrl, {
    method: "PATCH",
    headers: { origin, "if-match": legacyTag, "content-type": "application/json" },
    body: JSON.stringify({ defaultExecutionHostId: null }),
  }), params)).status).toBe(409);

  const automaticTag = automatic.headers.get("etag");
  if (!automaticTag) throw new Error("The automatic preference has no revision");
  expect((await change(automaticTag, { kind: "setPolicy", placement: { kind: "inherit" } })).status).toBe(200);
  expect((await readLegacy(new Request(legacyUrl), params)).status).toBe(200);
});

it("IT-EDGE-HBI-01 shows the approved source and reaches the 101st supervisor with a project-wide ETag", async () => {
  const { GET, PATCH } = await import("../route");
  const project = await seedProjectRow(database.db);
  const original = await seedActiveUser(database.db);
  const second = await seedActiveUser(database.db);
  for (const userId of [original, second])
    await addProjectMember(database.db, { projectId: project.id, userId, role: "owner" });
  const locator = "git@git.example.test:team/execution.git";
  await database.db.update(projects).set({ repoUrl: locator, mainBranch: "review/approved" }).where(eq(projects.id, project.id));
  await database.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.execute(sql`INSERT INTO execution_hosts (id, host_key, display_name, kind, transport)
      SELECT 'stage-d-page-' || lpad(value::text,3,'0'), 'eh_stage_d_page_' || value,
        'Supervisor ' || lpad(value::text,3,'0'), 'outbound', '{"kind":"outbound"}'
      FROM generate_series(1,101) AS value`);
    await tx.execute(sql`INSERT INTO execution_host_enrollments (host_id, instance_id, store_id)
      SELECT id, 'pagination-fixture', gen_random_uuid() FROM execution_hosts WHERE id LIKE 'stage-d-page-%'`);
  });
  auth.userId = original;
  const origin = "https://maister.test";
  const url = `${origin}/api/projects/${project.slug}/settings/execution-host/v2`;
  const context = { params: Promise.resolve({ slug: project.slug }) };
  const initial = await GET(new Request(url), context);
  const body = await initial.json();
  expect(initial.status, JSON.stringify(body)).toBe(200);
  expect(body.source).toMatchObject({ locator, branch: "refs/heads/review/approved", sourceRevision: expect.any(String), reason: null });
  const nextUrl = `${url}?cursor=${encodeURIComponent(body.nextCursor)}`;
  const pageTwo = await GET(new Request(nextUrl), context);
  expect(pageTwo.status).toBe(200);
  const currentTag = initial.headers.get("etag");
  if (!currentTag) throw new Error("Missing project-wide ETag");
  expect(pageTwo.headers.get("etag")).toBe(currentTag);
  const found = (await pageTwo.json()).bindings.find(({ hostId }: { hostId: string }) => hostId === "stage-d-page-101");
  expect(found).toMatchObject({ state: "offered" });
  auth.userId = second;
  expect((await GET(new Request(nextUrl), context)).status).toBe(400);
  auth.userId = original;
  const mutate = (tag: string, data: unknown) => PATCH(new Request(url, {
    method: "PATCH", headers: { origin, "if-match": tag, "content-type": "application/json" }, body: JSON.stringify(data),
  }), context);
  expect((await mutate(currentTag, { kind: "approveBinding", binding: {
    hostId: found.hostId, repositoryId: project.id, sourceRevision: body.source.sourceRevision,
  } })).status).toBe(200);
  const [sourceProject] = await database.db.select().from(projects).where(eq(projects.id, project.id));
  await database.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(executionHostProjectGrants).values(Array.from({ length: 100 }, (_, index) => {
      const hostId = `stage-d-page-${String(index + 1).padStart(3, "0")}`;
      return { hostId, projectId: project.id, revision: 1n, approvedByUserId: original,
        repositoryId: project.id, sourceRevision: body.source.sourceRevision, bindingDigest: bindingDigest(sourceProject, hostId, null) };
    }));
  });
  const taskId = randomUUID();
  await database.db.insert(tasks).values({ id: taskId, projectId: project.id,
    title: "Launch with a paged pin", prompt: "Use the selected supervisor.", number: 1 });
  const { GET: launchHosts } = await import("@/app/api/task-launch-intents/hosts/route");
  const hostsUrl = `${origin}/api/task-launch-intents/hosts?taskId=${taskId}`;
  const firstChoices = await (await launchHosts(new Request(hostsUrl))).json();
  expect(firstChoices.hosts).toHaveLength(100);
  const lastChoices = await launchHosts(new Request(`${hostsUrl}&cursor=${encodeURIComponent(firstChoices.nextCursor)}`));
  expect(await lastChoices.json()).toEqual({ hosts: [{ id: found.hostId, displayName: "Supervisor 101" }], nextCursor: null });
  expect((await launchHosts(new Request(`${hostsUrl}&cursor=${encodeURIComponent(body.nextCursor)}`))).status).toBe(400);
  const pin = { kind: "setPolicy", placement: { kind: "pinned", executionHostId: found.hostId } };
  expect((await mutate(currentTag, pin)).status).toBe(409);
  const fresh = (await GET(new Request(nextUrl), context)).headers.get("etag");
  if (!fresh) throw new Error("Missing refreshed ETag");
  expect((await mutate(fresh, pin)).status).toBe(200);
  const pinnedTag = (await GET(new Request(url), context)).headers.get("etag");
  if (!pinnedTag) throw new Error("Missing saved placement ETag");
  expect((await mutate(pinnedTag, { kind: "removeBinding", hostId: found.hostId, grantRevision: "1" })).status).toBe(200);
});
