import "server-only";

import type { FlowYamlV1 } from "@/lib/config.schema";
import type { FlowRevisionExecTrust } from "@/lib/db/schema";
import type { TrustStatus } from "@/lib/flows/trust";
import type { Db } from "@/lib/execution-host/db";
import type { DependencyTransaction } from "@/lib/project-dependencies/package-writes";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path, { dirname, join, resolve as resolvePath } from "node:path";
import { promisify } from "node:util";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import {
  publishMaterial,
  snapshotLocalMaterial,
} from "@/lib/project-dependencies/material";
import { dependencyCloneFailure } from "@/lib/project-dependencies/failure";
import {
  localDirectoryContentDigest,
  materialLayoutDigest,
} from "@/lib/project-dependencies/content-digest";
export { localDirectoryContentDigest } from "@/lib/project-dependencies/content-digest";
import { runMaterialSetup } from "@/lib/project-dependencies/setup";
import { ensureWorktreeGitExclude } from "@/lib/capabilities/materialize";
import {
  loadRetainedFlowManifest,
  readAndValidateFormSchemaDoc,
  readHitlFormSchemaDoc,
  type CapabilityRefIdsInput,
} from "@/lib/config";
import { OUTPUT_COORDINATOR_ENGINE_MIN } from "@/lib/config.schema";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import type { Db as ProjectDb } from "@/lib/execution-host/db";
import { queueHostFlowProjections } from "@/lib/project-dependencies/host-flow-projections";
import { readProjectFlowSetupOwner } from "@/lib/execution-host/project-setup-owner";
import { manifestDigest } from "@/lib/flows/digest";
import {
  collectReferencedSchemaPaths,
  formAnswerBindingProblem,
  schemaDocUsesCoordinatorGrammar,
} from "@/lib/flows/artifact-validate";
import { isRootSchemaFilePath, schemaRefToFilePath } from "@/lib/flows/editor/reference-sources";
import {
  type DeclaredResultProfiles,
  resolveResultProfiles,
} from "@/lib/flows/result-profiles";
import { semverGte } from "@/lib/flows/engine-version";
import { requiresExplicitNativeFindingsEnablement } from "@/lib/flows/enablement-states";
import { readAuthoredFlowPackageDirectory } from "@/lib/flows/package-authoring";
import { resolveTrust } from "@/lib/flows/trust";
import {
  flowIdSchema,
  flowRevisionSchema,
  projectFlowSymlinkPath,
  projectSlugSchema,
  sourceUrlSchema,
  systemCachePath,
  versionTagSchema,
} from "@/lib/flow-paths";
import { localDirectoryPath, runtimeFileUrl } from "@/lib/runtime-file-url";

// FIXME(any): remove the schema-module bridge once Drizzle's generated table
// types remain stable across service and integration-test boundaries.
const { flows, flowRevisions } = schemaModule as unknown as Record<string, any>;

const execFileAsync = promisify(execFile);

const log = pino({
  name: "flows",
  level: process.env.LOG_LEVEL ?? "info",
});

const CLONE_TIMEOUT_MS = 120_000;

const EXEC_MAX_BUFFER = 4 * 1024 * 1024;

// First 40 hex chars of the local package sha256 — content-addresses all local
// source bytes while satisfying the 40-hex revision schema (flow-paths).
const LOCAL_REVISION_LEN = 40;

// ADR-088: validate a package-supplied revision override at this sink's
// invariant (40-hex SHA / digest) before it can reach systemCachePath.
function parseRevisionOverride(
  override: string | undefined,
  flowId: string,
): string | undefined {
  if (override === undefined) return undefined;

  const parsed = flowRevisionSchema.safeParse(override);

  if (!parsed.success || parsed.data === "unknown") {
    throw new MaisterError(
      "FLOW_INSTALL",
      `Invalid resolvedRevisionOverride for flow "${flowId}": must be a 40-char hex revision`,
    );
  }

  log.debug(
    { flowId, override: parsed.data.slice(0, 12) },
    "revision override applied (package sub-install)",
  );

  return parsed.data;
}

const inFlightInstalls = new WeakMap<
  InstallFlowPluginArgs,
  { trust: TrustStatus | undefined; promise: Promise<InstallResult> }
>();

export type InstallFlowPluginArgs = {
  source: string;
  version: string;
  projectId: string;
  projectSlug: string;
  flowId: string;
  preparedRevision?: InstalledRevision;
  projectLink?: (link: {
    workspaceRoot: string;
    linkPath: string;
    target: string;
  }) => Promise<void>;
  workspaceRoot?: string | null;
  roleRefs?: readonly string[];
  // Project capability registry (block + capability_imports), built by the
  // register flow via buildCapabilityRefIds(cfg). When supplied, the manifest
  // loader rejects node settings refs absent from it (M14 carve-b). Omitted by
  // generic callers (enable/upgrade) that have no project context → no check.
  capabilityRefIds?: CapabilityRefIdsInput;
  // Override this install's executable authorization. Authored-bridge callers
  // defer setup.sh regardless of logic trust (§4.2, §6.4).
  execTrustOverride?: FlowRevisionExecTrust;
  // ADR-088: package sub-installs inherit the PACKAGE's resolved revision
  // (tag SHA or package content digest) so all members share one immutable
  // cache key and `runs.flow_revision` pinning stays content-addressed.
  // Validated against flowRevisionSchema shape before use.
  resolvedRevisionOverride?: string;
  // Package installs keep schemas at the package root while each member flow
  // executes from its own immutable revision directory. When supplied, those
  // root schemas are copied into the member revision before it becomes usable.
  sharedSchemaDir?: string;
  // ADR-165: the PACKAGE's `result_profiles`, threaded to installRevision so the
  // resolved map lands on EVERY member flow's revision row.
  resultProfiles?: DeclaredResultProfiles;
  // FIXME(any): narrow this injected database seam to the operations used here.
  db?: any;
  signal?: AbortSignal;
};

export type InstallResult = {
  // The project `flows` enablement row id.
  flowRowId: string;
  // The immutable `flow_revisions` row id this install resolved/created.
  revisionId: string;
  installedPath: string;
  symlinkPath: string | null;
  manifest: FlowYamlV1;
  // Resolved revision: git SHA (40 hex) or the local manifest-digest prefix.
  revision: string;
  trustStatus: TrustStatus;
  // 'Enabled' for trusted-by-policy sources (one-shot register UX),
  // 'Installed' for untrusted sources (await explicit trust + enable).
  enablementState: "Enabled" | "Installed";
};

// A revision installed into the global content-addressed cache + flow_revisions.
export type InstalledRevision = {
  revisionId: string;
  resolvedRevision: string;
  installedPath: string;
  manifest: FlowYamlV1;
  // "pending" => setup.sh exists but was deferred (untrusted install); it runs
  // later, only after trust is confirmed, via runRevisionSetup.
  setupStatus: "not_required" | "pending" | "done" | "failed";
};

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function wrapInstall(message: string, cause: unknown): MaisterError {
  return new MaisterError("FLOW_INSTALL", message, { cause: asError(cause) });
}

// Structured FLOW_INSTALL detail per ADR-021 (source, version, stage, ...).
function wrapInstallStage(opts: {
  source: string;
  version: string;
  stage: string;
  message: string;
  cause?: unknown;
}): MaisterError {
  return new MaisterError(
    "FLOW_INSTALL",
    `flow install failed [stage=${opts.stage}] ${opts.source}@${opts.version}: ${opts.message}`,
    {
      cause: opts.cause,
      details: {
        reason:
          opts.stage === "clone"
            ? dependencyCloneFailure(opts.cause)
            : opts.stage === "validate-manifest"
              ? "invalid_manifest"
              : opts.stage === "finalize"
                ? "finalize_failed"
                : "install_failed",
      },
    },
  );
}

function validateBoundary(args: InstallFlowPluginArgs): void {
  const fields: Array<[ReturnType<typeof flowIdSchema.safeParse>, string]> = [
    [flowIdSchema.safeParse(args.flowId), "flowId"],
    [versionTagSchema.safeParse(args.version), "version"],
    [projectSlugSchema.safeParse(args.projectSlug), "projectSlug"],
    [sourceUrlSchema.safeParse(args.source), "source"],
  ];

  for (const [parsed, name] of fields) {
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => i.message).join("; ");

      throw new MaisterError("FLOW_INSTALL", `Invalid ${name}: ${msg}`);
    }
  }

  // ADR-088: validate the package-supplied revision override before any
  // I/O or DB access (parseRevisionOverride re-asserts inside installRevision
  // for direct callers).
  parseRevisionOverride(args.resolvedRevisionOverride, args.flowId);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);

    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

type SchemaDirectoryFiles = ReadonlyMap<string, Buffer>;

async function readSchemaDirectoryFiles(
  directory: string,
): Promise<SchemaDirectoryFiles | null> {
  let directoryMetadata: Awaited<ReturnType<typeof lstat>>;

  try {
    directoryMetadata = await lstat(directory);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }

  if (directoryMetadata.isSymbolicLink() || !directoryMetadata.isDirectory()) {
    throw new MaisterError(
      "FLOW_INSTALL",
      `package shared schema path must be a real directory: ${directory}`,
    );
  }

  const files = new Map<string, Buffer>();

  const visit = async (
    currentDirectory: string,
    relativeDirectory: string,
  ): Promise<void> => {
    const entries = await readdir(currentDirectory, { withFileTypes: true });

    for (const entry of entries.sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      const relativePath = relativeDirectory
        ? `${relativeDirectory}/${entry.name}`
        : entry.name;
      const absolutePath = join(currentDirectory, entry.name);

      if (entry.isSymbolicLink()) {
        throw new MaisterError(
          "FLOW_INSTALL",
          `package shared schema path must not contain symlinks: ${absolutePath}`,
        );
      }
      if (entry.isDirectory()) {
        await visit(absolutePath, relativePath);
        continue;
      }
      if (!entry.isFile()) {
        throw new MaisterError(
          "FLOW_INSTALL",
          `package shared schema path has an unsupported entry: ${absolutePath}`,
        );
      }

      files.set(relativePath, await readFile(absolutePath));
    }
  };

  await visit(directory, "");

  return files;
}

// The package cache is content-addressed but can be interrupted or damaged on
// disk. Rebuild only its shared schema directory from a freshly resolved source
// before a reused package revision is handed back to callers. Source traversal
// is the same symlink-safe reader used for member-flow materialization.
export async function repairPackageRootSchemaCache(args: {
  readonly sourceSchemaDir: string;
  readonly cachedSchemaDir: string;
}): Promise<void> {
  const sourceFiles = await readSchemaDirectoryFiles(args.sourceSchemaDir);

  // `rm` unlinks a symlink rather than following it. Removing the entire
  // destination also prevents a corrupt cached child symlink from becoming a
  // copy target during repair.
  await rm(args.cachedSchemaDir, { recursive: true, force: true });

  if (sourceFiles === null) return;

  await mkdir(args.cachedSchemaDir, { recursive: true });

  for (const [relativePath, content] of sourceFiles) {
    const targetPath = join(args.cachedSchemaDir, relativePath);

    await mkdir(dirname(targetPath), { recursive: true });
    // Coerce Buffer -> Uint8Array: @types/node 20.9.0 predates TS 5.6's stricter
    // iterator lib, so its Buffer is not assignable to the lib `Uint8Array`.
    await writeFile(targetPath, Uint8Array.from(content));
  }

  log.debug(
    {
      sourceSchemaDir: args.sourceSchemaDir,
      cachedSchemaDir: args.cachedSchemaDir,
      schemaCount: sourceFiles.size,
    },
    "package-root schema cache repaired",
  );
}

async function materializePackageRootSchemas(args: {
  readonly sharedSchemaDir?: string;
  readonly installedPath: string;
  readonly manifest: FlowYamlV1;
}): Promise<void> {
  let schemaCount = 0;

  if (args.sharedSchemaDir) {
    schemaCount = await materializeSharedPackageRootSchemas({
      sharedSchemaDir: args.sharedSchemaDir,
      installedPath: args.installedPath,
    });
  }
  const referenceCount = await validatePackageRootSchemaReferences(args);

  log.debug(
    {
      installedPath: args.installedPath,
      sharedSchemaDir: args.sharedSchemaDir,
      schemaCount,
      referenceCount,
    },
    "package-root schemas materialized into flow revision",
  );
}

async function materializeSharedPackageRootSchemas(args: {
  readonly sharedSchemaDir: string;
  readonly installedPath: string;
}): Promise<number> {
  const targetSchemaDir = join(args.installedPath, "schemas");
  const [sourceFiles, targetFiles] = await Promise.all([
    readSchemaDirectoryFiles(args.sharedSchemaDir),
    readSchemaDirectoryFiles(targetSchemaDir),
  ]);
  const source = sourceFiles ?? new Map<string, Buffer>();
  const target = targetFiles ?? new Map<string, Buffer>();

  if (source.size === 0) {
    log.debug(
      {
        sharedSchemaDir: args.sharedSchemaDir,
        installedPath: args.installedPath,
        legacyMemberSchemaCount: target.size,
      },
      "package has no root schemas; preserving member flow schemas",
    );

    return 0;
  }

  for (const targetPath of target.keys()) {
    if (!source.has(targetPath)) {
      throw new MaisterError(
        "FLOW_INSTALL",
        `member flow schema collides with package-root schemas: ${targetPath}`,
      );
    }
  }

  for (const [relativePath, sourceContent] of source) {
    const targetContent = target.get(relativePath);

    if (
      targetContent &&
      !targetContent.equals(Uint8Array.from(sourceContent))
    ) {
      throw new MaisterError(
        "FLOW_INSTALL",
        `member flow schema conflicts with package-root schema: ${relativePath}`,
      );
    }
    if (targetContent) continue;

    const targetPath = join(targetSchemaDir, relativePath);

    await mkdir(dirname(targetPath), { recursive: true });
    // Coerce Buffer -> Uint8Array (see repairPackageRootSchemaCache).
    await writeFile(targetPath, Uint8Array.from(sourceContent));
  }

  return source.size;
}

async function validatePackageRootSchemaReferences(args: {
  readonly installedPath: string;
  readonly manifest: FlowYamlV1;
}): Promise<number> {
  const outputReferences = new Set<string>();
  const references = collectReferencedSchemaPaths(
    args.manifest as unknown as Record<string, unknown>,
    outputReferences,
  );

  const engineMin = args.manifest.compat?.engine_min ?? "";
  const nodes = args.manifest.nodes ?? [];

  for (const reference of [...references].sort()) {
    if (reference !== reference.trim() || !isRootSchemaFilePath(reference)) {
      throw new MaisterError(
        "FLOW_INSTALL",
        `package form schema reference must resolve to root schemas/<name>.json: ${reference}`,
      );
    }

    const doc = outputReferences.has(reference)
      ? await readAndValidateFormSchemaDoc(args.installedPath, reference)
      : await readHitlFormSchemaDoc(args.installedPath, reference, engineMin);

    for (const node of nodes) {
      if (node.type !== "form" || schemaRefToFilePath(node.settings.form_schema) !== reference) continue;
      const problem = formAnswerBindingProblem(nodes, node.id, doc);
      if (problem) throw new MaisterError("FLOW_INSTALL", problem);
    }

    // ADR-162 (C-11): the json field type and typed array items arrived with
    // engine 3.6.0. Refuse at install, where the manifest and the document meet.
    if (
      schemaDocUsesCoordinatorGrammar(doc) &&
      !semverGte(engineMin, OUTPUT_COORDINATOR_ENGINE_MIN)
    ) {
      throw new MaisterError(
        "FLOW_INSTALL",
        `package form schema ${reference} uses the json field type or typed array items but engine_min "${engineMin}" < ${OUTPUT_COORDINATOR_ENGINE_MIN} — bump compat.engine_min to ${OUTPUT_COORDINATOR_ENGINE_MIN}`,
      );
    }
  }

  return references.size;
}

function buildExecSignal(
  userSignal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);

  if (!userSignal) return timeoutSignal;

  return AbortSignal.any([userSignal, timeoutSignal]);
}

export async function gitClone(opts: {
  source: string;
  version: string;
  target: string;
  signal?: AbortSignal;
}): Promise<void> {
  log.debug(
    { source: opts.source, version: opts.version, target: opts.target },
    "git clone start",
  );

  try {
    const { stdout, stderr } = await execFileAsync(
      "git",
      [
        "clone",
        "--branch",
        opts.version,
        "--depth",
        "1",
        "--single-branch",
        opts.source,
        opts.target,
      ],
      {
        signal: buildExecSignal(opts.signal, CLONE_TIMEOUT_MS),
        maxBuffer: EXEC_MAX_BUFFER,
      },
    );

    log.debug({ stdout, stderr, target: opts.target }, "git clone done");
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string; code?: string };
    const detail = e.stderr ? `: ${e.stderr.trim()}` : "";

    throw wrapInstallStage({
      source: opts.source,
      version: opts.version,
      stage: "clone",
      message: `command="git clone --branch ${opts.version} --depth 1 ${opts.source}" exitStatus=${e.code ?? "unknown"}${detail}`,
      cause: err,
    });
  }
}

export async function ensureSymlink(opts: {
  target: string;
  linkPath: string;
}): Promise<void> {
  const { target, linkPath } = opts;

  await mkdir(dirname(linkPath), { recursive: true });

  let st;

  try {
    st = await lstat(linkPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw wrapInstall(`lstat failed for ${linkPath}`, err);
    }

    log.debug({ target, linkPath }, "symlink: creating fresh");
    await symlink(target, linkPath);

    return;
  }

  if (!st.isSymbolicLink()) {
    throw new MaisterError(
      "FLOW_INSTALL",
      `refuse to overwrite non-symlink at ${linkPath}`,
    );
  }

  const currentTarget = await readlink(linkPath);
  const resolvedCurrent = resolvePath(dirname(linkPath), currentTarget);

  if (currentTarget === target || resolvedCurrent === resolvePath(target)) {
    log.debug({ target, linkPath }, "symlink: already correct");

    return;
  }

  log.debug(
    { target, linkPath, previousTarget: currentTarget },
    "symlink: repointing",
  );
  const stage = join(dirname(linkPath), ".maister-link-" + randomUUID());

  await symlink(target, stage);
  try {
    await rename(stage, linkPath);
  } finally {
    await rm(stage, { force: true });
  }
}

export async function gitRevParseHead(opts: {
  dir: string;
  source: string;
  version: string;
  signal?: AbortSignal;
}): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", opts.dir, "rev-parse", "HEAD"],
      {
        signal: buildExecSignal(opts.signal, CLONE_TIMEOUT_MS),
        maxBuffer: EXEC_MAX_BUFFER,
      },
    );
    const sha = stdout.trim();

    if (!/^[0-9a-f]{40}$/.test(sha)) {
      throw new Error(`rev-parse HEAD returned non-hex output: ${sha}`);
    }

    return sha;
  } catch (err) {
    throw wrapInstallStage({
      source: opts.source,
      version: opts.version,
      stage: "resolve-revision",
      message: `git rev-parse HEAD failed in ${opts.dir}: ${asError(err).message}`,
      cause: err,
    });
  }
}

export type LocalDirectorySourceResult =
  { kind: "local"; absPath: string } | { kind: "git" };

export async function isLocalDirectorySource(
  source: string,
): Promise<LocalDirectorySourceResult> {
  const candidate = localDirectoryPath(source);

  if (!candidate) return { kind: "git" };

  try {
    const st = await stat(runtimeFileUrl(candidate));

    if (!st.isDirectory()) return { kind: "git" };
    if (!(await pathExists(join(candidate, "flow.yaml")))) {
      return { kind: "git" };
    }
    if (await pathExists(join(candidate, ".git"))) {
      // Source is a git repo — let gitClone honor the version tag instead
      // of fs.cp-ing the working tree (which would ignore the tag).
      return { kind: "git" };
    }

    return { kind: "local", absPath: candidate };
  } catch {
    return { kind: "git" };
  }
}

async function loadManifestOrThrow(
  flowYamlPath: string,
  source: string,
  version: string,
  opts: {
    roleRefs?: readonly string[];
    capabilityRefIds?: CapabilityRefIdsInput;
    errorCode?: "CONFIG" | "FLOW_INSTALL";
  } = {},
): Promise<FlowYamlV1> {
  const errorCode = opts.errorCode ?? "FLOW_INSTALL";

  try {
    return await loadRetainedFlowManifest(flowYamlPath, {
      roleRefs: opts.roleRefs,
      capabilityRefIds: opts.capabilityRefIds,
      errorCode,
      surface: "direct-flow-install",
    });
  } catch (err) {
    if (isMaisterError(err) && err.code === errorCode) throw err;

    if (errorCode === "CONFIG") {
      throw new MaisterError(
        "CONFIG",
        `flow manifest validation failed: ${asError(err).message}`,
        { cause: asError(err) },
      );
    }

    throw wrapInstallStage({
      source,
      version,
      stage: "validate-manifest",
      message: `flow.yaml invalid in ${flowYamlPath}: ${asError(err).message}`,
      cause: err,
    });
  }
}

function contractOf(manifest: FlowYamlV1): Record<string, unknown> {
  return {
    capabilities: manifest.capabilities ?? [],
    gates: manifest.gates ?? [],
    artifacts: manifest.artifacts ?? [],
    external_ops: manifest.external_ops ?? [],
  };
}

// Phase-1 of the two-phase install: ensure a durable flow_revisions intent row.
// Returns the row id plus whether the revision is already fully Installed on
// disk (idempotent short-circuit).
async function ensureRevisionIntentRow(opts: {
  db: any;
  flowId: string;
  source: string;
  version: string;
  resolvedRevision: string;
  installedPath: string;
  schemaVersionGuess: number;
  manifestForIntent: FlowYamlV1;
}): Promise<{ revisionId: string; skipFinalize: boolean }> {
  const intent = {
    id: randomUUID(),
    flowRefId: opts.flowId,
    source: opts.source,
    versionLabel: opts.version,
    resolvedRevision: opts.resolvedRevision,
    manifestDigest: manifestDigest(opts.manifestForIntent),
    manifest: opts.manifestForIntent,
    schemaVersion: opts.schemaVersionGuess,
    installedPath: opts.installedPath,
    packageStatus: "Installing" as const,
    setupStatus: "pending" as const,
  };

  const inserted: Array<{ id: string }> = await opts.db
    .insert(flowRevisions)
    .values(intent)
    .onConflictDoNothing({
      target: [flowRevisions.flowRefId, flowRevisions.resolvedRevision],
    })
    .returning({ id: flowRevisions.id });

  if (inserted[0]?.id) {
    return { revisionId: inserted[0].id, skipFinalize: false };
  }

  // Conflict: a row already exists for this (flowRefId, resolvedRevision).
  const existing: Array<{ id: string; packageStatus: string }> = await opts.db
    .select({
      id: flowRevisions.id,
      packageStatus: flowRevisions.packageStatus,
    })
    .from(flowRevisions)
    .where(
      and(
        eq(flowRevisions.flowRefId, opts.flowId),
        eq(flowRevisions.resolvedRevision, opts.resolvedRevision),
      ),
    );

  const row = existing[0];

  if (!row) {
    throw wrapInstallStage({
      source: opts.source,
      version: opts.version,
      stage: "intent",
      message: `revision row vanished for ${opts.flowId}@${opts.resolvedRevision}`,
    });
  }

  const onDisk = await pathExists(join(opts.installedPath, "flow.yaml"));

  if (row.packageStatus === "Installed" && onDisk) {
    return { revisionId: row.id, skipFinalize: true };
  }

  // A previous attempt left the row Failed/Installing, or the cache is gone.
  // Reset to Installing and re-run finalize.
  await opts.db
    .update(flowRevisions)
    .set({ packageStatus: "Installing" })
    .where(eq(flowRevisions.id, row.id));

  return { revisionId: row.id, skipFinalize: false };
}

// Install a Flow package revision into the global content-addressed cache and
// record an immutable flow_revisions row (two-phase). Does NOT touch any
// project enablement pointer — used by installFlowPlugin (install+enable) and
// by lifecycle.upgradeFlow (install beside).
export async function installRevision(opts: {
  onResolve?: (revision: string, layoutDigest: string) => Promise<void>;
  authorizePublication?: (tx: Db) => Promise<void>;
  source: string;
  version: string;
  flowId: string;
  roleRefs?: readonly string[];
  capabilityRefIds?: CapabilityRefIdsInput;
  resolvedRevisionOverride?: string;
  // Direct installs retain FLOW_INSTALL/502 for transport failures. Upgrade is
  // a validated mutation and opts into CONFIG/422 for an incompatible manifest.
  manifestErrorCode?: "CONFIG" | "FLOW_INSTALL";
  sharedSchemaDir?: string;
  // ADR-165: the PACKAGE's `result_profiles` declaration. Resolved here and
  // written to `flow_revisions.result_profiles` in the SAME statement that
  // finalizes the revision (W7 — no window where a revision exists without its
  // profile map). Undefined for a standalone flow install.
  resultProfiles?: DeclaredResultProfiles;
  db?: any;
  signal?: AbortSignal;
}): Promise<InstalledRevision> {
  const {
    source,
    version,
    flowId,
    roleRefs,
    signal,
    capabilityRefIds,
    sharedSchemaDir,
    resultProfiles: declaredResultProfiles,
  } = opts;
  const db = opts.db ?? getDb();
  const manifestErrorCode = opts.manifestErrorCode ?? "FLOW_INSTALL";
  const revisionOverride = parseRevisionOverride(
    opts.resolvedRevisionOverride,
    flowId,
  );

  const sourceKind = await isLocalDirectorySource(source);

  let resolvedRevision: string;
  let target: string;
  const sourceDir =
    sourceKind.kind === "local"
      ? await snapshotLocalMaterial(sourceKind.absPath)
      : await mkdtemp(path.join(os.tmpdir(), `maister-flow-clone-${flowId}-`));
  const hashMaterial = (dir: string) =>
    localDirectoryContentDigest(dir, new Set([".git"]));
  // Lock the physical destination (whose name contains a shortened SHA)
  // before publishing any bytes or changing an existing revision's state.
  let revisionId: string;
  let skipFinalize: boolean;

  try {
    if (sourceKind.kind === "git") {
      await gitClone({ source, version, target: sourceDir, signal });
    }
    resolvedRevision =
      revisionOverride ??
      (sourceKind.kind === "local"
        ? (await localDirectoryContentDigest(sourceDir)).slice(
            0,
            LOCAL_REVISION_LEN,
          )
        : await gitRevParseHead({ dir: sourceDir, source, version, signal }));
    const layoutDigest = await materialLayoutDigest(sourceDir);

    await opts.onResolve?.(resolvedRevision, layoutDigest);
    target = systemCachePath(flowId, resolvedRevision);
    const manifestForIntent = await loadManifestOrThrow(
      join(sourceDir, "flow.yaml"),
      source,
      version,
      { roleRefs, capabilityRefIds, errorCode: manifestErrorCode },
    );

    log.info(
      { flowId, version, source, resolvedRevision },
      "installing flow revision",
    );
    const witness = await hashMaterial(sourceDir);

    ({ revisionId, skipFinalize } = await db.transaction(
      async (tx: DependencyTransaction) => {
        await opts.authorizePublication?.(tx);
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${target},0))`,
        );
        await publishMaterial({
          beforePublish: () => opts.authorizePublication?.(tx),
          source: sourceDir,
          target,
          revision: resolvedRevision,
          digest: witness,
          layoutDigest,
          hash: hashMaterial,
          hasHistoricalOwner: async () => {
            const [prior] = await tx
              .select({ id: flowRevisions.id })
              .from(flowRevisions)
              .where(
                and(
                  eq(flowRevisions.installedPath, target),
                  eq(flowRevisions.resolvedRevision, resolvedRevision),
                  eq(flowRevisions.source, source),
                  eq(flowRevisions.packageStatus, "Installed"),
                ),
              );

            return Boolean(prior);
          },
        });

        return ensureRevisionIntentRow({
          db: tx,
          flowId,
          source,
          version,
          resolvedRevision,
          installedPath: target,
          schemaVersionGuess: manifestForIntent.schemaVersion,
          manifestForIntent,
        });
      },
    ));
  } finally {
    await rm(sourceDir, { recursive: true, force: true });
  }
  try {
    if (skipFinalize) {
      log.info(
        { target, resolvedRevision },
        "revision already Installed; reusing cache",
      );

      const manifest = await loadManifestOrThrow(
        join(target, "flow.yaml"),
        source,
        version,
        { roleRefs, capabilityRefIds, errorCode: manifestErrorCode },
      );

      await materializePackageRootSchemas({
        sharedSchemaDir,
        installedPath: target,
        manifest,
      });
      const setupRow: Array<{ setupStatus: InstalledRevision["setupStatus"] }> =
        await db
          .select({ setupStatus: flowRevisions.setupStatus })
          .from(flowRevisions)
          .where(eq(flowRevisions.id, revisionId));

      return {
        revisionId,
        resolvedRevision,
        installedPath: target,
        manifest,
        setupStatus: setupRow[0]?.setupStatus ?? "not_required",
      };
    }

    const manifest = await loadManifestOrThrow(
      join(target, "flow.yaml"),
      source,
      version,
      { roleRefs, capabilityRefIds, errorCode: manifestErrorCode },
    );

    await materializePackageRootSchemas({
      sharedSchemaDir,
      installedPath: target,
      manifest,
    });

    // SECURITY (ADR-021): NEVER execute a package's setup.sh during install —
    // that would run arbitrary code from a possibly-untrusted source on the web
    // host before any trust decision. The revision records setupStatus
    // `not_required` (no setup.sh) or `pending` (deferred). setup.sh runs later,
    // only after trust is confirmed, via runRevisionSetup (called by the
    // trusted-by-policy auto-enable path or the explicit enable step).
    const setupStatus: InstalledRevision["setupStatus"] = (await pathExists(
      join(target, "setup.sh"),
    ))
      ? "pending"
      : "not_required";

    await db
      .update(flowRevisions)
      .set({
        packageStatus: "Installed",
        setupStatus,
        manifestDigest: manifestDigest(manifest),
        manifest,
        schemaVersion: manifest.schemaVersion,
        engineMin: manifest.compat?.engine_min ?? null,
        engineMax: manifest.compat?.engine_max ?? null,
        contract: contractOf(manifest),
        // ADR-165 (W7): the profile map is written by the SAME statement that
        // flips the revision Installed, so a revision can never exist as
        // Installed without it. A resolution failure throws FLOW_INSTALL before
        // this update runs, and the catch below flips the revision Failed — no
        // partial map is ever persisted.
        resultProfiles: await resolveResultProfiles({
          installedPath: target,
          declared: declaredResultProfiles,
          engineMin: manifest.compat?.engine_min ?? "",
        }),
      })
      .where(eq(flowRevisions.id, revisionId));

    log.info(
      { flowId, revisionId, resolvedRevision, target, setupStatus },
      "flow revision install complete (setup deferred until trust+enable)",
    );

    // (ADR-106) Platform-agent registration moved OFF the per-flow revision
    // path: agents live at the PACKAGE root (`maister-agents/`), keyed by
    // package name, and are registered by installPackageRevision after the
    // member flow installs (see lib/packages/attach.ts).

    return {
      revisionId,
      resolvedRevision,
      installedPath: target,
      manifest,
      setupStatus,
    };
  } catch (err) {
    await db
      .update(flowRevisions)
      .set({ packageStatus: "Failed" })
      .where(eq(flowRevisions.id, revisionId))
      .catch(() => {});

    if (err instanceof MaisterError) throw err;
    throw wrapInstallStage({
      source,
      version,
      stage: "finalize",
      message: asError(err).message,
      cause: err,
    });
  }
}

// Execute a revision's setup.sh AFTER trust is confirmed (ADR-021). Idempotent
// via the once-only sentinel. On success -> setupStatus='done'; on failure ->
// setupStatus='failed' AND packageStatus='Failed' (a failed setup is not a
// usable Installed revision — Codex finding #3). Callers MUST have established
// trust first (trusted_by_policy at install, or explicit project trust at the
// enable step) — installRevision never runs setup.
export async function runRevisionSetup(opts: {
  // FIXME(any): dual drizzle-orm peer-dep variants.
  db?: any;
  revisionId: string;
  installedPath: string;
  projectId?: string;
  signal?: AbortSignal;
}): Promise<"not_required" | "done" | "failed"> {
  const db = opts.db ?? getDb();
  const setupStatus = await runMaterialSetup({
    kind: "flow",
    db,
    revision: opts.revisionId,
    target: opts.installedPath,
    projectId: opts.projectId,
    signal: opts.signal,
  });

  await db
    .update(flowRevisions)
    .set({
      setupStatus,
      packageStatus: setupStatus === "failed" ? "Failed" : "Installed",
    })
    .where(eq(flowRevisions.id, opts.revisionId));

  log.info({ revisionId: opts.revisionId, setupStatus }, "revision setup run");

  return setupStatus;
}

async function upsertFlowEnablementRow(opts: {
  db: any;
  projectId: string;
  flowId: string;
  source: string;
  version: string;
  resolvedRevision: string;
  installedPath: string;
  manifest: FlowYamlV1;
  enabledRevisionId: string;
  trustStatus: TrustStatus;
  enablementState: "Enabled" | "Installed";
}): Promise<string> {
  const id = randomUUID();
  const denorm = {
    source: opts.source,
    version: opts.version,
    revision: opts.resolvedRevision,
    installedPath: opts.installedPath,
    manifest: opts.manifest,
    schemaVersion: opts.manifest.schemaVersion,
    enabledRevisionId: opts.enabledRevisionId,
    trustStatus: opts.trustStatus,
    enablementState: opts.enablementState,
    updatedAt: new Date(),
  };

  try {
    const rows = await opts.db
      .insert(flows)
      .values({
        id,
        projectId: opts.projectId,
        flowRefId: opts.flowId,
        ...denorm,
      })
      .onConflictDoUpdate({
        target: [flows.projectId, flows.flowRefId],
        set: denorm,
      })
      .returning({ id: flows.id });

    const rowId = rows[0]?.id;

    if (!rowId) {
      throw new Error("db upsert returned no row");
    }

    log.info(
      {
        flowRowId: rowId,
        flowRefId: opts.flowId,
        version: opts.version,
        enablementState: opts.enablementState,
        trustStatus: opts.trustStatus,
      },
      "upserted flow enablement row",
    );

    return rowId;
  } catch (err) {
    throw wrapInstall(
      `db upsert failed for flow ${opts.flowId}@${opts.version}`,
      err,
    );
  }
}

async function installFlowPluginImpl(
  args: InstallFlowPluginArgs,
  trustStatusOverride?: TrustStatus,
): Promise<InstallResult> {
  const { source, version, projectId, projectSlug, flowId, roleRefs, signal } =
    args;
  const db: ProjectDb = args.db ?? getDb();
  const [owner] = await db
    .select({ repoPath: schemaModule.projects.repoPath })
    .from(schemaModule.projects)
    .where(eq(schemaModule.projects.id, projectId));
  if (!owner) throw new MaisterError("PRECONDITION", "Flow project not found");
  const workspaceRoot =
    owner.repoPath === null ? null : (args.workspaceRoot ?? owner.repoPath);

  const rev =
    args.preparedRevision ??
    (await installRevision({
      source,
      version,
      flowId,
      roleRefs,
      db,
      signal,
      capabilityRefIds: args.capabilityRefIds,
      resolvedRevisionOverride: args.resolvedRevisionOverride,
      sharedSchemaDir: args.sharedSchemaDir,
      resultProfiles: args.resultProfiles,
    }));

  const trustStatus = trustStatusOverride ?? resolveTrust(source);

  // Two-axis trust gate (§4.2, §6.4):
  //   execTrust = 'trusted'   → setup.sh runs at install (git/policy path).
  //   execTrust = 'untrusted' → setup.sh deferred until explicit flip.
  // authored-bridge passes execTrustOverride='untrusted' to suppress setup.sh
  // even when logic-trust is trusted_by_policy.
  const execTrust: FlowRevisionExecTrust =
    args.execTrustOverride ??
    (trustStatus === "untrusted" ? "untrusted" : "trusted");

  // New revisions default to untrusted. Reusing a revision cannot revoke an
  // earlier grant for the same executable content in another project.
  if (execTrust === "trusted") {
    await db
      .update(flowRevisions)
      .set({ execTrust })
      .where(eq(flowRevisions.id, rev.revisionId));
  }

  // git/policy installs (execTrust=trusted) run setup.sh now; authored-bridge
  // installs (execTrust=untrusted) skip setup and auto-enable without it.
  let enablementState: "Enabled" | "Installed" = "Installed";

  if (requiresExplicitNativeFindingsEnablement(rev.manifest)) {
    log.info(
      { flowId, revisionId: rev.revisionId, execTrust },
      "native findings installation awaits explicit enablement",
    );
  } else if (execTrust === "trusted") {
    const setupStatus =
      rev.setupStatus === "pending" &&
      (await readProjectFlowSetupOwner(db, projectId)) === "manager"
        ? await runRevisionSetup({
            db,
            projectId,
            revisionId: rev.revisionId,
            installedPath: rev.installedPath,
            signal,
          })
        : rev.setupStatus;

    if (setupStatus === "failed") {
      log.warn(
        { flowId, revisionId: rev.revisionId },
        "trusted-by-policy setup.sh failed; leaving package Installed (not enabled)",
      );
    } else {
      enablementState = "Enabled";
    }
  } else {
    // exec-untrusted authored install: auto-enable (without setup.sh) only when
    // logic-trust is trusted_by_policy. If trustStatus is 'untrusted', the flow
    // stays Installed until trust is explicitly confirmed (same as the git path).
    enablementState =
      trustStatus === "trusted_by_policy" ? "Enabled" : "Installed";
  }

  // The project symlink tracks the enabled revision's cache directory.
  const symlinkPath =
    workspaceRoot === null
      ? null
      : projectFlowSymlinkPath(workspaceRoot, projectSlug, flowId);
  if (workspaceRoot !== null && symlinkPath !== null) {
    if (args.projectLink)
      await args.projectLink({
        workspaceRoot,
        linkPath: symlinkPath,
        target: rev.installedPath,
      });
    else {
      await ensureWorktreeGitExclude(workspaceRoot);
      await ensureSymlink({ target: rev.installedPath, linkPath: symlinkPath });
    }
  }

  const write = (db: ProjectDb) =>
    upsertFlowEnablementRow({
      db,
      projectId,
      flowId,
      source,
      version,
      resolvedRevision: rev.resolvedRevision,
      installedPath: rev.installedPath,
      manifest: rev.manifest,
      enabledRevisionId: rev.revisionId,
      trustStatus,
      enablementState,
    });

  const flowRowId =
    workspaceRoot === null && !args.projectLink
      ? await db.transaction(async (tx) => {
          await tx
            .select({ id: schemaModule.projects.id })
            .from(schemaModule.projects)
            .where(eq(schemaModule.projects.id, projectId))
            .for("update");
          const id = await write(tx);
          await queueHostFlowProjections(tx, randomUUID(), projectId, [flowId]);
          return id;
        })
      : await write(db);

  log.info(
    {
      flowId,
      version,
      revision: rev.resolvedRevision,
      flowRowId,
      revisionId: rev.revisionId,
      enablementState,
    },
    "flow plugin install complete",
  );

  return {
    flowRowId,
    revisionId: rev.revisionId,
    installedPath: rev.installedPath,
    symlinkPath,
    manifest: rev.manifest,
    revision: rev.resolvedRevision,
    trustStatus,
    enablementState,
  };
}

export async function installFlowPlugin(
  args: InstallFlowPluginArgs,
  // ADR-088: package installs derive trust from the ORIGINAL package source
  // (file:// sub-sources are always policy-trusted and would loosen the gate
  // for git packages). Mirrors the authored-bridge override seam.
  trustStatusOverride?: TrustStatus,
): Promise<InstallResult> {
  validateBoundary(args);

  // Only identical calls may share file, trust, cancellation and transaction ownership.
  const existing = inFlightInstalls.get(args);

  if (existing && existing.trust === trustStatusOverride)
    return existing.promise;
  const promise = installFlowPluginImpl(args, trustStatusOverride).finally(
    () => {
      if (inFlightInstalls.get(args)?.promise === promise)
        inFlightInstalls.delete(args);
    },
  );

  inFlightInstalls.set(args, { trust: trustStatusOverride, promise });

  return promise;
}

export async function installAuthoredFlowPackageBridge(
  args: InstallFlowPluginArgs,
  trustStatusOverride?: TrustStatus,
): Promise<InstallResult> {
  validateBoundary(args);
  const source = resolvePath(args.source);
  const packageBody = await readAuthoredFlowPackageDirectory(source);

  if (packageBody.validation.status !== "valid") {
    log.warn(
      {
        projectId: args.projectId,
        projectSlug: args.projectSlug,
        flowId: args.flowId,
        source,
        issueCount: packageBody.validation.issueCount,
        issues: packageBody.validation.issues.map((issue) => ({
          code: issue.code,
          path: issue.path,
        })),
      },
      "authored Flow package bridge install refused",
    );

    throw new MaisterError(
      "CONFIG",
      `cannot install invalid authored Flow package ${packageBody.packageMetadata.slug}: ${packageBody.validation.issueCount} validation issue(s)`,
    );
  }

  log.info(
    {
      projectId: args.projectId,
      projectSlug: args.projectSlug,
      flowId: args.flowId,
      source,
      version: args.version,
      trustStatusOverride,
    },
    "install authored Flow package bridge start",
  );

  return installFlowPluginImpl(
    { ...args, source, execTrustOverride: "untrusted" },
    trustStatusOverride ?? "untrusted",
  );
}
