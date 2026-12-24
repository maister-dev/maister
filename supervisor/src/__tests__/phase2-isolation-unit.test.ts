import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import { observeCommandTerminal } from "../../scripts/isolation/darwin-launch-channels";
import {
  createDeveloperDarwinLaunchControl,
  parseLaunchctlPrint,
} from "../../scripts/isolation/darwin-launch-control";
import { captureDarwinExecutableIdentity } from "../darwin-executable-identity";
import { openDarwinOwnedEgress } from "../darwin-owned-egress";
import { workspaceIsolationKey } from "../isolation-store";
import {
  HOMEBREW_READ_ROOTS,
  prepareSeatbeltProfile,
} from "../seatbelt-profile";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();

    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("parseLaunchctlPrint brace-depth parser & plist control-char rejection", () => {
  it("ignores spoofed depth-1 keys inside arguments and environment blocks", () => {
    const target = "gui/501/com.maister.fixture.test";
    const stdout = [
      `${target} = {`,
      `\tactive count = 1`,
      `\tpath = /tmp/fixture.plist`,
      `\truns = 3`,
      `\tpid = 4321`,
      `\targuments = {`,
      `\t\t/bin/node`,
      `\t\t-e`,
      `\t\tpid = 99999`,
      `\t\tlast exit code = 0`,
      `\t\tlast terminating signal = Killed: 9`,
      `\t\tresource coalition = {`,
      `\t\t\tID = 999999`,
      `\t\t}`,
      `\t}`,
      `\tenvironment = {`,
      `\t\tSPOOF => pid = 88888`,
      `\t\tlast exit code = 77`,
      `\t}`,
      `\tresource coalition = {`,
      `\t\tID = 123456`,
      `\t}`,
      `\tlast exit code = 137`,
      `\tlast terminating signal = Killed: 9`,
      `}`,
      ``,
    ].join("\n");

    expect(parseLaunchctlPrint(stdout, target)).toEqual({
      pid: 4321,
      exitCode: 137,
      terminatingSignal: "Killed: 9",
      path: "/tmp/fixture.plist",
      runs: 3,
      coalitionId: "123456",
    });
  });

  it("rejects newline and control characters in ProgramArguments during plist encoding", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plist-xml-"));

    tempDirs.push(dir);
    const control = createDeveloperDarwinLaunchControl(501, dir);

    await expect(
      control.bootstrap({
        label: "com.maister.test",
        arguments: ["/usr/bin/node", "-e", "console.log(1)\nconsole.log(2)"],
        workingDirectory: dir,
        environment: {},
      }),
    ).rejects.toThrow(/invalid XML character/);
  });
});

describe("Darwin Seatbelt /opt/homebrew narrowing & tcp4 egress rule", () => {
  it("HOMEBREW_READ_ROOTS narrows /opt/homebrew to Cellar, opt, and lib (excluding etc and var)", async () => {
    expect(HOMEBREW_READ_ROOTS).toEqual([
      "/opt/homebrew/Cellar",
      "/opt/homebrew/opt",
      "/opt/homebrew/lib",
    ]);
    expect(HOMEBREW_READ_ROOTS).not.toContain("/opt/homebrew");
    expect(HOMEBREW_READ_ROOTS).not.toContain("/opt/homebrew/etc");
    expect(HOMEBREW_READ_ROOTS).not.toContain("/opt/homebrew/var");

    const profile = await prepareSeatbeltProfile({
      executables: ["/usr/bin/true"],
      readFiles: [],
      readOnlyRoots: [...HOMEBREW_READ_ROOTS],
      writableRoots: [],
    });

    expect(profile.source).not.toContain('(subpath "/opt/homebrew")');
    expect(profile.source).toContain('"/opt/homebrew/Cellar"');
    expect(profile.source).toContain('"/opt/homebrew/opt"');
    expect(profile.source).toContain('"/opt/homebrew/lib"');
    expect(profile.source).not.toContain('"/opt/homebrew/etc"');
    expect(profile.source).not.toContain('"/opt/homebrew/var"');

    await expect(
      prepareSeatbeltProfile({
        executables: ["/usr/bin/true"],
        readFiles: [],
        readOnlyRoots: ["/opt/homebrew"],
        writableRoots: [],
      }),
    ).rejects.toThrow(/\/opt\/homebrew/);
    await expect(
      prepareSeatbeltProfile({
        executables: ["/usr/bin/true"],
        readFiles: ["/opt/homebrew/etc/nginx/nginx.conf"],
        readOnlyRoots: [],
        writableRoots: [],
      }),
    ).rejects.toThrow(/\/opt\/homebrew/);
  });

  it.skipIf(process.platform === "win32")(
    "openDarwinOwnedEgress emits an IPv4-only tcp4 localhost seatbelt rule",
    async () => {
    const dir = await mkdtemp(join(tmpdir(), "egress-tcp4-"));

    tempDirs.push(dir);
    const resolved = resolveIsolationPolicy({
      platform: {
        required: true,
        workspace: "worktree",
        network: "allowlist",
        serviceIds: ["svc-1"],
      },
      restrictions: [],
      assignedGrants: { serviceIds: ["svc-1"], destinationIds: [] },
      demand: {
        required: true,
        workspace: "worktree",
        network: "allowlist",
        requiredGrants: { serviceIds: ["svc-1"] },
      },
    });

    expect(resolved.allowed).toBe(true);
    if (!resolved.allowed) return;

    const commandId = randomUUID();
    const runId = randomUUID();
    const assignmentId = randomUUID();
    const executionId = randomUUID();
    const wsHandle = "ws_" + "a".repeat(32);
    const capabilityDigest = "a".repeat(64);
    const authorityDigest = "b".repeat(64);
    const intent = parseIsolationIntent({
      version: 1,
      owner: {
        kind: "acp_session",
        commandId,
        runId,
        assignmentId,
        assignmentEpoch: 1,
        slot: "default",
      },
      target: {
        hostKey: "fixture-host",
        storeId: randomUUID(),
        bootId: randomUUID(),
        capabilityDigest,
        workspace: { id: wsHandle, generation: 1 },
      },
      policy: resolved.policy,
      policyDigest: resolved.policyDigest,
      authorityDigest,
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    });
    const verifier = await captureDarwinExecutableIdentity(process.execPath);
    const egress = await openDarwinOwnedEgress({
      owner: { executionId, intent },
      ownerSignal: new AbortController().signal,
      reservation: {
        driver: "darwin_seatbelt",
        executionId,
        owner: {
          kind: "acp_session",
          commandId,
          runId,
          assignmentId,
          epoch: 1,
          slot: "default",
        },
        workspace: { handle: wsHandle, generation: 1 },
        physical: { key: workspaceIsolationKey(dir), generation: 1 },
        capabilityDigest,
        policyDigest: resolved.policyDigest,
        authorityDigest,
        requestDigest: "c".repeat(64),
        nextRetryAt: new Date().toISOString(),
      },
      verifier,
      isCurrent: () => true,
      catalogue: {
        services: [
          {
            id: "svc-1",
            authority: "api.example.invalid:443",
            address: "127.0.0.1",
          },
        ],
        destinations: [],
        protectedEndpoints: [],
        protectedAuthorities: [],
        reservedLocalPorts: [],
      },
      async resolve() {
        return ["8.8.8.8"];
      },
    });

    try {
      expect(egress.seatbeltRule).toBe(
        `(allow network-outbound (remote tcp4 "localhost:${egress.port}"))`,
      );
    } finally {
      await egress.close();
    }
  });
});

describe("observeCommandTerminal (F14 signal vs exit 128+N distinction)", () => {
  it("preserves workerSignal on CS15 and workerExitCode on CE143 while rejecting mismatches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maister-f14-"));

    tempDirs.push(dir);
    const uid = process.geteuid?.() ?? 0;

    const sigPath = join(dir, "sig-term");
    const exitPath = join(dir, "exit-143");
    const badPath = join(dir, "bad-sig");

    await writeFile(sigPath, "CS15\n", { mode: 0o600 });
    await writeFile(exitPath, "CE143\n", { mode: 0o600 });
    await writeFile(badPath, "CS99\n", { mode: 0o600 });

    const signalled = await observeCommandTerminal(sigPath, uid, {
      pid: null,
      exitCode: 143,
      signal: null,
    });

    expect(signalled.workerSignal).toBe("SIGTERM");
    expect(signalled.workerExitCode).toBeUndefined();

    const exited = await observeCommandTerminal(exitPath, uid, {
      pid: null,
      exitCode: 143,
      signal: null,
    });

    expect(exited.workerExitCode).toBe(143);
    expect(exited.workerSignal).toBeUndefined();

    await expect(
      observeCommandTerminal(sigPath, uid, {
        pid: null,
        exitCode: 0,
        signal: null,
      }),
    ).rejects.toThrow("Darwin workspace command lacks a matching worker exit witness");

    await expect(
      observeCommandTerminal(badPath, uid, {
        pid: null,
        exitCode: 227,
        signal: null,
      }),
    ).rejects.toThrow("Darwin workspace command lacks a matching worker exit witness");
  });
});
