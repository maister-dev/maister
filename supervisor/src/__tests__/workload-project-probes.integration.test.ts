import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import Fastify from "fastify";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import { readWssCommand } from "../../../runtime/execution-host-control";
import { projectMcpProbeDigest } from "../../../runtime/execution-host-project-operation";
import {
  isolationCapabilityDigest,
  parseIsolationIntent,
} from "../../../runtime/execution-isolation";
import { isolationPolicyDigest } from "../../../runtime/isolation-access-policy";
import {
  readModels,
  type ModelProbe,
} from "../../../runtime/project-runner-probe";
import { runnerSmokeProfileDigest } from "../../../runtime/runner-smoke-profile";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { adapterSmokeCachePath } from "../adapter-smoke-cache";
import { executeWorkloadControl } from "../connector/read-dispatch";
import { openHostState } from "../host-state";
import { stageProjectInput } from "../managed-project-input";
import { registerProjectRunnerCheck } from "../runner-smoke-engine";
import { registerWorkloadProjectBindings } from "../workload-project-bindings";
import { registerProjectOperations } from "../workload-project-operations";

const fixturePath = fileURLToPath(
  new URL("../../test/fixtures/mock-acp-compatibility.mjs", import.meta.url),
);
const fakeMcpFixture = fileURLToPath(
  new URL("./_fixtures/fake-mcp-server.mjs", import.meta.url),
);

async function fixtureBinary(args: readonly string[]): Promise<string> {
  // Leave room for both socket names under Darwin's per-user TMPDIR.
  const dir = await mkdtemp(join(tmpdir(), "mai-rpw-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const binaryPath = join(dir, "claude-fixture");

  await writeFile(
    binaryPath,
    `#!/usr/bin/env node\nprocess.argv.push(...${JSON.stringify(args)});\nawait import(${JSON.stringify(pathToFileURL(fixturePath).href)});\n`,
    "utf8",
  );
  await chmod(binaryPath, 0o755);

  return binaryPath;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("workload project runner, model, env-ref, and MCP probes", () => {
  it("IT-RPW-04 checks named runner, resolves models, probes env refs, and persists approved profile across SQLite restart", async () => {
    const binaryPath = await fixtureBinary(["--named-runner-access"]);
    const runtimeRoot = dirname(binaryPath);
    const stateDir = join(runtimeRoot, "host");

    vi.stubEnv("MAISTER_ADAPTER_BINARY_CLAUDE", binaryPath);
    vi.stubEnv("MAISTER_WORKLOAD_CREDENTIAL_ROOT", runtimeRoot);
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", undefined);
    const credentialPath = join(runtimeRoot, "anthropic-api-key");

    await writeFile(credentialPath, "fixture-claude-key\n", { mode: 0o644 });
    let host = openHostState({ stateDir });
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
      const sockPath =
        process.platform === "win32"
          ? "\\\\.\\pipe\\maister-smoke-" + host.bootId
          : join(runtimeRoot, "runner.sock");
      await workload.listen({ path: sockPath });
      vi.stubEnv("MAISTER_WORKLOAD_SOCKET", sockPath);
      const protectedCheck = await workload.inject({
        method: "POST",
        url: "/_workload/runner-checks",
        payload: { ...payload, isolationIntent: { version: 1 } },
      });
      expect(protectedCheck.statusCode).toBe(400);
      expect(protectedCheck.json()).toEqual({ reason: "invalid_runner_check_profile" });
      const check = (admit = async (): Promise<void> => {}) =>
        executeWorkloadControl(
          { operation: "checkProjectRunner", arguments: [payload] },
          AbortSignal.timeout(10_000),
          undefined,
          undefined,
          admit,
        );

      expect(await check()).toEqual({
        status: 409,
        body: { reason: "project_binding_required" },
      });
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
      expect(late).toEqual({
        status: 409,
        body: { reason: "runner_check_drained" },
      });
      if (process.platform !== "win32") {
        expect((await check()).body).toMatchObject({
          readiness: "runner_configuration_unavailable",
        });
        await chmod(credentialPath, 0o600);
      }
      const pending = check();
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
      const validWindow = {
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
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      };
      // Expired window header must be refused with 409 (not served).
      const expiredRes = await workload.inject({
        url: "/_workload/project-objects/" + object.objectId,
        headers: {
          [EXECUTION_HOST_KEY_HEADER]: host.hostKey,
          "x-maister-project-window": Buffer.from(
            JSON.stringify({
              ...validWindow,
              expiresAt: new Date(Date.now() - 1_000).toISOString(),
            }),
          ).toString("base64url"),
        },
      });
      expect(expiredRes.statusCode).toBe(409);
      expect(expiredRes.json()).toEqual({
        status: 409,
        code: "CONFLICT",
        reason: "non_run_operation_conflict",
      });
      // Mismatched sha256 on held repository/model snapshot returns typed 403 (never 500).
      const wrongDigestRes = await workload.inject({
        url: "/_workload/project-objects/" + object.objectId,
        headers: {
          [EXECUTION_HOST_KEY_HEADER]: host.hostKey,
          "x-maister-project-window": Buffer.from(
            JSON.stringify({ ...validWindow, sha256: "0".repeat(64) }),
          ).toString("base64url"),
        },
      });
      expect(wrongDigestRes.statusCode).toBe(403);
      expect(wrongDigestRes.json()).toEqual({
        status: 403,
        code: "UNAUTHORIZED",
        reason: "source_access_revoked",
      });

      const responseBytes = await workload.inject({
        url: "/_workload/project-objects/" + object.objectId,
        headers: {
          [EXECUTION_HOST_KEY_HEADER]: host.hostKey,
          "x-maister-project-window": Buffer.from(
            JSON.stringify(validWindow),
          ).toString("base64url"),
        },
      });
      expect(responseBytes.statusCode).toBe(200);
      expect(
        createHash("sha256").update(responseBytes.rawPayload).digest("hex"),
      ).toBe(object.sha256);
      expect(responseBytes.json().models).toHaveLength(2);
      expect(responseBytes.body).not.toContain(runner.env.FIXTURE_SECRET);

      const conflictBody = {
        status: 409,
        code: "CONFLICT",
        reason: "non_run_operation_conflict",
      };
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
          AbortSignal.timeout(5_000),
          host.hostKey,
        );
      expect(await presence(authTokenEnv)).toEqual({
        status: 409,
        body: conflictBody,
      });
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
        await executeWorkloadControl(
          models,
          AbortSignal.timeout(10_000),
          host.hostKey,
        ),
      ).toEqual({ status: 409, body: conflictBody });
      expect(await presence("HOME")).toEqual({
        status: 409,
        body: conflictBody,
      });
      expect(await presence(authTokenEnv)).toEqual({
        status: 200,
        body: {
          revision: scope.runnerRevision,
          present: { [authTokenEnv]: true },
        },
      });
      vi.stubEnv(authTokenEnv, undefined);
      expect(await presence(authTokenEnv)).toEqual({
        status: 200,
        body: {
          revision: scope.runnerRevision,
          present: { [authTokenEnv]: false },
        },
      });

      const cache = adapterSmokeCachePath(runtimeRoot);
      const evidence = await readFile(cache, "utf8");
      expect(evidence).not.toContain(runner.env.FIXTURE_SECRET);
      expect(evidence).not.toContain("fixture-claude-key");
      expect((await stat(cache)).mode & 0o777).toBe(0o600);

      // Verify approved runner profile survives a real supervisor + SQLite restart (T12-5).
      await workload.close();
      host.close();
      host = openHostState({ stateDir });
      const restarted = Fastify();
      try {
        const restartedChecks = registerProjectRunnerCheck(
          restarted,
          host,
          runtimeRoot,
        );
        registerProjectOperations(
          restarted,
          host,
          restartedChecks.approved,
          runtimeRoot,
        );
        const restartedSock =
          process.platform === "win32"
            ? "\\\\.\\pipe\\maister-smoke-restarted-" + host.bootId
            : join(runtimeRoot, "restart.sock");
        await restarted.listen({ path: restartedSock });
        vi.stubEnv("MAISTER_WORKLOAD_SOCKET", restartedSock);
        expect(await presence(authTokenEnv)).toEqual({
          status: 200,
          body: {
            revision: scope.runnerRevision,
            present: { [authTokenEnv]: false },
          },
        });
        if (process.platform !== "win32") {
          await chmod(credentialPath, 0o644);
          expect((await check()).body).toMatchObject({
            readiness: "runner_configuration_unavailable",
          });
          expect(await readFile(cache, "utf8")).not.toContain(profileDigest);
        }
      } finally {
        await restarted.close();
      }
    } finally {
      await workload.close();
      host.close();
    }
  });

  it("IT-EDGE-RPW-03 probes stdio/HTTP MCP servers, rejects unauthorized/mismatched/failing probes, and recovers interrupted probes across SQLite restart", async () => {
    const binaryPath = await fixtureBinary(["--named-runner-access"]);
    const runtimeRoot = dirname(binaryPath);
    const stateDir = join(runtimeRoot, "host");

    vi.stubEnv("MAISTER_ADAPTER_BINARY_CLAUDE", binaryPath);
    vi.stubEnv("MAISTER_WORKLOAD_CREDENTIAL_ROOT", runtimeRoot);
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", undefined);
    const credentialPath = join(runtimeRoot, "anthropic-api-key");
    await writeFile(credentialPath, "fixture-claude-key\n", { mode: 0o600 });

    let host = openHostState({ stateDir });
    const workload = Fastify();
    try {
      const checks = registerProjectRunnerCheck(workload, host, runtimeRoot);
      registerProjectOperations(workload, host, checks.approved, runtimeRoot);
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
      const sockPath =
        process.platform === "win32"
          ? "\\\\.\\pipe\\maister-mcp-probe-" + host.bootId
          : join(runtimeRoot, "mcp-probe.sock");
      await workload.listen({ path: sockPath });
      vi.stubEnv("MAISTER_WORKLOAD_SOCKET", sockPath);

      const checkRes = await executeWorkloadControl(
        {
          operation: "checkProjectRunner",
          arguments: [
            {
              repositoryId: "repo",
              grantRevision: "1",
              profileDigest,
              runner,
            },
          ],
        },
        AbortSignal.timeout(10_000),
      );
      expect(checkRes.body).toMatchObject({ readiness: "ready" });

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
      const buildProbe = async (
        target: Record<string, unknown>,
        overrides: Partial<{
          transport: "stdio" | "http" | "sse";
          approvedProfile: string;
          grantRevision: string;
        }> = {},
      ) => {
        const operationId = randomUUID();
        const bytes = Buffer.from(JSON.stringify(target));
        const projection = {
          objectId: operationId,
          byteLength: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        };
        const reqPayload = {
          ...scope,
          operationId,
          authorityDigest: "f".repeat(64),
          deadline: new Date(Date.now() + 30_000).toISOString(),
          bindingId: "binding",
          serverId: "server",
          transport: overrides.transport ?? (target.transport as "stdio" | "http" | "sse"),
          ...(overrides.approvedProfile
            ? { approvedProfile: overrides.approvedProfile }
            : {}),
          ...(overrides.grantRevision
            ? { grantRevision: overrides.grantRevision }
            : {}),
          projection,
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
                ...reqPayload,
                requestDigest: workspaceEvidenceDigest([
                  "project-operation.v1",
                  "mcp_probe",
                  reqPayload,
                ]),
              },
            ],
          },
        };
        const parsed = readWssCommand(frame).payload;
        if (parsed.operation !== "probeProjectMcp" || !host.stateDirReal)
          throw new Error("Missing MCP probe");
        await stageProjectInput(host.stateDirReal, projection, bytes);
        return { command: parsed, frame, operationId, projection, reqPayload };
      };

      // Positive stdio probe + idempotent replay
      const stdioProbe = await buildProbe({
        transport: "stdio",
        command: process.execPath,
        args: [fakeMcpFixture, "ok"],
      });
      const protectedProbe = await workload.inject({
        method: "POST",
        url: "/_workload/mcp-probe",
        headers: { [EXECUTION_HOST_KEY_HEADER]: host.hostKey },
        payload: { ...stdioProbe.command.arguments[0], isolationIntent: { version: 1 } },
      });
      expect(protectedProbe.statusCode).toBe(400);
      expect(host.projectOperations.lookup(stdioProbe.command.arguments[0])).toBeNull();

      const stdioReply = await executeWorkloadControl(
        stdioProbe.command,
        AbortSignal.timeout(10_000),
        host.hostKey,
      );
      expect(stdioReply).toMatchObject({
        status: 202,
        body: { phase: "completed", operationId: stdioProbe.operationId },
      });
      expect(
        await executeWorkloadControl(
          stdioProbe.command,
          AbortSignal.timeout(10_000),
          host.hostKey,
        ),
      ).toEqual(stdioReply);

      // Negative workload cases: unapproved runner profile, transport mismatch, failing MCP server
      const unapprovedProbe = await buildProbe(
        {
          transport: "stdio",
          command: process.execPath,
          args: [fakeMcpFixture, "ok"],
        },
        { approvedProfile: "0".repeat(64) },
      );
      expect(
        await executeWorkloadControl(
          unapprovedProbe.command,
          AbortSignal.timeout(10_000),
          host.hostKey,
        ),
      ).toEqual({
        status: 409,
        body: {
          status: 409,
          code: "PRECONDITION",
          reason: "project_binding_required",
        },
      });

      const transportMismatchProbe = await buildProbe(
        {
          transport: "stdio",
          command: process.execPath,
          args: [fakeMcpFixture, "ok"],
        },
        { transport: "http" },
      );
      expect(
        await executeWorkloadControl(
          transportMismatchProbe.command,
          AbortSignal.timeout(10_000),
          host.hostKey,
        ),
      ).toEqual({
        status: 409,
        body: {
          status: 409,
          code: "PRECONDITION",
          reason: "project_binding_required",
        },
      });

      const failingServerProbe = await buildProbe({
        transport: "stdio",
        command: "definitely-not-a-real-mcp-binary-xyz",
        args: [],
      });
      expect(
        await executeWorkloadControl(
          failingServerProbe.command,
          AbortSignal.timeout(10_000),
          host.hostKey,
        ),
      ).toMatchObject({
        status: 202,
        body: {
          operationId: failingServerProbe.operationId,
          phase: "rejected",
          error: {
            status: 409,
            code: "PRECONDITION",
            reason: "mcp_probe_failed",
          },
        },
      });

      // Positive HTTP MCP probe with env-resolved bearer/header + digest tamper rejection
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
        const httpProbe = await buildProbe({
          transport: "http",
          url: url + "/mcp",
          headers: { "X-Fixture": "env:FIXTURE_MCP_BEARER" },
          bearerTokenEnv: "env:FIXTURE_MCP_BEARER",
        });
        expect(() =>
          readWssCommand({
            ...httpProbe.frame,
            payload: {
              ...httpProbe.frame.payload,
              arguments: [
                {
                  ...httpProbe.frame.payload.arguments[0],
                  bindingId: "other",
                },
              ],
            },
          }),
        ).toThrow("Invalid MCP probe material");
        const httpReply = await executeWorkloadControl(
          httpProbe.command,
          AbortSignal.timeout(10_000),
          host.hostKey,
        );
        expect(httpReply).toMatchObject({
          status: 202,
          body: { phase: "completed", operationId: httpProbe.operationId },
        });
        expect(JSON.stringify(httpReply)).not.toContain("executor-only-value");
        expect(
          await executeWorkloadControl(
            httpProbe.command,
            AbortSignal.timeout(10_000),
            host.hostKey,
          ),
        ).toEqual(httpReply);
        expect(starts).toBe(1);
      } finally {
        await network.close();
      }

      // Interrupted probe recovery across a REAL SQLite close + reopen
      const interruptedId = randomUUID();
      const pendingProbe = {
        ...stdioProbe.reqPayload,
        operationId: interruptedId,
        projection: { ...stdioProbe.projection, objectId: interruptedId },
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
      host.close();

      host = openHostState({ stateDir });
      const restarted = Fastify();
      try {
        const restartedChecks = registerProjectRunnerCheck(
          restarted,
          host,
          runtimeRoot,
        );
        registerProjectOperations(
          restarted,
          host,
          restartedChecks.approved,
          runtimeRoot,
        );
        await restarted.ready();
        expect(
          host.projectOperations.acceptMcpProbe(interrupted),
        ).toMatchObject({
          phase: "rejected",
          error: {
            status: 409,
            code: "PRECONDITION",
            reason: "mcp_probe_failed",
          },
        });
        expect(
          host.projectOperations.lookup(stdioProbe.command.arguments[0]),
        ).toEqual(stdioReply.body);
      } finally {
        await restarted.close();
      }
    } finally {
      await workload.close();
      host.close();
    }
  });

  it("dispatches probeProjectMcp through /v1/projects/:id/mcp-probe when isolationIntent is present", async () => {
    const binaryPath = await fixtureBinary(["--named-runner-access"]);
    const root = dirname(binaryPath);
    const runtimeRoot = join(root, "runtime");
    const stateDir = join(root, "host");

    cleanupDirs.push(root);
    vi.stubEnv("MAISTER_ADAPTER_BINARY_CLAUDE", binaryPath);
    vi.stubEnv("MAISTER_WORKLOAD_CREDENTIAL_ROOT", runtimeRoot);
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", undefined);
    await mkdir(runtimeRoot, { mode: 0o700 });
    const credentialPath = join(runtimeRoot, "anthropic-api-key");

    await writeFile(credentialPath, "fixture-claude-key\n", { mode: 0o600 });
    const host = openHostState({ stateDir });
    const workload = Fastify();
    const routesCalled: string[] = [];

    try {
      const capability = {
        version: 1 as const,
        hostKey: host.hostKey,
        storeId: host.storeId,
        bootId: host.bootId,
        build: "fixture",
        os: "darwin" as const,
        osVersion: "26.2",
        arch: "arm64" as const,
        driver: "darwin_seatbelt" as const,
        driverVersion: "fixture",
        profiles: [
          {
            workloadClass: "mcp_probe" as const,
            workspace: "none" as const,
            network: "none" as const,
            hardLimits: [],
          },
        ],
      };
      const checks = registerProjectRunnerCheck(workload, host, runtimeRoot);
      registerWorkloadProjectBindings(
        workload,
        host,
        checks.approved,
        runtimeRoot,
        undefined,
        {
          readCurrentCapability: () => capability,
          async run({ register, assertReleaseAuthority }) {
            routesCalled.push("protected:repo");
            register({
              driver: "darwin_seatbelt",
              scopeKey: "777",
              monitorPid: 666,
            });
            assertReleaseAuthority();

            return {
              scopeKey: "777",
              ok: true,
              exitCode: 0,
              retirementDigest: "f".repeat(64),
            };
          },
        },
      );
      workload.addHook("onRequest", async (req) => {
        if (req.url.includes("mcp-probe")) routesCalled.push(req.url);
      });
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
      const sockPath =
        process.platform === "win32"
          ? "\\\\.\\pipe\\maister-mcp-dispatch-" + host.bootId
          : join(runtimeRoot, "dispatch.sock");
      await workload.listen({ path: sockPath });
      vi.stubEnv("MAISTER_WORKLOAD_SOCKET", sockPath);

      const checkRes = await executeWorkloadControl(
        {
          operation: "checkProjectRunner",
          arguments: [
            {
              repositoryId: "repo",
              grantRevision: "1",
              profileDigest,
              runner,
            },
          ],
        },
        AbortSignal.timeout(10_000),
      );
      expect(checkRes.body).toMatchObject({ readiness: "ready" });

      const policy = {
        version: 1 as const,
        workspace: "none" as const,
        network: "none" as const,
        destinationIds: [],
        serviceIds: [],
        toolIds: [],
        mcpIds: [],
        readOnlyRootIds: [],
        writableRootIds: [],
        hardLimits: [],
        limits: {
          timeoutMs: 10_000,
          memoryBytes: 1_073_741_824,
          cpuMillicores: 1_000,
          processes: 8,
        },
      };
      const target = {
        transport: "stdio" as const,
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      };
      const bytes = Buffer.from(JSON.stringify(target));
      const deadline = new Date(Date.now() + 60_000).toISOString();
      const legacyOpId = randomUUID();
      const legacyBase = {
        projectId: "repo",
        runnerId: "named-claude",
        grantRevision: "1",
        sourceRevision: "1",
        runnerRevision: "c".repeat(64),
        approvedProfile: "d".repeat(64),
        hostId: "executor",
        storeId: host.storeId,
        operationId: legacyOpId,
        authorityDigest: "f".repeat(64),
        deadline,
        bindingId: "binding",
        serverId: "server",
        transport: "stdio" as const,
        projection: {
          objectId: legacyOpId,
          byteLength: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      };
      const legacyProbe = {
        ...legacyBase,
        requestDigest: workspaceEvidenceDigest([
          "project-operation.v1",
          "mcp_probe",
          legacyBase,
        ]),
      };

      const legacyRes = await executeWorkloadControl(
        { operation: "probeProjectMcp", arguments: [legacyProbe] },
        AbortSignal.timeout(10_000),
        host.hostKey,
      );
      expect(legacyRes.status).toBe(409);
      expect(routesCalled).toContain("/_workload/mcp-probe");

      const protectedOpId = randomUUID();
      const protectedProjection = {
        objectId: protectedOpId,
        byteLength: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
      await stageProjectInput(
        host.stateDirReal!,
        protectedProjection,
        bytes,
      );
      const isolationIntent = parseIsolationIntent({
        version: 1,
        owner: {
          kind: "mcp_probe",
          operationId: protectedOpId,
          scope: { kind: "project", projectId: "repo" },
        },
        target: {
          hostKey: host.hostKey,
          storeId: host.storeId,
          bootId: host.bootId,
          capabilityDigest: isolationCapabilityDigest(capability),
          workspace: null,
        },
        policy,
        policyDigest: isolationPolicyDigest(policy),
        authorityDigest: "a".repeat(64),
        expiresAt: deadline,
      });
      const protectedBase = {
        projectId: "repo",
        runnerId: "named-claude",
        grantRevision: "1",
        sourceRevision: "1",
        runnerRevision: "c".repeat(64),
        approvedProfile: profileDigest,
        hostId: "executor",
        storeId: host.storeId,
        operationId: protectedOpId,
        authorityDigest: "a".repeat(64),
        deadline,
        bindingId: "binding",
        serverId: "server",
        transport: "stdio" as const,
        projection: protectedProjection,
        isolationIntent,
      };
      const protectedProbe = {
        ...protectedBase,
        requestDigest: projectMcpProbeDigest(protectedBase),
      };

      const protectedRes = await executeWorkloadControl(
        { operation: "probeProjectMcp", arguments: [protectedProbe] },
        AbortSignal.timeout(10_000),
        host.hostKey,
      );
      expect(protectedRes.status).toBe(202);
      expect(routesCalled).toContain("/v1/projects/repo/mcp-probe");
      expect(routesCalled).toContain("protected:repo");
    } finally {
      await workload.close();
      host.close();
    }
  });
});
