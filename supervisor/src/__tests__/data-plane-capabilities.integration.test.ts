import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import type { IsolationCapability } from "../../../runtime/execution-isolation";
import { EXECUTION_ISOLATION } from "../../../runtime/execution-host-profile";
import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import { parseExecutionHostCapabilities } from "../../../runtime/structured-ask-capability";
import { isolationPolicyDigest } from "../../../runtime/isolation-access-policy";
import { describeHostProcessWorkload } from "../workload-profile";
import { assertCanonicalDirectoryNoFollow } from "../workspace-file-root";
import { pairedWorkloadProfile } from "../connector/channel";
import {
  bootHost,
  cleanupRuntimeRoot,
  createEnvelope,
  createSession,
  envelope,
  fenceFor,
  fixtureIsolationCapability,
  fixtureSupervisorRelease,
  postJson,
  type BootedHost,
} from "./_fixtures/boot-host";

let host: BootedHost | undefined;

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

afterEach(async () => {
  vi.unstubAllEnvs();
  await host?.stop();
  if (host) await cleanupRuntimeRoot(host.runtimeRoot);
  host = undefined;
});

describe("Stage B capability discovery", () => {
  it("refuses prompt, steer and input without proof while a protected session is awaiting application", async () => {
    host = await bootHost();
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

  it.each(["unqualified", "withdrawn"] as const)("refuses protected direct creation before recording a command on a %s host", async (qualification) => {
    const readiness = vi.fn(() => null);
    const start = vi.fn(async (): Promise<never> => {
      throw new Error("An unavailable driver must not start");
    });
    const root = await mkdtemp(join(tmpdir(), "offline-withdrawn-"));
    const homeParent = await assertCanonicalDirectoryNoFollow(await realpath(root));

    host = await bootHost({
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
    expect(host.hostState.getReceipt(command.command.id)).toBeNull();
    expect(start).not.toHaveBeenCalled();
    if (qualification === "withdrawn") expect(readiness).toHaveBeenCalled();
  });

  it.each([
    { reason: "unqualified host", options: {} },
    {
      reason: "absent installed release",
      options: {
        installedRelease: null,
        verifiedIsolation: () => host ? fixtureIsolationCapability(host.hostState) : null,
      },
    },
  ])("varies by isolation opt-in and omits isolation on $reason", async ({ options }) => {
    host = await bootHost(options);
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

  it("shares only current fixture qualification with explicitly addressed profile-v2 callers", async () => {
    let observation: IsolationCapability | null = null;
    const verifiedIsolation = () => observation;
    const runtimeRoot = await mkdtemp(join(tmpdir(), "build-pair-"));
    const installedRelease = await fixtureSupervisorRelease(runtimeRoot);
    host = await bootHost({ runtimeRoot, installedRelease, verifiedIsolation });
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
    host = await bootHost();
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
    host = await bootHost();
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
    host = await bootHost({ logger });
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
    host = await bootHost();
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
