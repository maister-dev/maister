import type { ExecutorAgent } from "./types";
import type { ProtectedCapabilityCompanions } from "./protected-capability-companions";
import type { WorkspaceFileRoot } from "./workspace-file-root";

import { lstat, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";

import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { SupervisorError } from "./types";
import {
  assertCanonicalDirectoryNoFollow,
  verifyWorkspaceFileRoot,
} from "./workspace-file-root";

/** Windows environment names are case-insensitive, including when enumerated as Path. */
export function nativeEnvironment(
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return source;

  return Object.fromEntries(
    Object.entries(source).map(([name, value]) => [name.toUpperCase(), value]),
  );
}

const hostPlumbing = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMROOT",
  "SystemRoot",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TZ",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "NODE_ENV",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SSH_AUTH_SOCK",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "MAISTER_TEST_WORKTREE_INVOCATION_ID",
]);
const adapterVariables: Readonly<
  Partial<Record<ExecutorAgent, readonly string[]>>
> = {
  claude: [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CONFIG_DIR",
  ],
  codex: ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_HOME"],
  gemini: [
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GEMINI_CLI_HOME",
  ],
  opencode: ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"],
};

/** Only host plumbing and the selected adapter's conventional ambient settings. */
export function workspaceAdapterEnvironment(
  adapter: ExecutorAgent,
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const allowed = new Set([
    ...hostPlumbing,
    ...(adapterVariables[adapter] ?? []),
  ]);

  return Object.fromEntries(
    Object.entries(nativeEnvironment(source)).filter(
      ([name, value]) =>
        value !== undefined &&
        !value.startsWith("()") &&
        (allowed.has(name) || /^LC_[A-Z_]+$/.test(name)),
    ),
  );
}

/** Transmitted on a private channel only after the guest and assignment are verified. */
export function conversationAdapterEnvironment(
  home: string,
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const key = source.ANTHROPIC_API_KEY;

  if (!key || !/^[\x21-\x7E]{1,4096}$/u.test(key))
    throw new SupervisorError(
      "PRECONDITION",
      "Conversation provider credentials are unavailable",
      {
        details: { reason: "isolation_unavailable" },
      },
    );

  return {
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    PATH: "/usr/bin",
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    ANTHROPIC_API_KEY: key,
  };
}

/** The supervisor supplies this context from the accepted home owner's command. */
export type ProtectedCodexEnvironmentOwner = Readonly<{
  originCommandId: string;
  parent: WorkspaceFileRoot;
}>;

export type PreparedProtectedCodexEnvironment = Readonly<{
  owner: ProtectedCodexEnvironmentOwner;
  directories: readonly WorkspaceFileRoot[];
  approvedVariables: Readonly<Record<string, string>>;
  environment: Readonly<Record<string, string>>;
}>;

const protectedCodexDirectories = [
  "home",
  "home/codex",
  "home/codex/state",
  "home/.config",
  "home/.cache",
  "tmp",
  "tmp/runtime",
] as const;

const protectedStartupVariables = new Set([
  ...hostPlumbing,
  "BASH_ENV",
  "BASHOPTS",
  "CDPATH",
  "ENV",
  "EXECUTION_HOST_KEY",
  "IFS",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "SHELLOPTS",
  "SQLITE_TMPDIR",
  "ZDOTDIR",
]);

function protectedEnvironmentError(
  message: string,
  options: { field?: string; cause?: unknown } = {},
): SupervisorError {
  return new SupervisorError("PRECONDITION", message, {
    cause: options.cause,
    details: {
      reason: "isolation_unavailable",
      ...(options.field === undefined ? {} : { field: options.field }),
    },
  });
}

function validateApprovedVariables(
  variables: Readonly<Record<string, string>>,
): void {
  for (const [name, value] of Object.entries(variables)) {
    const key = name.toUpperCase();

    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name))
      throw protectedEnvironmentError(
        "Protected environment variable name is invalid",
      );
    if (
      protectedStartupVariables.has(key) ||
      /^(?:LC_|XDG_|SSH_|LD_|DYLD_|GIT_|MAISTER_|CODEX_|EXECUTION_HOST_|CONNECTOR_|SUPERVISOR_)/u.test(
        key,
      ) ||
      /(?:^|_)PROXY$/u.test(key) ||
      typeof value !== "string" ||
      value.includes("\0") ||
      value.startsWith("()")
    ) {
      throw protectedEnvironmentError(
        "Protected environment variable is reserved or invalid",
        { field: name },
      );
    }
  }
}

async function privateDirectoryEvidence(
  path: string,
  parent?: string,
): Promise<WorkspaceFileRoot> {
  const evidence = await assertCanonicalDirectoryNoFollow(path, parent);
  const stat = await lstat(path, { bigint: true });
  const uid = process.geteuid?.();

  if (
    uid === undefined ||
    stat.uid !== BigInt(uid) ||
    (stat.mode & 0o777n) !== 0o700n ||
    String(stat.dev) !== evidence.dev ||
    String(stat.ino) !== evidence.ino
  )
    throw protectedEnvironmentError(
      "Protected environment directory must be private to the workload owner",
    );

  return evidence;
}

function protectedEnvironmentInputs(
  owner: ProtectedCodexEnvironmentOwner,
  approvedVariables: Readonly<Record<string, string>>,
) {
  const approved = Object.freeze({ ...approvedVariables });
  const acceptedOwner = Object.freeze({
    originCommandId: owner.originCommandId,
    parent: Object.freeze({ ...owner.parent }),
  });

  validateApprovedVariables(approved);
  if (
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(
      acceptedOwner.originCommandId,
    )
  )
    throw protectedEnvironmentError(
      "Protected environment requires its accepted origin command",
    );

  return { acceptedOwner, approved };
}

/** A fresh command prepares new state. Keep the returned environment in memory. */
export async function prepareProtectedCodexEnvironment(
  owner: ProtectedCodexEnvironmentOwner,
  approvedVariables: Readonly<Record<string, string>>,
): Promise<PreparedProtectedCodexEnvironment> {
  const { acceptedOwner, approved } = protectedEnvironmentInputs(
    owner,
    approvedVariables,
  );

  await verifyWorkspaceFileRoot(acceptedOwner.parent);
  const parent = acceptedOwner.parent.realPath;

  await privateDirectoryEvidence(parent);
  const root = join(parent, acceptedOwner.originCommandId);
  const exists = await lstat(root).then(
    () => true,
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    },
  );

  if (exists)
    throw protectedEnvironmentError(
      "Protected environment already exists; reuse requires its retained evidence",
    );

  const stage = await mkdtemp(join(parent, ".environment-"));

  try {
    for (const directory of protectedCodexDirectories)
      await mkdir(join(stage, directory), { mode: 0o700 });
    await verifyWorkspaceFileRoot(acceptedOwner.parent);
    await rename(stage, root).catch((error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code;

      if (code === "EEXIST" || code === "ENOTEMPTY")
        throw protectedEnvironmentError(
          "Protected environment already exists; reuse requires its retained evidence",
          { cause: error },
        );
      throw error;
    });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }

  return readProtectedCodexEnvironment(acceptedOwner, approved);
}

async function readProtectedCodexEnvironment(
  owner: ProtectedCodexEnvironmentOwner,
  approved: Readonly<Record<string, string>>,
): Promise<PreparedProtectedCodexEnvironment> {
  const parent = owner.parent.realPath;
  const root = join(parent, owner.originCommandId);
  const paths = [
    root,
    ...protectedCodexDirectories.map((directory) => join(root, directory)),
  ];
  const directories = Object.freeze(
    await Promise.all(
      paths.map(async (path) =>
        Object.freeze(await privateDirectoryEvidence(path, parent)),
      ),
    ),
  );
  const home = join(root, "home");
  const codex = join(home, "codex");
  // SQLite needs a writable descendant while the sandbox protects the granted root.
  const scratch = join(root, "tmp", "runtime");
  const environment = Object.freeze({
    ...approved,
    PATH: "/usr/bin:/bin",
    LANG: "C",
    HOME: home,
    CODEX_HOME: codex,
    CODEX_SQLITE_HOME: join(codex, "state"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    TMPDIR: scratch,
    SQLITE_TMPDIR: scratch,
  });

  return Object.freeze({
    owner,
    directories,
    approvedVariables: approved,
    environment,
  });
}

/** Persist only the digest of the trusted filesystem identities and environment. */
export function protectedCodexHomeEvidence(
  prepared: PreparedProtectedCodexEnvironment,
): string {
  return workspaceEvidenceDigest({
    version: 1,
    owner: prepared.owner,
    directories: prepared.directories,
    environment: prepared.environment,
  });
}

/** Reopen existing private state using the original native directory witnesses. */
export async function reopenProtectedCodexEnvironment(
  owner: ProtectedCodexEnvironmentOwner,
  approvedVariables: Readonly<Record<string, string>>,
  expectedDigest: string,
): Promise<PreparedProtectedCodexEnvironment> {
  const { acceptedOwner, approved } = protectedEnvironmentInputs(
    owner,
    approvedVariables,
  );

  await verifyWorkspaceFileRoot(acceptedOwner.parent);
  await privateDirectoryEvidence(acceptedOwner.parent.realPath);
  const prepared = await readProtectedCodexEnvironment(acceptedOwner, approved);

  if (protectedCodexHomeEvidence(prepared) !== expectedDigest)
    throw protectedEnvironmentError(
      "Continuing Codex HOME no longer matches its retained evidence",
    );

  return prepared;
}

export function protectedCodexChildEnvironment(
  prepared: PreparedProtectedCodexEnvironment,
  companions: ProtectedCapabilityCompanions | undefined,
): Readonly<Record<string, string>> {
  if (!companions) return prepared.environment;

  return Object.freeze({
    ...prepared.environment,
    MAISTER_CAPABILITY_PROFILE_PATH: companions.profile.path,
    MAISTER_CAPABILITY_INSTRUCTIONS_PATH: companions.instructions.path,
  });
}

export function assertProtectedCodexEnvironmentVariables(
  prepared: PreparedProtectedCodexEnvironment,
  assembled: NodeJS.ProcessEnv,
  companions?: ProtectedCapabilityCompanions,
): void {
  const expected = protectedCodexChildEnvironment(prepared, companions);

  for (const name in assembled) {
    if (!Object.hasOwn(assembled, name))
      throw protectedEnvironmentError(
        "Protected environment contains an inherited variable",
        { field: name },
      );
  }
  for (const name of new Set([
    ...Object.keys(expected),
    ...Object.keys(assembled),
  ])) {
    if (
      !Object.hasOwn(expected, name) ||
      !Object.hasOwn(assembled, name) ||
      assembled[name] !== expected[name]
    )
      throw protectedEnvironmentError(
        "Protected environment was changed after preparation",
        { field: name },
      );
  }
}

async function assertPrivateEnvironmentTree(
  rootPath: string,
  codexHomePath: string,
): Promise<void> {
  const uid = process.geteuid?.();

  if (uid === undefined)
    throw protectedEnvironmentError(
      "Protected environment requires a POSIX owner",
    );
  const expectedUid = BigInt(uid);
  const skillsRoot = join(codexHomePath, "skills");
  const configFiles = new Set([
    join(codexHomePath, "config.toml"),
    join(codexHomePath, "auth.json"),
  ]);

  async function visit(entry: string): Promise<void> {
    let stat: Awaited<ReturnType<typeof lstat>>;

    try {
      stat = await lstat(entry, { bigint: true });
    } catch (cause) {
      throw protectedEnvironmentError(
        "Protected environment entry could not be inspected",
        {
          cause,
          ...(configFiles.has(entry) ? { field: basename(entry) } : {}),
        },
      );
    }

    if (stat.uid !== expectedUid)
      throw protectedEnvironmentError(
        "Protected environment entry must belong to the workload owner",
      );
    if (configFiles.has(entry)) {
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n)
        throw protectedEnvironmentError(
          "Protected Codex settings must be private regular files",
          { field: basename(entry) },
        );

      return;
    }
    if (stat.isSymbolicLink())
      throw protectedEnvironmentError(
        "Protected environment cannot contain symbolic links",
      );
    if (entry === skillsRoot) {
      if (stat.isDirectory()) return;
      throw protectedEnvironmentError(
        "Protected Codex skills view must be a private directory",
      );
    }
    if (stat.isDirectory()) {
      let names: string[];

      try {
        names = await readdir(entry);
      } catch (cause) {
        throw protectedEnvironmentError(
          "Protected environment directory could not be read",
          { cause },
        );
      }
      for (const name of names) await visit(join(entry, name));

      return;
    }
    if (!stat.isFile() || stat.nlink !== 1n)
      throw protectedEnvironmentError(
        "Protected environment must contain only private regular files",
      );
  }

  await visit(rootPath);
}

/** Run after all runner, adapter and package-skill environment layers. */
export async function validateProtectedCodexEnvironment(
  prepared: PreparedProtectedCodexEnvironment,
  assembled: NodeJS.ProcessEnv,
  companions?: ProtectedCapabilityCompanions,
): Promise<void> {
  assertProtectedCodexEnvironmentVariables(prepared, assembled, companions);

  await verifyWorkspaceFileRoot(prepared.owner.parent);
  await privateDirectoryEvidence(prepared.owner.parent.realPath);
  await Promise.all(
    prepared.directories.map(async (directory) => {
      await verifyWorkspaceFileRoot(directory);
      await privateDirectoryEvidence(
        directory.path,
        prepared.owner.parent.realPath,
      );
    }),
  );
  await assertPrivateEnvironmentTree(
    prepared.directories[0].realPath,
    prepared.environment.CODEX_HOME,
  );
}
