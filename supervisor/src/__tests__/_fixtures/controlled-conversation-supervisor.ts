import type { Socket } from "node:net";
import type { DarwinOwnedSessionRetirement } from "../../session-process-transport";
import type pino from "pino";

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import net from "node:net";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { vi } from "vitest";

import {
  conversationPolicyDigest,
  type ConversationSmokeV1,
} from "../../../../runtime/conversation-smoke";
import { parseIsolationCapability } from "../../../../runtime/execution-isolation";
import { runnerSmokeProfileDigest } from "../../../../runtime/runner-smoke-profile";
import {
  adapterSmokeCachePath,
  conversationInstallationDigest,
  writeAdapterSmokeCache,
} from "../../adapter-smoke-cache";
import * as conversationScope from "../../conversation-scope";
import {
  isolationOwnerProof,
  isolationUnavailable,
} from "../../protected-isolation-pipeline";
import { captureWorkspaceFileRoot } from "../../workspace-file-root";

import {
  bootHost,
  cleanupRuntimeRoot,
  fixtureSupervisorRelease,
  type BootedHost,
} from "./boot-host";

async function createLoopbackSocketPair(): Promise<{
  client: Socket;
  server: Socket;
  close: () => Promise<void>;
}> {
  const listener = net.createServer();

  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => resolve());
  });
  const address = listener.address();

  if (!address || typeof address === "string") {
    listener.close();
    throw new Error("Expected TCP socket address");
  }
  const accepted = once(listener, "connection") as Promise<[Socket]>;
  const client = net.createConnection({
    host: "127.0.0.1",
    port: address.port,
  });

  await once(client, "connect");
  const [server] = await accepted;

  return {
    client,
    server,
    close: async () => {
      client.destroy();
      server.destroy();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    },
  };
}

export function conversationIsolationCapability(
  {
    hostKey,
    storeId,
    bootId,
  }: Pick<BootedHost["hostState"], "hostKey" | "storeId" | "bootId">,
  buildId: string,
) {
  return parseIsolationCapability({
    version: 1,
    hostKey,
    storeId,
    bootId,
    build: buildId,
    os: "linux",
    osVersion: "6",
    arch: "x64",
    driver: "linux_bwrap",
    driverVersion: "1",
    profiles: [
      {
        workloadClass: "acp_session",
        workspace: "none",
        network: "allowlist",
        hardLimits: [],
      },
    ],
  });
}

export type ControlledConversationSupervisor = Readonly<{
  host: BootedHost;
  url: string;
  hostKey: string;
  storeId: string;
  bootId: string;
  setAdapterFixture: (fixture: string, args?: string[]) => void;
  writeConversationSmoke: (input: {
    runner: Parameters<typeof runnerSmokeProfileDigest>[0];
    isolationPolicyDigest: string;
  }) => Promise<void>;
  stop: () => Promise<void>;
}>;

/**
 * Boot a real Fastify supervisor HTTP server (`bootHost` + `registerRoutes`)
 * with a controlled ACP conversation scope driver so integration tests can
 * exercise the full HTTP `LocalDirectTransport` -> supervisor `session-create`
 * -> `prompt-engine` -> `acp-client` -> `/runtime-events` pipeline without
 * `FakeExecutionHost` and without minting Linux OS confinement claims.
 */
export async function startControlledConversationSupervisor(options?: {
  fixture?: string;
  fixtureArgs?: string[];
  runtimeRoot?: string;
  logger?: pino.Logger;
  bindScopeLauncher?: (
    launcher: typeof conversationScope.startConversationScope | null,
  ) => void;
}): Promise<ControlledConversationSupervisor> {
  const runtimeRoot =
    options?.runtimeRoot ??
    (await mkdtemp(join(tmpdir(), "controlled-conv-sup-")));
  const ownsRoot = !options?.runtimeRoot;
  let currentFixture = options?.fixture ?? "mock-acp-lifecycle.mjs";
  let currentFixtureArgs = options?.fixtureArgs ?? [];
  const spawnedChildren = new Set<ReturnType<typeof spawn>>();
  const adapterVersion = "0.109.1";
  const buildId = "fixture-build";
  const installedRelease = await fixtureSupervisorRelease(runtimeRoot, buildId);
  const homeParent = await captureWorkspaceFileRoot(runtimeRoot);
  const platformSpy = vi.spyOn(os, "platform").mockReturnValue("linux");
  const versionSpy = options?.bindScopeLauncher
    ? null
    : vi
        .spyOn(conversationScope, "conversationAdapterPackageVersion")
        .mockReturnValue(adapterVersion);
  // Diagnostics check the installed runtime even when the web harness supplies
  // the scope launcher. Both controlled paths model the same disposable host.
  const runtimeSpy = vi.spyOn(conversationScope, "conversationRuntime").mockReturnValue({
    parent: "/sys/fs/cgroup/maister/workloads",
    adapter: "/run/maister/node_modules/claude-agent-acp/dist/lib.js",
    modules: "/run/maister/node_modules",
    executable: "/run/maister/node_modules/claude-agent-sdk/claude",
    node: process.execPath,
  });

  let hostRef: BootedHost | null = null;
  const makeCapability = () => {
    if (!hostRef) return null;

    return conversationIsolationCapability(hostRef.hostState, buildId);
  };

  const launchControlledScope: typeof conversationScope.startConversationScope =
    async ({ owner }) => {
      const script = fileURLToPath(
        new URL("../../../test/fixtures/" + currentFixture, import.meta.url),
      );
      const child = spawn(process.execPath, [script, ...currentFixtureArgs], {
        cwd: owner.workspace.realPath,
        stdio: ["pipe", "pipe", "pipe"],
      });
      spawnedChildren.add(child);
      child.once("exit", () => {
        spawnedChildren.delete(child);
      });
      const ioPair = await createLoopbackSocketPair();
      const errPair = await createLoopbackSocketPair();

      ioPair.server.pipe(child.stdin);
      child.stdout.pipe(ioPair.server);
      child.stderr.pipe(errPair.server);
      ioPair.server.on("error", () => {});
      errPair.server.on("error", () => {});
      child.stdin.on("error", () => {});

      const scope = {
        reservation: owner.reservation,
        workerPid: child.pid!,
        registration: {
          ...isolationOwnerProof(owner.reservation),
          witness: {
            driver: "linux_bwrap" as const,
            scopeKey: `fixture:${owner.reservation.executionId}`,
            namespaceId: "1",
          },
        },
      };

      await owner.registerScope(scope);
      await owner.assertCurrent();
      const exited = once(child, "exit").then(
        ([code, sig]): DarwinOwnedSessionRetirement => {
          const terminal: DarwinOwnedSessionRetirement =
            code === 0 && sig === null
              ? { exitCode: 0, signal: null }
              : { exitCode: 137, signal: null };

          owner.lifecycle?.recordVerifiedRetirement({
            scope,
            terminal,
            authorizationSent: true,
          });

          return terminal;
        },
      );
      const stop = () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      };

      return {
        registration: scope,
        io: ioPair.client,
        stderr: errPair.client,
        stop,
        waitForRetirement: () => exited,
        dispose: async () => {
          stop();
          await exited.catch(() => {});
          await Promise.all([ioPair.close(), errPair.close()]);
        },
      };
    };

  const launcherSpy = options?.bindScopeLauncher
    ? null
    : vi
        .spyOn(conversationScope, "startConversationScope")
        .mockImplementation(launchControlledScope);

  options?.bindScopeLauncher?.(launchControlledScope);

  const host = await bootHost({
    runtimeRoot,
    installedRelease,
    logger: options?.logger,
    spawnOverrides: {},
    verifiedIsolation: () => makeCapability(),
    offlineIsolation: {
      homeParent,
      assertRunnerReady() {},
      async start() {
        return isolationUnavailable();
      },
      conversation: conversationScope.startConversationScope,
    },
  });

  hostRef = host;

  return {
    host,
    url: host.url,
    hostKey: host.hostState.hostKey,
    storeId: host.hostState.storeId,
    bootId: host.hostState.bootId,
    setAdapterFixture(fixture: string, args: string[] = []) {
      currentFixture = fixture;
      currentFixtureArgs = args;
    },
    async writeConversationSmoke({ runner, isolationPolicyDigest }) {
      const checkedAt = new Date().toISOString();
      const cachePath = adapterSmokeCachePath(runtimeRoot);

      await writeAdapterSmokeCache(cachePath, [
        {
          adapter: "claude",
          status: "ok",
          protocolVersion: 1,
          readOnlySession: { status: "ok", protocolVersion: 1 },
          capabilityEnforcement: { status: "ok", protocolVersion: 1 },
        },
      ]);
      const evidence: ConversationSmokeV1 = {
        purpose: "project_agent_conversation",
        hostKey: host.hostState.hostKey,
        runnerProfileDigest: runnerSmokeProfileDigest(runner),
        policyDigest: conversationPolicyDigest(isolationPolicyDigest),
        status: "ok",
        adapter: "claude",
        adapterVersion,
        mode: "isolated",
        permissionMode: "default",
        os: "linux",
        homePolicy: "ephemeral",
        environmentPolicy: "provider_only",
        toolsDenied: true,
        mcpDenied: true,
        nativeSubagentsDenied: true,
        probeVersion: 1,
        checkedAt,
      };

      await writeAdapterSmokeCache(cachePath, {
        conversationV1: {
          installationDigest: conversationInstallationDigest({
            hostKey: host.hostState.hostKey,
            storeId: host.hostState.storeId,
            buildId,
          }),
          evidence,
        },
      });
    },
    async stop() {
      try {
        for (const child of spawnedChildren) {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
        }
        await host.stop();
      } finally {
        options?.bindScopeLauncher?.(null);
        platformSpy.mockRestore();
        versionSpy?.mockRestore();
        runtimeSpy.mockRestore();
        launcherSpy?.mockRestore();
        if (ownsRoot) await cleanupRuntimeRoot(runtimeRoot);
      }
    },
  };
}
