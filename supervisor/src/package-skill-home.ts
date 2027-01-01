import type { Stats } from "node:fs";
import type { WorkspaceResolution } from "./workspace-registry";
import type { WorkspaceFileRoot } from "./workspace-file-root";
import type {
  AddressedPackageSkill,
  PackageSkillTreeWitness,
} from "../../runtime/package-skill-tree";

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import pino from "pino";

import { isMaisterError } from "../../runtime/maister-error";
import {
  ADDRESSED_PACKAGE_SKILL_SLUG,
  packageSkillTreeDigest,
} from "../../runtime/package-skill-tree";
import { isSafeWorkspaceRelativeFilePath } from "../../runtime/repository-path";

import {
  SupervisorError,
  type ExecutorAgent,
  type StartSessionRequest,
} from "./types";
import {
  assertCanonicalDirectoryNoFollow,
  verifyWorkspaceFileRoot,
} from "./workspace-file-root";

const log = pino({
  name: "package-skill-home",
  level: process.env.LOG_LEVEL ?? "info",
});

const FORBIDDEN_SKILL_PATH_SEGMENTS = new Set([
  "hooks",
  "hooks.json",
  "agents",
]);

function hasForbiddenSkillPathSegment(relativePath: string): boolean {
  return relativePath
    .split("/")
    .some((segment) =>
      FORBIDDEN_SKILL_PATH_SEGMENTS.has(segment.toLowerCase()),
    );
}

async function assertSafeSkillDirectoryEntries(
  directory: string,
): Promise<void> {
  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });

    for (const entry of entries) {
      if (FORBIDDEN_SKILL_PATH_SEGMENTS.has(entry.name.toLowerCase())) {
        log.error(
          {
            reason: "package_skill_view_integrity",
            entry: entry.name,
          },
          "package-skill-home-digest-refusal",
        );
        throw skillViewIntegrityFailure();
      }
      const full = path.join(current, entry.name);

      if (entry.isSymbolicLink()) {
        log.error(
          {
            reason: "package_skill_view_integrity",
            entry: entry.name,
          },
          "package-skill-home-digest-refusal",
        );
        throw skillViewIntegrityFailure();
      }
      if (entry.isDirectory()) {
        await walk(full);
      }
    }
  }

  await walk(directory);
}

type PackageSkillHomeAdapter = Readonly<{
  key: string;
  suffix: string;
  global: string;
  credentials: readonly string[];
  runtimeEntries: readonly string[];
}>;

const adapters: Partial<Record<ExecutorAgent, PackageSkillHomeAdapter>> = {
  claude: {
    key: "CLAUDE_CONFIG_DIR",
    suffix: "",
    global: ".claude",
    credentials: [".credentials.json"],
    runtimeEntries: [
      "projects",
      "todos",
      "debug",
      "session-env",
      "statsig",
      "shell-snapshots",
      "file-history",
      "paste-cache",
      "ide",
      "cache",
      "backups",
      "telemetry",
      "tasks",
      "plans",
      "history.jsonl",
      "stats-cache.json",
    ],
  },
  codex: {
    key: "CODEX_HOME",
    suffix: "",
    global: ".codex",
    credentials: ["auth.json", "config.toml"],
    runtimeEntries: [
      "sessions",
      "archived_sessions",
      "log",
      "state",
      "tmp",
      "cache",
      "shell_snapshots",
      "history.jsonl",
      "version.json",
      "models_cache.json",
    ],
  },
  gemini: {
    key: "GEMINI_CLI_HOME",
    suffix: ".gemini",
    global: ".gemini",
    credentials: ["oauth_creds.json", "google_accounts.json", "settings.json"],
    runtimeEntries: [
      "tmp",
      "history",
      "cache",
      "installation_id",
      "state.json",
      "sessions",
    ],
  },
  opencode: {
    key: "OPENCODE_CONFIG_DIR",
    suffix: "",
    global: ".config/opencode",
    credentials: [],
    runtimeEntries: ["storage", "cache", "state", "log", "sessions"],
  },
  mimo: {
    key: "XDG_CONFIG_HOME",
    suffix: "",
    global: ".config",
    credentials: [],
    runtimeEntries: ["cache", "state", "log", "sessions"],
  },
};

/** Physical tree witness. A projection also retains its original sealed claim. */
export type AddressedPackageSkillSource = PackageSkillTreeWitness &
  Readonly<{
    source?: AddressedPackageSkill;
    instructionPath: string;
    readFiles(): AsyncIterable<Readonly<{ path: string; bytes: Buffer }>>;
  }>;

export function packagedSkillInstructions(
  directory: string,
  selected: ReadonlyMap<string, string>,
): string | undefined {
  if (selected.size === 0) return undefined;

  return [
    "## Packaged skills",
    `Read packaged instructions from the verified input root ${JSON.stringify(directory)}. Resolve companion files relative to each SKILL.md.`,
    ...Array.from(selected, ([slug, path]) => `- ${slug}: \`${path}\``),
  ].join("\n");
}

export function packageSessionInstructions(
  workspace: WorkspaceResolution,
  adapterId: ExecutorAgent,
  env: Readonly<NodeJS.ProcessEnv>,
): string | undefined {
  const skills = workspace.addressedPackageSkills;

  if (!skills?.some((skill) => skill.source))
    return workspace.packageInstructions;

  const adapter = adapters[adapterId];
  const home = adapter && env[adapter.key];

  if (!adapter || !home) throw skillViewIntegrityFailure();

  return packagedSkillInstructions(
    path.join(home, adapter.suffix),
    new Map(
      skills
        .filter(
          ({ source, slug }) => (source?.slug ?? slug) !== "memory-authoring",
        )
        .map(({ slug }) => [slug, `skills/${slug}/SKILL.md`]),
    ),
  );
}

export function skillViewIntegrityFailure(cause?: unknown): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "The accepted package skill view is missing or changed",
    { cause, details: { reason: "package_skill_view_integrity" } },
  );
}

/** Match the rendered view to the accepted claims without conflating source and output hashes. */
function assertSkillSelection(
  claimed: readonly AddressedPackageSkill[],
  skills: readonly AddressedPackageSkillSource[],
): void {
  const expected = new Map(
    claimed.map((claim) => [claim.projection?.alias ?? claim.slug, claim]),
  );

  if (expected.size !== claimed.length || skills.length !== claimed.length)
    throw skillViewIntegrityFailure();

  for (const skill of skills) {
    const source: AddressedPackageSkill = skill.source ?? skill;
    const claim = expected.get(skill.slug);

    if (
      !ADDRESSED_PACKAGE_SKILL_SLUG.test(skill.slug) ||
      !claim ||
      Boolean(skill.source) !== Boolean(claim.projection) ||
      claim.slug !== source.slug ||
      claim.treeDigest !== source.treeDigest ||
      claim.projection?.alias !== source.projection?.alias ||
      claim.projection?.packageName !== source.projection?.packageName ||
      claim.projection?.version !== source.projection?.version
    )
      throw skillViewIntegrityFailure();
    expected.delete(skill.slug);
  }
}

async function assertSkillTreeDigest(
  directory: string,
  expectedDigest: string,
): Promise<void> {
  const actualDigest = await packageSkillTreeDigest(directory);

  if (actualDigest !== expectedDigest) {
    log.error(
      {
        reason: "package_skill_view_integrity",
        expectedDigest,
        actualDigest,
      },
      "package-skill-home-digest-refusal",
    );
    throw skillViewIntegrityFailure();
  }
}

const SETTINGS_OPEN_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

async function verifiedSettings(file: string, digest: string): Promise<Buffer> {
  const metadata = await lstat(file);

  if (metadata.isSymbolicLink() || !metadata.isFile())
    throw skillViewIntegrityFailure();
  const handle = await open(file, SETTINGS_OPEN_FLAGS);
  let bytes: Buffer;

  try {
    const opened = await handle.stat();

    if (
      !opened.isFile() ||
      opened.ino !== metadata.ino ||
      opened.dev !== metadata.dev ||
      opened.size !== metadata.size
    )
      throw skillViewIntegrityFailure();
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }

  if (createHash("sha256").update(bytes).digest("hex") !== digest)
    throw skillViewIntegrityFailure();

  return bytes;
}

async function verifyAddressedSkillDirectory(
  directory: string,
  skills: readonly PackageSkillTreeWitness[],
): Promise<void> {
  const expected = new Set(skills.map(({ slug }) => slug));
  const entries = await readdir(directory);

  if (
    entries.length !== expected.size ||
    entries.some((entry) => !expected.has(entry))
  )
    throw skillViewIntegrityFailure();
  for (const { slug, treeDigest } of skills)
    await assertSkillTreeDigest(path.join(directory, slug), treeDigest);
}

async function copyAddressedSkills(
  directory: string,
  skills: readonly AddressedPackageSkillSource[],
): Promise<void> {
  await mkdir(directory, { mode: 0o700 });

  for (const { slug, readFiles } of skills)
    for await (const file of readFiles()) {
      const destination = path.join(directory, slug, file.path);

      await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      await writeFile(destination, file.bytes, { flag: "wx", mode: 0o444 });
    }
}

async function legacySkillViewSource(
  request: StartSessionRequest,
  workspace: WorkspaceResolution,
): Promise<string> {
  if (
    !request.nodeAttemptId ||
    !/^[A-Za-z0-9_-]+$/.test(request.nodeAttemptId) ||
    !/^[A-Za-z0-9_-]+$/.test(workspace.runId)
  )
    throw new SupervisorError(
      "PRECONDITION",
      "Package skill discovery requires an exact Run and attempt",
    );
  const source = path.join(
    await realpath(workspace.cwd),
    ".maister",
    "capabilities",
    workspace.runId,
    request.nodeAttemptId,
  );

  if ((await realpath(source)) !== source) throw skillViewIntegrityFailure();

  return source;
}

/** The assigned host derives private adapter state from its own adopted workspace and authenticated create payload. */
export async function preparePackageSkillHome(
  request: StartSessionRequest,
  workspace: WorkspaceResolution,
): Promise<Record<string, string>> {
  try {
    return await prepareSkillHome(request, workspace);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : null;

    if (
      code === "ENOENT" ||
      code === "ENOTDIR" ||
      code === "EISDIR" ||
      code === "ELOOP" ||
      code === "EEXIST" ||
      code === "ENOTEMPTY" ||
      code === "EACCES" ||
      (isMaisterError(error) && error.code === "CONFIG")
    )
      throw skillViewIntegrityFailure(error);
    throw error;
  }
}

async function prepareSkillHome(
  request: StartSessionRequest,
  workspace: WorkspaceResolution,
): Promise<Record<string, string>> {
  const view = request.packageSkillView;
  const addressed = workspace.addressedPackageSkills;

  if (request.addressedPackageSkills !== undefined && addressed === undefined)
    throw skillViewIntegrityFailure();
  if (addressed)
    assertSkillSelection(request.addressedPackageSkills ?? [], addressed);
  if (view === undefined && addressed === undefined) return {};
  const adapterId = request.runner?.adapter ?? request.executor.agent;
  const adapter = adapters[adapterId];

  if (!adapter)
    throw new SupervisorError(
      "PRECONDITION",
      "Unsupported adapter skill discovery",
      {
        details: {
          reason: "unsupported_adapter_skill_discovery",
          adapter: adapterId,
        },
      },
    );
  const source = view
    ? await legacySkillViewSource(request, workspace)
    : undefined;
  const verifySkills = async (directory: string): Promise<void> => {
    await assertSafeSkillDirectoryEntries(directory);
    if (view) await assertSkillTreeDigest(directory, view.skillsDigest);
    else if (addressed)
      await verifyAddressedSkillDirectory(directory, addressed);
  };

  const logicalOwner = createHash("sha256")
    .update(
      JSON.stringify([
        adapterId,
        request.sessionName ?? "default",
        !request.sessionName || request.sessionName === "default"
          ? request.stepId
          : null,
        view ??
          addressed?.map(({ slug, treeDigest }) => ({ slug, treeDigest })),
      ]),
    )
    .digest("hex");
  const parent = path.join(await realpath(workspace.runDir), "adapter-homes");

  await mkdir(parent, { recursive: true, mode: 0o700 });
  if ((await realpath(parent)) !== parent) throw skillViewIntegrityFailure();
  const home = path.join(parent, logicalOwner);
  const config = path.join(home, adapter.suffix);
  const target = path.join(config, "skills");
  const globalHome = process.env[adapter.key]
    ? path.resolve(process.env[adapter.key]!, adapter.suffix)
    : path.join(homedir(), adapter.global);

  const existing = await lstat(home).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;

    return null;
  });

  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory())
      throw skillViewIntegrityFailure();
    if (adapter.suffix !== "") {
      const homeEntries = await readdir(home);

      if (homeEntries.length !== 1 || homeEntries[0] !== adapter.suffix) {
        log.error(
          {
            reason: "package_skill_view_integrity",
            entries: homeEntries,
          },
          "package-skill-home-digest-refusal",
        );
        throw skillViewIntegrityFailure();
      }
    }
    const configStat = await lstat(config).catch(() => null);
    if (
      !configStat ||
      configStat.isSymbolicLink() ||
      !configStat.isDirectory() ||
      (await realpath(config)) !== config
    )
      throw skillViewIntegrityFailure();
    const targetStat = await lstat(target).catch(() => null);
    if (
      !targetStat ||
      targetStat.isSymbolicLink() ||
      !targetStat.isDirectory() ||
      (await realpath(target)) !== target
    )
      throw skillViewIntegrityFailure();
    const configEntries = await readdir(config);
    for (const name of configEntries) {
      if (name === "skills") continue;
      if (adapter.credentials.includes(name)) {
        const credential = path.join(config, name);

        if (
          !(await lstat(credential)).isSymbolicLink() ||
          (await readlink(credential)) !== path.join(globalHome, name)
        )
          throw skillViewIntegrityFailure();
        continue;
      }
      if (name === "settings.json" && Boolean(view?.settingsDigest)) continue;
      if (adapter.runtimeEntries.includes(name)) {
        const entryPath = path.join(config, name);
        const entryStat = await lstat(entryPath);

        if (
          entryStat.isSymbolicLink() ||
          (!entryStat.isFile() && !entryStat.isDirectory()) ||
          (await realpath(entryPath)) !== entryPath
        )
          throw skillViewIntegrityFailure();
        continue;
      }
      log.error(
        {
          reason: "package_skill_view_integrity",
          entry: name,
        },
        "package-skill-home-digest-refusal",
      );
      throw skillViewIntegrityFailure();
    }
    await verifySkills(target);
    if (view?.settingsDigest)
      await verifiedSettings(
        path.join(config, "settings.json"),
        view.settingsDigest,
      );

    log.debug(
      {
        adapter: adapterId,
        sessionName: request.sessionName ?? "default",
        reused: true,
        addressedCount: addressed?.length ?? null,
      },
      "package-skill-home-materialized",
    );

    return { [adapter.key]: home };
  }
  const staged = await mkdtemp(path.join(parent, ".prepare-"));

  try {
    const stagedConfig = path.join(staged, adapter.suffix);
    const stagedSkills = path.join(stagedConfig, "skills");

    await mkdir(stagedConfig, { recursive: true, mode: 0o700 });
    if (source)
      await cp(path.join(source, "package-skills"), stagedSkills, {
        recursive: true,
        verbatimSymlinks: true,
      });
    else if (addressed) {
      await copyAddressedSkills(
        stagedSkills,
        addressed.map(reviewedSkillFiles),
      );
    }
    await verifySkills(stagedSkills);
    for (const file of adapter.credentials) {
      const original = path.join(globalHome, file);

      try {
        await lstat(original);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      await symlink(original, path.join(stagedConfig, file));
    }
    if (source && view?.settingsDigest) {
      if (adapterId !== "claude")
        throw new SupervisorError(
          "PRECONDITION",
          "Native settings are not supported for this adapter",
        );
      await writeFile(
        path.join(stagedConfig, "settings.json"),
        await verifiedSettings(
          path.join(source, "adapter-settings.json"),
          view.settingsDigest,
        ),
        { mode: 0o600, flag: "wx" },
      );
    }
    await rename(staged, home);
  } finally {
    await rm(staged, { recursive: true, force: true });
  }

  log.debug(
    {
      adapter: adapterId,
      sessionName: request.sessionName ?? "default",
      reused: false,
      addressedCount: addressed?.length ?? null,
      addressedSlugs: addressed?.map(({ slug }) => slug) ?? null,
    },
    "package-skill-home-materialized",
  );

  return { [adapter.key]: home };
}

function ownedPathMetadata(file: string): Promise<Stats | null> {
  return lstat(file).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
}

function reviewedSkillFiles(
  source: AddressedPackageSkillSource,
): AddressedPackageSkillSource {
  return {
    ...source,
    async *readFiles() {
      for await (const file of source.readFiles()) {
        if (
          !isSafeWorkspaceRelativeFilePath(file.path) ||
          hasForbiddenSkillPathSegment(file.path)
        ) {
          log.error(
            {
              reason: "package_skill_view_integrity",
              slug: source.slug,
            },
            "package-skill-home-digest-refusal",
          );
          throw skillViewIntegrityFailure();
        }
        yield file;
      }
    },
  };
}

async function assertPrivateTreeEntries(
  root: string,
  skipPath?: string,
): Promise<void> {
  const uid = process.geteuid?.();

  async function visit(entry: string): Promise<void> {
    const metadata = await lstat(entry);

    if (uid !== undefined && metadata.uid !== uid)
      throw skillViewIntegrityFailure();
    if (metadata.isSymbolicLink()) throw skillViewIntegrityFailure();
    if (metadata.isDirectory()) {
      if (skipPath !== undefined && entry === skipPath) return;
      for (const name of await readdir(entry))
        await visit(path.join(entry, name));
    } else if (!metadata.isFile() || metadata.nlink !== 1) {
      throw skillViewIntegrityFailure();
    }
  }

  await visit(root);
}

async function assertPrivateSkillFiles(entry: string): Promise<void> {
  await assertPrivateTreeEntries(entry);
}

async function assertNoForbiddenTopLevelEntries(
  directory: string,
): Promise<void> {
  const entries = await readdir(directory);

  for (const name of entries) {
    if (FORBIDDEN_SKILL_PATH_SEGMENTS.has(name.toLowerCase())) {
      log.error(
        {
          reason: "package_skill_view_integrity",
          entry: name,
        },
        "package-skill-home-digest-refusal",
      );
      throw skillViewIntegrityFailure();
    }
  }
}

async function verifyPublishedSkillView(
  home: WorkspaceFileRoot,
  skills: readonly PackageSkillTreeWitness[],
): Promise<boolean> {
  const target = path.join(home.realPath, "skills");

  if (!(await ownedPathMetadata(target))) return false;
  const root = await assertCanonicalDirectoryNoFollow(target, home.realPath);

  await assertPrivateSkillFiles(root.realPath);
  await assertSafeSkillDirectoryEntries(root.realPath);
  await verifyAddressedSkillDirectory(root.realPath, skills);
  await verifyWorkspaceFileRoot(root);

  return true;
}

/** Recheck the materialized view at release without creating or changing any files. */
export async function assertProtectedCodexSkillView(
  home: WorkspaceFileRoot,
  skills: readonly PackageSkillTreeWitness[],
): Promise<void> {
  try {
    await verifyWorkspaceFileRoot(home);
    await assertNoForbiddenTopLevelEntries(home.realPath);
    await assertPrivateTreeEntries(
      home.realPath,
      path.join(home.realPath, "skills"),
    );
    if (!(await verifyPublishedSkillView(home, skills)) && skills.length > 0)
      throw skillViewIntegrityFailure();
  } catch (cause) {
    if (
      isMaisterError(cause) &&
      cause.details?.reason === "package_skill_view_integrity"
    )
      throw cause;
    throw skillViewIntegrityFailure(cause);
  }
}

/** A protected home discovers only the skill files verified by its assigned workspace owner. */
export async function prepareProtectedCodexSkills(
  request: Pick<
    StartSessionRequest,
    "addressedPackageSkills" | "packageSkillView"
  >,
  workspace: Pick<WorkspaceResolution, "addressedPackageSkills">,
  home: WorkspaceFileRoot,
): Promise<void> {
  const skills = workspace.addressedPackageSkills ?? [];

  if (request.packageSkillView !== undefined) throw skillViewIntegrityFailure();
  assertSkillSelection(request.addressedPackageSkills ?? [], skills);

  try {
    await verifyWorkspaceFileRoot(home);
    await assertNoForbiddenTopLevelEntries(home.realPath);
    for (const name of ["config.toml", "auth.json"]) {
      const metadata = await ownedPathMetadata(path.join(home.realPath, name));

      if (metadata && (!metadata.isFile() || metadata.nlink !== 1))
        throw new SupervisorError(
          "PRECONDITION",
          "Protected Codex settings must be private regular files",
          {
            details: { reason: "isolation_unavailable", field: name },
          },
        );
    }
    await assertPrivateTreeEntries(
      home.realPath,
      path.join(home.realPath, "skills"),
    );

    if (await verifyPublishedSkillView(home, skills)) return;
    if (skills.length === 0) return;

    const target = path.join(home.realPath, "skills");
    const stage = await mkdtemp(path.join(home.realPath, ".skills-"));
    const prepared = path.join(stage, "skills");

    try {
      await copyAddressedSkills(prepared, skills.map(reviewedSkillFiles));
      await assertSafeSkillDirectoryEntries(prepared);
      await verifyAddressedSkillDirectory(prepared, skills);
      await verifyWorkspaceFileRoot(home);
      await rename(prepared, target);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  } catch (error) {
    if (
      error instanceof SupervisorError &&
      (error.details?.reason === "isolation_unavailable" ||
        error.details?.reason === "package_skill_view_integrity")
    )
      throw error;
    const code = error instanceof Error && "code" in error ? error.code : null;

    if (
      code === "ENOENT" ||
      code === "ENOTDIR" ||
      code === "EISDIR" ||
      code === "ELOOP" ||
      code === "EEXIST" ||
      code === "ENOTEMPTY" ||
      code === "EACCES" ||
      error instanceof SupervisorError ||
      (isMaisterError(error) && error.code === "CONFIG")
    )
      throw skillViewIntegrityFailure(error);
    throw error;
  }
}
