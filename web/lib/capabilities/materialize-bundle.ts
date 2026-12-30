import "server-only";

import type { OperationalIntegrityEntry } from "@/lib/run-results/operational-types";
import type { SqlTransaction } from "@/lib/db/sql-types";
import type { FlowDeliverySnapshot } from "./package-delivery";

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { sql } from "drizzle-orm";
import pino from "pino";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { stagePackageSkillInputs } from "./package-skills";
import { eligibleProjectImport } from "@/lib/project-dependencies/eligible-imports";

import { MaisterError } from "@/lib/errors";
import { atomicWriteBuffer, atomicWriteText } from "@/lib/atomic";
import {
  AGENT_MATERIALIZATION_ROOT_RELATIVE,
  assertSafeAgentMaterializationPath,
} from "@/lib/agents/materialization-manifest";
import {
  materializeCapturedWorkspacePackageSkills,
  materializeWorkspacePackageSkills,
} from "@/lib/capabilities/package-skills";
import { capabilityImports } from "@/lib/db/schema";
import { runtimeFileUrl, runtimePathUrl } from "@/lib/runtime-file-url";

const log = pino({
  name: "capabilities",
  level: process.env.LOG_LEVEL ?? "info",
});

const execFileAsync = promisify(execFile);

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(runtimeFileUrl(p));

    return true;
  } catch {
    return false;
  }
}

// Copy a capability bundle's `skills/` + `agents/` into the worktree's `.claude/`,
// **preferring repo-local copies** at PER-ENTRY granularity: `skills/` holds one
// directory per skill, `agents/` one file per agent. If an entry already exists
// in the worktree it wins WHOLE — the matching bundle entry is skipped entirely,
// never merged into. A per-FILE skip (plain `cp force:false`) would instead union
// a partial repo-local skill dir (its `SKILL.md`) with the bundle's extra files
// (e.g. `references/*.md`), yielding a Frankenstein skill; copying entry-by-entry
// and skipping existing entries avoids that. Returns which subtrees were present
// in the bundle (i.e. a copy was attempted) plus the exact entries MAIster wrote,
// so only generated content can be hidden from the run diff.
type BundleArtifactRequest = Readonly<{
  trees?: readonly ("skills" | "agents")[];
  installedPath: string;
  worktreePath: string;
}>;
type CopiedBundleArtifacts = {
  skills: boolean;
  agents: boolean;
  materializedPaths: string[];
};
type BundleEntryCopier = (source: string, destination: string) => Promise<void>;
type BundleArtifactCopier = (
  args: BundleArtifactRequest,
) => Promise<CopiedBundleArtifacts>;

async function copyBundleArtifacts(
  args: BundleArtifactRequest,
  copyEntry: BundleEntryCopier,
): Promise<CopiedBundleArtifacts> {
  const worktreePath = path.resolve(args.worktreePath);
  const copied = {
    skills: false,
    agents: false,
    materializedPaths: [] as string[],
  };

  for (const sub of args.trees ?? (["skills", "agents"] as const)) {
    const src = fileURLToPath(runtimePathUrl(args.installedPath, sub));

    if (!(await pathExists(src))) continue;

    const dest = path.join(worktreePath, ".claude", sub);

    await mkdir(dest, { recursive: true });

    for (const entry of await readdir(runtimeFileUrl(src))) {
      const destEntry = path.join(dest, entry);

      // Repo-local entry (skill dir / agent file) wins whole — skip it.
      if (await pathExists(destEntry)) continue;

      await copyEntry(fileURLToPath(runtimePathUrl(src, entry)), destEntry);
      copied.materializedPaths.push(destEntry);
    }

    copied[sub] = true;
  }

  log.debug(
    { installedPath: args.installedPath, worktreePath, copied },
    "[capabilities.bundle] copied bundle artifacts into worktree .claude/",
  );

  return copied;
}

export function copyBundleArtifactsToWorktree(
  args: BundleArtifactRequest,
): Promise<CopiedBundleArtifacts> {
  return copyBundleArtifacts(args, (source, destination) =>
    cp(runtimeFileUrl(source), runtimeFileUrl(destination), {
      recursive: true,
      force: false,
      errorOnExist: false,
    }),
  );
}

function copyCapturedBundleArtifactsToWorktree(
  args: BundleArtifactRequest,
): Promise<CopiedBundleArtifacts> {
  return copyBundleArtifacts(args, (source, destination) =>
    cp(runtimeFileUrl(source), runtimeFileUrl(destination), {
      recursive: true,
      force: false,
      errorOnExist: false,
      dereference: false,
      verbatimSymlinks: true,
    }),
  );
}

// Best-effort: mark a tracked file `--skip-worktree` so local edits never show in
// `git status`/diff and are never staged/committed/promoted. A non-git worktree or
// an untracked file is fine — skip silently (hardening, not a precondition).
async function skipWorktree(
  worktreePath: string,
  relFile: string,
): Promise<void> {
  try {
    await execFileAsync(
      "git",
      ["-C", worktreePath, "update-index", "--skip-worktree", relFile],
      { cwd: worktreePath },
    );
  } catch (err) {
    log.debug(
      {
        worktreePath,
        relFile,
        err: err instanceof Error ? err.message : String(err),
      },
      "[capabilities.bundle] skip-worktree skipped",
    );
  }
}

// Give MAIster worktree/branch ownership: patch the worktree's
// `.ai-factory/config.yaml` so AIF never creates its own branch/worktree
// (`git.create_branches:false`). The file is `--skip-worktree`'d first so this
// local override never pollutes the run diff or gets promoted; comments are not
// preserved (irrelevant — the override is never committed).
export async function writeAiFactoryConfigOverride(args: {
  worktreePath: string;
  baseBranch: string;
}): Promise<void> {
  const worktreePath = path.resolve(args.worktreePath);
  const rel = path.join(".ai-factory", "config.yaml");
  const configPath = path.join(worktreePath, rel);

  let existing: Record<string, unknown> = {};

  if (await pathExists(configPath)) {
    await skipWorktree(worktreePath, rel);
    const parsed = parseYaml(await readFile(configPath, "utf8")) as unknown;

    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      existing = parsed as Record<string, unknown>;
    }
  }

  const gitBlock = {
    ...((existing.git as Record<string, unknown> | undefined) ?? {}),
    enabled: true,
    create_branches: false,
    base_branch: args.baseBranch,
  };
  const updated = { ...existing, git: gitBlock };

  await mkdir(path.dirname(configPath), { recursive: true });
  await atomicWriteText(configPath, stringifyYaml(updated));

  log.debug(
    { worktreePath, baseBranch: args.baseBranch },
    "[capabilities.bundle] wrote .ai-factory/config.yaml override",
  );
}

// Materialized worktree content must never be staged or promoted by a downstream
// `git add -A`. `.git/info/exclude` is NOT usable: in a linked worktree it resolves
// to the SHARED common git dir, so it would leak the ignore to every worktree + the
// main checkout. A worktree `.gitignore` is the only per-worktree, `git add -A`-
// robust mechanism — git honors it even when the file is untracked (a fresh
// consumer repo). The `.gitignore` edit itself is `--skip-worktree`'d so it never
// shows in the run diff nor trips the commit gate's clean-tree check; `/.gitignore`
// is self-ignored so an untracked `.gitignore` on a fresh repo can't be swept in.
//
// Do NOT ignore whole adapter roots: a consumer may track its own `.claude/`,
// `.gemini/`, or `.agents/`. Callers pass only paths MAIster actually wrote,
// so repo-owned peers remain visible to Git.
const MATERIALIZED_GITIGNORE_PATTERNS = [
  "/.gitignore",
  "/.ai-factory/config.yaml",
];

function escapeGitignorePathSegment(segment: string): string {
  return segment.replace(/[\\*?\[\]#! ]/g, "\\$&");
}

function materializedGitignorePattern(
  worktreePath: string,
  materializedPath: string,
): string {
  const absolutePath = path.resolve(worktreePath, materializedPath);
  const relativePath = path.relative(worktreePath, absolutePath);

  if (
    relativePath.length === 0 ||
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath) ||
    /[\0\r\n]/.test(relativePath)
  ) {
    throw new Error(
      `materialized gitignore path is outside worktree: ${materializedPath}`,
    );
  }

  return `/${relativePath
    .split(path.sep)
    .map(escapeGitignorePathSegment)
    .join("/")}`;
}

export type WorktreeIgnoreWrite = Readonly<{ sha256: string; mode: number }>;

export async function ensureWorktreeGitignore(
  worktreePath: string,
  materializedPaths: readonly string[] = [],
  expected?: OperationalIntegrityEntry | null,
): Promise<WorktreeIgnoreWrite | undefined> {
  const root = path.resolve(worktreePath);
  const gitignorePath = path.join(
    /* turbopackIgnore: true */ root,
    ".gitignore",
  );
  const info = await lstat(runtimeFileUrl(gitignorePath)).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    },
  );
  const conflict = () =>
    new MaisterError(
      "PRECONDITION",
      "Worktree .gitignore does not match the captured source",
      { details: { reason: "operational_materialization_conflict" } },
    );

  if (info && !info.isFile()) throw conflict();
  const bytes = info ? await readFile(runtimeFileUrl(gitignorePath)) : null;

  // A missing baseline entry and an existing empty file are distinct.
  if (
    expected !== undefined &&
    (expected === null
      ? info !== null
      : !info ||
        !bytes ||
        expected.type !== "file" ||
        expected.mode !== (info.mode & 0o777) ||
        expected.sha256 !== createHash("sha256").update(bytes).digest("hex"))
  )
    throw conflict();
  const existing = bytes?.toString("utf8") ?? "";
  let write: WorktreeIgnoreWrite | undefined;
  const present = new Set(existing.split("\n"));
  const requested = [
    ...MATERIALIZED_GITIGNORE_PATTERNS,
    ...materializedPaths.map((materializedPath) =>
      materializedGitignorePattern(root, materializedPath),
    ),
  ];
  const missing = [...new Set(requested)].filter(
    (pattern) => !present.has(pattern),
  );

  if (missing.length > 0) {
    const sep = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    const block = `${sep}\n# MAIster materialized capability bundle — never tracked or promoted\n${missing.join("\n")}\n`;

    const next = Buffer.concat([bytes ?? Buffer.alloc(0), Buffer.from(block)]);

    await atomicWriteBuffer(gitignorePath, next);
    if (expected !== undefined) {
      write = {
        sha256: createHash("sha256").update(next).digest("hex"),
        mode: 0o666 & ~process.umask(),
      };
    }
  }

  await skipWorktree(root, ".gitignore");

  log.debug(
    { worktreePath: root, added: missing },
    "[capabilities.bundle] ensured worktree .gitignore for materialized content",
  );

  return write;
}

// The full launch-time materialization block, extracted for reuse (ADR-079 §4):
// bundle artifacts land untracked + un-ignored, so `git clean -fd`
// (fresh-attempt rewinds, ADR-082 dirty discard) deletes them and index
// rewrites drop the skip-worktree override state. Idempotent — re-run after
// every such mutation. No-op for projects without Installed imports (a
// non-AIF project never gets a stray config override).
export async function materializeProjectBundlesIntoWorktree(args: {
  runId: string;
  projectId: string;
  delivery?: FlowDeliverySnapshot;
  worktreePath: string;
  baseBranch: string;
  // FIXME(any): dual drizzle-orm peer-dep variants (store idiom).
  db: any;
}): Promise<{ bundles: number }> {
  const installedImports: Array<{ id: string; installedPath: string }> =
    await args.db
      .select({
        id: capabilityImports.id,
        installedPath: capabilityImports.installedPath,
      })
      .from(capabilityImports)
      .where(eligibleProjectImport(args.projectId));

  return materializeBundleSet(
    {
      delivery: args.delivery,
      db: args.db,
      bundles: installedImports,
      runId: args.runId,
      worktreePath: args.worktreePath,
      baseBranch: args.baseBranch,
    },
    copyBundleArtifactsToWorktree,
    materializeWorkspacePackageSkills,
  );
}

export type CapabilityBundleSource = Readonly<{
  id?: string;
  installedPath: string;
}>;

/** Materialize an explicit bundle set; accepted launches supply only verified private captures. */
type BundleSetMaterialization = Readonly<{
  db?: SqlTransaction;
  runId: string;
  delivery?: FlowDeliverySnapshot;
  bundles: ReadonlyArray<CapabilityBundleSource>;
  worktreePath: string;
  baseBranch: string;
}>;

export function materializeCapabilityBundlesIntoWorktree(
  args: BundleSetMaterialization,
): Promise<{ bundles: number }> {
  return materializeBundleSet(
    args,
    copyCapturedBundleArtifactsToWorktree,
    materializeCapturedWorkspacePackageSkills,
  );
}

async function materializeBundleSet(
  args: BundleSetMaterialization,
  copyArtifacts: BundleArtifactCopier,
  publishSkills: typeof materializeWorkspacePackageSkills,
): Promise<{ bundles: number }> {
  if (
    args.bundles.length === 0 &&
    !args.delivery?.packages.some((p) => p.bundleIds.length)
  )
    return { bundles: 0 };

  const worktreePath = await assertSafeAgentMaterializationPath(
    args.worktreePath,
    ".maister/capabilities",
  );
  const materializedPaths: string[] = [];

  if (args.delivery) {
    const sources = [...args.bundles];

    for (const pin of args.delivery.packages) {
      const missing = pin.bundleIds.filter(
        (id) => !sources.some((s) => s.id === id),
      );

      if (!missing.length || !args.db) continue;
      const {
        rows: [install],
      } = await args.db.execute(
        sql`SELECT installed_path AS root FROM package_installs WHERE id=${pin.installId} AND resolved_revision=${pin.revision} AND package_status='Installed'`,
      );

      if (!install || typeof install.root !== "string")
        throw new MaisterError(
          "PRECONDITION",
          `Cannot restore pinned package ${pin.name}@${pin.revision}`,
        );
      for (const id of missing) {
        const member = pin.bundlePaths?.[id];

        if (
          !member ||
          member.split("/").some((c) => !c || c === "." || c === "..")
        )
          throw new MaisterError("PRECONDITION", `Missing pinned bundle ${id}`);
        sources.push({ id, installedPath: path.join(install.root, member) });
      }
    }
    materializedPaths.push(
      ...(await stagePackageSkillInputs({
        cwd: worktreePath,
        runId: args.runId,
        bundles: sources,
        delivery: args.delivery,
      })),
    );
    for (const bundle of sources.filter((source) =>
      args.delivery?.packages.some(
        (p) => source.id && p.bundleIds.includes(source.id),
      ),
    )) {
      const copied = await copyArtifacts({
        installedPath: bundle.installedPath,
        worktreePath,
        trees: ["agents"],
      });

      materializedPaths.push(...copied.materializedPaths);
    }
    materializedPaths.push(
      path.join(worktreePath, ".maister", "capabilities", args.runId),
    );
  } else {
    materializedPaths.push(
      ...(await publishSkills({
        cwd: worktreePath,
        runId: args.runId,
        installedPaths: args.bundles.map((b) => b.installedPath),
      })),
    );
    for (const imp of args.bundles) {
      const copied = await copyArtifacts({
        installedPath: imp.installedPath,
        worktreePath,
      });

      materializedPaths.push(...copied.materializedPaths);
    }
  }
  if (materializedPaths.length)
    materializedPaths.push(
      path.join(worktreePath, AGENT_MATERIALIZATION_ROOT_RELATIVE),
    );
  await writeAiFactoryConfigOverride({
    worktreePath,
    baseBranch: args.baseBranch,
  });
  await ensureWorktreeGitignore(worktreePath, materializedPaths);

  log.debug(
    {
      worktreePath: args.worktreePath,
      bundles: args.bundles.length,
    },
    "[capabilities.bundle] materialized project bundles into worktree",
  );

  return {
    bundles: args.delivery
      ? args.delivery.packages.reduce(
          (count, p) => count + p.bundleIds.length,
          0,
        )
      : args.bundles.length,
  };
}
