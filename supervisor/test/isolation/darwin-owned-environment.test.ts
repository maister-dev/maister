import type { SpawnSessionOptions } from "../../src/spawn";
import type { DarwinIsolationProbe } from "../../scripts/isolation/darwin-launch";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import pino from "pino";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import { packageSkillManifestDigest } from "../../../runtime/package-skill-tree";
import {
  captureDarwinExecutableIdentity,
  startOwnedDarwinIsolationProbe,
} from "../../scripts/isolation/darwin-launch";
import {
  authorizeDarwinOwnedScope,
  createDarwinOwnedScopeDeadline,
  type DarwinOwnedScopeOwner,
} from "../../src/darwin-owned-scope";
import { openHostState } from "../../src/host-state";
import { createDurableDarwinScopeOwner } from "../../src/isolation-darwin-bridge";
import { workspaceIsolationKey } from "../../src/isolation-store";
import { prepareSeatbeltProfile } from "../../src/seatbelt-profile";
import {
  prepareProtectedCodexSessionLaunch,
  type ProtectedCodexLaunchContext,
} from "../../src/spawn";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root";

const execute = promisify(execFile);
const logger = pino({ level: "silent" });
const source = (relative: string): string =>
  fileURLToPath(new URL(relative, import.meta.url));
const skillBytes = Buffer.from("Read only the assigned checkout.\n");
const skill = {
  slug: "reviewed",
  treeDigest: packageSkillManifestDigest([
    {
      path: "SKILL.md",
      sha256: createHash("sha256").update(skillBytes).digest("hex"),
    },
  ]),
};

function reservation(workspace: string) {
  return {
    driver: "darwin_seatbelt",
    executionId: randomUUID(),
    owner: {
      kind: "acp_session",
      commandId: randomUUID(),
      runId: randomUUID(),
      assignmentId: randomUUID(),
      epoch: 1,
    },
    workspace: { handle: "ws_" + "a".repeat(32), generation: 1 },
    physical: { key: workspaceIsolationKey(workspace), generation: 1 },
    capabilityDigest: "a".repeat(64),
    policyDigest: "b".repeat(64),
    authorityDigest: "c".repeat(64),
    requestDigest: "d".repeat(64),
    nextRetryAt: new Date().toISOString(),
  } as const satisfies DarwinOwnedScopeOwner["reservation"];
}

function exerciseOwnedEnvironment(
  input: Readonly<{
    deadline?: "intent" | "policy";
    refusal?: Readonly<{
      expected: RegExp | { code: string; details: { reason: string } };
      afterAuthorityCheck: (fixture: {
        skillPath: string;
        skillsRoot: string;
        revoke: () => void;
        t: TestContext;
      }) => Promise<void> | void;
    }>;
  }> = {},
) {
  const { deadline, refusal } = input;

  return async (t: TestContext) => {
    assert.equal(process.platform, "darwin");
    const root = await realpath(await mkdtemp("/tmp/ms-env."));
    const worktree = join(root, "checkout");
    const runtime = join(root, "private");

    await Promise.all(
      [worktree, runtime].map((path) => mkdir(path, { mode: 0o700 })),
    );
    const stateDir = await mkdtemp(join(root, "db."));
    const state = openHostState({ stateDir });
    const effect = join(worktree, "owned-environment");
    let probe: DarwinIsolationProbe | undefined;

    try {
      const gate = join(root, "gate");
      const executable = join(root, "probe");

      await Promise.all([
        execute("/usr/bin/clang", [
          "-Wall",
          "-Wextra",
          "-Werror",
          source("../../native/maister-seatbelt-exec.c"),
          "-o",
          gate,
        ]),
        execute("/usr/bin/clang", [
          "-Wall",
          "-Wextra",
          "-Werror",
          source("./darwin-owned-environment-probe.c"),
          "-o",
          executable,
        ]),
      ]);
      const policy = resolveIsolationPolicy({
        platform: {
          required: true,
          workspace: "worktree",
          network: "none",
          ...(deadline === "policy" ? { limits: { timeoutMs: 1200 } } : {}),
        },
        restrictions: [],
        assignedGrants: {},
        demand: { required: true, workspace: "worktree", network: "none" },
      });

      assert.ok(policy.allowed);
      const request = {
        ...reservation(worktree),
        policyDigest: policy.policyDigest,
      };
      const { owner, workspace, authorityDigest, capabilityDigest } = request;
      const stamp = new Date().toISOString();
      const hostSessionId = randomUUID();
      const physical = await assertCanonicalDirectoryNoFollow(worktree);
      const parent = await assertCanonicalDirectoryNoFollow(runtime);
      const expiresAt = Date.now() + (deadline === "intent" ? 1800 : 60_000);
      const intent = parseIsolationIntent({
        version: 1,
        owner: {
          kind: owner.kind,
          runId: owner.runId,
          commandId: owner.commandId,
          assignmentId: owner.assignmentId,
          assignmentEpoch: owner.epoch,
          slot: "default",
        },
        target: {
          hostKey: state.hostKey,
          storeId: state.storeId,
          bootId: state.bootId,
          capabilityDigest,
          workspace: {
            id: workspace.handle,
            generation: workspace.generation,
          },
        },
        authorityDigest,
        policy: policy.policy,
        policyDigest: policy.policyDigest,
        expiresAt: new Date(expiresAt).toISOString(),
      });

      state.setFence(owner.runId, owner.assignmentId, owner.epoch);
      state.insertWorkspace({
        id: workspace.handle,
        runId: owner.runId,
        projectSlug: "fixture",
        kind: "directory",
        path: worktree,
        realPath: worktree,
        runDir: worktree,
        repoPath: worktree,
        adoptedAt: stamp,
        releasedAt: null,
        contextMounts: null,
      });
      state.putReceipt(
        {
          commandId: owner.commandId,
          runId: owner.runId,
          assignmentId: owner.assignmentId,
          epoch: owner.epoch,
          kind: "session.create",
          requestDigest: request.requestDigest,
          hostSessionId: null,
          hostKey: state.hostKey,
          eventId: null,
          phase: "accepted",
          httpStatus: 202,
          body: {},
          receivedAt: stamp,
          completedAt: null,
        },
        { kind: "producer", outputBindingCount: 0 },
        request,
      );

      const opts: SpawnSessionOptions = {
        sessionId: hostSessionId,
        request: {
          executionWorkspaceId: workspace.handle,
          stepId: "fixture",
          executor: {
            agent: "codex",
            model: "fixture",
            env: { OFFLINE_PROVIDER: "approved=fixture" },
          },
          addressedPackageSkills: [skill],
        },
        workspace: {
          executionWorkspaceId: workspace.handle,
          runId: owner.runId,
          projectSlug: "fixture",
          cwd: worktree,
          repoPath: worktree,
          runDir: worktree,
          logPath: join(worktree, "log"),
          ownershipKind: "host_owned",
          addressedPackageSkills: [
            {
              ...skill,
              instructionPath: "skills/reviewed/SKILL.md",
              async *readFiles() {
                yield { path: "SKILL.md", bytes: skillBytes };
              },
            },
          ],
        },
        createdBy: {
          commandId: owner.commandId,
          assignmentId: owner.assignmentId,
          assignmentEpoch: owner.epoch,
        },
        logger,
      };
      const preparation: ProtectedCodexLaunchContext = {
        intent,
        workspaceGeneration: workspace.generation,
        approvedAdapterEnvironment: { OFFLINE_PROVIDER: "approved=fixture" },
        home: {
          kind: "fresh",
          owner: { originCommandId: owner.commandId, parent },
        },
      };
      const launch = await prepareProtectedCodexSessionLaunch(
        opts,
        preparation,
      );
      const sibling = join(root, "sibling");
      const env = launch.childEnv;
      const gitPointer = join(worktree, ".git");
      const config = join(env.CODEX_HOME, "config.toml");
      const skillsRoot = join(env.CODEX_HOME, "skills");
      const approvedSkill = join(skillsRoot, skill.slug, "SKILL.md");

      await Promise.all([
        writeFile(sibling, "parent only", { mode: 0o600 }),
        writeFile(gitPointer, "gitdir: fixture\n", { mode: 0o600 }),
        writeFile(config, "fixture config\n", { mode: 0o600 }),
      ]);
      const profile = await prepareSeatbeltProfile({
        executables: [executable],
        readFiles: [config],
        readOnlyRoots: [skillsRoot],
        writableRoots: [worktree, env.HOME, dirname(env.TMPDIR)],
        protectedFiles: [gitPointer],
      });
      const profilePath = join(root, "profile.sb");

      await writeFile(profilePath, profile.source, {
        flag: "wx",
        mode: 0o600,
      });
      let checked = false;
      const durable = createDurableDarwinScopeOwner(state, {
        reservation: request,
        workspace: physical,
        hostSessionId,
        async assertCurrent() {
          assert.equal(
            state.isolation.get(request.executionId)?.phase,
            "registered",
          );
          const processOwner = state.sessionProcessesForRun(owner.runId)[0];

          assert.equal(processOwner?.phase, "registered");
          await assert.rejects(access(effect), { code: "ENOENT" });
          checked = true;
          await refusal?.afterAuthorityCheck({
            skillPath: approvedSkill,
            skillsRoot,
            revoke: () =>
              state.setFence(owner.runId, randomUUID(), owner.epoch + 1),
            t,
          });
          if (deadline) {
            const { processGroup } = processOwner;

            assert.ok(processGroup);
            const wait =
              deadline === "intent"
                ? Math.max(0, expiresAt - Date.now()) + 350
                : 1700;

            // Keep the manager's event loop stalled. Only the native deadline can retire this worker now.
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
            assert.throws(() => process.kill(processGroup, 0), {
              code: "ESRCH",
            });
          }
        },
      });

      const input = {
        mode: { kind: "developer" },
        gatePath: gate,
        gateIdentity: await captureDarwinExecutableIdentity(gate),
        fixtureRoot: root,
        workingDirectory: worktree,
        profilePath,
        profileSha256: profile.sha256,
        executable,
        executableIdentity: await captureDarwinExecutableIdentity(executable),
        args: [
          env.HOME,
          env.CODEX_HOME,
          env.TMPDIR,
          env.CODEX_SQLITE_HOME,
          sibling,
        ],
        timeoutMs: 5000,
        signal: t.signal,
        owner: durable,
        protectedEnvironment: { intent, launch },
      } satisfies Parameters<typeof startOwnedDarwinIsolationProbe>[0];

      if (deadline) {
        await assert.rejects(
          startOwnedDarwinIsolationProbe(input),
          /deadline|aborted/i,
        );
        assert.equal(checked, true);
        await assert.rejects(access(effect), { code: "ENOENT" });
        assert.equal(
          state.isolation.get(request.executionId)?.phase,
          "retired",
        );

        return;
      }

      for (const [identity, wrong] of [
        ["hostKey", "different-host"],
        ["storeId", "different-store"],
        ["bootId", randomUUID()],
      ]) {
        const altered = parseIsolationIntent({
          ...intent,
          target: { ...intent.target, [identity]: wrong },
        });

        await assert.rejects(async () => {
          const wronglyAuthorized = await startOwnedDarwinIsolationProbe({
            ...input,
            protectedEnvironment: { intent: altered, launch },
          });

          try {
            await wronglyAuthorized.waitForRetirement();
          } finally {
            await wronglyAuthorized.dispose();
          }
        }, /does not match its accepted session/u);
      }
      const broaderProfile =
        profile.source +
        `\n(allow file-read* (literal ${JSON.stringify(sibling)}))`;
      const broaderPath = join(root, "broader.sb");

      await writeFile(broaderPath, broaderProfile, { mode: 0o600 });
      await assert.rejects(
        startOwnedDarwinIsolationProbe({
          ...input,
          profilePath: broaderPath,
          profileSha256: createHash("sha256")
            .update(broaderProfile)
            .digest("hex"),
        }),
        /differs from its qualified grants/u,
      );
      const ambient = { ...input, env: { SSH_AUTH_SOCK: sibling } };

      await assert.rejects(
        startOwnedDarwinIsolationProbe(ambient),
        /limited to an offline developer fixture/u,
      );
      assert.equal(state.isolation.get(request.executionId)?.phase, "pending");
      await assert.rejects(access(effect), { code: "ENOENT" });

      if (refusal) {
        await assert.rejects(async () => {
          probe = await startOwnedDarwinIsolationProbe(input);
          await probe.waitForRetirement();
        }, refusal.expected);
        assert.equal(checked, true);
        await assert.rejects(access(effect), { code: "ENOENT" });
        const retained = state.isolation.get(request.executionId);

        assert.equal(retained?.phase, "retired");
        assert.equal(retained.applied_at, null);
        assert.equal(
          state.sessionProcessesForRun(owner.runId)[0]?.phase,
          "released",
        );

        return;
      }
      probe = await startOwnedDarwinIsolationProbe(input);
      const retired = await probe.waitForRetirement();

      assert.equal(checked, true);
      assert.equal(retired.exitCode, 0);
      assert.equal(retired.stdout, skillBytes.toString("utf8"));
      assert.equal(await readFile(effect, "utf8"), "observed\n");
      assert.equal(
        await readFile(join(env.TMPDIR, "scratch-witness"), "utf8"),
        "observed\n",
      );
      assert.equal(await readFile(sibling, "utf8"), "parent only");
      assert.equal(await readFile(gitPointer, "utf8"), "gitdir: fixture\n");
      assert.equal(await readFile(config, "utf8"), "fixture config\n");
      const definition = await readFile(
        join(probe.channelRoot, "fixture.plist"),
        "utf8",
      );

      assert.ok(!definition.includes("OFFLINE_PROVIDER"));
      assert.equal(state.isolation.get(request.executionId)?.phase, "retired");
      assert.equal(
        state.sessionProcessesForRun(owner.runId)[0]?.phase,
        "released",
      );
    } finally {
      try {
        await probe?.dispose();
      } finally {
        state.close();
        if (!(await readdir(root)).some((name) => name.startsWith("owned.")))
          await rm(root, { recursive: true });
      }
    }
  };
}

test(
  "Darwin owned child sees only the prepared HOME after durable scope registration",
  { timeout: 20_000 },
  exerciseOwnedEnvironment(),
);

test(
  "Darwin refuses changed approved skill bytes at the release barrier",
  { timeout: 20_000 },
  exerciseOwnedEnvironment({
    refusal: {
      expected: {
        code: "PRECONDITION",
        details: { reason: "package_skill_view_integrity" },
      },
      async afterAuthorityCheck({ skillPath }) {
        const changed = join(dirname(skillPath), "fixture-replacement");

        await writeFile(changed, "Changed fixture bytes.\n", {
          flag: "wx",
          mode: 0o444,
        });
        await rename(changed, skillPath);
      },
    },
  }),
);

test(
  "Darwin refuses a fence revoked during the final skill view read",
  { timeout: 20_000 },
  exerciseOwnedEnvironment({
    refusal: {
      expected:
        /lost its accepted command, assignment, or physical workspace generation/u,
      afterAuthorityCheck({ skillsRoot, revoke, t }) {
        const inspect = fs.lstat;
        const hook = t.mock.method(
          fs,
          "lstat",
          async (...args: Parameters<typeof fs.lstat>) => {
            if (args[0] === skillsRoot) {
              hook.mock.restore();
              syncBuiltinESMExports();
              revoke();
            }

            return inspect(...args);
          },
        );

        syncBuiltinESMExports();
        t.after(() => {
          hook.mock.restore();
          syncBuiltinESMExports();
        });
      },
    },
  }),
);

for (const deadline of ["intent", "policy"] as const) {
  test(
    `Darwin owned monitor stops before release when the ${deadline} deadline elapses during registration`,
    { timeout: 20_000 },
    exerciseOwnedEnvironment({ deadline }),
  );
}

for (const condition of ["revoked", "expired"] as const) {
  test(`Darwin sends no release when authority is ${condition} at the final check`, async () => {
    const root = await realpath(await mkdtemp("/tmp/ms-recheck."));
    const server = createServer();
    let peer: Socket | undefined;
    let control: Socket | undefined;

    try {
      const endpoint = join(root, "control");

      server.listen(endpoint);
      await once(server, "listening");
      const connected = once(server, "connection");

      peer = createConnection(endpoint);
      const [accepted] = (await connected) as [Socket];

      control = accepted;
      let authorized = true;
      let nativeEffect = false;
      const lease = peer;
      const leaseClosed = once(lease, "close", {
        signal: AbortSignal.timeout(2000),
      });

      lease.on("data", () => {
        nativeEffect = true;
        lease.write("C");
      });
      lease.write("R 101 102 103\n");
      const workspace = await assertCanonicalDirectoryNoFollow(root);
      const timeout = condition === "expired" ? 250 : 2000;
      const deadline = createDarwinOwnedScopeDeadline(
        timeout,
        new AbortController().signal,
      );

      await assert.rejects(
        authorizeDarwinOwnedScope(
          control,
          {
            reservation: reservation(root),
            target: {
              hostKey: "fixture-host",
              storeId: randomUUID(),
              bootId: randomUUID(),
            },
            workspace,
            async registerScope() {},
            async assertCurrent() {
              if (condition === "expired") {
                Atomics.wait(
                  new Int32Array(new SharedArrayBuffer(4)),
                  0,
                  0,
                  timeout + 100,
                );
              } else if (!authorized) {
                throw new Error("owner revoked during executable verification");
              }
            },
          },
          async () => {
            authorized = false;
          },
          deadline,
        ),
        condition === "expired"
          ? /deadline.*expired/u
          : /owner revoked during executable verification/u,
      );
      await leaseClosed;
      assert.equal(nativeEffect, false);
    } finally {
      control?.destroy();
      peer?.destroy();
      server.close();
      await rm(root, { recursive: true });
    }
  });
}
