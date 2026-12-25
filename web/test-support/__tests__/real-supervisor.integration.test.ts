// The real-supervisor harness captures its detached session groups so
// `kill()` reaches the adapter children it spawned (no PID-1 orphans), and
// the inherited environment is scrubbed of every execution-host setting so a
// developer/CI pin cannot give every child one identity.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fstatSync, readdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildEnvelope } from "@/lib/execution-host/ledger";
import { createLocalDirectTransport } from "@/lib/execution-host/transports/local-direct";
import { asExecutionWorkspaceId } from "@/lib/execution-host/types";
import { waitForLogin } from "@/test-support/real-web";
import { captureOwnedAdapterProcess } from "@/test-support/capture-supervisor-process-groups";
import {
  createInvocation,
  fixtureProcessEnvironment,
  sweepInvocation,
  invocationFromEnvironment,
  readProcessSnapshot,
} from "@/test-support/process-invocation";
import {
  retryFixturePortAllocation,
  retryFixtureStart,
  startOwnedFixture,
} from "@/test-support/owned-fixture";
import {
  startRealSupervisor,
  useRealSupervisorUrl,
  type RealSupervisor,
} from "@/test-support/real-supervisor";

const PINNED_KEY = "eh_pinned_by_ci_00000000";

let sup: RealSupervisor | null = null;
let restoreUrl: () => void = () => {};
const previousPin = process.env.MAISTER_EXECUTION_HOST_KEY;

afterEach(async () => {
  restoreUrl();
  if (previousPin === undefined) delete process.env.MAISTER_EXECUTION_HOST_KEY;
  else process.env.MAISTER_EXECUTION_HOST_KEY = previousPin;
  await sup?.kill();
  sup = null;
});

describe("real Web readiness", () => {
  it("rejects a competing login page when the owned server has not bound its port", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "web-login-race-"));
    const logFile = path.join(root, "web.log");
    let requests = 0;
    const peer = createServer((_request, response) => {
      requests += 1;
      response.end("foreign login");
    });

    try {
      const listening = once(peer, "listening");

      peer.listen(0, "127.0.0.1");
      await listening;
      const address = peer.address();

      if (!address || typeof address === "string")
        throw new Error("Peer has no TCP listener");
      const url = `http://127.0.0.1:${address.port}`;
      const bootId = randomUUID();
      const receipt = (id: string): string =>
        JSON.stringify({
          event: "fixture-loopback-listening",
          bootId: id,
          port: address.port,
        }) + "\n";
      const old = receipt(bootId);

      await writeFile(logFile, old + receipt(randomUUID()));
      await expect(
        waitForLogin(url, 500, new Promise<number>(() => {}), {
          bootId,
          logFile,
          offset: Buffer.byteLength(old),
          port: address.port,
        }),
      ).rejects.toThrow("did not answer /login");
      expect(requests).toBe(0);
      expect(await (await fetch(`${url}/login`)).text()).toBe("foreign login");
    } finally {
      if (peer.listening)
        await new Promise<void>((resolve, reject) =>
          peer.close((error) => (error ? reject(error) : resolve())),
        );
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("real-supervisor harness", () => {
  it("closes the append log when Node refuses the child environment before spawn", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "failed-spawn-"));
    const logFile = path.join(root, "supervisor.log");

    try {
      await writeFile(logFile, "previous attempt\n");
      await expect(
        startRealSupervisor({
          runtimeRoot: root,
          logFile,
          env: { MAISTER_FIXTURE_REJECT: "invalid\0value" },
        }),
      ).rejects.toMatchObject({ code: "ERR_INVALID_ARG_VALUE" });

      const log = statSync(logFile);
      const open = readdirSync("/dev/fd").some((name) => {
        if (!/^\d+$/.test(name)) return false;
        try {
          const file = fstatSync(Number(name));

          return file.dev === log.dev && file.ino === log.ino;
        } catch (error) {
          // Reading the descriptor directory opens and then closes its own FD.
          if ((error as NodeJS.ErrnoException).code === "EBADF") return false;
          throw error;
        }
      });

      expect(open).toBe(false);
      expect(await readFile(logFile, "utf8")).toBe("previous attempt\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retains the first startup failure and refuses a retry when the fixture log disappears", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "failed-start-"));
    const invocation = await createInvocation(root);
    const first = new Error("EADDRINUSE during startup");
    let starts = 0;

    try {
      await expect(
        retryFixtureStart(async () => {
          starts += 1;
          const child = spawn(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            {
              detached: true,
              env: {
                ...process.env,
                ...(await fixtureProcessEnvironment(invocation)),
              },
              stdio: "ignore",
            },
          );

          return startOwnedFixture({
            child,
            invocation,
            role: "supervisor",
            root,
            logFile: path.join(root, "missing.log"),
            bootId: "startup-failure",
            killGraceMs: 5_000,
            ready: async () => {
              throw first;
            },
          });
        }),
      ).rejects.toMatchObject({
        cause: { errors: [first, { code: "ENOENT" }, { code: "ENOENT" }] },
      });
      expect(starts).toBe(1);
    } finally {
      await sweepInvocation(invocation);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retains the application status failure when archiving also fails after stop", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lost-log-"));
    const invocation = await createInvocation(root);
    const status = new Error("status channel closed");

    try {
      const child = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        {
          detached: true,
          env: {
            ...process.env,
            ...(await fixtureProcessEnvironment(invocation)),
          },
          stdio: "ignore",
        },
      );
      const fixture = await startOwnedFixture({
        child,
        invocation,
        role: "web",
        root,
        logFile: path.join(root, "missing.log"),
        bootId: "status",
        killGraceMs: 5_000,
        ready: async () => undefined,
        outcome: Promise.reject(status),
      });

      await expect(fixture.kill("SIGTERM")).rejects.toMatchObject({
        errors: [status, { code: "ENOENT" }],
      });
      expect(child.signalCode).toBe("SIGTERM");
    } finally {
      await sweepInvocation(invocation);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a bind retry when an unverified group member prevents retirement", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "failed-retirement-"));
    const invocation = await createInvocation(root);
    const logFile = path.join(root, "bind.log");
    const first = new Error("bind failed");
    let starts = 0;

    // The untagged peer shares the group but owns no invocation resources.
    // Closing stdin lets both processes exit without signalling the group.
    const peer = 'process.stdin.resume(); process.stdout.write("ready")';
    const leader = `
      const child = require("node:child_process").spawn(process.execPath,
        ["-e", ${JSON.stringify(peer)}], { env: {}, stdio: ["pipe", "inherit", "inherit"] });
      process.stdin.pipe(child.stdin);
    `;

    try {
      await writeFile(logFile, "EADDRINUSE\\n");
      const child = spawn(process.execPath, ["-e", leader], {
        detached: true,
        env: {
          ...process.env,
          ...(await fixtureProcessEnvironment(invocation)),
        },
      });
      const closed = once(child, "close");

      try {
        expect(String((await once(child.stdout, "data"))[0])).toBe("ready");
        await expect(
          retryFixtureStart(async () => {
            starts++;
            if (starts > 1) throw new Error("retried an unretired fixture");

            return startOwnedFixture({
              child,
              invocation,
              role: "supervisor",
              root,
              logFile,
              bootId: "refused-retirement",
              killGraceMs: 5_000,
              ready: async () => {
                throw first;
              },
            });
          }),
        ).rejects.toMatchObject({
          cause: {
            errors: [
              first,
              expect.objectContaining({
                message: expect.stringContaining(
                  "refusing unverifiable fixture group",
                ),
              }),
            ],
          },
        });
        expect(starts).toBe(1);
        expect(child.signalCode).toBeNull();
      } finally {
        child.stdin.end();
        expect(await closed).toEqual([0, null]);
      }
    } finally {
      await sweepInvocation(invocation);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reallocates a raced port after retiring the failed owned supervisor and preserves the competing listener", async () => {
    const peer = {
      source: "competing-listener",
      host: { bootId: randomUUID(), hostKey: PINNED_KEY },
    };
    const competing = createServer((_request, response) => {
      response.end(JSON.stringify(peer));
    });
    const listening = once(competing, "listening");

    competing.listen(0, "127.0.0.1");
    await listening;
    const address = competing.address();

    if (!address || typeof address === "string")
      throw new Error("Competing listener has no TCP address");
    let starts = 0;

    try {
      sup = await retryFixturePortAllocation(async () => {
        starts += 1;

        return startRealSupervisor(starts === 1 ? { port: address.port } : {});
      });
      expect(starts).toBe(2);
      expect(sup.port).not.toBe(address.port);
      expect((await fetch(`${sup.url}/health`)).status).toBe(200);
      let refusedStarts = 0;

      await expect(
        retryFixturePortAllocation(async () => {
          refusedStarts += 1;

          return startRealSupervisor({ port: address.port });
        }),
      ).rejects.toThrow("EADDRINUSE");
      expect(refusedStarts).toBe(3);
      expect(
        await (await fetch(`http://127.0.0.1:${address.port}/health`)).json(),
      ).toEqual(peer);
    } finally {
      await new Promise<void>((resolve, reject) => {
        competing.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }, 60_000);

  it("refuses a non-port startup error without retries or changing its state file", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "supervisor-state-refusal-"),
    );
    const stateDir = path.join(root, "state-is-a-file");
    let starts = 0;

    try {
      await writeFile(stateDir, "retained");
      await expect(
        retryFixturePortAllocation(async () => {
          starts += 1;

          return startRealSupervisor({ stateDir });
        }),
      ).rejects.toThrow("supervisor startup failed");
      expect(starts).toBe(1);
      let restarts = 0;

      await expect(
        retryFixtureStart(async () => {
          restarts += 1;

          return startRealSupervisor({ stateDir });
        }),
      ).rejects.toThrow("supervisor startup failed");
      expect(restarts).toBe(1);
      expect(await readFile(stateDir, "utf8")).toBe("retained");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("kills its captured session groups — the adapter child dies with the supervisor — and scrubs the inherited host pin", async () => {
    process.env.MAISTER_EXECUTION_HOST_KEY = PINNED_KEY;
    sup = await startRealSupervisor({ fixtureArgs: ["--hang"] });
    restoreUrl = useRealSupervisorUrl(sup.url);
    const wire = createLocalDirectTransport();
    const health = await wire.health();

    expect(health.kind).toBe("ready");
    if (health.kind !== "ready") return;
    // The pin in this process's environment never reached the child.
    expect(health.identity?.hostKey).not.toBe(PINNED_KEY);

    // Spawn an adapter: the fixture hangs, so it stays alive in the group.
    const runId = `run-${randomUUID()}`;
    const fence = {
      hostKey: health.identity!.hostKey,
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
      runId,
    };
    const dir = path.join(sup.runtimeRoot, "harness", runId);

    await mkdir(dir, { recursive: true });
    const adopted = await wire.adoptWorkspace(
      buildEnvelope({
        commandId: randomUUID(),
        kind: "workspace.adopt",
        ...fence,
        payload: {
          runId,
          projectSlug: "harness",
          kind: "directory",
          path: dir,
        },
      }),
    );
    const created = await wire.createSession(
      buildEnvelope({
        commandId: randomUUID(),
        kind: "session.create",
        ...fence,
        payload: {
          executionWorkspaceId: asExecutionWorkspaceId(
            adopted.executionWorkspaceId,
          ),
          stepId: "s1",
          executor: { agent: "claude", model: "mock" },
        },
      }),
    );

    const invocation = invocationFromEnvironment();

    if (!invocation)
      throw new Error("Supervisor harness requires an owned invocation");
    const captured = await captureOwnedAdapterProcess({
      invocation,
      supervisor: sup,
      sessionId: created.sessionId,
      expected: { runId, assignmentId: fence.assignmentId, assignmentEpoch: 1 },
    });

    expect(created.pid).toBe(captured.gate.pid);
    expect(captured.adapter.pid).not.toBe(created.pid);
    expect(captured.adapter.pgid).toBe(captured.gate.pid);
    expect(captured.adapter.ppid).toBe(captured.gate.pid);
    const pid = sup.pid;
    const group = captured.gate.pgid;

    await sup.kill();
    sup = null;

    expect(
      (await readProcessSnapshot(invocation)).filter(
        (entry) =>
          !entry.zombie && (entry.pgid === pid || entry.pgid === group),
      ),
    ).toEqual([]);
  }, 60_000);
});
