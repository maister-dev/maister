import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";

import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import type { IsolationCapability } from "../../../runtime/execution-isolation";
import { EXECUTION_HOST_KEY_HEADER, EXECUTION_ISOLATION_HEADER } from "../../../runtime/execution-host-address";
import { EXECUTION_ISOLATION } from "../../../runtime/execution-host-profile";
import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import { parseExecutionHostCapabilities } from "../../../runtime/structured-ask-capability";
import { isolationPolicyDigest, parseEffectiveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import { describeHostProcessWorkload } from "../workload-profile";
import { assertCanonicalDirectoryNoFollow } from "../workspace-file-root";
import { pairedWorkloadProfile } from "../connector/channel";
import {
  createEnvelope,
  createSession,
  envelope,
  fenceFor,
  fixtureIsolationCapability,
  fixtureSupervisorRelease,
  postJson,
  type BootedHost,
} from "./_fixtures/boot-host";
import { conversationIsolationCapability } from "./_fixtures/controlled-conversation-supervisor";
import { materializeEmptyDirectory, addressedRequest, waitForWorkspaceReceipt } from "./_fixtures/prepare-workspace";
import { bootTestHost, createRuntimeRoot } from "./_fixtures/owned-runtime";

const runners = "MAISTER_STRUCTURED_ASK_FILE_RUNNERS";
const profileHeader = "x-maister-capability-profile";
const isolationHeader = "x-maister-execution-isolation";

async function profile(host: BootedHost) {
  const response = await fetch(`${host.url}/capabilities`, {
    headers: { [profileHeader]: "2" },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("vary")?.toLowerCase().split(/,\s*/u)).toContain(profileHeader);
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toMatchObject({
    hostKey: host.hostState.hostKey,
    bootId: host.hostState.bootId,
    storeId: host.hostState.storeId,
    multiWindowUploadV2: true,
    workspaceFileRefV1: true,
  });
  return body;
}

beforeEach(() => {
  vi.stubEnv(runners, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Stage B capability discovery", () => {
  it("advertises zero isolation capability and refuses protected launch while keeping legacy workspace.run and ACP alive", async () => {
    const root = await realpath(await createRuntimeRoot("workload-profile-"));
    const workspaceDir = join(root, "workspace");

    await mkdir(workspaceDir);
    const { app, hostState } = await bootTestHost({
      runtimeRoot: root,
      killGraceMs: 500,
      installedRelease: {
        schemaVersion: 1,
        release: "2.3.4",
        buildId: "linux-build-1",
        revision: "a".repeat(40),
        target: "linux-x64",
        backend: { id: "host-process", version: "1" },
      },
      verifiedIsolation: () => null,
    });

    const capRes = await app.inject({
      method: "GET",
      url: "/capabilities",
      headers: {
        [EXECUTION_HOST_KEY_HEADER]: hostState.hostKey,
        "x-maister-capability-profile": "2",
        [EXECUTION_ISOLATION_HEADER]: "1",
      },
    });

    expect(capRes.statusCode).toBe(200);
    const capBody = capRes.json() as Record<string, unknown>;
    const parsedCaps = parseExecutionHostCapabilities(capBody);

    expect(parsedCaps.ok).toBe(true);
    if (parsedCaps.ok) {
      expect(parsedCaps.value.isolation).toBeUndefined();
    }
    expect(capBody).not.toHaveProperty("isolation");

    const runId = randomUUID();
    const assignmentId = randomUUID();
    const adoptRes = await app.inject({
      method: "POST",
      url: "/workspaces/adopt",
      headers: { [EXECUTION_HOST_KEY_HEADER]: hostState.hostKey },
      payload: {
        command: {
          id: randomUUID(),
          kind: "workspace.adopt",
          issuedAt: new Date().toISOString(),
        },
        fence: {
          hostKey: hostState.hostKey,
          assignmentId,
          assignmentEpoch: 1,
          runId,
        },
        payload: {
          runId,
          projectSlug: "demo",
          kind: "directory",
          path: workspaceDir,
        },
      },
    });

    expect(adoptRes.statusCode).toBe(200);
    const { executionWorkspaceId } = adoptRes.json() as {
      executionWorkspaceId: string;
    };

    const policy = parseEffectiveIsolationPolicy({
      version: 1,
      workspace: "worktree",
      network: "none",
      destinationIds: [],
      serviceIds: [],
      toolIds: [],
      mcpIds: [],
      readOnlyRootIds: [],
      writableRootIds: [],
      hardLimits: [],
      limits: {
        timeoutMs: 60_000,
        memoryBytes: 1_073_741_824,
        processes: 16,
        cpuMillicores: 1000,
      },
    });
    const protectedCommandId = randomUUID();
    const protectedIntent = parseIsolationIntent({
      version: 1,
      owner: {
        kind: "acp_session",
        commandId: protectedCommandId,
        runId,
        assignmentId,
        assignmentEpoch: 1,
        slot: "default",
      },
      target: {
        hostKey: hostState.hostKey,
        storeId: hostState.storeId,
        bootId: hostState.bootId,
        capabilityDigest: "b".repeat(64),
        workspace: { id: executionWorkspaceId, generation: 1 },
      },
      policy,
      policyDigest: isolationPolicyDigest(policy),
      authorityDigest: "d".repeat(64),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const protectedCreate = await app.inject({
      method: "POST",
      url: "/sessions",
      headers: { [EXECUTION_HOST_KEY_HEADER]: hostState.hostKey },
      payload: {
        command: {
          id: protectedCommandId,
          kind: "session.create",
          issuedAt: new Date().toISOString(),
        },
        fence: {
          hostKey: hostState.hostKey,
          assignmentId,
          assignmentEpoch: 1,
          runId,
        },
        payload: {
          executionWorkspaceId,
          stepId: "step-1",
          executor: { agent: "claude", model: "claude-sonnet-4-6" },
          isolationIntent: protectedIntent,
        },
      },
    });

    expect(protectedCreate.statusCode).toBe(409);
    expect(protectedCreate.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "isolation_unavailable" },
    });
    expect(hostState.getReceipt(protectedCommandId)).toBeNull();

    const protectedWorkspaceCmdId = randomUUID();
    const protectedWorkspaceRes = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${executionWorkspaceId}/commands`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: hostState.hostKey },
      payload: {
        workspaceProtocol: 1,
        owner: {
          kind: "assignment",
          hostKey: hostState.hostKey,
          runId,
          assignmentId,
          assignmentEpoch: 1,
        },
        command: {
          id: protectedWorkspaceCmdId,
          kind: "workspace.run",
          issuedAt: new Date().toISOString(),
        },
        payload: {
          generation: 1,
          workload: "check",
          declarationId: "project-check",
          inputGeneration: 1,
          inputDigest: "c".repeat(64),
          isolationIntent: parseIsolationIntent({
            version: 1,
            owner: {
              kind: "workspace_command",
              commandId: protectedWorkspaceCmdId,
              runId,
              assignmentId,
              assignmentEpoch: 1,
            },
            target: {
              hostKey: hostState.hostKey,
              storeId: hostState.storeId,
              bootId: hostState.bootId,
              capabilityDigest: "b".repeat(64),
              workspace: { id: executionWorkspaceId, generation: 1 },
            },
            policy,
            policyDigest: isolationPolicyDigest(policy),
            authorityDigest: "d".repeat(64),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
        },
      },
    });

    expect(protectedWorkspaceRes.statusCode).toBe(409);
    expect(protectedWorkspaceRes.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "isolation_unavailable" },
    });
    expect(hostState.getReceipt(protectedWorkspaceCmdId)).toBeNull();

    // Legacy ACP session create remains functional without a verified isolation driver.
    const legacySessionRes = await app.inject({
      method: "POST",
      url: "/sessions",
      headers: { [EXECUTION_HOST_KEY_HEADER]: hostState.hostKey },
      payload: {
        command: {
          id: randomUUID(),
          kind: "session.create",
          issuedAt: new Date().toISOString(),
        },
        fence: {
          hostKey: hostState.hostKey,
          assignmentId,
          assignmentEpoch: 1,
          runId,
        },
        payload: {
          executionWorkspaceId,
          stepId: "step-1",
          executor: { agent: "claude", model: "claude-sonnet-4-6" },
        },
      },
    });

    expect(legacySessionRes.statusCode).toBe(201);
    const { sessionId } = legacySessionRes.json() as { sessionId: string };

    expect(sessionId).toBeTypeOf("string");

    // Legacy workspace.run remains functional without a verified isolation driver.
    const legacyWorkspaceCmdId = randomUUID();
    const legacyWorkspaceRes = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${executionWorkspaceId}/commands`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: hostState.hostKey },
      payload: {
        workspaceProtocol: 1,
        owner: {
          kind: "assignment",
          hostKey: hostState.hostKey,
          runId,
          assignmentId,
          assignmentEpoch: 1,
        },
        command: {
          id: legacyWorkspaceCmdId,
          kind: "workspace.run",
          issuedAt: new Date().toISOString(),
        },
        payload: {
          generation: 1,
          workload: "check",
          declarationId: "project-check",
          inputGeneration: 1,
          inputDigest: "c".repeat(64),
        },
      },
    });

    expect(legacyWorkspaceRes.statusCode).toBe(202);
  });

  it("refuses prompt, steer and input without proof while a protected session is awaiting application", async () => {
    const host = await bootTestHost();
    const fence = fenceFor(host, randomUUID());
    const { sessionId } = await createSession(host, fence);
    const entry = host.registry.get(sessionId);
    if (!entry) throw new Error("Expected a live registry owner");
    const inputUrl = `${host.url}/sessions/${sessionId}/input`;
    const prior = envelope("session.input", fence, {
      kind: "permission", action: "select", optionId: "allow", requestId: randomUUID(),
    });
    const original = await postJson(inputUrl, prior);
    expect(host.hostState.getReceipt(prior.command.id)?.phase).toBe("rejected");
    Object.assign(entry.record, { isolationExpiresAt: new Date(Date.now() + 60_000).toISOString() });
    try {
      expect(await postJson(inputUrl, prior)).toMatchObject({ status: original.status, body: original.body });
      const commands = [
        ["steer", envelope("session.steer", fence, {
          contentBlocks: [{ type: "text", text: "should not reach ACP" }], parentCommandId: randomUUID(),
        })],
        ["input", envelope("session.input", fence, {
          kind: "permission", action: "select", optionId: "allow", requestId: randomUUID(),
        })],
        ["prompts", envelope("session.prompt", fence, { stepId: "one", prompt: "should not reach ACP" })],
      ] as const;
      for (const [route, request] of commands) {
        const response = await postJson(`${host.url}/sessions/${sessionId}/${route}`, request);
        expect(response).toMatchObject({
          status: 409, body: { code: "PRECONDITION", details: { reason: "isolation_unavailable" } },
        });
        expect(host.hostState.getReceipt(request.command.id)).toBeNull();
      }
    } finally {
      // Restore the actual legacy fixture owner before its normal teardown.
      Reflect.deleteProperty(entry.record, "isolationExpiresAt");
    }
  });

  it.each(["unqualified", "withdrawn"] as const)("refuses protected direct creation without spawning on a %s host", async (qualification) => {
    const readiness = vi.fn(() => null);
    const start = vi.fn(async (): Promise<never> => {
      throw new Error("An unavailable driver must not start");
    });
    const root = await createRuntimeRoot("offline-withdrawn-");
    const homeParent = await assertCanonicalDirectoryNoFollow(await realpath(root));

    const host = await bootTestHost({
      runtimeRoot: root,
      installedRelease: await fixtureSupervisorRelease(root),
      verifiedIsolation: readiness,
      ...(qualification === "withdrawn" ? {
        offlineIsolation: { homeParent, assertRunnerReady: () => {}, start },
      } : {}),
    });
    const fixture = parse(readFileSync(
      new URL("../../../docs/api/execution-isolation.schema.yaml", import.meta.url), "utf8",
    ))["x-examples"].protectedCreate.request;
    const intent = parseIsolationIntent(fixture.payload.isolationIntent);
    const command = await createEnvelope(host, fenceFor(host, fixture.fence.runId, {
      assignmentId: fixture.fence.assignmentId,
      assignmentEpoch: fixture.fence.assignmentEpoch,
    }), {}, fixture.command.id);
    const policy = { ...intent.policy, toolIds: [] };
    const isolationIntent = parseIsolationIntent({
      ...intent,
      policy,
      policyDigest: isolationPolicyDigest(policy),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      target: {
        ...intent.target,
        hostKey: host.hostState.hostKey,
        storeId: host.hostState.storeId,
        bootId: host.hostState.bootId,
        workspace: { id: command.payload.executionWorkspaceId, generation: 1 },
      },
    });
    const response = await postJson(`${host.url}/sessions`, {
      ...command,
      payload: { ...fixture.payload, executionWorkspaceId: command.payload.executionWorkspaceId, isolationIntent },
    });

    expect(response).toMatchObject({
      status: 409,
      body: { code: "PRECONDITION", details: { reason: "isolation_unavailable" } },
    });
    expect(start).not.toHaveBeenCalled();
    expect(host.hostState.isolation.getCommand(command.command.id)).toBeNull();
    if (qualification === "unqualified") {
      expect(host.hostState.getReceipt(command.command.id)).toBeNull();

      return;
    }
    expect(readiness).toHaveBeenCalled();
    const receipt = await fetch(`${host.url}/commands/${command.command.id}`, {
      headers: { [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey },
    });

    expect(receipt.status).toBe(200);
    expect(await receipt.json()).toMatchObject({
      receiptVersion: 2,
      phase: "rejected",
      terminal: {
        error: { code: "PRECONDITION", details: { reason: "isolation_unavailable" } },
      },
      isolationRetirement: {
        reason: "no_start",
        owner: isolationIntent.owner,
        target: isolationIntent.target,
        policyDigest: isolationIntent.policyDigest,
      },
    });
  });

  it.each(["unqualified host", "absent installed release"] as const)("varies by isolation opt-in and omits isolation on %s", async (reason) => {
    let observation: IsolationCapability | null = null;
    const host = await bootTestHost(reason === "absent installed release"
      ? { installedRelease: null, verifiedIsolation: () => observation }
      : {});
    observation = fixtureIsolationCapability(host.hostState);
    const response = await fetch(`${host.url}/capabilities`, {
      headers: {
        [profileHeader]: "2",
        [isolationHeader]: "1",
        "x-maister-execution-host-key": host.hostState.hostKey,
        "x-maister-workspace-output-verification": "1",
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("vary")?.toLowerCase().split(/,\s*/u)).toContain(isolationHeader);
    const body = await response.json();
    expect(body).toMatchObject({ workspaceOutputVerification: 1 });
    expect(body).not.toHaveProperty("isolation");
  });

  it("advertises and completes direct empty-directory operations on an isolated host without repository or company bindings", async () => {
    for (const variable of ["MAISTER_WORKSPACE_DIRECTORIES", "MAISTER_WORKSPACE_REPOSITORIES", "MAISTER_COMPANY_WORKSPACE_ENABLED"])
      vi.stubEnv(variable, undefined);
    let observation: IsolationCapability | null = null;
    const runtimeRoot = await createRuntimeRoot("direct-conversation-");
    const installedRelease = await fixtureSupervisorRelease(runtimeRoot);
    const host = await bootTestHost({ runtimeRoot, installedRelease, verifiedIsolation: () => observation });
    const { hostKey } = host.hostState;
    const capabilities = async () => {
      const response = await host.app.inject({
        method: "GET", url: "/capabilities",
        headers: { [profileHeader]: "2", [isolationHeader]: "1", [EXECUTION_HOST_KEY_HEADER]: hostKey, "x-maister-conversation-workspace": "1" },
      });

      expect(response.statusCode).toBe(200);
      return response.json();
    };

    expect(await capabilities()).not.toHaveProperty("workspaceProtocol");
    observation = conversationIsolationCapability(host.hostState, installedRelease.buildId);
    const qualified = await capabilities();
    expect(qualified).toMatchObject({ isolation: observation, conversationWorkspace: 1 });
    expect(qualified).not.toHaveProperty("workspaceProtocol");
    expect(parseExecutionHostCapabilities(qualified)).toMatchObject({
      ok: true, value: { conversationWorkspace: 1 },
    });
    const { handle, generation } = await materializeEmptyDirectory(host);
    observation = null;
    const withdrawn = await capabilities();
    expect(withdrawn).toMatchObject({ conversationWorkspace: 1 });
    expect(withdrawn).not.toHaveProperty("isolation");
    const issuedAt = new Date().toISOString();
    const owner = { kind: "workspaceOperation", hostKey, workspaceHandle: handle, workspaceGeneration: generation, claimId: randomUUID(), fence: 1 };
    const dispositionId = randomUUID();
    const payload = { generation, disposition: "empty_verified", quiescenceId: randomUUID() };
    const preserved = await addressedRequest(host, `/v1/workspaces/${handle}/preserve`, {
      workspaceProtocol: 1, command: { id: dispositionId, kind: "workspace.preserve", issuedAt }, owner, payload,
    });
    expect(preserved.status).toBe(202);
    await preserved.body?.cancel();
    const evidence = await waitForWorkspaceReceipt(host, dispositionId) as { result: { proof: string } };
    expect(evidence).toMatchObject({ phase: "completed", result: { empty: true } });
    const releaseId = randomUUID();
    const released = await host.app.inject({
      method: "DELETE", url: `/v1/workspaces/${handle}`, headers: { [EXECUTION_HOST_KEY_HEADER]: hostKey },
      payload: { workspaceProtocol: 1, command: { id: releaseId, kind: "workspace.release", issuedAt }, owner,
        payload: { ...payload, dispositionId, proof: evidence.result.proof } },
    });
    expect(released.statusCode).toBe(202);
    expect(await waitForWorkspaceReceipt(host, releaseId)).toMatchObject({ phase: "completed", result: { removed: true } });
  });

  it("shares only current fixture qualification with explicitly addressed profile-v2 callers", async () => {
    let observation: IsolationCapability | null = null;
    const verifiedIsolation = () => observation;
    const runtimeRoot = await createRuntimeRoot("build-pair-");
    const installedRelease = await fixtureSupervisorRelease(runtimeRoot);
    const host = await bootTestHost({ runtimeRoot, installedRelease, verifiedIsolation });
    const { hostKey, storeId, bootId } = host.hostState;
    const identity = { hostKey, storeId, bootId };
    const { url } = host;
    const read = async (headers: Record<string, string>) => {
      const response = await fetch(`${url}/capabilities`, { headers });
      expect(response.status).toBe(200);
      const parsed = parseExecutionHostCapabilities(await response.json());
      if (!parsed.ok) throw new Error(parsed.reason);
      return parsed.value.isolation;
    };
    const advertised = () => describeHostProcessWorkload(identity, installedRelease, {
      streamId: bootId, nextSequence: "1", acknowledgedThrough: null,
    }, verifiedIsolation).operations.includes(EXECUTION_ISOLATION);
    const headers = { [profileHeader]: "2", [isolationHeader]: "1", "x-maister-execution-host-key": hostKey };
    expect(advertised()).toBe(false);
    observation = fixtureIsolationCapability(identity);
    expect(advertised()).toBe(true);
    expect(await read(headers)).toEqual(observation);
    for (const key of [profileHeader, isolationHeader])
      expect(await read({ ...headers, [key]: "wrong" })).toBeUndefined();
    expect(await read({ [profileHeader]: "2", [isolationHeader]: "1" })).toBeUndefined();
    const wrongHost = await fetch(`${url}/capabilities`, {
      headers: { ...headers, "x-maister-execution-host-key": "wrong-host" },
    });
    expect(wrongHost.status).toBe(409);
    expect(await wrongHost.json()).toMatchObject({ details: { reason: "host_identity_mismatch" } });
    observation = { ...observation, build: "other-build" };
    expect(advertised()).toBe(false);
    expect(await read(headers)).toBeUndefined();
    observation = { ...fixtureIsolationCapability(identity), bootId: "12345678-0000-4000-8000-000000000001" };
    expect(advertised()).toBe(false);
    expect(await read(headers)).toBeUndefined();
    observation = null;
    expect(advertised()).toBe(false);
    expect(await read(headers)).toBeUndefined();
  });

  it("offers the isolation variant only for matching installed workload and connector builds", async () => {
    const host = await bootTestHost();
    const { hostKey, storeId, bootId } = host.hostState;
    const identity = { hostKey, storeId, bootId };
    const continuity = { streamId: bootId, nextSequence: "1", acknowledgedThrough: null };
    const verified = () => fixtureIsolationCapability(identity);
    const installed = await fixtureSupervisorRelease(host.runtimeRoot);
    const rebuilt = await fixtureSupervisorRelease(host.runtimeRoot, "other-build");
    const source = describeHostProcessWorkload(identity, installed, continuity, verified);
    const pair = pairedWorkloadProfile(source, installed);
    expect(pair?.operations).toContain(EXECUTION_ISOLATION);
    const legacy = pair?.operations.filter(name => name !== EXECUTION_ISOLATION);
    expect(legacy).toContain("createSession");
    expect(pairedWorkloadProfile(source, rebuilt)?.operations).toEqual(legacy);
    expect(pairedWorkloadProfile(source, { ...installed, release: "2.3.5" })?.operations).toEqual(legacy);
    expect(pairedWorkloadProfile(source, { ...installed, revision: "b".repeat(40) })?.operations).toEqual(legacy);
    expect(pairedWorkloadProfile(source, null)?.operations).toEqual(legacy);
    expect(pairedWorkloadProfile({ ...source, supervisor: undefined }, installed)?.operations).toEqual(legacy);
    expect(describeHostProcessWorkload(identity, null, continuity, verified).operations).toEqual(legacy);
  });

  it("keeps health v1 stable and advertises the durable event transport independently", async () => {
    const host = await bootTestHost();
    const health = await fetch(`${host.url}/health`);
    const capabilities = await fetch(`${host.url}/capabilities`);

    expect(
      ((await health.json()) as { host: { protocolVersion: number } }).host
        .protocolVersion,
    ).toBe(1);
    expect(await capabilities.json()).toEqual({
      dataPlaneVersion: "execution-host-data-plane.v1",
      eventStream: true,
      asyncPrompt: true,
      runtimeObjects: true,
      limits: {
        maxEventBytes: 1_048_576,
        maxObjectBytes: 26_214_400,
        maxReplayBatch: 500,
      },
    });
  });

  it("IT-EDGE-SID-01 malformed MAISTER_STRUCTURED_ASK_FILE_RUNNERS degrades fail-closed without HTTP 500", async () => {
    vi.stubEnv(runners, "invalid-runner-format");
    const logger = pino({ level: "silent" });
    const warning = vi.spyOn(logger, "warn");
    const host = await bootTestHost({ logger });
    const body = await profile(host);
    expect(body.structuredAskMediaVersion).toBeUndefined();
    expect(body.structuredAskFileRunners).toBeUndefined();
    expect(warning).toHaveBeenCalledWith(
      { reason: "structured_ask_runner_format_invalid" },
      "structured-ask-file-runners-env-invalid-fail-closed",
    );
  });

  it("IT-SID-01 GET /capabilities correlates hostKey and bootId with /health and reflects set/clear/re-set env", async () => {
    vi.stubEnv(runners, "claude:claude-sonnet-4-6, codex:gpt-5");
    const host = await bootTestHost();
    const health = (await (await fetch(`${host.url}/health`)).json()) as {
      host: { hostKey: string; bootId: string };
    };
    const first = await profile(host);
    expect(first.hostKey).toBe(health.host.hostKey);
    expect(first.bootId).toBe(health.host.bootId);
    expect(first.structuredAskMediaVersion).toBe(2);
    expect(first.structuredAskFileRunners).toEqual([
      "claude:claude-sonnet-4-6",
      "codex:gpt-5",
    ]);

    vi.stubEnv(runners, undefined);
    const cleared = await profile(host);
    expect(cleared.structuredAskMediaVersion).toBeUndefined();
    expect(cleared.structuredAskFileRunners).toBeUndefined();

    vi.stubEnv(runners, "agy:gemini-4-neon");
    const reset = await profile(host);
    expect(reset.structuredAskMediaVersion).toBe(2);
    expect(reset.structuredAskFileRunners).toEqual(["agy:gemini-4-neon"]);
  });
});
