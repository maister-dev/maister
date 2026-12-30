import "server-only";

import type { OperationalIntegrityEntry } from "@/lib/run-results/operational-types";
import type { ResolvedSelectedSkill } from "@/lib/capabilities/selected-skills";

import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import pino from "pino";

import {
  type AdapterId,
  getAdapterSupportById,
} from "@/lib/acp-runners/adapter-support";
import { assertAgentId, assertAgentStem } from "@/lib/agents/definition";
import { capabilityMaterializationRootPath } from "@/lib/capabilities/materialize";
import {
  ensureWorktreeGitignore,
  type WorktreeIgnoreWrite,
} from "@/lib/capabilities/materialize-bundle";
import { inlineSkillText } from "@/lib/capabilities/inline-skill";
import { packageSkillSelection } from "@/lib/capabilities/package-skill-selection";
import {
  materializeSelectedPackageSkills,
  materializeWorkspacePackageSkills,
  skillEntries,
  workspacePackageSkillRoot,
} from "@/lib/capabilities/package-skills";
import {
  FLOW_AUTHORING_SKILL_FILES,
  FLOW_AUTHORING_SKILL_ID,
} from "@/lib/flows/authoring-skill";
import {
  AGENT_MATERIALIZATION_ROOT_RELATIVE,
  assertSafeAgentMaterializationPath,
  materializeWithAgentLease,
} from "@/lib/agents/materialization-manifest";
import { atomicWriteText } from "@/lib/atomic";
import { MaisterError } from "@/lib/errors";
import { runtimeFileUrl, runtimePathUrl } from "@/lib/runtime-file-url";

import { packageSkillAlias } from "../../../runtime/package-names";
import {
  packageSkillTreeDigest,
  projectPackageSkillTree,
} from "../../../runtime/package-skill-tree";

const log = pino({
  name: "capabilities",
  level: process.env.LOG_LEVEL ?? "info",
});

type AdapterPackageSkill = Readonly<{
  packageName: string;
  slug: string;
  alias: string;
}>;

export type AdapterHomeResult = {
  /** Redirect env merged into the session's adapterLaunch.env (home-redirect). */
  env: Record<string, string>;
  /** Roots written, for logging / cleanup. */
  materializedRoots: string[];
  gitignoreWrite?: WorktreeIgnoreWrite;
  packageSkills?: readonly AdapterPackageSkill[];
  inlineInstructions?: string;
};

type AdapterCapabilityHomeInput = Readonly<{
  agent: AdapterId;
  worktreePath: string;
  runId: string;
  nodeAttemptId?: string;
  installedPaths: readonly string[];
  /** Verified package owners by installed path. Unowned imports keep their native names. */
  skillPackages?: ReadonlyMap<string, string>;
  selectedSkills?: readonly string[];
  resolvedSelectedSkills?: readonly ResolvedSelectedSkill[];
  namespaceSelectedSkills?: boolean;
  inlineSkill?: string;
  // Injectable for tests; defaults to the host's global codex home.
  codexGlobalHome?: string;
}>;

async function pathExists(p: string): Promise<boolean> {
  try {
    await lstat(runtimeFileUrl(p));

    return true;
  } catch (err) {
    if (isCode(err, "ENOENT")) return false;
    throw err;
  }
}

function isCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { readonly code?: unknown }).code === code
  );
}

async function findOwnedAdapterHome(args: {
  readonly worktreePath: string;
  readonly capabilityRoot: string;
  readonly homePrefix: string;
  readonly ownedByRunPaths: ReadonlySet<string>;
}): Promise<string | null> {
  const candidates = [...args.ownedByRunPaths]
    .map((relativePath) => path.join(args.worktreePath, relativePath))
    .filter(
      (candidate) =>
        path.dirname(candidate) === args.capabilityRoot &&
        path.basename(candidate).startsWith(args.homePrefix),
    )
    .sort();

  for (const candidate of candidates) {
    try {
      const metadata = await lstat(candidate);

      if (metadata.isSymbolicLink()) {
        throw new MaisterError(
          "CONFIG",
          `refusing to reuse symlinked adapter home: ${candidate}`,
        );
      }
      if (metadata.isDirectory()) return candidate;
    } catch (err) {
      if (isCode(err, "ENOENT")) continue;
      throw err;
    }
  }

  return null;
}

/**
 * Materialize a coder subagent definition to the worktree `.claude/agents/<stem>.md`
 * (FR-C4). The shared writer used by both the flow-node binding and scratch
 * (claude-only — other adapters have no subagent surface). The `:` in a
 * package-qualified id is hostile to the `.claude/agents` convention, so the file
 * lands under its STEM. Returns the written path.
 */
export async function materializeSubagentDefinition(args: {
  worktreePath: string;
  runId: string;
  agentId: string;
  source: string;
}): Promise<string> {
  const worktreePath = await assertSafeAgentMaterializationPath(
    args.worktreePath,
    ".claude/agents",
  );
  const agentId = assertAgentId(args.agentId);
  const stem = assertAgentStem(agentId.split(":").at(-1) ?? agentId);
  const targetDir = path.join(worktreePath, ".claude", "agents");
  const targetPath = path.join(targetDir, `${stem}.md`);
  const targetRelativePath = `.claude/agents/${stem}.md`;

  const materialized = await materializeWithAgentLease({
    cwd: worktreePath,
    runId: args.runId,
    materialize: async (ownedPaths, recordIntent, ownedByRunPaths) => {
      const targetExists = await pathExists(targetPath);

      if (targetExists && !ownedByRunPaths.has(targetRelativePath)) {
        if (ownedPaths.has(targetRelativePath)) {
          throw new MaisterError(
            "CONFLICT",
            `subagent definition is leased by another run: ${targetRelativePath}`,
          );
        }
        throw new MaisterError(
          "CONFIG",
          `refusing to overwrite user-owned subagent definition: ${targetRelativePath}`,
        );
      }

      await recordIntent([targetPath]);
      await mkdir(targetDir, { recursive: true });
      await assertSafeAgentMaterializationPath(
        worktreePath,
        targetRelativePath,
      );

      if (targetExists && (await lstat(targetPath)).isSymbolicLink()) {
        throw new MaisterError(
          "CONFIG",
          `refusing to overwrite symlinked subagent definition: ${targetPath}`,
        );
      }

      await atomicWriteText(targetPath, args.source);

      return [targetPath];
    },
  });

  await ensureWorktreeGitignore(worktreePath, materialized);

  return targetPath;
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/**
 * Materialize a project's installed-bundle skills into the per-adapter target
 * (FR-C1/C2) and return the redirect env the spawn must set.
 *
 * - claude (cwd-dir): copy each bundle's `skills/` and `agents/` into the
 *   worktree `.claude/` (the agent auto-discovers from cwd). No redirect env.
 * - gemini (cwd-dir): copy project bundle `skills/` into the worktree
 *   `.gemini/skills/` so Gemini keeps using its native user home/auth and
 *   merges workspace skills through its own settings model. No redirect env.
 * - codex (home-redirect): compose a per-session `CODEX_HOME` — symlink the
 *   global `auth.json`/`config.toml`, symlink each global `~/.codex/skills/*`,
 *   then copy the project bundle skills (**project wins** on name collision).
 *   codex#21907: codex does not auto-read cwd `.codex/skills` yet, hence the
 *   composed home. Returns `{ CODEX_HOME }`.
 * - opencode/mimo (home-redirect): write bundle skills under a per-session home
 *   dir and return the adapter's redirect env. The exact per-agent skills
 *   subpath is T3.5-verified via smoke; this lands the dir + env contract.
 *
 * Single-host assumption: the worktree + `~/.codex` are on the agent host (the
 * current colocated deployment). Multi-host moves this supervisor-side.
 * Operational preparation writes only leased artifacts and preserves source
 * `.gitignore` bytes and Git index state.
 */
export async function materializeOperationalAdapterCapabilityHome(
  args: AdapterCapabilityHomeInput & { readonly runtimePath: string },
): Promise<AdapterHomeResult> {
  return materializeAdapterCapabilities(args, args.runtimePath);
}

/** Delivery worktrees additionally hide generated capability artifacts from Git promotion. */
export async function materializeAdapterCapabilityHome(
  args: AdapterCapabilityHomeInput & {
    readonly expectedGitignore?: OperationalIntegrityEntry | null;
  },
): Promise<AdapterHomeResult> {
  const result = await materializeAdapterCapabilities(args, args.worktreePath);

  if (result.materializedRoots.length > 0) {
    const worktreePath = await assertSafeAgentMaterializationPath(
      args.worktreePath,
      ".maister/capabilities",
    );

    const gitignoreWrite = await ensureWorktreeGitignore(
      worktreePath,
      [
        ...result.materializedRoots,
        path.join(worktreePath, AGENT_MATERIALIZATION_ROOT_RELATIVE),
      ],
      args.expectedGitignore,
    );

    if (gitignoreWrite) return { ...result, gitignoreWrite };
  }

  return result;
}

async function materializeAdapterCapabilities(
  args: AdapterCapabilityHomeInput,
  runtimePath: string,
): Promise<AdapterHomeResult> {
  if (args.resolvedSelectedSkills !== undefined) {
    if (!args.namespaceSelectedSkills) {
      const selectedDigests = new Map<string, string>(
        args.resolvedSelectedSkills.map((skill) => [
          skill.slug,
          skill.treeDigest,
        ]),
      );

      return publishAdapterCapabilities(args, runtimePath, [], selectedDigests);
    }
    const stage = await mkdtemp(path.join(tmpdir(), "maister-package-skills-"));

    try {
      const sources = await projectSelectedAdapterSkills(
        args.resolvedSelectedSkills,
        stage,
      );
      const inline = sources.skills.find(
        ({ slug }) => slug === args.inlineSkill,
      );
      const inlineInstructions = inline
        ? inlineSkillText(
            await readFile(path.join(stage, "skills", inline.alias, "SKILL.md")),
          )
        : undefined;
      const home = await publishAdapterCapabilities(
        {
          ...args,
          installedPaths: sources.installedPaths,
          resolvedSelectedSkills: undefined,
          selectedSkills: sources.skills.map(({ alias }) => alias),
        },
        runtimePath,
        [],
        sources.digests,
      );

      return { ...home, packageSkills: sources.skills, inlineInstructions };
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  if (!args.skillPackages?.size) {
    return publishAdapterCapabilities(args, runtimePath, args.installedPaths);
  }
  // Stage once so the workspace file-tool view and the native runner see the
  // same bytes, while the pinned package and any separate agent files stay intact.
  const stage = await mkdtemp(path.join(tmpdir(), "maister-package-skills-"));

  try {
    const sources = await projectAdapterSkills(args, stage);
    // Read the private projection before publication. Never take instructions
    // from a pre-existing path in the repository or the user's global home.
    const inline = sources.skills.find(({ slug }) => slug === args.inlineSkill);
    const inlineInstructions = inline
      ? inlineSkillText(
          await readFile(path.join(stage, "skills", inline.alias, "SKILL.md")),
        )
      : undefined;
    const home = await publishAdapterCapabilities(
      {
        ...args,
        installedPaths: sources.installedPaths,
        selectedSkills: args.selectedSkills
          ? sources.skills.map(({ alias }) => alias)
          : undefined,
      },
      runtimePath,
      args.installedPaths,
      sources.digests,
    );

    return { ...home, packageSkills: sources.skills, inlineInstructions };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function projectSelectedAdapterSkills(
  selectedSkills: readonly ResolvedSelectedSkill[],
  stage: string,
): Promise<{
  installedPaths: string[];
  skills: AdapterPackageSkill[];
  digests: ReadonlyMap<string, string>;
}> {
  const namesByPackage = new Map<string, Map<string, string>>();

  for (const skill of selectedSkills) {
    const names =
      namesByPackage.get(skill.packageName) ?? new Map<string, string>();

    names.set(skill.slug, packageSkillAlias(skill.packageName, skill.slug));
    namesByPackage.set(skill.packageName, names);
  }

  const digests = new Map<string, string>();
  const skills: AdapterPackageSkill[] = [];

  await mkdir(path.join(stage, "skills"));
  for (const skill of selectedSkills) {
    const names = namesByPackage.get(skill.packageName)!;
    const alias = names.get(skill.slug)!;
    const { sourceDigest, projectedDigest } = await projectPackageSkillTree(
      skill.sourceDir,
      path.join(stage, "skills", alias),
      names,
    );

    if (sourceDigest !== skill.treeDigest) {
      throw new MaisterError(
        "PRECONDITION",
        `Selected skill "${skill.packageName}:${skill.slug}" digest mismatch during projection`,
        { details: { reason: "package_skill_view_integrity" } },
      );
    }
    digests.set(alias, projectedDigest);
    skills.push({ packageName: skill.packageName, slug: skill.slug, alias });
  }

  return { installedPaths: [stage], skills, digests };
}

async function projectAdapterSkills(
  args: AdapterCapabilityHomeInput,
  stage: string,
): Promise<{
  installedPaths: string[];
  skills: AdapterPackageSkill[];
  digests: ReadonlyMap<string, string>;
}> {
  const installedPaths = [stage];
  const sources: {
    source: string;
    packageName: string | null;
    slug: string;
  }[] = [];

  for (const root of args.installedPaths) {
    const packageName = args.skillPackages?.get(root) ?? null;
    const source = path.join(/* turbopackIgnore: true */ root, "skills");

    if (packageName === null) installedPaths.push(root);
    for (const slug of await skillEntries(source))
      sources.push({ source, packageName, slug });
  }

  const selected = packageSkillSelection(sources, args.selectedSkills);
  const digests = new Map<string, string>();
  const skills: AdapterPackageSkill[] = [];

  await mkdir(path.join(stage, "skills"));
  for (const { source, packageName, slug } of sources) {
    if (packageName === null) continue;
    const names = selected.get(packageName);
    const alias = names?.get(slug);

    if (!names || !alias) continue;
    const { projectedDigest } = await projectPackageSkillTree(
      path.join(source, slug),
      path.join(stage, "skills", alias),
      names,
    );

    digests.set(alias, projectedDigest);
    skills.push({ packageName, slug, alias });
  }

  return { installedPaths, skills, digests };
}

async function verifyProjectedSkills(
  root: string,
  digests: ReadonlyMap<string, string>,
): Promise<void> {
  for (const [alias, expected] of digests) {
    const dest = path.join(root, alias);

    if (!(await pathExists(dest))) {
      throw new MaisterError(
        "CONFLICT",
        `Package skill missing after materialization: ${alias}`,
        { details: { reason: "package_skill_view_integrity", slug: alias } },
      );
    }
    if ((await packageSkillTreeDigest(dest)) !== expected)
      throw new MaisterError(
        "CONFLICT",
        `Package skill content conflicts with this session: ${alias}`,
        { details: { reason: "package_skill_view_integrity", slug: alias } },
      );
  }
}

async function publishAdapterCapabilities(
  args: AdapterCapabilityHomeInput,
  runtimePath: string,
  agentPaths: readonly string[],
  digests: ReadonlyMap<string, string> = new Map(),
): Promise<AdapterHomeResult> {
  const skillRoots =
    args.resolvedSelectedSkills !== undefined
      ? await materializeSelectedPackageSkills({
          cwd: args.worktreePath,
          runId: args.runId,
          skills: args.resolvedSelectedSkills,
        })
      : await materializeWorkspacePackageSkills({
          cwd: args.worktreePath,
          runId: args.runId,
          installedPaths: args.installedPaths,
          selectedSkills: args.selectedSkills,
        });

  // The lease result also contains other artifacts previously owned by this Run.
  await verifyProjectedSkills(
    workspacePackageSkillRoot(args.worktreePath, args.runId),
    digests,
  );
  const native = await materializeNativeAdapterCapabilities(
    args,
    runtimePath,
    agentPaths,
    digests,
  );

  return {
    ...native,
    materializedRoots: [...native.materializedRoots, ...skillRoots],
  };
}

/** Copies lease-owned artifacts; the caller owns delivery Git ignore policy. */
async function materializeNativeAdapterCapabilities(
  args: AdapterCapabilityHomeInput,
  runtimePath: string,
  agentPaths: readonly string[],
  digests: ReadonlyMap<string, string>,
): Promise<AdapterHomeResult> {
  const materialization = getAdapterSupportById(args.agent)?.materialization;

  if (!materialization) {
    return { env: {}, materializedRoots: [] };
  }
  const worktreePath = await assertSafeAgentMaterializationPath(
    materialization.mode === "home-redirect" ? runtimePath : args.worktreePath,
    ".maister/capabilities",
  );

  if (materialization.mode === "cwd-dir") {
    let skillCount = 0;
    let subagentCount = 0;
    const copied = await materializeWithAgentLease({
      cwd: worktreePath,
      runId: args.runId,
      materialize: async (
        ownedRelativePaths,
        recordIntent,
        ownedByRunRelativePaths,
      ) => {
        const ownedPaths = new Set(
          [...ownedRelativePaths].map((relativePath) =>
            path.join(worktreePath, relativePath),
          ),
        );
        const ownedByRunPaths = new Set(
          [...ownedByRunRelativePaths].map((relativePath) =>
            path.join(worktreePath, relativePath),
          ),
        );
        const skillsDir = path.join(
          /* turbopackIgnore: true */ worktreePath,
          materialization.dir,
          "skills",
        );

        // ADR-255 (F18): never allow a repo-native skill or peer-run lease to
        // silently shadow an explicitly pinned or namespaced package skill.
        for (const alias of digests.keys()) {
          const dest = path.join(skillsDir, alias);

          if ((await pathExists(dest)) && !ownedByRunPaths.has(dest)) {
            const conflictKind = ownedPaths.has(dest)
              ? "peer-leased skill"
              : "repository skill";
            throw new MaisterError(
              "CONFLICT",
              `Package skill conflicts with a ${conflictKind}: ${alias}`,
              {
                details: {
                  reason: "selected_skill_collision",
                  slug: alias,
                },
              },
            );
          }
        }

        const plannedSkills =
          args.resolvedSelectedSkills !== undefined
            ? await plannedSelectedSkillEntries(
                skillsDir,
                args.resolvedSelectedSkills,
                ownedByRunPaths,
              )
            : await plannedBundleEntries(
                skillsDir,
                args.installedPaths,
                ownedPaths,
                args.selectedSkills,
              );

        for (const alias of digests.keys()) {
          if (!plannedSkills.includes(path.join(skillsDir, alias)))
            throw new MaisterError(
              "CONFLICT",
              `Package skill conflicts with a repository skill: ${alias}`,
              {
                details: {
                  reason: "selected_skill_collision",
                  slug: alias,
                },
              },
            );
        }
        const plannedAgents =
          args.agent === "claude" && args.resolvedSelectedSkills === undefined
            ? await plannedBundleEntries(
                path.join(
                  /* turbopackIgnore: true */ worktreePath,
                  materialization.dir,
                  "agents",
                ),
                agentPaths,
                ownedPaths,
              )
            : [];

        await recordIntent([...plannedSkills, ...plannedAgents]);

        const copiedSkills =
          args.resolvedSelectedSkills !== undefined
            ? await copySelectedSkills(skillsDir, args.resolvedSelectedSkills, {
                ownedPaths: ownedByRunPaths,
                replaceOwnedOnMismatch: true,
              })
            : await copyBundleSkills(skillsDir, args.installedPaths, {
                ownedPaths: digests.size > 0 ? ownedByRunPaths : ownedPaths,
                selectedSkills: args.selectedSkills,
                replaceOwnedOnMismatch: digests.size > 0,
              });

        await verifyProjectedSkills(skillsDir, digests);
        const copiedAgents =
          args.agent === "claude" && args.resolvedSelectedSkills === undefined
            ? await copyBundleAgents(
                path.join(
                  /* turbopackIgnore: true */ worktreePath,
                  materialization.dir,
                  "agents",
                ),
                agentPaths,
                ownedPaths,
              )
            : [];

        skillCount = copiedSkills.length;
        subagentCount = copiedAgents.length;

        return [...copiedSkills, ...copiedAgents];
      },
    });

    log.debug(
      {
        agent: args.agent,
        worktreePath,
        runId: args.runId,
        skillCount,
        subagentCount,
      },
      "[capabilities.adapter-home] materialized cwd adapter package entries",
    );

    return { env: {}, materializedRoots: copied };
  }

  const capabilityRoot = capabilityMaterializationRootPath(
    worktreePath,
    args.runId,
    args.nodeAttemptId,
  );
  const homePrefix = `${materialization.dir}-`;
  let homeRoot = "";

  await materializeWithAgentLease({
    cwd: worktreePath,
    runId: args.runId,
    materialize: async (_ownedPaths, recordIntent, ownedByRunPaths) => {
      const reusableHome = await findOwnedAdapterHome({
        worktreePath,
        capabilityRoot,
        homePrefix,
        ownedByRunPaths,
      });

      homeRoot =
        reusableHome ??
        path.join(capabilityRoot, `${homePrefix}${randomUUID()}`);

      await recordIntent([homeRoot]);

      if (!reusableHome) {
        try {
          await mkdir(capabilityRoot, { recursive: true });
          await mkdir(homeRoot);
        } catch (err) {
          if (isCode(err, "EEXIST")) {
            throw new MaisterError(
              "CONFLICT",
              `adapter capability home already exists: ${homeRoot}`,
            );
          }
          throw err;
        }
      } else {
        // S13 / F18: Verify reused adapter home and its skills/ subdir were not
        // replaced with symlinks or agent-planted config/hooks/agents between turns.
        const skillsPath = path.join(homeRoot, "skills");
        const realHomeRoot = await realpath(homeRoot);
        const skillsStat = await lstat(skillsPath).catch((err: unknown) => {
          if (isCode(err, "ENOENT")) return null;
          throw err;
        });

        if (
          skillsStat &&
          (skillsStat.isSymbolicLink() ||
            !skillsStat.isDirectory() ||
            (await realpath(skillsPath)) !== path.join(realHomeRoot, "skills"))
        ) {
          throw new MaisterError(
            "CONFLICT",
            "Reused adapter home skills directory is not a safe directory",
            { details: { reason: "selected_skill_integrity_failed" } },
          );
        }

        const homeEntries = await readdir(homeRoot);

        for (const entry of homeEntries) {
          const lower = entry.toLowerCase();

          if (lower === "hooks" || lower === "hooks.json" || lower === "agents") {
            throw new MaisterError(
              "CONFLICT",
              `Reused adapter home contains forbidden entry: ${entry}`,
              { details: { reason: "selected_skill_integrity_failed" } },
            );
          }
        }
      }

      const skillsTarget = path.join(homeRoot, "skills");
      let copiedTargets: string[] = [];

      if (args.agent === "codex") {
        await composeCodexHome({
          homeRoot,
          installedPaths: args.installedPaths,
          selectedSkills: args.selectedSkills,
          resolvedSelectedSkills: args.resolvedSelectedSkills,
          codexGlobalHome:
            args.codexGlobalHome ?? path.join(homedir(), ".codex"),
        });
      } else if (args.resolvedSelectedSkills !== undefined) {
        copiedTargets = await copySelectedSkills(
          skillsTarget,
          args.resolvedSelectedSkills,
          { projectWins: true },
        );
      } else {
        await copyBundleSkills(skillsTarget, args.installedPaths, {
          selectedSkills: args.selectedSkills,
          projectWins: digests.size > 0,
        });
      }

      try {
        await verifyProjectedSkills(skillsTarget, digests);
      } catch (err) {
        for (const dest of copiedTargets) {
          await rm(dest, { recursive: true, force: true }).catch(() => {});
        }
        throw err;
      }

      return [homeRoot];
    },
  });

  const env = materialization.redirectEnv
    ? { [materialization.redirectEnv]: homeRoot }
    : {};

  log.debug(
    { agent: args.agent, homeRoot, redirectEnv: materialization.redirectEnv },
    "[capabilities.adapter-home] materialized adapter home",
  );

  return { env, materializedRoots: [homeRoot] };
}

// codex composed home: global symlinks + project skills (project wins).
async function composeCodexHome(args: {
  homeRoot: string;
  installedPaths: readonly string[];
  codexGlobalHome: string;
  selectedSkills?: readonly string[];
  resolvedSelectedSkills?: readonly ResolvedSelectedSkill[];
}): Promise<void> {
  // 1. Symlink global auth + config so the relocated home keeps credentials.
  for (const file of ["auth.json", "config.toml"]) {
    const src = fileURLToPath(runtimePathUrl(args.codexGlobalHome, file));

    if (await pathExists(src)) {
      const dest = fileURLToPath(runtimePathUrl(args.homeRoot, file));

      if (await pathExists(dest)) await rm(dest, { force: true });
      await symlink(src, dest);
    }
  }

  const skillsDir = path.join(args.homeRoot, "skills");

  await mkdir(skillsDir, { recursive: true });

  // 2. Symlink each global skill (restores global parity with claude).
  const globalSkills = path.join(args.codexGlobalHome, "skills");

  for (const entry of await listDir(globalSkills)) {
    if (entry.startsWith(".")) continue;
    const dest = path.join(skillsDir, entry);

    if (await pathExists(dest))
      await rm(dest, { recursive: true, force: true });
    await symlink(path.join(globalSkills, entry), dest);
  }

  // 3. Copy project bundle skills — PROJECT WINS (replace a same-named global).
  if (args.resolvedSelectedSkills !== undefined) {
    await copySelectedSkills(skillsDir, args.resolvedSelectedSkills, {
      projectWins: true,
    });
  } else {
    await copyBundleSkills(skillsDir, args.installedPaths, {
      projectWins: true,
      selectedSkills: args.selectedSkills,
    });
  }
}

async function copySelectedSkills(
  destSkillsDir: string,
  skills: readonly ResolvedSelectedSkill[],
  opts: {
    projectWins?: boolean;
    ownedPaths?: ReadonlySet<string>;
    replaceOwnedOnMismatch?: boolean;
  } = {},
): Promise<string[]> {
  const copied: string[] = [];

  for (const skill of skills) {
    const dest = path.join(destSkillsDir, skill.slug);

    if (await pathExists(dest)) {
      if (opts.ownedPaths?.has(dest)) {
        if (
          opts.replaceOwnedOnMismatch &&
          (await packageSkillTreeDigest(dest).catch(() => null)) !==
            skill.treeDigest
        ) {
          await rm(dest, { recursive: true, force: true });
        } else {
          copied.push(dest);
          continue;
        }
      } else {
        if (!opts.projectWins) {
          throw new MaisterError(
            "CONFLICT",
            `Selected package skill conflicts with existing destination: ${skill.slug}`,
            {
              details: {
                reason: "selected_skill_collision",
                slug: skill.slug,
              },
            },
          );
        }
        await rm(dest, { recursive: true, force: true });
      }
    }
    await mkdir(path.dirname(dest), { recursive: true });
    await cp(skill.sourceDir, dest, {
      recursive: true,
      force: false,
      errorOnExist: false,
    });
    copied.push(dest);
  }

  return copied;
}

async function plannedSelectedSkillEntries(
  destinationDirectory: string,
  skills: readonly ResolvedSelectedSkill[],
  ownedPaths: ReadonlySet<string>,
): Promise<string[]> {
  const planned: string[] = [];

  for (const skill of skills) {
    const destination = path.join(destinationDirectory, skill.slug);

    if (!(await pathExists(destination)) || ownedPaths.has(destination)) {
      planned.push(destination);
    }
  }

  return [...new Set(planned)];
}

// Copy each bundle's `skills/<slug>` into `destSkillsDir`. With `projectWins`,
// an existing entry (e.g. a symlinked global skill) is replaced; otherwise a
// repo-local entry is preserved (matching copyBundleArtifactsToWorktree).
async function copyBundleSkills(
  destSkillsDir: string,
  installedPaths: readonly string[],
  opts: {
    projectWins?: boolean;
    selectedSkills?: readonly string[];
    ownedPaths?: ReadonlySet<string>;
    replaceOwnedOnMismatch?: boolean;
  } = {},
): Promise<string[]> {
  const copied: string[] = [];

  for (const installedPath of installedPaths) {
    const src = path.join(/* turbopackIgnore: true */ installedPath, "skills");

    for (const entry of await listDir(src)) {
      if (
        entry.startsWith(".") ||
        (opts.selectedSkills && !opts.selectedSkills.includes(entry))
      )
        continue;
      const dest = path.join(destSkillsDir, entry);

      if (await pathExists(dest)) {
        if (opts.ownedPaths?.has(dest)) {
          if (opts.replaceOwnedOnMismatch) {
            await rm(dest, { recursive: true, force: true });
          } else {
            copied.push(dest);
            continue;
          }
        } else {
          if (!opts.projectWins) continue;
          await rm(dest, { recursive: true, force: true });
        }
      }

      await mkdir(path.dirname(dest), { recursive: true });
      await cp(path.join(src, entry), dest, {
        recursive: true,
        force: false,
        errorOnExist: false,
      });
      copied.push(dest);
    }
  }

  return copied;
}

async function plannedBundleEntries(
  destinationDirectory: string,
  installedPaths: readonly string[],
  ownedPaths: ReadonlySet<string>,
  selectedSkills?: readonly string[],
): Promise<string[]> {
  const planned: string[] = [];

  for (const installedPath of installedPaths) {
    const sourceDirectory = path.join(
      installedPath,
      path.basename(destinationDirectory),
    );

    for (const entry of await listDir(sourceDirectory)) {
      if (
        entry.startsWith(".") ||
        (selectedSkills && !selectedSkills.includes(entry))
      )
        continue;
      const destination = path.join(destinationDirectory, entry);

      if (!(await pathExists(destination)) || ownedPaths.has(destination)) {
        planned.push(destination);
      }
    }
  }

  return [...new Set(planned)];
}

async function copyBundleAgents(
  destAgentsDir: string,
  installedPaths: readonly string[],
  ownedPaths: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const copied: string[] = [];

  for (const installedPath of installedPaths) {
    const src = path.join(/* turbopackIgnore: true */ installedPath, "agents");

    for (const entry of await listDir(src)) {
      if (entry.startsWith(".")) continue;
      const dest = path.join(destAgentsDir, entry);

      if (await pathExists(dest)) {
        if (ownedPaths.has(dest)) copied.push(dest);
        continue;
      }

      await mkdir(path.dirname(dest), { recursive: true });
      await cp(path.join(src, entry), dest, {
        recursive: true,
        force: false,
        errorOnExist: false,
      });
      copied.push(dest);
    }
  }

  return copied;
}

/**
 * M36 Phase 5 (ADR-097) T5.3: seed the in-memory `flow-authoring` skill into a
 * docked local-package assistant session's per-adapter skill target, so the
 * agent discovers it as `/flow-authoring`. The assistant carries NO project
 * catalog and NO installed bundles, so this is the ONLY skill materialization on
 * its path. Stages the skill as a synthetic single-skill bundle in a tmp dir
 * (claude/gemini/agy → cwd skills, codex/opencode/mimo → composed home +
 * redirect env where required) without mutating `<worktreePath>/.gitignore`,
 * because `ensureLocalPackageGitExclude` already excludes `.maister/` and all
 * `cwd-dir` adapter roots via `.git/info/exclude`. Returns the redirect env to
 * merge into the session's adapterLaunch.
 */
export async function materializeFlowAuthoringSkill(args: {
  agent: AdapterId;
  worktreePath: string;
  runId: string;
}): Promise<AdapterHomeResult> {
  const stageRoot = await mkdtemp(
    path.join(tmpdir(), `maister-${FLOW_AUTHORING_SKILL_ID}-`),
  );

  try {
    for (const file of FLOW_AUTHORING_SKILL_FILES) {
      const target = path.join(stageRoot, file.relativePath);

      await mkdir(path.dirname(target), { recursive: true });
      await atomicWriteText(target, file.content);
    }

    const input = {
      agent: args.agent,
      worktreePath: args.worktreePath,
      runId: args.runId,
      installedPaths: [stageRoot],
    };

    // Local package `.git/info/exclude` (ensureLocalPackageGitExclude) already
    // covers `.maister/` and all `cwd-dir` adapter roots (`.claude/`, `.gemini/`,
    // `.agents/`), so avoid creating/mutating a tracked/untracked `.gitignore`
    // inside Studio local-package working dirs.
    return await materializeAdapterCapabilities(input, args.worktreePath);
  } finally {
    await rm(stageRoot, { recursive: true, force: true }).catch((err) =>
      log.debug(
        { stageRoot, err: err instanceof Error ? err.message : String(err) },
        "[capabilities.adapter-home] flow-authoring stage cleanup skipped",
      ),
    );
  }
}
