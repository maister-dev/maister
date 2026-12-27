import type { IsolationIntent } from "../../../runtime/execution-isolation";
import type { DarwinOwnedScopeOwner } from "../../src/darwin-owned-scope";
import type { DarwinOwnedSessionTransport } from "../../src/session-process-transport";
import type { ProtectedCodexSessionLaunch } from "../../src/spawn";

import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  captureDarwinExecutableIdentity,
  startOwnedDarwinSessionProbe,
  type DarwinExecutableIdentity,
} from "../../scripts/isolation/darwin-launch";
import { prepareSeatbeltProfile } from "../../src/seatbelt-profile";
import { compileDarwinBinary } from "../isolation/darwin-test-binaries";

const execute = promisify(execFile);

export const offlineEdit = "Darwin offline ACP edit\n";
export const offlineEditPath = "offline-edit.txt";

export async function createDarwinOfflineWorktree(
  root: string,
  checkout = join(root, "checkout"),
): Promise<
  Readonly<{
    repo: string;
    checkout: string;
    diff: () => Promise<string>;
  }>
> {
  const repo = join(root, "repo");

  async function git(...args: string[]): Promise<string> {
    return (
      await execute("/usr/bin/git", args, {
        cwd: repo,
        env: {
          HOME: root,
          PATH: "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      })
    ).stdout;
  }

  await mkdir(repo, { mode: 0o700 });
  await git("init", "-q");
  await writeFile(join(repo, offlineEditPath), "original\n");
  await git("add", offlineEditPath);
  await git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );
  await git("worktree", "add", "--detach", checkout);
  await chmod(checkout, 0o700);

  return {
    repo,
    checkout,
    diff: () => git("-C", checkout, "diff", "--", offlineEditPath),
  };
}

type OfflineFixtureLaunch = Readonly<{
  gate?: DarwinExecutableIdentity;
  owner: DarwinOwnedScopeOwner;
  intent: IsolationIntent;
  launch: ProtectedCodexSessionLaunch;
  signal: AbortSignal;
  loopbackPort?: number;
  workloadSocket?: string;
  sessionTimeoutMs?: number;
}>;

type CompanionProbe = Readonly<{
  profile: string;
  instructions: string;
  siblingPath: string;
}>;

type DarwinOfflineAcpFixture = Readonly<{
  gatePath: string;
  gateIdentity: DarwinExecutableIdentity;
  verifierIdentity: DarwinExecutableIdentity;
  executable: string;
  executableIdentity: DarwinExecutableIdentity;
  outsideFile: string;
  start: (input: OfflineFixtureLaunch) => Promise<DarwinOwnedSessionTransport>;
}>;

/** Compile, identify and start the exact native offline ACP fixture under Seatbelt. */
export async function createDarwinOfflineAcpFixture(
  root: string,
  companionProbe?: CompanionProbe,
): Promise<DarwinOfflineAcpFixture> {
  const gatePath = join(root, "gate");
  const verifierPath = join(root, "verifier");
  const executable = join(root, "offline-acp");
  const outsideFile = join(root, "neighbor");

  async function compile(
    source: string,
    destination: string,
    extraFlags: readonly string[] = [],
  ): Promise<void> {
    await compileDarwinBinary({
      source: new URL(source, import.meta.url),
      output: destination,
      flags: ["-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", ...extraFlags],
    });
  }

  await Promise.all([
    compile("../../native/maister-seatbelt-exec.c", gatePath),
    compile("../../native/maister-darwin-egress-peer.c", verifierPath, [
      "-lbsm",
      "-Wno-unused-function",
    ]),
    compile("./darwin-offline-acp.c", executable),
    writeFile(outsideFile, "parent only\n", { flag: "wx", mode: 0o600 }),
  ]);
  const [gateIdentity, verifierIdentity, executableIdentity] =
    await Promise.all([
      captureDarwinExecutableIdentity(gatePath),
      captureDarwinExecutableIdentity(verifierPath),
      captureDarwinExecutableIdentity(executable),
    ]);

  return {
    gatePath,
    gateIdentity,
    verifierIdentity,
    executable,
    executableIdentity,
    outsideFile,
    async start({
      gate = gateIdentity,
      owner,
      intent,
      launch,
      signal,
      loopbackPort,
      workloadSocket,
      sessionTimeoutMs = 15_000,
    }) {
      const workingDirectory = owner.workspace.realPath;
      const git = join(workingDirectory, ".git");
      const metadata = await lstat(git).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        },
      );
      const { HOME, TMPDIR } = launch.childEnv;
      const { companions } = launch;
      const profile = await prepareSeatbeltProfile({
        executables: [executable],
        readFiles: companions
          ? [companions.profile.path, companions.instructions.path]
          : [],
        readOnlyRoots: intent.policy.workspace === "repo_read" ? [workingDirectory] : [],
        writableRoots: [HOME, dirname(TMPDIR),
          ...(intent.policy.workspace === "worktree" ? [workingDirectory] : [])],

        protectedFiles: metadata?.isFile() ? [git] : [],
        protectedRoots: metadata?.isDirectory() ? [git] : [],
      });
      const profilePath = join(root, `${owner.reservation.executionId}.sb`);

      await writeFile(profilePath, profile.source, { flag: "wx", mode: 0o600 });

      return startOwnedDarwinSessionProbe({
        gatePath: gate.path,
        gateIdentity: gate,
        gatePeerVerifier: verifierIdentity,
        executable,
        executableIdentity,
        fixtureRoot: root,
        workingDirectory,
        profilePath,
        profileSha256: profile.sha256,
        args: [
          outsideFile,
          String(loopbackPort ?? 1),
          ...(companionProbe
            ? [
                Buffer.from(companionProbe.profile, "utf8").toString("hex"),
                Buffer.from(companionProbe.instructions, "utf8").toString("hex"),
                companionProbe.siblingPath,
              ]
            : []),
          ...(workloadSocket ? [workloadSocket] : []),
        ],
        mode: { kind: "developer" },
        timeoutMs: sessionTimeoutMs,
        owner,
        signal,
        protectedEnvironment: { intent, launch },
      });
    },
  };
}
