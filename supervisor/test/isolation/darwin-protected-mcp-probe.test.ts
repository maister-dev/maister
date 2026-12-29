import type {
  IsolationCapability,
  IsolationIntent,
} from "../../../runtime/execution-isolation";
import type { ProjectMcpProbe } from "../../../runtime/execution-host-project-operation";
import type { EffectiveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import type { ApprovedRunner } from "../../src/runner-smoke-engine";
import type { ProtectedMcpProbeDriver } from "../../src/protected-mcp-probe";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { release } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import Fastify from "fastify";

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import { isolationCapabilityDigest } from "../../../runtime/execution-isolation";
import {
  projectLookup,
  projectMcpProbeDigest,
  projectReceiptDigest,
  readProjectReceipt,
} from "../../../runtime/execution-host-project-operation";
import { isolationPolicyDigest } from "../../../runtime/isolation-access-policy";
import {
  captureDarwinExecutableIdentity,
  startDarwinIsolationProbe,
} from "../../scripts/isolation/darwin-launch";
import { openHostState } from "../../src/host-state";
import { stageProjectInput } from "../../src/managed-project-input";
import { applyProtectedMcpProbe } from "../../src/protected-mcp-probe";
import {
  collectHomebrewReadGrants,
  prepareSeatbeltProfile,
} from "../../src/seatbelt-profile";
import { registerProjectOperations } from "../../src/workload-project-operations";
import { compileDarwinBinary } from "./darwin-test-binaries";

const execute = promisify(execFile);
const digest = (value: string | Buffer): string =>
  createHash("sha256").update(value).digest("hex");
const fixtureHash = "d".repeat(64);

// Runs INSIDE Seatbelt: verifies host SQLite, sibling files, direct TCP, and
// Unix control sockets are denied, then runs the stdio MCP initialize +
// tools/list handshake against the configured stdio server.
const confinedMcpProbeRunner = `
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const spec = JSON.parse(readFileSync(process.argv[2], "utf8"));
const barrierPath = process.argv[3];
const check = JSON.parse(readFileSync(process.argv[4], "utf8"));

const assertDenied = async (fn, label) => {
  try {
    await fn();
  } catch (error) {
    if (error && (error.code === "EPERM" || error.code === "EACCES" || error.code === "ENOENT")) {
      return;
    }
    throw new Error(label + " failed with unexpected error: " + (error?.code ?? error?.message));
  }
  throw new Error(label + " unexpectedly succeeded inside Seatbelt");
};

await assertDenied(() => statSync(check.sqlitePath), "host state.sqlite stat");
await assertDenied(() => readFileSync(check.siblingPath, "utf8"), "sibling read");
await assertDenied(() => writeFileSync(check.siblingPath, "escape"), "sibling write");
await assertDenied(
  () =>
    new Promise((resolve, reject) => {
      const sock = createConnection({ host: "127.0.0.1", port: check.tcpPort }, () => {
        sock.destroy();
        resolve();
      });
      sock.on("error", reject);
    }),
  "direct TCP loopback",
);
await assertDenied(
  () =>
    new Promise((resolve, reject) => {
      const sock = createConnection({ path: check.unixSocketPath }, () => {
        sock.destroy();
        resolve();
      });
      sock.on("error", reject);
    }),
  "Unix control socket",
);

if (!process.env.HOME?.startsWith(check.privateRoot) || !process.env.TMPDIR?.startsWith(check.privateRoot)) {
  throw new Error("HOME/TMPDIR not confined to private probe directory");
}

process.stdout.write("mcp-probe-waiting\\n");
while (readFileSync(barrierPath, "utf8") !== "allowed") await delay(20);

const child = spawn(spec.command, spec.args ?? [], {
  cwd: check.privateRoot,
  env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    ...(spec.env ?? {}),
  },
  stdio: ["pipe", "pipe", "ignore"],
});

const pending = new Map();
let buffer = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message ?? "JSON-RPC error"));
        else resolve(msg.result);
      }
    } catch {
      // Ignore malformed lines
    }
  }
});

let nextId = 1;
const request = (method, params) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("MCP request timeout: " + method));
    }, 3000);
    pending.set(id, {
      resolve: (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
  });

try {
  const init = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "maister-protected-probe", version: "1.0.0" },
  });
  let result = { ok: true, reason: null };
  if (!init?.serverInfo?.name) {
    result = { ok: false, reason: "missing_server_info" };
  } else {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n");
    if (Array.isArray(spec.requiredTools) && spec.requiredTools.length > 0) {
      const listed = await request("tools/list", {});
      const names = new Set((listed?.tools ?? []).map((t) => t.name));
      if (spec.requiredTools.some((t) => !names.has(t))) {
        result = { ok: false, reason: "missing_required_tools" };
      }
    }
  }
  process.stdout.write("MCP_PROBE_RESULT:" + JSON.stringify(result) + "\\n");
} catch (error) {
  process.stdout.write("MCP_PROBE_RESULT:" + JSON.stringify({ ok: false, reason: String(error) }) + "\\n");
} finally {
  child.kill("SIGTERM");
  await Promise.race([once(child, "exit"), delay(1000, undefined, { ref: false })]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
}
`;

const mcpServerScript = `
import { writeFileSync } from "node:fs";
const marker = process.env.MCP_STARTED_MARKER;
if (marker) {
  try { writeFileSync(marker, "started", { flag: "wx" }); } catch {}
}
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "confined-stdio-mcp", version: "1.0.0" },
        },
      }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [{ name: "probe_ping", description: "Confined probe tool", inputSchema: { type: "object" } }],
        },
      }) + "\\n");
    }
  }
});
`;

test(
  "IT-ISO-10 protected stdio mcp_probe runs inside Seatbelt, verifies tools and scope_empty retirement, and holds on interruption",
  { timeout: 45_000 },
  async () => {
    assert.ok(process.arch === "arm64" || process.arch === "x64");
    const root = await realpath(await mkdtemp("/tmp/ms-mcp-probe."));
    const stateDir = join(root, "state");
    let state = openHostState({ stateDir });
    const reopenState = () => {
      state.close();
      state = openHostState({ stateDir });
    };
    const gate = join(root, "gate");
    const verifier = join(root, "verify");
    const runnerEntry = join(root, "probe-runner.mjs");
    const serverEntry = join(root, "mcp-server.mjs");
    const sibling = join(root, "sibling.txt");
    const controlSock = join(root, "ctrl.sock");
    const mcpStartedMarker = join(root, "mcp-started.txt");
    let retirementUncertain = false;

    const tcpServer = createServer((sock) => sock.destroy());
    const unixServer = createServer((sock) => sock.destroy());
    await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => unixServer.listen(controlSock, resolve));
    const tcpAddress = tcpServer.address();
    assert.ok(tcpAddress && typeof tcpAddress !== "string");

    try {
      state.applyProjectBinding({
        kind: "install",
        projectId: "project-a",
        repositoryId: "project-a",
        sourceRevision: "2",
        revision: "1",
        digest: fixtureHash,
        locator: "https://git.example.invalid/team/project.git",
        ref: "refs/heads/main",
      });
      await writeFile(sibling, "private-sibling\n", { mode: 0o600 });
      await writeFile(runnerEntry, confinedMcpProbeRunner, { mode: 0o600 });
      await writeFile(serverEntry, mcpServerScript, { mode: 0o600 });

      const node = await captureDarwinExecutableIdentity(process.execPath);
      await Promise.all([
        compileDarwinBinary({
          source: new URL(
            "../../native/maister-seatbelt-exec.c",
            import.meta.url,
          ),
          output: gate,
        }),
        compileDarwinBinary({
          source: new URL(
            "../../native/maister-darwin-egress-peer.c",
            import.meta.url,
          ),
          output: verifier,
          flags: ["-Wall", "-Wextra", "-Werror", "-Wno-unused-function", "-lbsm"],
        }),
      ]);

      let capability: IsolationCapability = {
        version: 1,
        hostKey: state.hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
        build: "mcp-probe-fixture",
        os: "darwin",
        osVersion: release(),
        arch: process.arch,
        driver: "darwin_seatbelt",
        driverVersion: "fixture",
        profiles: [
          {
            workloadClass: "mcp_probe",
            workspace: "none",
            network: "none",
            hardLimits: [],
          },
        ],
      };

      const policy: EffectiveIsolationPolicy = {
        version: 1,
        workspace: "none",
        network: "none",
        destinationIds: [],
        serviceIds: [],
        toolIds: [],
        mcpIds: [],
        readOnlyRootIds: [],
        writableRootIds: [],
        hardLimits: [],
        limits: {
          timeoutMs: 12_000,
          memoryBytes: 1_073_741_824,
          cpuMillicores: 1000,
          processes: 16,
        },
      };

      const approved: ApprovedRunner = (query) =>
        query.runnerId === "runner-1" && query.approvedProfile === fixtureHash
          ? { adapter: "claude", provider: { kind: "anthropic" } }
          : undefined;

      let runs = 0;
      let delayRelease = false;
      let delayResult = false;
      const driver: ProtectedMcpProbeDriver = {
        readCurrentCapability: () => capability,
        async run({
          spec,
          timeoutMs,
          signal,
          register,
          assertReleaseAuthority,
        }) {
          runs++;
          const runStartedAt = performance.now();
          const probeDir = await realpath(
            await mkdtemp(join(root, "confined-")),
          );
          const privateHome = join(probeDir, "home");
          const privateTmp = join(probeDir, "tmp");
          const specPath = join(probeDir, "spec.json");
          const checkPath = join(probeDir, "check.json");
          const profilePath = join(probeDir, "probe.sb");
          // Each attempt must wait for its own durable registration before
          // spawning the server, including after a previous successful run.
          const barrier = join(probeDir, "barrier");
          await writeFile(barrier, "waiting", { mode: 0o600, flag: "wx" });
          await mkdir(privateHome, { mode: 0o700 });
          await mkdir(privateTmp, { mode: 0o700 });
          await writeFile(specPath, JSON.stringify(spec), { mode: 0o600 });
          await writeFile(
            checkPath,
            JSON.stringify({
              sqlitePath: join(stateDir, "state.sqlite"),
              siblingPath: sibling,
              tcpPort: tcpAddress.port,
              unixSocketPath: controlSock,
              privateRoot: probeDir,
            }),
            { mode: 0o600 },
          );
          const homebrew = node.path.startsWith("/opt/homebrew/")
            ? await collectHomebrewReadGrants()
            : { readOnlyRoots: [], readFiles: [] };
          const seatbelt = await prepareSeatbeltProfile({
            executables: [node.path],
            readFiles: [
              runnerEntry,
              serverEntry,
              specPath,
              checkPath,
              barrier,
              ...homebrew.readFiles,
            ],
            readOnlyRoots: [...homebrew.readOnlyRoots],
            writableRoots: [privateHome, privateTmp],
            protectedFiles: [sibling],
            protectedRoots: [stateDir],
          });
          const nodeRules = [
            "(allow sysctl-read)",
            '(allow file-read-metadata (literal "/dev" "/dev/null" "/dev/urandom" "/dev/random" "/private" "/private/var" "/private/tmp" "/var" "/tmp" "/etc" "/private/etc" "/private/etc/localtime"))',
            '(allow file-read-data (literal "/dev/urandom" "/dev/random"))',
            '(allow file-read-data file-write-data (literal "/dev/null"))',
            "(allow process-info* (target same-sandbox))",
            "(allow signal (target same-sandbox))",
          ].join("\n");
          await writeFile(profilePath, `${seatbelt.source}\n${nodeRules}`, {
            mode: 0o600,
          });

          signal.throwIfAborted();
          const probe = await startDarwinIsolationProbe({
            gatePath: gate,
            fixtureRoot: root,
            workingDirectory: privateHome,
            profilePath,
            executable: node.path,
            executableIdentity: node,
            args: [runnerEntry, specPath, barrier, checkPath],
            env: {
              HOME: privateHome,
              TMPDIR: privateTmp,
              PATH: "/usr/bin:/bin",
            },
            mode: { kind: "developer" },
            timeoutMs,
          });
          const stop = () => probe.stop();
          signal.addEventListener("abort", stop, { once: true });
          if (signal.aborted) stop();

          let primaryError: unknown;
          let failed = false;

          try {
            await probe.waitForOutput(/mcp-probe-waiting/u);
            assert.equal(await readFile(barrier, "utf8"), "waiting");
            const pid = probe.gatePid;
            assert.ok(pid);
            const { stdout } = await execute(verifier, ["monitor", String(pid)], {
              env: {},
            });
            const scopeKey = stdout.trim().split(" ")[1];
            register({ driver: "darwin_seatbelt", scopeKey, monitorPid: pid });
            if (delayRelease) {
              const remainingMs = Math.max(
                1,
                Math.ceil(runStartedAt + timeoutMs - performance.now()) + 100,
              );
              Atomics.wait(
                new Int32Array(new SharedArrayBuffer(4)),
                0,
                0,
                remainingMs,
              );
            }
            try {
              assertReleaseAuthority();
            } catch (error) {
              stop();
              await probe.waitForRetirement();
              throw error;
            }
            await writeFile(barrier, "allowed");
            const retired = await probe.waitForRetirement();
            assert.equal(retired.retired, true);
            if (delayResult) {
              signal.removeEventListener("abort", stop);
              if (!signal.aborted) {
                await new Promise<void>((resolve) => {
                  signal.addEventListener("abort", () => resolve(), {
                    once: true,
                  });
                });
              }
              assert.equal(signal.aborted, true);
            }
            const resultMatch = /^MCP_PROBE_RESULT:(.+)$/mu.exec(retired.stdout);
            const parsedResult = resultMatch
              ? (JSON.parse(resultMatch[1]) as { ok: boolean; reason?: string })
              : { ok: false, reason: "missing_probe_result" };
            return {
              scopeKey,
              ok: retired.exitCode === 0 && parsedResult.ok,
              exitCode: retired.exitCode!,
              retirementDigest: digest(JSON.stringify(retired)),
              ...(parsedResult.reason ? { reason: parsedResult.reason } : {}),
            };
          } catch (error) {
            primaryError = error;
            failed = true;
            throw error;
          } finally {
            signal.removeEventListener("abort", stop);
            try {
              await probe.dispose();
            } catch (error) {
              retirementUncertain = true;
              if (failed) {
                throw new AggregateError(
                  [primaryError, error],
                  "Darwin MCP probe execution and disposal failed",
                  { cause: primaryError },
                );
              }
              throw error;
            }
          }
        },
      };

      const makeProbeClaim = async (
        spec: Record<string, unknown>,
        overrides: Partial<{
          operationId: string;
          projectId: string;
          runnerId: string;
          approvedProfile: string;
          transport: "stdio" | "http" | "sse";
          deadline: string;
          requiredTools: string[];
        }> = {},
      ) => {
        const operationId = overrides.operationId ?? randomUUID();
        const bytes = Buffer.from(JSON.stringify(spec));
        const projection = {
          objectId: operationId,
          byteLength: bytes.length,
          sha256: digest(bytes),
        };
        const deadline =
          overrides.deadline ?? new Date(Date.now() + 15_000).toISOString();
        const projectId = overrides.projectId ?? "project-a";
        const intent: IsolationIntent = {
          version: 1,
          policy,
          policyDigest: isolationPolicyDigest(policy),
          authorityDigest: fixtureHash,
          owner: {
            kind: "mcp_probe",
            operationId,
            scope: { kind: "project", projectId },
          },
          target: {
            hostKey: state.hostKey,
            storeId: state.storeId,
            bootId: state.bootId,
            capabilityDigest: isolationCapabilityDigest(capability),
            workspace: null,
          },
          expiresAt: deadline,
        };
        const unsigned = {
          operationId,
          hostId: "probe-host",
          storeId: state.storeId,
          authorityDigest: fixtureHash,
          deadline,
          projectId,
          sourceRevision: "2",
          grantRevision: "1",
          runnerId: overrides.runnerId ?? "runner-1",
          runnerRevision: fixtureHash,
          approvedProfile: overrides.approvedProfile ?? fixtureHash,
          bindingId: "binding-1",
          serverId: "server-1",
          transport: overrides.transport ?? "stdio",
          projection,
          ...(overrides.requiredTools
            ? { requiredTools: overrides.requiredTools }
            : {}),
        } as const;
        const claim: ProjectMcpProbe = {
          ...unsigned,
          isolationIntent: intent,
          requestDigest: projectMcpProbeDigest({
            ...unsigned,
            isolationIntent: intent,
          }),
        };
        await stageProjectInput(state.stateDirReal!, projection, bytes);
        return { claim, intent, unsigned };
      };

      // 1. Pre-effect refusals: missing driver, foreign owner, unapproved runner, non-stdio transport
      const validSpec = {
        transport: "stdio",
        command: node.path,
        args: [serverEntry],
        env: { MCP_STARTED_MARKER: mcpStartedMarker },
        requiredTools: ["probe_ping"],
      };
      const first = await makeProbeClaim(validSpec, {
        requiredTools: ["probe_ping"],
      });

      await assert.rejects(
        applyProtectedMcpProbe({
          state,
          claim: first.claim,
          intent: first.intent,
          approved,
          runtimeRoot: root,
          driver: undefined,
        }),
        (error: unknown) =>
          error instanceof Error &&
          "details" in error &&
          (error as { details?: { reason?: string } }).details?.reason ===
            "isolation_unavailable",
      );
      await assert.rejects(
        applyProtectedMcpProbe({
          state,
          claim: first.claim,
          intent: {
            ...first.intent,
            owner: {
              kind: "mcp_probe",
              operationId: first.claim.operationId,
              scope: { kind: "project", projectId: "project-b" },
            },
          },
          approved,
          runtimeRoot: root,
          driver,
        }),
        /unavailable/,
      );
      const unapproved = await makeProbeClaim(validSpec, {
        approvedProfile: "0".repeat(64),
      });
      await assert.rejects(
        applyProtectedMcpProbe({
          state,
          claim: unapproved.claim,
          intent: unapproved.intent,
          approved,
          runtimeRoot: root,
          driver,
        }),
        /approved runner/,
      );
      const httpAttempt = await makeProbeClaim(
        { transport: "http", url: "https://example.invalid/mcp" },
        { transport: "http" },
      );
      await assert.rejects(
        applyProtectedMcpProbe({
          state,
          claim: httpAttempt.claim,
          intent: httpAttempt.intent,
          approved,
          runtimeRoot: root,
          driver,
        }),
        /unavailable/,
      );
      // Negative pre-effect checks for reserved and unallowlisted env vars (#3)
      for (const badEnv of [
        { NODE_OPTIONS: "--require=/tmp/evil.cjs" },
        { DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib" },
        { MAISTER_EXECUTION_HOST_KEY: "override" },
        { PATH: "/tmp/evil" },
        { PROBE_SECRET: "env:UNALLOWLISTED_SECRET" },
        { SAFE_NAME: "env:DATABASE_URL" },
      ] as const) {
        const badEnvClaim = await makeProbeClaim(
          { ...validSpec, env: badEnv },
          { requiredTools: ["probe_ping"] },
        );

        await assert.rejects(
          applyProtectedMcpProbe({
            state,
            claim: badEnvClaim.claim,
            intent: badEnvClaim.intent,
            approved,
            runtimeRoot: root,
            driver,
            allowedEnvNames: new Set(["DATABASE_URL"]),
          }),
          (error: unknown) =>
            error instanceof Error &&
            "details" in error &&
            (error as { details?: { reason?: string } }).details?.reason ===
              "isolation_unavailable",
        );
      }

      assert.equal(runs, 0);
      await assert.rejects(stat(mcpStartedMarker), { code: "ENOENT" });
      assert.equal(state.projectOperations.lookup(first.claim), null);

      // 2. Positive protected stdio mcp_probe inside Seatbelt + scope_empty retirement
      const completed = await applyProtectedMcpProbe({
        state,
        claim: first.claim,
        intent: first.intent,
        approved,
        runtimeRoot: root,
        driver,
      });
      assert.equal(completed.phase, "completed");
      assert.equal(completed.isolationApplied?.owner.kind, "mcp_probe");
      assert.equal(completed.isolationRetirement?.reason, "scope_empty");
      assert.equal(runs, 1);
      const retiredScope = state.isolation.getOperation(first.claim.operationId);
      assert.equal(retiredScope?.owner_kind, "mcp_probe");
      assert.equal(retiredScope?.phase, "retired");
      assert.equal(retiredScope?.retirement_kind, "scope_empty");
      assert.equal(await readFile(sibling, "utf8"), "private-sibling\n");

      // Legacy /_workload/mcp-probe rejects both isolationIntent (400) and protected downgrade replay (409);
      // /v1/projects/:id/mcp-probe enforces driver presence and replays committed receipts without re-running.
      const app = Fastify();
      registerProjectOperations(
        app,
        state,
        approved,
        root,
        undefined,
        driver,
      );
      try {
        const withIntent = await app.inject({
          method: "POST",
          url: "/_workload/mcp-probe",
          headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
          payload: { ...first.claim, isolationIntent: first.intent },
        });
        assert.equal(withIntent.statusCode, 400);

        const legacyDowngrade = {
          ...first.unsigned,
          requestDigest: projectMcpProbeDigest(first.unsigned),
        };
        const downgrade = await app.inject({
          method: "POST",
          url: "/_workload/mcp-probe",
          headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
          payload: legacyDowngrade,
        });
        assert.equal(downgrade.statusCode, 409);
        assert.equal(downgrade.json().reason, "isolation_unavailable");

        const protectedReplayRes = await app.inject({
          method: "POST",
          url: "/v1/projects/project-a/mcp-probe",
          headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
          payload: first.claim,
        });
        assert.equal(protectedReplayRes.statusCode, 202);
        assert.equal(protectedReplayRes.json().phase, "completed");
        assert.equal(
          protectedReplayRes.json().isolationApplied?.owner?.kind,
          "mcp_probe",
        );
        assert.equal(
          protectedReplayRes.json().isolationRetirement?.reason,
          "scope_empty",
        );
        assert.equal(runs, 1);

        const wrongProjectRes = await app.inject({
          method: "POST",
          url: "/v1/projects/project-b/mcp-probe",
          headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
          payload: { ...first.claim, isolationIntent: first.intent },
        });
        assert.equal(wrongProjectRes.statusCode, 409);

        const missingDriverApp = Fastify();
        registerProjectOperations(missingDriverApp, state, approved, root);
        try {
          const freshUnstarted = await makeProbeClaim(validSpec, {
            requiredTools: ["probe_ping"],
          });
          const noDriverRes = await missingDriverApp.inject({
            method: "POST",
            url: "/v1/projects/project-a/mcp-probe",
            headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
            payload: {
              ...freshUnstarted.claim,
              isolationIntent: freshUnstarted.intent,
            },
          });
          assert.equal(noDriverRes.statusCode, 409);
          assert.equal(noDriverRes.json().reason, "isolation_unavailable");
          assert.equal(runs, 1);
        } finally {
          await missingDriverApp.close();
        }

        // Retire endpoint verifies retired scope and compacts isolation_process_scopes
        const retiredRes = await app.inject({
          method: "POST",
          url: `/non-run-commands/${first.claim.operationId}/retire`,
          headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
          payload: {
            ...projectLookup(first.claim),
            appliedDigest: projectReceiptDigest(completed),
          },
        });
        assert.equal(retiredRes.statusCode, 200);
        assert.equal(retiredRes.json().phase, "retired");
        assert.ok(
          state.isolation.getOperation(first.claim.operationId)?.compacted_at,
        );
      } finally {
        await app.close();
      }

      // Reopen HostState and verify replay returns committed receipt without re-running
      reopenState();
      const replayed = await applyProtectedMcpProbe({
        state,
        claim: first.claim,
        intent: first.intent,
        approved,
        runtimeRoot: root,
        driver,
      });
      assert.equal(replayed.phase, "retired");
      assert.equal(runs, 1);

      // Replay must reject mismatched supervisor_boot_id or altered isolationIntent digest
      const changedPolicy: EffectiveIsolationPolicy = {
        ...policy,
        limits: { ...policy.limits, timeoutMs: 2_000 },
      };
      const changedPolicyIntent: IsolationIntent = {
        ...first.intent,
        policy: changedPolicy,
        policyDigest: isolationPolicyDigest(changedPolicy),
      };
      await assert.rejects(
        applyProtectedMcpProbe({
          state,
          claim: first.claim,
          intent: {
            ...first.intent,
            target: { ...first.intent.target, bootId: state.bootId },
          },
          approved,
          runtimeRoot: root,
          driver,
        }),
        /isolation evidence/,
      );
      await assert.rejects(
        applyProtectedMcpProbe({
          state,
          claim: first.claim,
          intent: changedPolicyIntent,
          approved,
          runtimeRoot: root,
          driver,
        }),
        /isolation evidence/,
      );
      const replayMismatchApp = Fastify();
      registerProjectOperations(
        replayMismatchApp,
        state,
        approved,
        root,
        undefined,
        driver,
      );
      try {
        const changedIntentPayload = {
          ...first.unsigned,
          isolationIntent: changedPolicyIntent,
          requestDigest: projectMcpProbeDigest({
            ...first.unsigned,
            isolationIntent: changedPolicyIntent,
          }),
        };
        const changedIntentRes = await replayMismatchApp.inject({
          method: "POST",
          url: "/v1/projects/project-a/mcp-probe",
          headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
          payload: changedIntentPayload,
        });
        assert.equal(changedIntentRes.statusCode, 409);
        assert.equal(changedIntentRes.json().reason, "non_run_operation_conflict");

        const unredigestedTamperRes = await replayMismatchApp.inject({
          method: "POST",
          url: "/v1/projects/project-a/mcp-probe",
          headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
          payload: { ...first.claim, isolationIntent: changedPolicyIntent },
        });
        assert.equal(unredigestedTamperRes.statusCode, 400);
      } finally {
        await replayMismatchApp.close();
      }
      assert.equal(runs, 1);

      capability = { ...capability, bootId: state.bootId };

      // 3. Missing required tool -> rejected with mcp_probe_failed AND retired scope_empty
      const missingTool = await makeProbeClaim(
        { ...validSpec, requiredTools: ["missing_tool"] },
        { requiredTools: ["missing_tool"] },
      );
      const rejected = await applyProtectedMcpProbe({
        state,
        claim: missingTool.claim,
        intent: missingTool.intent,
        approved,
        runtimeRoot: root,
        driver,
      });
      assert.equal(rejected.phase, "rejected");
      assert.deepEqual(rejected.error, {
        status: 409,
        code: "PRECONDITION",
        reason: "mcp_probe_failed",
      });
      assert.equal(rejected.isolationRetirement?.reason, "scope_empty");
      assert.equal(runs, 2);
      assert.equal(
        state.isolation.getOperation(missingTool.claim.operationId)
          ?.retirement_kind,
        "scope_empty",
      );
      assert.deepEqual(
        await applyProtectedMcpProbe({
          state,
          claim: missingTool.claim,
          intent: missingTool.intent,
          approved,
          runtimeRoot: root,
          driver,
        }),
        rejected,
      );
      assert.equal(runs, 2);

      // 4. Interrupted protected mcp_probe retains ambiguous hold across reopen & blocks retirement
      const interrupted = await makeProbeClaim(validSpec, {
        requiredTools: ["probe_ping"],
      });
      const shortPolicy: EffectiveIsolationPolicy = {
        ...policy,
        limits: { ...policy.limits, timeoutMs: 4_500 },
      };
      const shortIntent: IsolationIntent = {
        ...interrupted.intent,
        policy: shortPolicy,
        policyDigest: isolationPolicyDigest(shortPolicy),
      };
      delayRelease = true;
      await assert.rejects(
        applyProtectedMcpProbe({
          state,
          claim: interrupted.claim,
          intent: shortIntent,
          approved,
          runtimeRoot: root,
          driver,
        }),
        /unavailable/,
      );
      delayRelease = false;
      assert.equal(runs, 3);
      const heldScope = state.isolation.getOperation(interrupted.claim.operationId);
      assert.equal(heldScope?.phase, "held");
      assert.equal(heldScope?.hold_reason, "scope_unverified");
      assert.equal(
        state.projectOperations.lookup(interrupted.claim)?.phase,
        "indeterminate",
      );

      // Reopen HostState + boot Fastify onReady: rejectInterruptedMcpProbes must NOT drop held protected probe
      reopenState();
      const heldApp = Fastify();
      registerProjectOperations(heldApp, state, approved, root);
      await heldApp.ready();
      try {
        assert.equal(
          state.projectOperations.lookup(interrupted.claim)?.phase,
          "indeterminate",
        );
        const retireHeld = await heldApp.inject({
          method: "POST",
          url: `/non-run-commands/${interrupted.claim.operationId}/retire`,
          headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
          payload: {
            ...projectLookup(interrupted.claim),
            appliedDigest: projectReceiptDigest(
              readProjectReceipt({
                ...projectLookup(interrupted.claim),
                phase: "indeterminate",
              }),
            ),
          },
        });
        assert.equal(retireHeld.statusCode, 409);
      } finally {
        await heldApp.close();
      }
      const replayedIndeterminate = await applyProtectedMcpProbe({
        state,
        claim: interrupted.claim,
        intent: shortIntent,
        approved,
        runtimeRoot: root,
        driver,
      });
      assert.equal(replayedIndeterminate.phase, "indeterminate");
      assert.equal(runs, 3);

      // Mismatched bootId or rejected receipt without retired scope must not replay
      await assert.rejects(
        applyProtectedMcpProbe({
          state,
          claim: interrupted.claim,
          intent: {
            ...shortIntent,
            target: { ...shortIntent.target, bootId: state.bootId },
          },
          approved,
          runtimeRoot: root,
          driver,
        }),
        /isolation evidence/,
      );
      const unretiredRejected = state.projectOperations.reject(
        interrupted.claim,
        { status: 409, code: "PRECONDITION", reason: "mcp_probe_failed" },
      );
      assert.equal(unretiredRejected.phase, "rejected");
      await assert.rejects(
        applyProtectedMcpProbe({
          state,
          claim: interrupted.claim,
          intent: shortIntent,
          approved,
          runtimeRoot: root,
          driver,
        }),
        /isolation evidence/,
      );
      assert.equal(runs, 3);

      // Positive retirement clears the hold
      state.isolation.retire({
        executionId: heldScope!.execution_id,
        requestDigest: interrupted.claim.requestDigest,
        policyDigest: shortIntent.policyDigest,
        capabilityDigest: shortIntent.target.capabilityDigest,
        kind: "scope_empty",
        nativeScopeKey: heldScope!.native_scope_key!,
        retirementDigest: "e".repeat(64),
      });
      assert.equal(
        state.isolation.hasOperationHold(interrupted.claim.operationId),
        false,
      );
      assert.equal(
        (
          await applyProtectedMcpProbe({
            state,
            claim: interrupted.claim,
            intent: shortIntent,
            approved,
            runtimeRoot: root,
            driver,
          })
        ).phase,
        "rejected",
      );
      assert.equal(runs, 3);
      capability = { ...capability, bootId: state.bootId };

      // 5. Timeout during probe settles as rejected + scope_empty and replays without re-running
      const timedOutProbe = await makeProbeClaim(validSpec, {
        requiredTools: ["probe_ping"],
      });
      delayResult = true;
      const timedOutReceipt = await applyProtectedMcpProbe({
        state,
        claim: timedOutProbe.claim,
        intent: {
          ...timedOutProbe.intent,
          policy: shortPolicy,
          policyDigest: isolationPolicyDigest(shortPolicy),
        },
        approved,
        runtimeRoot: root,
        driver,
      });
      delayResult = false;
      assert.equal(timedOutReceipt.phase, "rejected");
      assert.equal(runs, 4);
      assert.equal(
        state.isolation.getOperation(timedOutProbe.claim.operationId)
          ?.retirement_kind,
        "scope_empty",
      );
      assert.deepEqual(
        await applyProtectedMcpProbe({
          state,
          claim: timedOutProbe.claim,
          intent: {
            ...timedOutProbe.intent,
            policy: shortPolicy,
            policyDigest: isolationPolicyDigest(shortPolicy),
          },
          approved,
          runtimeRoot: root,
          driver,
        }),
        timedOutReceipt,
      );
      assert.equal(runs, 4);

      // 6. Removed project binding & missing isolationIntent on /v1/projects/:id/mcp-probe refuse pre-effect
      const unboundProbe = await makeProbeClaim(validSpec, {
        requiredTools: ["probe_ping"],
      });
      state.applyProjectBinding({
        kind: "remove",
        projectId: "project-a",
        repositoryId: "project-a",
        revision: "1",
        digest: fixtureHash,
      });
      await assert.rejects(
        applyProtectedMcpProbe({
          state,
          claim: unboundProbe.claim,
          intent: unboundProbe.intent,
          approved,
          runtimeRoot: root,
          driver,
        }),
        /active binding/,
      );
      assert.equal(runs, 4);
      await assert.rejects(stat(mcpStartedMarker), { code: "ENOENT" });

      const wireApp = Fastify();
      registerProjectOperations(wireApp, state, approved, root, undefined, driver);
      try {
        const missingIntent = await wireApp.inject({
          method: "POST",
          url: "/v1/projects/project-a/mcp-probe",
          headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
          payload: {
            ...unboundProbe.unsigned,
            requestDigest: projectMcpProbeDigest(unboundProbe.unsigned),
          },
        });
        assert.equal(missingIntent.statusCode, 400);
      } finally {
        await wireApp.close();
      }
    } finally {
      tcpServer.close();
      unixServer.close();
      state.close();
      if (!retirementUncertain)
        await rm(root, { recursive: true, force: true });
    }
  },
);
