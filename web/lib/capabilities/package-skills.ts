import "server-only";

import type {
  FlowDeliverySnapshot,
  PackageSkillWitness,
} from "./package-delivery";
import type { ResolvedSelectedSkill } from "./selected-skills";

import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

import pino from "pino";

import {
  agentMaterializationPathsForRun,
  assertSafeAgentMaterializationPath,
  materializeWithAgentLease,
} from "@/lib/agents/materialization-manifest";
import { capabilityMaterializationRootPath } from "@/lib/capabilities/materialize";
import { SLUG_PATTERN } from "@/lib/capabilities/token-normalizer";
import { MaisterError } from "@/lib/errors";

import { packageSkillAlias } from "../../../runtime/package-names";
import {
  confinedPackageSkillPath,
  packageSkillTreeDigest,
  projectedPackageSkillDigests,
  projectPackageSkillTree,
  type PackageSkillView,
} from "../../../runtime/package-skill-tree";

const log = pino({
  name: "package-skills",
  level: process.env.LOG_LEVEL ?? "info",
});

type WorkspaceSkillProjection = Readonly<{
  cwd: string;
  runId: string;
  installedPaths: readonly string[];
  selectedSkills?: readonly string[];
}>;

const capturedBundlePrefix = ".bundle-";
const capturedBundleName = /^\.bundle-\d+$/u;

export function workspacePackageSkillRoot(cwd: string, runId: string): string {
  return path.join(
    capabilityMaterializationRootPath(cwd, runId),
    "package-skills",
  );
}

async function entryStat(
  file: string,
): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(/* turbopackIgnore: true */ file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function skillEntries(root: string): Promise<string[]> {
  const metadata = await entryStat(root);

  if (!metadata) return [];
  if (!metadata.isDirectory())
    throw new MaisterError(
      "CONFIG",
      `Package skills path is not a directory: ${root}`,
    );

  const entries = await readdir(root, { withFileTypes: true });
  const skills: string[] = [];

  for (const entry of entries) {
    if (!SLUG_PATTERN.test(entry.name) || !entry.isDirectory()) continue;
    const file = path.join(root, entry.name, "SKILL.md");
    const skill = await entryStat(file);

    if (!skill) continue;
    if (!skill.isFile())
      throw new MaisterError(
        "CONFIG",
        `Packaged skill is not a regular file: ${file}`,
      );
    skills.push(entry.name);
  }

  return skills.sort();
}

/** Publish only package skill directories inside the session's file-tool root. */
export async function materializeWorkspacePackageSkills(
  args: WorkspaceSkillProjection,
): Promise<string[]> {
  const skills = new Map<string, string>();

  for (const installedPath of args.installedPaths) {
    const source = path.join(/* turbopackIgnore: true */ installedPath, "skills");

    for (const slug of await skillEntries(source)) {
      if (args.selectedSkills && !args.selectedSkills.includes(slug)) continue;
      if (!skills.has(slug)) skills.set(slug, path.join(source, slug));
    }
  }

  for (const slug of args.selectedSkills ?? []) {
    if (!skills.has(slug))
      throw new MaisterError(
        "CONFIG",
        `Selected package skill is missing: ${slug}`,
      );
  }
  if (skills.size === 0) return [];

  return publishSkillProjection(args, async (root) => {
    for (const [slug, source] of skills) {
      await cp(source, path.join(root, slug), {
        recursive: true,
        force: false,
        errorOnExist: true,
        filter: async (file) => {
          const metadata = await lstat(file);

          if (metadata.isFile() || metadata.isDirectory()) return true;
          throw new MaisterError(
            "CONFIG",
            `Packaged skill contains a symlink or special file: ${file}`,
          );
        },
      });
    }
  });
}

/** Preserve the layout of private bundles whose bytes and links the launch owner has verified. */
export async function materializeCapturedWorkspacePackageSkills(
  args: WorkspaceSkillProjection,
): Promise<string[]> {
  const bundles: string[] = [];

  for (const source of args.installedPaths) {
    if (
      (await skillEntries(path.join(/* turbopackIgnore: true */ source, "skills")))
        .length > 0
    )
      bundles.push(source);
  }
  if (bundles.length === 0) return [];

  return publishSkillProjection(args, async (root) => {
    for (const [index, source] of bundles.entries()) {
      const destination = path.join(root, `${capturedBundlePrefix}${index}`);

      await mkdir(destination);
      for (const tree of ["skills", "agents"] as const) {
        const entry = path.join(/* turbopackIgnore: true */ source, tree);
        const metadata = await entryStat(entry);

        if (!metadata) continue;
        if (!metadata.isDirectory())
          throw new MaisterError(
            "CONFIG",
            `Captured bundle path is not a directory: ${entry}`,
          );
        await cp(entry, path.join(destination, tree), {
          recursive: true,
          dereference: false,
          verbatimSymlinks: true,
          force: false,
          errorOnExist: true,
          filter: async (file) => {
            const captured = await entryStat(file);

            if (
              captured?.isFile() ||
              captured?.isDirectory() ||
              captured?.isSymbolicLink()
            )
              return true;
            throw new MaisterError(
              "CONFIG",
              `Captured bundle entry is missing or a special file: ${file}`,
            );
          },
        });
      }
    }
  });
}

async function publishSkillProjection(
  { cwd: worktree, runId }: Pick<WorkspaceSkillProjection, "cwd" | "runId">,
  copy: (root: string) => Promise<void>,
  subpath?: string,
): Promise<string[]> {
  const cwd = await assertSafeAgentMaterializationPath(
    worktree,
    ".maister/capabilities",
  );
  const root = subpath
    ? path.join(capabilityMaterializationRootPath(cwd, runId), subpath)
    : workspacePackageSkillRoot(cwd, runId);
  const relative = path.relative(cwd, root);

  return materializeWithAgentLease({
    cwd,
    runId,
    materialize: async (_owned, recordIntent, ownedByRun) => {
      if (await entryStat(root)) {
        await assertSafeAgentMaterializationPath(cwd, relative);
        if (!ownedByRun.has(relative))
          throw new MaisterError(
            "CONFLICT",
            `Packaged skill projection already exists without this run's lease: ${relative}`,
          );

        return [root];
      }

      await recordIntent([root]);
      await mkdir(path.dirname(root), { recursive: true });
      await assertSafeAgentMaterializationPath(
        cwd,
        path.relative(cwd, path.dirname(root)),
      );
      const staged = await mkdtemp(root + ".staging-");

      try {
        await copy(staged);
        await rename(staged, root);
      } finally {
        await rm(staged, { recursive: true, force: true });
      }
      log.debug(
        { runId },
        "packaged skills materialized within session workspace",
      );

      return [root];
    },
  });
}

export async function workspacePackageSkillsPrompt(
  cwd: string,
  runId: string,
  nodeAttemptId?: string,
  selectedSkills?: readonly Pick<PackageSkillWitness, "slug" | "alias">[],
): Promise<string> {
  const root = path.join(
    capabilityMaterializationRootPath(cwd, runId, nodeAttemptId),
    "package-skills",
  );
  const relative = path.relative(cwd, root);

  if (!(await entryStat(root))) return "";
  if (!(await agentMaterializationPathsForRun(cwd, runId)).includes(relative))
    return "";
  await assertSafeAgentMaterializationPath(cwd, relative);
  const skills = new Map(
    (await skillEntries(root)).map((slug) => [
      slug,
      `${relative}/${slug}/SKILL.md`,
    ]),
  );
  const captured = (await readdir(root, { withFileTypes: true }))
    .filter(
      (entry) => entry.isDirectory() && capturedBundleName.test(entry.name),
    )
    .sort(
      (left, right) =>
        Number(left.name.slice(capturedBundlePrefix.length)) -
        Number(right.name.slice(capturedBundlePrefix.length)),
    );

  for (const { name } of captured) {
    for (const slug of await skillEntries(path.join(root, name, "skills"))) {
      if (!skills.has(slug))
        skills.set(slug, `${relative}/${name}/skills/${slug}/SKILL.md`);
    }
  }

  skills.delete("memory-authoring");
  for (const { slug, alias } of selectedSkills ?? [])
    if (slug === "memory-authoring" && alias) skills.delete(alias);
  if (skills.size === 0) return "";

  return [
    "## Packaged skills",
    "When the task or agent instructions require a packaged skill, read its SKILL.md using the workspace-relative path below. Use this copy for the packaged instructions and resolve its companion files relative to SKILL.md.",
    ...Array.from(skills, ([slug, file]) => `- ${slug}: \`${file}\``),
  ].join("\n");
}

export function appendPackageSkillsPrompt(
  prompt: string,
  skillsPrompt: string,
): string {
  return skillsPrompt ? `${prompt}\n\n${skillsPrompt}` : prompt;
}

function bundleKey(id: string): string {
  return createHash("sha256").update(id).digest("hex");
}

/** This Run-only staging area is outside every adapter's native discovery directories. */
export function stagePackageSkillInputs(args: {
  cwd: string;
  runId: string;
  delivery: FlowDeliverySnapshot;
  bundles: readonly { id?: string; installedPath: string }[];
}): Promise<string[]> {
  return publishSkillProjection(
    args,
    async (root) => {
      for (const id of args.delivery.packages.flatMap((p) => p.bundleIds)) {
        const bundle = args.bundles.find((b) => b.id === id);

        if (!bundle)
          throw new MaisterError(
            "PRECONDITION",
            `Pinned capability bundle ${id} is unavailable`,
          );
        const source = path.join(/* turbopackIgnore: true */ bundle.installedPath, "skills");

        if (!(await entryStat(source))) continue;
        const bundleRoot = await realpath(bundle.installedPath);

        await cp(source, path.join(root, bundleKey(id)), {
          recursive: true,
          dereference: true,
          filter: async (file) => {
            const target = await confinedPackageSkillPath(bundleRoot, file);
            const stat = await lstat(target);

            if (!stat.isFile() && !stat.isDirectory())
              throw new MaisterError(
                "CONFIG",
                "Package skill companion must be a regular file or directory",
              );

            return true;
          },
        });
      }
    },
    "package-inputs",
  );
}

function pinnedSkillChanged(skill: PackageSkillWitness): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    `Pinned skill bytes changed: ${skill.packageName}:${skill.slug}`,
  );
}

/** Publish one flat discovery directory for this attempt, with the same origins as the prompt index. */
export async function materializePackageSessionSkills(args: {
  cwd: string;
  runId: string;
  nodeAttemptId: string;
  delivery: FlowDeliverySnapshot;
  skills: readonly PackageSkillWitness[];
}): Promise<string[]> {
  if (!/^[a-zA-Z0-9_-]+$/.test(args.nodeAttemptId))
    throw new MaisterError("CONFIG", "Invalid node attempt identity");
  const aliases = new Map<string, Map<string, string>>();
  const sources = new Map<string, string>();
  const expected = new Map<string, string>();

  for (const skill of args.skills) {
    const name = skill.alias ?? skill.slug;
    const pin = args.delivery.packages.find(
      (p) => p.installId === skill.installId,
    );

    if (
      !SLUG_PATTERN.test(skill.slug) ||
      sources.has(name) ||
      pin?.name !== skill.packageName ||
      (skill.alias !== undefined &&
        (!skill.digest ||
          skill.alias !== packageSkillAlias(pin.name, skill.slug)))
    )
      throw new MaisterError("CONFIG", "Invalid package skill ref");
    if (skill.alias) {
      const own = aliases.get(skill.installId) ?? new Map<string, string>();

      own.set(skill.slug, skill.alias);
      aliases.set(skill.installId, own);
    }
    const matches: string[] = [];

    for (const bundle of pin.bundleIds) {
      const candidate = path.join(
        capabilityMaterializationRootPath(args.cwd, args.runId),
        "package-inputs",
        bundleKey(bundle),
        skill.slug,
      );

      await assertSafeAgentMaterializationPath(
        args.cwd,
        path.relative(args.cwd, candidate),
      );
      if ((await entryStat(path.join(candidate, "SKILL.md")))?.isFile())
        matches.push(candidate);
    }
    if (matches.length !== 1)
      throw new MaisterError(
        "PRECONDITION",
        `Expected one pinned source for ${skill.packageName}:${skill.slug}, found ${matches.length}`,
      );
    sources.set(name, matches[0]!);
  }

  const paths = await publishSkillProjection(
    args,
    async (root) => {
      for (const skill of args.skills) {
        const source = sources.get(skill.alias ?? skill.slug)!;

        if (skill.alias) {
          const digests = await projectPackageSkillTree(
            source,
            path.join(root, skill.alias),
            aliases.get(skill.installId)!,
          );

          if (digests.sourceDigest !== skill.digest)
            throw pinnedSkillChanged(skill);
          expected.set(skill.alias, digests.projectedDigest);
          continue;
        }
        await cp(source, path.join(root, skill.slug), {
          recursive: true,
          filter: async (file) => {
            const stat = await lstat(file);

            if (!stat.isFile() && !stat.isDirectory())
              throw new MaisterError(
                "PRECONDITION",
                "Pinned skill contains a replaced path",
              );

            return true;
          },
        });
      }
    },
    path.join(args.nodeAttemptId, "package-skills"),
  );
  const root = path.join(
    capabilityMaterializationRootPath(args.cwd, args.runId, args.nodeAttemptId),
    "package-skills",
  );
  const names = (await readdir(root)).sort();

  if (JSON.stringify(names) !== JSON.stringify([...sources.keys()].sort()))
    throw new MaisterError(
      "PRECONDITION",
      "The pinned skill selection changed before dispatch",
    );
  for (const skill of args.skills) {
    const name = skill.alias ?? skill.slug;
    let digest = skill.alias ? expected.get(name) : skill.digest;

    if (skill.alias && !digest) {
      const rebuilt = await projectedPackageSkillDigests(
        sources.get(name)!,
        aliases.get(skill.installId)!,
      );

      if (rebuilt.sourceDigest !== skill.digest)
        throw pinnedSkillChanged(skill);
      digest = rebuilt.projectedDigest;
    }
    if (
      digest &&
      (await packageSkillTreeDigest(path.join(root, name))) !== digest
    )
      throw pinnedSkillChanged(skill);
  }

  return paths;
}

export async function witnessPackageSkillView(
  cwd: string,
  runId: string,
  attemptId: string,
  settingsPath: string | null,
): Promise<PackageSkillView> {
  return {
    skillsDigest: await packageSkillTreeDigest(
      path.join(
        capabilityMaterializationRootPath(cwd, runId, attemptId),
        "package-skills",
      ),
    ),
    ...(settingsPath
      ? {
          settingsDigest: createHash("sha256")
            .update(await readFile(settingsPath))
            .digest("hex"),
        }
      : {}),
  };
}

const FORBIDDEN_MATERIALIZED_SKILL_NAMES = new Set([
  "hooks",
  "hooks.json",
  "agents",
]);

/**
 * ADR-255 (P6/DAD-04 + DAD-05): materializes ONLY verified selected skill
 * directories into the session's owned workspace skill projection without
 * copying any sibling package's `agents/` or `hooks/`, verifying exact tree
 * digest equality after atomic publication.
 */
export async function materializeSelectedPackageSkills(args: {
  cwd: string;
  runId: string;
  skills: readonly ResolvedSelectedSkill[];
}): Promise<string[]> {
  if (args.skills.length === 0) return [];
  const seenSlugs = new Set<string>();

  for (const skill of args.skills) {
    if (!SLUG_PATTERN.test(skill.slug)) {
      throw new MaisterError("CONFIG", `Invalid selected skill slug: ${skill.slug}`);
    }
    if (seenSlugs.has(skill.slug)) {
      throw new MaisterError("CONFIG", `Duplicate selected skill slug: ${skill.slug}`);
    }
    seenSlugs.add(skill.slug);
  }

  const paths = await publishSkillProjection(args, async (root) => {
    for (const skill of args.skills) {
      await cp(skill.sourceDir, path.join(root, skill.slug), {
        recursive: true,
        force: false,
        errorOnExist: true,
        filter: async (file) => {
          const base = path.basename(file);

          if (file !== skill.sourceDir && FORBIDDEN_MATERIALIZED_SKILL_NAMES.has(base.toLowerCase())) {
            throw new MaisterError(
              "CONFIG",
              `Refusing to materialize forbidden skill entry "${base}"`,
              { details: { reason: "selected_skill_unsafe_content" } },
            );
          }
          const metadata = await lstat(file);

          if (metadata.isFile() || metadata.isDirectory()) return true;
          throw new MaisterError(
            "CONFIG",
            `Selected package skill contains a symlink or special file: ${base}`,
            { details: { reason: "selected_skill_unsafe_content" } },
          );
        },
      });
    }
  });

  const materializedRoot = workspacePackageSkillRoot(args.cwd, args.runId);
  const digests: Record<string, string> = {};

  for (const skill of args.skills) {
    const dest = path.join(materializedRoot, skill.slug);
    const actualDigest = await packageSkillTreeDigest(dest);

    if (actualDigest !== skill.treeDigest) {
      log.error(
        {
          runId: args.runId,
          packageName: skill.packageName,
          slug: skill.slug,
          expectedDigest: skill.treeDigest,
          actualDigest,
        },
        "selected-package-skill-digest-refusal",
      );
      throw new MaisterError(
        "PRECONDITION",
        `Selected skill "${skill.packageName}:${skill.slug}" digest mismatch after materialization`,
        { details: { reason: "package_skill_view_integrity" } },
      );
    }
    digests[skill.slug] = actualDigest;
  }

  log.debug(
    {
      runId: args.runId,
      skillCount: args.skills.length,
      digests,
    },
    "selected-package-skills-materialized",
  );

  return paths;
}
