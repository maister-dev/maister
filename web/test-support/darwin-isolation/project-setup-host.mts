import type { bootNativeProjectSetup as NativeEntry } from "./project-setup-contract.d.mts";
import type { IsolationCapability } from "../../../runtime/execution-isolation";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  captureDarwinExecutableIdentity,
  startDarwinIsolationProbe,
} from "../../../supervisor/scripts/isolation/darwin-launch";
import { bootHost, fixtureSupervisorRelease } from "../../../supervisor/src/__tests__/_fixtures/boot-host";
import { openHostState } from "../../../supervisor/src/host-state";
import { stageProjectInput } from "../../../supervisor/src/managed-project-input";
import { prepareSeatbeltProfile } from "../../../supervisor/src/seatbelt-profile";
import { compileDarwinBinary } from "../../../supervisor/test/isolation/darwin-test-binaries";

const execute = promisify(execFile);
const setupEntry = 'printf "setup-waiting\\n"; while [[ "$(< "$1")" != allowed ]]; do :; done; exec /bin/bash ./setup.sh';

export const bootNativeProjectSetup: typeof NativeEntry = async (root) => {
  assert.equal(process.platform, "darwin");
  assert.ok(process.arch === "arm64" || process.arch === "x64");
  const state = openHostState({ stateDir: join(root, "db") });
  const capability: IsolationCapability = {
    version: 1,
    hostKey: state.hostKey,
    storeId: state.storeId,
    bootId: state.bootId,
    build: "fixture-setup-native",
    os: "darwin",
    osVersion: release(),
    arch: process.arch,
    driver: "darwin_seatbelt",
    driverVersion: "fixture",
    profiles: [{ workloadClass: "project_setup", workspace: "none", network: "none", hardLimits: [] }],
  };
  const gate = join(root, "setup-gate");
  const verifier = join(root, "setup-verifier");
  const forbidden = join(root, "outside-setup");
  const nativeSource = (name: string) =>
    fileURLToPath(new URL(`../../../supervisor/native/${name}`, import.meta.url));

  try {
    const [installedRelease, shell] = await Promise.all([
      fixtureSupervisorRelease(root, capability.build),
      captureDarwinExecutableIdentity("/bin/bash"),
      writeFile(forbidden, "private fixture\n", { mode: 0o600 }),
      compileDarwinBinary({
        source: nativeSource("maister-seatbelt-exec.c"),
        output: gate,
      }),
      compileDarwinBinary({
        source: nativeSource("maister-darwin-egress-peer.c"),
        output: verifier,
        flags: ["-Wall", "-Wextra", "-Werror", "-Wno-unused-function", "-lbsm"],
      }),
    ]);
    let starts = 0;
    let installed: string | undefined;
    const supervisor = await bootHost({
      hostState: state,
      runtimeRoot: root,
      installedRelease,
      enrolledWorkload: true,
      verifiedIsolation: () => capability,
      protectedSetup: {
        readCurrentCapability: () => capability,
        async run({ directory, timeoutMs, signal, register, assertReleaseAuthority }) {
          starts++;
          const id = randomUUID();
          const barrier = join(root, `${id}.barrier`);
          const profilePath = join(root, `${id}.sb`);
          await writeFile(barrier, "", { mode: 0o600 });
          const profile = await prepareSeatbeltProfile({
            executables: [shell.path],
            readFiles: [barrier],
            readOnlyRoots: [],
            writableRoots: [directory.realPath],
          });
          await writeFile(profilePath, profile.source, { mode: 0o600 });
          signal.throwIfAborted();

          const probe = await startDarwinIsolationProbe({
            gatePath: gate, fixtureRoot: root, workingDirectory: directory.realPath,
            profilePath, executable: shell.path, executableIdentity: shell,
            args: ["--noprofile", "--norc", "-c", setupEntry, "setup-gate", barrier], mode: { kind: "developer" }, timeoutMs,
          });
          const stop = () => probe.stop();
          signal.addEventListener("abort", stop, { once: true });
          if (signal.aborted) stop();
          try {
            await probe.waitForOutput(/setup-waiting/u);
            const installedPath = join(directory.realPath, "installed.txt");
            await assert.rejects(readFile(installedPath), { code: "ENOENT" });
            const pid = probe.gatePid;
            assert.ok(pid);
            const { stdout } = await execute(verifier, ["monitor", String(pid)], { env: {} });
            const scopeKey = stdout.trim().split(" ")[1];
            register({ driver: "darwin_seatbelt", scopeKey, monitorPid: pid });
            assertReleaseAuthority();
            await writeFile(barrier, "allowed");
            const retired = await probe.waitForRetirement();
            assert.equal(retired.retired, true);
            assert.ok(retired.exitCode !== null);
            if (retired.exitCode === 0) installed = await readFile(installedPath, "utf8");
            return { scopeKey, exitCode: retired.exitCode, retirementDigest: workspaceEvidenceDigest(retired) };
          } finally {
            signal.removeEventListener("abort", stop);
            await probe.dispose();
          }
        },
      },
    });

    return {
      url: supervisor.url, capability, forbidden,
      stage: (object, bytes) => stageProjectInput(state.stateDirReal!, object, bytes),
      installations: () => starts,
      async marker() {
        assert.ok(installed);
        return installed;
      },
      async stop() {
        try {
          await supervisor.stop();
        } finally {
          state.close();
        }
      },
    };
  } catch (error) {
    state.close();
    throw error;
  }
};
