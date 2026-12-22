import type { DarwinCommandLocalOwner } from "../../src/darwin-command-local-grants.ts";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { parseIsolationIntent } from "../../../runtime/execution-isolation.ts";
import {
  isolationPolicyDigest,
  parseEffectiveIsolationPolicy,
} from "../../../runtime/isolation-access-policy.ts";

import { prepareDarwinCommandLocalGrants } from "../../src/darwin-command-local-grants.ts";
import { captureDarwinExecutableIdentity } from "../../src/darwin-executable-identity.ts";
import { prepareSeatbeltProfile } from "../../src/seatbelt-profile.ts";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root.ts";
import { startDarwinIsolationProbe } from "../../scripts/isolation/darwin-launch.ts";

const execute = promisify(execFile);

function commandOwner(
  projectId: string,
  expiresInMs = 8000,
): DarwinCommandLocalOwner {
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
      timeoutMs: 8000,
      memoryBytes: 1073741824,
      processes: 16,
      cpuMillicores: 1000,
    },
  });

  return {
    projectId,
    toolFamily: "shell-check",
    executionId: randomUUID(),
    intent: parseIsolationIntent({
      version: 1,
      owner: {
        kind: "workspace_command",
        commandId: randomUUID(),
        runId: randomUUID(),
        assignmentId: randomUUID(),
        assignmentEpoch: 1,
      },
      target: {
        hostKey: "eh_" + "a".repeat(32),
        storeId: randomUUID(),
        bootId: randomUUID(),
        capabilityDigest: "b".repeat(64),
        workspace: { id: "ws_" + "c".repeat(32), generation: 1 },
      },
      policy,
      policyDigest: isolationPolicyDigest(policy),
      authorityDigest: "d".repeat(64),
      expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    }),
  };
}

test("IT-ISO-12 a fresh private cache refuses a stale owner and waits for exact retirement before removal", async () => {
  const root = await realpath(await mkdtemp("/tmp/ms-cache."));
  const owner = commandOwner("original", 1200);
  const signal = new AbortController();
  const parent = await assertCanonicalDirectoryNoFollow(root);
  const grants = await prepareDarwinCommandLocalGrants({
    parent,
    owner,
    tools: [],
    ownerSignal: signal.signal,
    isCurrent: () => true,
  });

  try {
    assert.notEqual(grants.cache.realPath, parent.realPath);
    assert.equal((await stat(grants.cache.realPath)).mode & 0o777, 0o700);
    await assert.rejects(
      grants.verify({ ...owner, projectId: "sibling" }),
      /grant ownership/u,
    );
    await grants.verify(owner);
    await delay(1250);
    await assert.rejects(grants.verify(owner), /grant ownership/u);
    await assert.rejects(
      grants.dispose(async () => {
        throw new Error("Scope retirement unconfirmed");
      }),
      /retirement unconfirmed/u,
    );
    assert.ok(await stat(grants.cache.realPath));
    await grants.dispose(async () => {});
    await assert.rejects(stat(grants.cache.realPath), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "IT-ISO-12 Seatbelt runs exact reviewed tools and isolates sibling caches until native retirement",
  { timeout: 15000 },
  async () => {
    const root = await realpath(await mkdtemp("/tmp/ms-tools."));
    const owner = commandOwner("original");
    const parent = await assertCanonicalDirectoryNoFollow(root);
    const signal = new AbortController();
    let current = true;
    const [tool, shell] = await Promise.all([
      captureDarwinExecutableIdentity("/usr/bin/true"),
      captureDarwinExecutableIdentity("/bin/bash"),
    ]);
    const input = {
      parent,
      owner,
      tools: [tool],
      ownerSignal: signal.signal,
      isCurrent: () => current,
    };
    const own = await prepareDarwinCommandLocalGrants(input);
    const sibling = await prepareDarwinCommandLocalGrants({
      ...input,
      owner: { ...owner, projectId: "sibling" },
    });
    let probe:
      Awaited<ReturnType<typeof startDarwinIsolationProbe>> | undefined;

    try {
      const hidden = join(sibling.cache.realPath, "sibling");
      const output = join(own.cache.realPath, "result");
      await writeFile(hidden, "other project", { mode: 0o600, flag: "wx" });
      await assert.rejects(readFile(output), { code: "ENOENT" });
      const gate = join(root, "gate");
      await execute("/usr/bin/clang", [
        "-Wall",
        "-Wextra",
        "-Werror",
        fileURLToPath(
          new URL("../../native/maister-seatbelt-exec.c", import.meta.url),
        ),
        "-o",
        gate,
      ]);
      const { cache, tools } = await own.verify(owner);
      const profile = await prepareSeatbeltProfile({
        executables: [shell.path, ...tools],
        readFiles: [],
        readOnlyRoots: [],
        writableRoots: [cache.realPath],
      });
      const profilePath = join(root, "profile.sb");
      await writeFile(profilePath, profile.source, { mode: 0o600, flag: "wx" });
      probe = await startDarwinIsolationProbe({
        gatePath: gate,
        executable: shell.path,
        executableIdentity: shell,
        fixtureRoot: root,
        workingDirectory: own.cache.realPath,
        profilePath,
        timeoutMs: 6000,
        mode: { kind: "developer" },
        env: { XDG_CACHE_HOME: cache.realPath },
        args: [
          "--noprofile",
          "--norc",
          "-c",
          'set -e; "$1"; [[ -r "$1" && ! -w "$1" ]]; if read -r _ < "$2"; then exit 40; fi; printf "owned\\n" > "$XDG_CACHE_HOME/result"; printf "ready\\n"; read -r _',
          "check",
          tool.path,
          hidden,
        ],
      });
      await probe.waitForOutput(/ready/);
      assert.equal(await readFile(output, "utf8"), "owned\n");
      assert.equal(await readFile(hidden, "utf8"), "other project");

      const stop = () => probe?.stop();
      own.signal.addEventListener("abort", stop, { once: true });
      current = false;
      assert.equal((await probe.waitForRetirement(137)).exitCode, 137);
      assert.equal(own.signal.aborted, true);
      await assert.rejects(own.verify(owner), /grant ownership/u);
      await own.dispose(async () => {
        assert.equal((await probe!.waitForRetirement(137)).exitCode, 137);
      });
      await assert.rejects(stat(own.cache.realPath), { code: "ENOENT" });
      assert.equal(await readFile(hidden, "utf8"), "other project");
    } finally {
      if (probe) {
        probe.stop();
        try {
          await probe.dispose();
        } catch (error) {
          throw new AggregateError(
            [error],
            "Native tool and cache witness retained",
          );
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  },
);
