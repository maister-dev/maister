import type { SupervisorRelease } from "../release-manifest";

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import Fastify from "fastify";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CAPABILITY_PROFILE_V2,
  EXECUTION_HOST_KEY_HEADER,
  EXECUTION_ISOLATION_HEADER,
} from "../../../runtime/execution-host-address";
import {
  EXECUTION_ISOLATION,
  WORKSPACE_ANSWER_FILES,
} from "../../../runtime/execution-host-profile";
import { PROTECTED_WORKSPACE_INPUTS } from "../../../runtime/execution-host-control";
import {
  parseIsolationIntent,
  type IsolationCapability,
} from "../../../runtime/execution-isolation";
import {
  isolationPolicyDigest,
  parseEffectiveIsolationPolicy,
} from "../../../runtime/isolation-access-policy";
import { parseExecutionHostCapabilities } from "../../../runtime/structured-ask-capability";
import { pairedWorkloadProfile } from "../connector/channel";
import { requestOwnedSessionTermination } from "../execution-fence";
import { openHostState } from "../host-state";
import { registerRoutes } from "../http-api";
import { SessionRegistry } from "../registry";
import {
  currentIsolationCapability,
  describeHostProcessWorkload,
  workloadProfileShape,
} from "../workload-profile";

const silentLogger = pino({ level: "silent" });
const tempRoots: string[] = [];
const mockAcpFixture = resolve(
  fileURLToPath(import.meta.url),
  "../../../test/fixtures/mock-acp-lifecycle.mjs",
);

function linuxRelease(buildId = "linux-build-1"): SupervisorRelease {
  return {
    schemaVersion: 1,
    release: "2.3.4",
    buildId,
    revision: "a".repeat(40),
    target: "linux-x64",
    backend: { id: "host-process", version: "1" },
  };
}

function linuxCapability(
  identity: { hostKey: string; storeId: string; bootId: string },
  build = "linux-build-1",
): IsolationCapability {
  return {
    version: 1,
    hostKey: identity.hostKey,
    storeId: identity.storeId,
    bootId: identity.bootId,
    build,
    os: "linux",
    osVersion: "24.04",
    arch: "x64",
    driver: "linux_bwrap",
    driverVersion: "0.9.0",
    profiles: [
      {
        workloadClass: "acp_session",
        workspace: "worktree",
        network: "none",
        hardLimits: [],
      },
    ],
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

describe("workload-profile Linux driver availability", () => {
  it("omits EXECUTION_ISOLATION on Linux without a verified isolation driver while preserving legacy workspace.run and ACP operations", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const identity = {
      hostKey: "eh_" + "a".repeat(32),
      storeId: randomUUID(),
      bootId: randomUUID(),
    };
    const continuity = {
      streamId: identity.bootId,
      nextSequence: "1",
      acknowledgedThrough: null,
    };
    const release = linuxRelease();

    expect(currentIsolationCapability(identity, release)).toBeUndefined();
    expect(
      currentIsolationCapability(identity, release, () => null),
    ).toBeUndefined();
    expect(
      currentIsolationCapability(identity, null, () =>
        linuxCapability(identity),
      ),
    ).toBeUndefined();
    expect(
      currentIsolationCapability(
        identity,
        release,
        () =>
          ({
            ...linuxCapability(identity),
            driver: "darwin_seatbelt",
          }) as unknown as IsolationCapability,
      ),
    ).toBeUndefined();
    expect(
      currentIsolationCapability(identity, release, () =>
        linuxCapability(identity, "other-build"),
      ),
    ).toBeUndefined();
    expect(
      currentIsolationCapability(identity, release, () =>
        linuxCapability({ ...identity, bootId: randomUUID() }),
      ),
    ).toBeUndefined();

    for (const source of [undefined, () => null] as const) {
      const profile = describeHostProcessWorkload(
        identity,
        release,
        continuity,
        source,
      );

      expect(workloadProfileShape.safeParse(profile).success).toBe(true);
      expect(profile.operations).not.toContain(EXECUTION_ISOLATION);
      // Legacy ACP & workspace.run operations remain advertised.
      expect(profile.operations).toContain("capabilities");
      expect(profile.operations).toContain(CAPABILITY_PROFILE_V2);
      expect(profile.operations).toContain("createSession");
      expect(profile.operations).toContain("startPrompt");
      expect(profile.operations).toContain("deliverInput");
      expect(profile.operations).toContain("sendWorkspaceWorkload");
      expect(profile.operations).not.toContain(PROTECTED_WORKSPACE_INPUTS);
      expect(profile.operations).not.toContain(WORKSPACE_ANSWER_FILES);

      const paired = pairedWorkloadProfile(profile, release);

      expect(paired).not.toBeNull();
      expect(paired!.operations).not.toContain(EXECUTION_ISOLATION);
      expect(paired!.operations).toContain("createSession");
      expect(paired!.operations).toContain("sendWorkspaceWorkload");
    }

    const verified = describeHostProcessWorkload(
      identity,
      release,
      continuity,
      () => linuxCapability(identity),
    );

    expect(verified.operations).toContain(EXECUTION_ISOLATION);
    expect(pairedWorkloadProfile(verified, release)?.operations).toContain(
      EXECUTION_ISOLATION,
    );
    expect(
      pairedWorkloadProfile(verified, linuxRelease("different-build"))
        ?.operations,
    ).not.toContain(EXECUTION_ISOLATION);
  });

  it("advertises zero isolation capability and refuses protected launch while keeping legacy workspace.run and ACP alive", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "workload-profile-")),
    );

    tempRoots.push(root);
    const workspaceDir = join(root, "workspace");

    await mkdir(workspaceDir, { recursive: true });
    const hostState = openHostState({
      stateDir: join(root, "state"),
      logger: silentLogger,
    });
    const registry = new SessionRegistry(silentLogger);
    const app = Fastify({ logger: false });
    const release = linuxRelease();

    registerRoutes({
      app,
      registry,
      logger: silentLogger,
      runtimeRoot: root,
      killGraceMs: 500,
      hostState,
      workspaceRoots: [root],
      installedRelease: release,
      verifiedIsolation: () => null,
      spawnOverrides: { binary: process.execPath, preArgs: [mockAcpFixture] },
    });

    try {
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
    } finally {
      for (const entry of registry.list()) {
        const live = registry.get(entry.sessionId);

        if (live) requestOwnedSessionTermination(live, "SIGKILL", silentLogger);
      }
      await app.close();
      hostState.close();
    }
  });
});
