import { createHash, randomUUID } from "node:crypto";
import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runnerSmokeProfileDigest } from "../../../runtime/runner-smoke-profile";
import { executeWorkloadControl } from "../connector/read-dispatch";
import { openHostState } from "../host-state";
import {
  readModels,
  type ModelProbe,
} from "../../../runtime/project-runner-probe";
import { stageProjectInput } from "../managed-project-input";
import { readWssCommand } from "../../../runtime/execution-host-control";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { registerProjectOperations } from "../workload-project-operations";
import { registerProjectRunnerCheck } from "../runner-smoke-engine";
import { adapterSmokeCachePath, readAdapterSmokeCache } from "../adapter-smoke-cache";
import {
  defaultSmokeAdapters,
  parseArgs,
  smokeAdapter,
  summarizeCapabilityEnforcementProbe,
} from "../../scripts/smoke-acp-adapter";

const fixturePath = fileURLToPath(
  new URL("../../test/fixtures/mock-acp-compatibility.mjs", import.meta.url),
);
const hangingFixturePath = fileURLToPath(
  new URL("../../test/fixtures/mock-acp-hang-ignore-term.mjs", import.meta.url),
);

async function fixtureBinary(
  fixture: string = fixturePath,
  args: readonly string[] = [],
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "maister-smoke-script-test-"));
  const binaryPath = join(dir, "opencode");

  await writeFile(
    binaryPath,
    `#!/usr/bin/env node\nprocess.argv.push(...${JSON.stringify(args)});\nawait import(${JSON.stringify(pathToFileURL(fixture).href)});\n`,
    "utf8",
  );
  await chmod(binaryPath, 0o755);

  return binaryPath;
}

function hasErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { readonly code?: unknown }).code === code
  );
}

async function killFixtureChild(pidPath: string): Promise<void> {
  let pidText: string;

  try {
    pidText = await readFile(pidPath, "utf8");
  } catch (err) {
    if (hasErrorCode(err, "ENOENT")) return;
    throw err;
  }

  const pid = Number.parseInt(pidText, 10);

  if (!Number.isSafeInteger(pid)) {
    throw new Error(`fixture child pid is invalid: ${pidText}`);
  }

  try {
    process.kill(pid, "SIGKILL");
  } catch (err) {
    if (hasErrorCode(err, "ESRCH")) return;
    throw err;
  }
}

describe("smoke ACP adapter CLI helpers", () => {
  const cleanupDirs: string[] = [];
  const cleanupPidPaths: string[] = [];
  const originalOpencodeBinary = process.env.MAISTER_ADAPTER_BINARY_OPENCODE;
  const originalSmokeChildPidPath = process.env.MAISTER_SMOKE_CHILD_PID_PATH;
  const originalSmokeChildTermPath = process.env.MAISTER_SMOKE_CHILD_TERM_PATH;
  const originalHandshakeTimeout = process.env.MAISTER_ACP_HANDSHAKE_TIMEOUT_MS;

  afterEach(async () => {
    if (originalOpencodeBinary === undefined) {
      delete process.env.MAISTER_ADAPTER_BINARY_OPENCODE;
    } else {
      process.env.MAISTER_ADAPTER_BINARY_OPENCODE = originalOpencodeBinary;
    }
    if (originalSmokeChildPidPath === undefined) {
      delete process.env.MAISTER_SMOKE_CHILD_PID_PATH;
    } else {
      process.env.MAISTER_SMOKE_CHILD_PID_PATH = originalSmokeChildPidPath;
    }
    if (originalSmokeChildTermPath === undefined) {
      delete process.env.MAISTER_SMOKE_CHILD_TERM_PATH;
    } else {
      process.env.MAISTER_SMOKE_CHILD_TERM_PATH = originalSmokeChildTermPath;
    }
    if (originalHandshakeTimeout === undefined) {
      delete process.env.MAISTER_ACP_HANDSHAKE_TIMEOUT_MS;
    } else {
      process.env.MAISTER_ACP_HANDSHAKE_TIMEOUT_MS = originalHandshakeTimeout;
    }

    await Promise.all(cleanupPidPaths.splice(0).map(killFixtureChild));

    await Promise.all(
      cleanupDirs
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  // Four CLI processes share a cache. The test must outlive the five-second startup gate.
  it("persists evidence for the named model only while the workload account can answer", async () => {
    const binaryPath = await fixtureBinary(fixturePath, ["--named-runner-access"]);
    cleanupDirs.push(dirname(binaryPath));
    const runner = {
      version: 1, runnerId: "named-opencode", adapter: "opencode", capabilityAgent: "opencode",
      model: "observed-model", provider: { kind: "agent_native" }, permissionPolicy: "default",
    };
    const runnerPath = join(dirname(binaryPath), "runner.json");
    const cachePath = join(dirname(binaryPath), "smoke.json");
    await writeFile(runnerPath, JSON.stringify(runner), { mode: 0o600 });
    const cli = fileURLToPath(new URL("../../scripts/smoke-acp-adapter.ts", import.meta.url));
    const otherRunner = { ...runner, runnerId: "other-opencode" };
    const otherRunnerPath = join(dirname(binaryPath), "other-runner.json");
    await writeFile(otherRunnerPath, JSON.stringify(otherRunner), { mode: 0o600 });
    const invoke = (binary: string, profile?: string) => promisify(execFile)(process.execPath, [
      "--import", "tsx", cli, ...(profile ? ["--runner", profile] : []), "--cache", cachePath, "opencode",
    ], { env: { ...process.env, MAISTER_ADAPTER_BINARY_OPENCODE: binary } });
    await invoke(binaryPath);
    const baseline = (await readAdapterSmokeCache(cachePath)).entries.opencode;
    expect(baseline).toMatchObject({ status: "ok" });
    const gated = await fixtureBinary(fixturePath, ["--named-runner-access"]);
    cleanupDirs.push(dirname(gated));
    const waiting = join(dirname(gated), "waiting");
    const release = join(dirname(gated), "release");
    const source = await readFile(gated, "utf8");
    await writeFile(gated, source.replace("process.argv.push", `
      const fs = await import("node:fs");
      fs.writeFileSync(${JSON.stringify(waiting)}, "");
      while (!fs.existsSync(${JSON.stringify(release)})) await new Promise(resolve => setTimeout(resolve, 10));
      process.argv.push`));
    const pending = invoke(gated, runnerPath);
    try {
      await vi.waitFor(() => stat(waiting), { timeout: 5000 });
      await invoke(binaryPath, otherRunnerPath);
    } finally {
      await writeFile(release, "");
      await pending;
    }
    expect((await readAdapterSmokeCache(cachePath)).entries.opencode?.attestedRunnerProfiles).toEqual([
      { profileDigest: runnerSmokeProfileDigest(runner), checkedAt: expect.any(String) },
      { profileDigest: runnerSmokeProfileDigest(otherRunner), checkedAt: expect.any(String) },
    ]);
    const refused = await fixtureBinary(fixturePath, ["--named-runner-access", "--reject-model-access"]);
    cleanupDirs.push(dirname(refused));
    await expect(invoke(refused, runnerPath)).rejects.toMatchObject({ code: 1 });
    expect((await readAdapterSmokeCache(cachePath)).entries.opencode).toEqual({
      ...baseline,
      attestedRunnerProfiles: [{ profileDigest: runnerSmokeProfileDigest(otherRunner), checkedAt: expect.any(String) }],
    });
  }, 15_000);

  it("IT-RPW-04 IT-EDGE-RPW-03 checks the approved named Claude runner over the private workload handler", async () => {
    const binaryPath = await fixtureBinary(fixturePath, [
      "--named-runner-access",
    ]);
    const runtimeRoot = dirname(binaryPath);

    cleanupDirs.push(runtimeRoot);
    vi.stubEnv("MAISTER_ADAPTER_BINARY_CLAUDE", binaryPath);
    vi.stubEnv("MAISTER_WORKLOAD_CREDENTIAL_ROOT", runtimeRoot);
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", undefined);
    const credentialPath = join(runtimeRoot, "anthropic-api-key");

    await writeFile(credentialPath, "fixture-claude-key\n", { mode: 0o644 });
    const host = openHostState({ stateDir: join(runtimeRoot, "host") });
    const workload = Fastify();

    try {
      const checks = registerProjectRunnerCheck(workload, host, runtimeRoot);
      registerProjectOperations(workload, host, checks.approved, runtimeRoot);
      const runner = {
        version: 1,
        runnerId: "named-claude",
        adapter: "claude",
        capabilityAgent: "claude",
        model: "observed-model",
        provider: { kind: "anthropic" },
        permissionPolicy: "default",
        env: { FIXTURE_SECRET: "private-test-value" },
      };
      const profileDigest = runnerSmokeProfileDigest(runner);
      const payload = {
        repositoryId: "repo",
        grantRevision: "1",
        profileDigest,
        runner,
      };
      const path = process.platform === "win32"
        ? "\\\\.\\pipe\\maister-smoke-" + host.bootId : join(runtimeRoot, "runner.sock");
      await workload.listen({ path });
      vi.stubEnv("MAISTER_WORKLOAD_SOCKET", path);
      const check = (admit = async (): Promise<void> => {}) => executeWorkloadControl(
        { operation: "checkProjectRunner", arguments: [payload] }, AbortSignal.timeout(10_000),
        undefined, undefined, admit,
      );

      expect((await check()).status).toBe(409);
      host.applyProjectBinding({
        kind: "install",
        projectId: "repo",
        repositoryId: "repo",
        revision: "1",
        sourceRevision: "1",
        digest: "a".repeat(64),
        locator: "git@example.test:repo.git",
        ref: "refs/heads/main",
      });
      // Pause after the connector has admitted the check, before IPC delivery.
      const late = await check(async () => {
        expect(checks.fenceIdleChecks()).toBe(true);
      });
      expect(late).toEqual({ status: 409, body: { reason: "runner_check_drained" } });
      if (process.platform !== "win32") {
        expect((await check()).body).toMatchObject({
          readiness: "runner_configuration_unavailable",
        });
        await chmod(credentialPath, 0o600);
      }
      const pending = check().then((response) => response);
      await vi.waitFor(() => expect(checks.busy()).toBe(true), { interval: 1 });
      expect(checks.fenceIdleChecks()).toBe(false);
      const response = await pending;
      expect(checks.fenceIdleChecks()).toBe(true);

      expect(response.body).toEqual({
        runnerId: runner.runnerId,
        readiness: "ready",
        runnerSmokeProfileDigest: profileDigest,
        checkedAt: expect.any(String),
      });
      const scope = {
        projectId: "repo",
        runnerId: runner.runnerId,
        grantRevision: "1",
        sourceRevision: "1",
        runnerRevision: "c".repeat(64),
        approvedProfile: profileDigest,
        hostId: "executor",
        storeId: host.storeId,
      };
      const models: ModelProbe = {
        operation: "resolveProjectModels",
        arguments: ["operator", scope],
      };
      const catalog = await executeWorkloadControl(
        models,
        AbortSignal.timeout(10_000),
        host.hostKey,
      );
      expect(catalog.status).toBe(200);
      const object = readModels(models, catalog.body);
      const window = {
        ticketId: randomUUID(),
        objectId: object.objectId,
        sessionId: randomUUID(),
        generation: "1",
        correlationId: randomUUID(),
        hostId: scope.hostId,
        storeId: scope.storeId,
        direction: "fromHost",
        offset: 0,
        length: object.byteLength,
        sha256: object.sha256,
        expiresAt: new Date(Date.now() + 30000).toISOString(),
      };
      const responseBytes = await workload.inject({
        url: "/_workload/project-objects/" + object.objectId,
        headers: {
          [EXECUTION_HOST_KEY_HEADER]: host.hostKey,
          "x-maister-project-window": Buffer.from(
            JSON.stringify(window),
          ).toString("base64url"),
        },
      });
      expect(responseBytes.statusCode).toBe(200);
      expect(
        createHash("sha256").update(responseBytes.rawPayload).digest("hex"),
      ).toBe(object.sha256);
      expect(responseBytes.json().models).toHaveLength(2);
      expect(responseBytes.body).not.toContain(runner.env.FIXTURE_SECRET);
      const operationId = randomUUID();
      const probeInput = Buffer.from(
        JSON.stringify({
          transport: "stdio",
          command: process.execPath,
          args: [
            fileURLToPath(
              new URL("./_fixtures/fake-mcp-server.mjs", import.meta.url),
            ),
            "ok",
          ],
        }),
      );
      const projection = {
        objectId: operationId,
        byteLength: probeInput.length,
        sha256: createHash("sha256").update(probeInput).digest("hex"),
      };
      const request = {
        ...scope,
        operationId,
        authorityDigest: "f".repeat(64),
        deadline: new Date(Date.now() + 30000).toISOString(),
        bindingId: "binding",
        serverId: "server",
        transport: "stdio",
        projection,
      };
      const command = readWssCommand({
        sessionId: randomUUID(),
        generation: "1",
        correlationId: randomUUID(),
        kind: "command",
        payload: {
          operation: "probeProjectMcp",
          arguments: [
            {
              ...request,
              requestDigest: workspaceEvidenceDigest([
                "project-operation.v1",
                "mcp_probe",
                request,
              ]),
            },
          ],
        },
      }).payload;
      if (command.operation !== "probeProjectMcp" || !host.stateDirReal)
        throw new Error("Missing MCP probe");
      await stageProjectInput(host.stateDirReal, projection, probeInput);
      const probeReply = await executeWorkloadControl(
        command,
        AbortSignal.timeout(10000),
        host.hostKey,
      );
      expect(probeReply).toMatchObject({
        status: 202,
        body: { phase: "completed", operationId },
      });
      expect(
        await executeWorkloadControl(
          command,
          AbortSignal.timeout(10000),
          host.hostKey,
        ),
      ).toEqual(probeReply);
      const network = Fastify();
      let starts = 0;
      vi.stubEnv("FIXTURE_MCP_BEARER", "executor-only-value");
      network.post<{
        Body: {
          id?: number;
          method: string;
          params?: { protocolVersion: string };
        };
      }>("/mcp", async (req, reply) => {
        if (
          req.headers.authorization !== "Bearer executor-only-value" ||
          req.headers["x-fixture"] !== "executor-only-value"
        )
          return reply.code(403).send();
        if (req.body.method !== "initialize") return reply.code(202).send();
        starts++;
        return {
          jsonrpc: "2.0",
          id: req.body.id,
          result: {
            protocolVersion: req.body.params?.protocolVersion,
            capabilities: {},
            serverInfo: { name: "fixture", version: "1" },
          },
        };
      });
      const url = await network.listen({ port: 0, host: "127.0.0.1" });
      try {
        const input = Buffer.from(
          JSON.stringify({
            transport: "http",
            url: url + "/mcp",
            headers: { "X-Fixture": "env:FIXTURE_MCP_BEARER" },
            bearerTokenEnv: "env:FIXTURE_MCP_BEARER",
          }),
        );
        const objectId = randomUUID();
        const file = {
          objectId,
          byteLength: input.length,
          sha256: createHash("sha256").update(input).digest("hex"),
        };
        const payload = {
          ...request,
          operationId: objectId,
          projection: file,
          transport: "http",
        };
        const frame = {
          sessionId: randomUUID(),
          generation: "1",
          correlationId: randomUUID(),
          kind: "command",
          payload: {
            operation: "probeProjectMcp",
            arguments: [
              {
                ...payload,
                requestDigest: workspaceEvidenceDigest([
                  "project-operation.v1",
                  "mcp_probe",
                  payload,
                ]),
              },
            ],
          },
        };
        const probe = readWssCommand(frame).payload;
        if (probe.operation !== "probeProjectMcp")
          throw new Error("Expected HTTP probe");
        expect(() =>
          readWssCommand({
            ...frame,
            payload: {
              ...frame.payload,
              arguments: [
                { ...frame.payload.arguments[0], bindingId: "other" },
              ],
            },
          }),
        ).toThrow();
        await stageProjectInput(host.stateDirReal, file, input);
        const result = await executeWorkloadControl(
          probe,
          AbortSignal.timeout(10000),
          host.hostKey,
        );
        expect(result).toMatchObject({
          status: 202,
          body: { phase: "completed", operationId: objectId },
        });
        expect(JSON.stringify(result)).not.toContain("executor-only-value");
        expect(
          await executeWorkloadControl(
            probe,
            AbortSignal.timeout(10000),
            host.hostKey,
          ),
        ).toEqual(result);
        expect(starts).toBe(1);
      } finally {
        await network.close();
      }
      const authTokenEnv = "FIXTURE_REMOTE_KEY";
      vi.stubEnv(authTokenEnv, "never-forward-this");
      const configured = {
        ...runner,
        provider: { kind: "anthropic_compatible", authTokenEnv },
      };
      const approvedProfile = runnerSmokeProfileDigest(configured);
      const presence = (name: string) =>
        executeWorkloadControl(
          {
            operation: "probeProjectEnvRefs",
            arguments: [
              "repo",
              { ...scope, approvedProfile, envRefNames: [name] },
            ],
          },
          AbortSignal.timeout(5000),
          host.hostKey,
        );
      expect((await presence(authTokenEnv)).status).toBe(409);
      const updated = await executeWorkloadControl(
        {
          operation: "checkProjectRunner",
          arguments: [
            { ...payload, runner: configured, profileDigest: approvedProfile },
          ],
        },
        AbortSignal.timeout(10_000),
      );
      expect(updated.body).toMatchObject({ readiness: "ready" });
      expect(
        (
          await executeWorkloadControl(
            models,
            AbortSignal.timeout(10_000),
            host.hostKey,
          )
        ).status,
      ).toBe(409);
      expect((await presence("HOME")).status).toBe(409);
      expect((await presence(authTokenEnv)).body).toEqual({
        revision: scope.runnerRevision,
        present: { [authTokenEnv]: true },
      });
      vi.stubEnv(authTokenEnv, undefined);
      expect((await presence(authTokenEnv)).body).toEqual({
        revision: scope.runnerRevision,
        present: { [authTokenEnv]: false },
      });
      const cache = adapterSmokeCachePath(runtimeRoot);
      const evidence = await readFile(cache, "utf8");

      expect(evidence).not.toContain(runner.env.FIXTURE_SECRET);
      expect(evidence).not.toContain("fixture-claude-key");
      expect((await stat(cache)).mode & 0o777).toBe(0o600);
      if (process.platform !== "win32") {
        await chmod(credentialPath, 0o644);
        expect((await check()).body).toMatchObject({ readiness: "runner_configuration_unavailable" });
        expect((await readFile(cache, "utf8"))).not.toContain(profileDigest);
      }
      const interruptedId = randomUUID();
      const pendingProbe = {
        ...request,
        operationId: interruptedId,
        projection: { ...projection, objectId: interruptedId },
      };
      const interrupted = {
        ...pendingProbe,
        transport: "stdio" as const,
        requestDigest: workspaceEvidenceDigest([
          "project-operation.v1",
          "mcp_probe",
          pendingProbe,
        ]),
      };
      expect(host.projectOperations.acceptMcpProbe(interrupted)).toBeNull();
      await workload.close();
      const restarted = Fastify();
      try {
        registerProjectOperations(
          restarted,
          host,
          checks.approved,
          runtimeRoot,
        );
        await restarted.ready();
        expect(
          host.projectOperations.acceptMcpProbe(interrupted),
        ).toMatchObject({
          phase: "rejected",
          error: { reason: "mcp_probe_failed" },
        });
        expect(host.projectOperations.lookup(command.arguments[0])).toEqual(
          probeReply.body,
        );
      } finally {
        await restarted.close();
      }
    } finally {
      await workload.close();
      host.close();
      vi.unstubAllEnvs();
    }
  });

  it("produces ok read-only-session evidence after read, write, and unknown permission probes", async () => {
    const binaryPath = await fixtureBinary();

    cleanupDirs.push(dirname(binaryPath));
    process.env.MAISTER_ADAPTER_BINARY_OPENCODE = binaryPath;

    const result = await smokeAdapter("opencode", { readOnlySession: true });

    expect(result).toMatchObject({
      adapter: "opencode",
      status: "ok",
      readOnlySession: {
        status: "ok",
        protocolVersion: expect.any(Number),
      },
    });
  });

  it("produces ok capability-enforcement evidence after write, safe shell and both MCP effect probes (ADR-130)", async () => {
    const binaryPath = await fixtureBinary(fixturePath, [
      "--require-capability-server",
    ]);

    cleanupDirs.push(dirname(binaryPath));
    process.env.MAISTER_ADAPTER_BINARY_OPENCODE = binaryPath;

    const result = await smokeAdapter("opencode", {
      capabilityEnforcement: true,
    });

    expect(result).toMatchObject({
      adapter: "opencode",
      status: "ok",
      capabilityEnforcement: {
        status: "ok",
        protocolVersion: expect.any(Number),
      },
    });
  });

  it("does not count repeated first-probe callbacks as evidence for an unobserved second probe", async () => {
    const binaryPath = await fixtureBinary(fixturePath, [
      "--duplicate-first-capability-probe",
    ]);

    cleanupDirs.push(dirname(binaryPath));
    process.env.MAISTER_ADAPTER_BINARY_OPENCODE = binaryPath;

    const result = await smokeAdapter("opencode", {
      capabilityEnforcement: true,
    });

    expect(result.capabilityEnforcement).toMatchObject({
      status: "error",
      reason:
        "opencode capability probe for mcp__maister__hitl_list did not reach requestPermission",
    });
  });

  it("capability-enforcement summary is 'error' when no stable identity is surfaced (ADR-130 REQ-16 negative)", () => {
    // requestPermission fired for every probe, but neither call carried a resolvable
    // tool name (a title-only adapter that never surfaces identity). The summary MUST
    // be `error` — never cache `ok` for an adapter whose calls the seam cannot govern.
    const result = summarizeCapabilityEnforcementProbe(1, [
      { kind: "edit", name: null, mcpServer: null, latencyMs: 1 },
      { kind: "other", name: null, mcpServer: null, latencyMs: 1 },
    ]);

    expect(result.status).toBe("error");
    expect(result.reason).toContain("stable tool identity");
  });

  it("reaps a SIGTERM-ignoring adapter after an initialize timeout", async () => {
    const binaryPath = await fixtureBinary(hangingFixturePath);
    const fixtureDir = dirname(binaryPath);
    const pidPath = join(fixtureDir, "child.pid");
    const termPath = join(fixtureDir, "child.term");

    cleanupDirs.push(fixtureDir);
    cleanupPidPaths.push(pidPath);
    process.env.MAISTER_ADAPTER_BINARY_OPENCODE = binaryPath;
    process.env.MAISTER_SMOKE_CHILD_PID_PATH = pidPath;
    process.env.MAISTER_SMOKE_CHILD_TERM_PATH = termPath;
    process.env.MAISTER_ACP_HANDSHAKE_TIMEOUT_MS = "1500";

    const result = await smokeAdapter("opencode");
    const pid = Number.parseInt(await readFile(pidPath, "utf8"), 10);

    expect(result).toMatchObject({
      adapter: "opencode",
      status: "error",
      reason: "opencode initialize timed out",
    });
    await expect(readFile(termPath, "utf8")).resolves.toBe("received");
    expect(Number.isSafeInteger(pid)).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow();
  }, 15_000);

  it("includes agy in default smoke adapters, skips when missing, and probes read-only + capability-enforcement", async () => {
    expect(defaultSmokeAdapters()).toContain("agy");

    const prevAgy = process.env.MAISTER_ADAPTER_BINARY_AGY;

    try {
      process.env.MAISTER_ADAPTER_BINARY_AGY = "/nonexistent/maister-missing-agy";
      const missing = await smokeAdapter("agy");

      expect(missing).toMatchObject({
        adapter: "agy",
        status: "skipped",
      });

      const binaryPath = await fixtureBinary(fixturePath);

      cleanupDirs.push(dirname(binaryPath));
      process.env.MAISTER_ADAPTER_BINARY_AGY = binaryPath;

      const readOnlyProbed = await smokeAdapter("agy", {
        readOnlySession: true,
      });
      const capabilityProbed = await smokeAdapter("agy", {
        capabilityEnforcement: true,
      });

      expect(readOnlyProbed).toMatchObject({
        adapter: "agy",
        status: "ok",
        readOnlySession: { status: "ok" },
      });
      expect(capabilityProbed).toMatchObject({
        adapter: "agy",
        status: "ok",
        capabilityEnforcement: { status: "ok" },
      });

      await expect(
        smokeAdapter("agy", {
          runner: {
            version: 1,
            runnerId: "agy-dangerous",
            adapter: "agy",
            capabilityAgent: "agy",
            model: "gemini-4-neon",
            provider: { kind: "agent_native" },
            permissionPolicy: "dangerously_skip_permissions",
          },
        }),
      ).rejects.toThrow(/default permissions/i);
    } finally {
      if (prevAgy === undefined) delete process.env.MAISTER_ADAPTER_BINARY_AGY;
      else process.env.MAISTER_ADAPTER_BINARY_AGY = prevAgy;
    }
  });

  it("verifies agy setSessionConfigOption, clamp/missing-configId errors, redacted stderr, and spawn-failure cleanup", async () => {
    const prevAgy = process.env.MAISTER_ADAPTER_BINARY_AGY;

    try {
      const binaryPath = await fixtureBinary(fixturePath);

      cleanupDirs.push(dirname(binaryPath));

      // Directory override must be treated as missing/skipped, not spawned.
      process.env.MAISTER_ADAPTER_BINARY_AGY = dirname(binaryPath);
      expect(await smokeAdapter("agy")).toMatchObject({
        adapter: "agy",
        status: "skipped",
      });

      // Spawn failure (ENOEXEC) must return structured error without throwing in terminate().
      const unexecPath = join(dirname(binaryPath), "bad-exec");
      await writeFile(unexecPath, "", "utf8");
      await chmod(unexecPath, 0o755);
      process.env.MAISTER_ADAPTER_BINARY_AGY = unexecPath;
      expect(await smokeAdapter("agy")).toMatchObject({
        adapter: "agy",
        status: "error",
      });

      // setSessionConfigOption paths for agy --runner: happy path, missing configId, clamp error, redacted stderr.
      const agyRunner = {
        version: 1 as const,
        runnerId: "agy-configured",
        adapter: "agy" as const,
        capabilityAgent: "agy" as const,
        model: "configured-model",
        provider: { kind: "agent_native" as const },
        permissionPolicy: "default" as const,
      };
      const configOkBin = await fixtureBinary(fixturePath, [
        "--config-options-model",
        "--named-runner-access",
      ]);
      cleanupDirs.push(dirname(configOkBin));
      process.env.MAISTER_ADAPTER_BINARY_AGY = configOkBin;
      expect(
        await smokeAdapter("agy", { runner: agyRunner }),
      ).toMatchObject({ adapter: "agy", status: "ok" });

      // Legacy fixture without configOptions exposes no configId.
      process.env.MAISTER_ADAPTER_BINARY_AGY = binaryPath;
      expect(
        await smokeAdapter("agy", { runner: agyRunner }),
      ).toMatchObject({
        adapter: "agy",
        status: "error",
        reason: expect.stringContaining("no model configuration option"),
      });

      // Clamped model acknowledgement must fail smoke.
      const clampedBin = await fixtureBinary(fixturePath, [
        "--config-options-model",
        "--clamp-model",
        "observed-model",
        "--named-runner-access",
      ]);
      cleanupDirs.push(dirname(clampedBin));
      process.env.MAISTER_ADAPTER_BINARY_AGY = clampedBin;
      expect(
        await smokeAdapter("agy", { runner: agyRunner }),
      ).toMatchObject({
        adapter: "agy",
        status: "error",
        reason: expect.stringContaining("did not apply configured model"),
      });

      // Bounded & redacted stderrTail on failure.
      const stderrBin = await fixtureBinary(fixturePath, [
        "--emit-stderr-and-fail",
      ]);
      cleanupDirs.push(dirname(stderrBin));
      process.env.MAISTER_ADAPTER_BINARY_AGY = stderrBin;
      const stderrResult = await smokeAdapter("agy");
      expect(stderrResult).toMatchObject({
        adapter: "agy",
        status: "error",
        reason: expect.stringContaining("stderr:"),
      });
      expect(stderrResult.reason).toContain("[REDACTED_SECRET]");
      expect(stderrResult.reason).not.toContain("sk-smoke-secret-value");
      expect((stderrResult.reason ?? "").length).toBeLessThanOrEqual(700);
    } finally {
      if (prevAgy === undefined) delete process.env.MAISTER_ADAPTER_BINARY_AGY;
      else process.env.MAISTER_ADAPTER_BINARY_AGY = prevAgy;
    }
  }, 15_000);

  it("rejects combining --read-only-session and --capability-enforcement", () => {
    expect(() =>
      parseArgs(["--read-only-session", "--capability-enforcement", "agy"]),
    ).toThrow(/cannot be combined/);
  });
});
