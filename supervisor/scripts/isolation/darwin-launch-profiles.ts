import type {
  DarwinIsolationProbeInput,
  DarwinOwnedProbe,
} from "./darwin-launch-channels.ts";

import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { verifyExecutableIdentity } from "../../src/darwin-executable-identity.ts";
import { verifyDarwinMcpShim } from "../../src/darwin-owned-mcp.ts";
import {
  assertDarwinOwnedCommandEnvironment,
  assertDarwinOwnedProtectedEnvironment,
  assertDarwinOwnedScopeOwner,
  type DarwinOwnedCommandEnvironment,
  type DarwinOwnedProtectedEnvironment,
} from "../../src/darwin-owned-scope.ts";
import {
  collectHomebrewReadGrants,
  prepareSeatbeltProfile,
} from "../../src/seatbelt-profile.ts";
import { validateProtectedCodexEnvironment } from "../../src/workspace-adapter-environment.ts";
import {
  verifyWorkspaceFileRoot,
  type WorkspaceFileRoot,
} from "../../src/workspace-file-root.ts";

export function assertOwnedDeveloperProbe(
  input: Omit<DarwinIsolationProbeInput, "env"> & DarwinOwnedProbe,
): void {
  if (input.commandEnvironment) {
    if (input.facadeEnvironment || input.protectedEnvironment)
      throw new Error(
        "A Darwin command cannot use session or façade authority",
      );
    assertDarwinOwnedCommandEnvironment(input.owner, input.commandEnvironment);
    if (
      !input.commandEnvironment.setupDirectory &&
      (!input.commandScript ||
        input.args?.length !== 3 ||
        input.args[0] !== "--noprofile" ||
        input.args[1] !== "--norc" ||
        input.args[2] !== input.commandScript)
    )
      throw new Error(
        "Darwin workspace command must execute via a private script file",
      );
  } else {
    assertDarwinOwnedScopeOwner(input.owner);
  }
  if (input.mode.kind !== "developer" || "env" in input)
    throw new Error(
      "The owned Darwin probe is limited to an offline developer fixture",
    );
  if (!input.gatePeerVerifier)
    throw new Error(
      "The owned Darwin scope requires a private gate peer verifier",
    );
  if (input.facadeEnvironment && input.protectedEnvironment)
    throw new Error("A native scope may run only one protected workload");
  if (input.protectedEnvironment) {
    const { mcp, launch } = input.protectedEnvironment;

    assertDarwinOwnedProtectedEnvironment(
      input.owner,
      input.protectedEnvironment,
    );
    if (
      Boolean(launch.scopedMcp) !== Boolean(mcp) ||
      (mcp &&
        (input.scopeServices?.length !== 1 || input.scopeServices[0] !== mcp))
    )
      throw new Error(
        "Darwin protected MCP requires its original scoped service",
      );
  }
}

async function collectWorkspaceGitProtections(
  workingDirectory: string,
  protectedFiles: string[],
  protectedRoots: string[],
): Promise<void> {
  const pending = [workingDirectory];

  while (pending.length > 0) {
    const current = pending.pop()!;
    const entries = await readdir(current, { withFileTypes: true });

    for (const entry of entries) {
      const path = join(current, entry.name);

      if (entry.name === ".git") {
        const metadata = await lstat(path);

        if (metadata.isDirectory()) protectedRoots.push(path);
        else if (metadata.isFile()) protectedFiles.push(path);
        else
          throw new Error(
            "Protected Darwin workspace has unsupported Git metadata",
          );
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) pending.push(path);
    }
  }
}

async function assertPrivateCommandScript(path: string): Promise<void> {
  const uid = process.geteuid?.();
  const metadata = await lstat(path);
  const resolved = await realpath(path);

  if (
    uid === undefined ||
    resolved !== path ||
    !metadata.isFile() ||
    metadata.nlink !== 1 ||
    metadata.uid !== uid ||
    (metadata.mode & 0o077) !== 0
  )
    throw new Error(
      "Darwin workspace command script must be a private regular file",
    );
}

export async function prepareDarwinWorkspaceCommandProfile(
  workspace: WorkspaceFileRoot,
  executable: string,
  environment: DarwinOwnedCommandEnvironment,
  commandScript?: string,
): Promise<Awaited<ReturnType<typeof prepareSeatbeltProfile>>> {
  const { home, temp, cache, output } = environment;
  const roots = [
    environment.setupDirectory ?? workspace,
    home,
    temp,
    cache,
    ...(output ? [output] : []),
  ];

  await Promise.all([
    ...roots.map((root) => verifyWorkspaceFileRoot(root)),
    ...(commandScript ? [assertPrivateCommandScript(commandScript)] : []),
  ]);

  const protectedFiles: string[] = [];
  const protectedRoots: string[] = [];

  await collectWorkspaceGitProtections(
    workspace.realPath,
    protectedFiles,
    protectedRoots,
  );
  if (protectedFiles.length === 0 && protectedRoots.length === 0)
    protectedFiles.push(join(workspace.realPath, ".git"));

  return prepareSeatbeltProfile({
    executables: [executable],
    readFiles: commandScript ? [commandScript] : [],
    readOnlyRoots: [],
    writableRoots: roots.map(({ realPath }) => realPath),
    protectedFiles,
    protectedRoots,
  });
}

export async function verifyProtectedEnvironmentProfile(
  owned: DarwinOwnedProbe,
  executable: string,
  workingDirectory: string,
): Promise<void> {
  if (owned.commandEnvironment) {
    const profile = await prepareDarwinWorkspaceCommandProfile(
      owned.owner.workspace,
      executable,
      owned.commandEnvironment,
      owned.commandScript,
    );

    if (profile.sha256 !== owned.profileSha256)
      throw new Error(
        "Darwin workspace command profile differs from its qualified grants",
      );

    return;
  }
  const environment = owned.protectedEnvironment;

  if (!environment) return;
  assertDarwinOwnedProtectedEnvironment(owned.owner, environment);
  const profile = await prepareDarwinProtectedSessionProfile(
    executable,
    workingDirectory,
    environment,
  );

  if (profile.sha256 !== owned.profileSha256)
    throw new Error(
      "Darwin prepared environment profile differs from its qualified grants",
    );
}

/** Compile the same exact protected ACP profile used at the native gate. */
export async function prepareDarwinProtectedSessionProfile(
  executable: string,
  workingDirectory: string,
  environment: DarwinOwnedProtectedEnvironment,
) {
  const { launch, intent, mcp } = environment;

  if (Boolean(launch.scopedMcp) !== Boolean(mcp))
    throw new Error("Darwin protected MCP profile lacks its scoped service");
  const env = launch.childEnv;

  await validateProtectedCodexEnvironment(launch.home, env, launch.companions);
  const readOnlyRoots =
    intent.policy.workspace === "repo_read" ? [workingDirectory] : [];
  const writableRoots = [env.HOME, dirname(env.TMPDIR)];
  const readFiles = launch.companions
    ? [launch.companions.profile.path, launch.companions.instructions.path]
    : [];

  if (
    executable.startsWith("/opt/homebrew/") ||
    mcp?.profile.node.path.startsWith("/opt/homebrew/")
  ) {
    const homebrew = await collectHomebrewReadGrants();

    for (const root of homebrew.readOnlyRoots) {
      if (!readOnlyRoots.includes(root)) readOnlyRoots.push(root);
    }
    for (const file of homebrew.readFiles) {
      if (!readFiles.includes(file)) readFiles.push(file);
    }
  }
  if (mcp) {
    await Promise.all([
      verifyExecutableIdentity(mcp.profile.node.path, mcp.profile.node),
      verifyDarwinMcpShim(mcp.profile.shim),
    ]);
    readFiles.push(mcp.profile.shim.path);
  }
  const protectedFiles: string[] = [];
  const protectedRoots: string[] = [];

  if (intent.policy.workspace === "worktree")
    writableRoots.push(workingDirectory);
  if (launch.request.addressedPackageSkills?.length)
    readOnlyRoots.push(join(env.CODEX_HOME, "skills"));
  for (const name of ["config.toml", "auth.json"]) {
    const file = join(env.CODEX_HOME, name);
    const metadata = await lstat(file).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });

    if (!metadata) continue;
    if (!metadata.isFile() || metadata.nlink !== 1)
      throw new Error(
        "Protected Darwin configuration must be a private regular file",
      );
    (name === "config.toml" ? readFiles : protectedFiles).push(file);
  }
  if (intent.policy.workspace !== "none")
    await collectWorkspaceGitProtections(
      workingDirectory,
      protectedFiles,
      protectedRoots,
    );

  const profile = await prepareSeatbeltProfile({
    executables: [executable, ...(mcp ? [mcp.profile.node.path] : [])],
    readFiles,
    readOnlyRoots,
    writableRoots,
    protectedFiles,
    protectedRoots,
  });

  if (!mcp) return profile;
  const source = [
    profile.source,
    // The confined Node runtime and stdio MCP shim need read-only sysctl,
    // standard device nodes, localtime metadata, and same-sandbox process/signal
    // access across arm64 and x64 Darwin hosts.
    "(allow sysctl-read)",
    '(allow file-read-metadata (literal "/dev" "/dev/null" "/dev/urandom" "/dev/random" "/private" "/private/var" "/private/tmp" "/var" "/tmp" "/etc" "/private/etc" "/private/etc/localtime"))',
    '(allow file-read-data (literal "/dev/urandom" "/dev/random"))',
    '(allow file-read-data file-write-data (literal "/dev/null"))',
    "(allow process-info* (target same-sandbox))",
    "(allow signal (target same-sandbox))",
    mcp.seatbeltRule,
  ].join("\n");

  return {
    ...profile,
    source,
    sha256: createHash("sha256").update(source).digest("hex"),
  };
}

export function singleLineSeatbeltProfile(profile: string): string {
  let out = "";
  let inString = false;
  let escaped = false;

  for (let index = 0; index < profile.length; index++) {
    const ch = profile[index]!;

    if (inString) {
      if (ch === "\n" || ch === "\r" || ch === "\0")
        throw new Error(
          "Darwin fixture profile string contains a control character",
        );
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === ";") {
      while (index < profile.length && profile[index] !== "\n") index++;
      out += " ";
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    out += ch === "\n" || ch === "\r" || ch === "\t" ? " " : ch;
  }

  return out;
}
