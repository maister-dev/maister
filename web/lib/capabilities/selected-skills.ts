import "server-only";

import type {
  AttachedPackagesAndReadyImports,
  AvailableProjectPackageSkill,
  ResolveAgentSelectedSkillsInput,
  ResolvedSelectedSkill,
  SelectedSkillDriftEntry,
  SelectedSkillsResolution,
} from "./selected-skills-types";
import type { SqlTransaction } from "@/lib/db/sql-types";

import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";

import { sql } from "drizzle-orm";
import pino from "pino";

import { MaisterError } from "@/lib/errors";

import {
  ADDRESSED_PACKAGE_SKILL_SLUG,
  packageSkillTreeDigest,
} from "../../../runtime/package-skill-tree";

import {
  addInheritedSkillCandidate,
  classifyInheritedSkillValidationError,
  finalizeInheritedSkillResolution,
  isTrustedInstalledPackage,
  resolveExplicitSelectedSkillPins,
  resolveTrustedProviderAttachment,
  sortAvailableProjectPackageSkills,
} from "./selected-skills-resolve";
import {
  attachedPackageRowSchema,
  readyImportRowSchema,
} from "./selected-skills-types";

export type {
  AvailableProjectPackageSkill,
  ResolvedSelectedSkill,
  SelectedSkillDriftEntry,
  SelectedSkillsMode,
  SelectedSkillsResolution,
} from "./selected-skills-types";

const log = pino({
  name: "agent-selected-skills",
  level: process.env.LOG_LEVEL ?? "info",
});

const FORBIDDEN_SKILL_ENTRIES = new Set(["hooks", "hooks.json", "agents"]);

function withinRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);

  return (
    rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}

async function safeLstat(
  target: string,
): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(/* turbopackIgnore: true */ target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Validates that a selected skill directory contains ONLY regular files and
 * subdirectories confined within `skillDir`, has a regular `SKILL.md`, and
 * contains zero unauthorized `hooks/`, `hooks.json`, `agents/`, symlinks, or
 * path escapes. Returns its deterministic SHA-256 tree digest.
 */
export async function assertSafeSelectedSkillDirectory(
  bundleRoot: string,
  skillDir: string,
): Promise<string> {
  const dirStat = await safeLstat(skillDir);

  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new MaisterError(
      "PRECONDITION",
      `Selected package skill directory is missing or not a directory`,
      { details: { reason: "selected_skill_missing" } },
    );
  }

  const realBundle = await realpath(/* turbopackIgnore: true */ bundleRoot);
  const realSkill = await realpath(/* turbopackIgnore: true */ skillDir);

  if (!withinRoot(realBundle, realSkill)) {
    throw new MaisterError(
      "CONFIG",
      "Selected package skill resolves outside its pinned bundle root",
      { details: { reason: "selected_skill_unsafe_content" } },
    );
  }

  const skillFileStat = await safeLstat(path.join(realSkill, "SKILL.md"));

  if (
    !skillFileStat ||
    !skillFileStat.isFile() ||
    skillFileStat.isSymbolicLink()
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Selected package skill is missing regular SKILL.md",
      { details: { reason: "selected_skill_missing" } },
    );
  }

  async function scan(currentDir: string): Promise<boolean> {
    const entries = await readdir(/* turbopackIgnore: true */ currentDir, {
      withFileTypes: true,
    });
    let hasFiles = false;

    for (const entry of entries) {
      if (FORBIDDEN_SKILL_ENTRIES.has(entry.name.toLowerCase())) {
        throw new MaisterError(
          "CONFIG",
          `Selected package skill contains forbidden entry "${entry.name}"`,
          { details: { reason: "selected_skill_unsafe_content" } },
        );
      }
      const entryPath = path.join(currentDir, entry.name);
      const stat = await lstat(/* turbopackIgnore: true */ entryPath);

      if (stat.isSymbolicLink()) {
        throw new MaisterError(
          "CONFIG",
          `Selected package skill contains a symlink (${entry.name}); symlinks are not permitted in pinned skill trees`,
          { details: { reason: "selected_skill_unsafe_content" } },
        );
      }
      if (stat.isDirectory()) {
        const resolvedChild = await realpath(
          /* turbopackIgnore: true */ entryPath,
        );

        if (!withinRoot(realSkill, resolvedChild)) {
          throw new MaisterError(
            "CONFIG",
            "Selected package skill subdirectory escapes skill root",
            { details: { reason: "selected_skill_unsafe_content" } },
          );
        }
        const childHasFiles = await scan(entryPath);

        if (!childHasFiles) {
          throw new MaisterError(
            "CONFIG",
            `Selected package skill contains empty directory "${entry.name}", which cannot be represented identically across local and addressed captures`,
            { details: { reason: "selected_skill_unsafe_content" } },
          );
        }
        hasFiles = true;
      } else if (!stat.isFile()) {
        throw new MaisterError(
          "CONFIG",
          `Selected package skill contains a special file (${entry.name})`,
          { details: { reason: "selected_skill_unsafe_content" } },
        );
      } else {
        hasFiles = true;
      }
    }

    return hasFiles;
  }

  await scan(realSkill);

  return packageSkillTreeDigest(realSkill);
}

export async function loadAttachedPackagesAndReadyImports(
  db: SqlTransaction,
  projectId: string,
): Promise<AttachedPackagesAndReadyImports> {
  const [attachmentResult, readyImportResult] = await Promise.all([
    db.execute(sql`
      SELECT a.id AS "attachmentId",
             a.package_name AS "packageName",
             i.id AS "packageInstallId",
             i.resolved_revision AS "resolvedRevision",
             i.package_status AS "packageStatus",
             i.trust_status AS "trustStatus"
      FROM project_package_attachments a
      JOIN package_installs i ON i.id = a.package_install_id
      WHERE a.project_id = ${projectId}
      ORDER BY a.package_name
    `),
    db.execute(sql`
      SELECT b.id AS "importId",
             b.capability_ref_id AS "bundleId",
             b.package_install_id AS "packageInstallId",
             b.resolved_revision AS "resolvedRevision",
             b.installed_path AS "installedPath"
      FROM capability_imports b
      JOIN project_ready_capability_imports(${projectId}) ready ON ready.id = b.id
      WHERE ready.catalog_enabled
        AND b.package_install_id IS NOT NULL
      ORDER BY b.capability_ref_id, b.id
    `),
  ]);

  return {
    attachments: attachmentResult.rows.map((row) =>
      attachedPackageRowSchema.parse(row),
    ),
    readyImports: readyImportResult.rows.map((row) =>
      readyImportRowSchema.parse(row),
    ),
  };
}

/**
 * Lists all selectable skills from trusted attached package releases whose
 * capability bundle is catalog-enabled in `project_ready_capability_imports`.
 * Unsafe skills (containing hooks, agents, symlinks, or path escapes) are
 * excluded from the offerable catalog.
 */
export async function listAvailableProjectPackageSkills(
  db: SqlTransaction,
  projectId: string,
  source?: AttachedPackagesAndReadyImports,
): Promise<AvailableProjectPackageSkill[]> {
  const { attachments, readyImports } =
    source ?? (await loadAttachedPackagesAndReadyImports(db, projectId));
  const trustedByInstall = new Map(
    attachments
      .filter(isTrustedInstalledPackage)
      .map((att) => [att.packageInstallId, att] as const),
  );
  const available: AvailableProjectPackageSkill[] = [];

  for (const imp of readyImports) {
    const att = trustedByInstall.get(imp.packageInstallId);

    if (!att) continue;
    const skillsRoot = path.join(
      /* turbopackIgnore: true */ imp.installedPath,
      "skills",
    );
    const rootStat = await safeLstat(skillsRoot);

    if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink())
      continue;

    const entries = await readdir(/* turbopackIgnore: true */ skillsRoot, {
      withFileTypes: true,
    });

    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (
        !entry.isDirectory() ||
        !ADDRESSED_PACKAGE_SKILL_SLUG.test(entry.name)
      )
        continue;
      const skillDir = path.join(skillsRoot, entry.name);

      try {
        const treeDigest = await assertSafeSelectedSkillDirectory(
          imp.installedPath,
          skillDir,
        );

        available.push({
          packageName: att.packageName,
          attachmentId: att.attachmentId,
          packageInstallId: att.packageInstallId,
          resolvedRevision: att.resolvedRevision,
          bundleId: imp.bundleId,
          bundleImportId: imp.importId,
          slug: entry.name,
          sourceDir: skillDir,
          treeDigest,
        });
      } catch (error) {
        log.warn(
          {
            projectId,
            packageName: att.packageName,
            bundleId: imp.bundleId,
            slug: entry.name,
            reason:
              error instanceof MaisterError
                ? error.details?.reason
                : "unsafe_skill",
          },
          "skipped-unsafe-package-skill-from-catalog",
        );
      }
    }
  }

  return sortAvailableProjectPackageSkills(available);
}

/**
 * Resolves and validates an agent attachment's effective selected skills.
 *
 * - Inheritance (`selectedSkillPins === null`): preserves provider package
 *   semantics including omitted=all vs explicit empty `[]`.
 * - Explicit selection (`selectedSkillPins !== null`): resolves each pin
 *   strictly against attached trusted releases and catalog-enabled
 *   `project_ready_capability_imports` to its exact tree digest.
 * - `mode: "inspect"` returns structured drift diagnostics for UI/preview;
 *   `mode: "enforce"` throws typed `MaisterError` before save/execution.
 */
export async function resolveAgentSelectedSkills(
  db: SqlTransaction,
  input: ResolveAgentSelectedSkillsInput,
  source?: AttachedPackagesAndReadyImports,
): Promise<SelectedSkillsResolution> {
  const {
    projectId,
    agentId,
    providerPackageName,
    providerPackageInstallId,
    declaredSkills,
    selectedSkillPins,
    mode,
  } = input;

  const { attachments, readyImports } =
    source ?? (await loadAttachedPackagesAndReadyImports(db, projectId));

  // Inheritance mode (selectedSkillPins === null)
  if (selectedSkillPins === null) {
    if (declaredSkills !== undefined && declaredSkills.length === 0) {
      log.info(
        {
          projectId,
          agentId,
          mode: "inherited_empty",
          selectedCount: 0,
          driftCount: 0,
        },
        "agent-selected-skills-resolved",
      );

      return { mode: "inherited_empty", resolved: [], drift: [] };
    }

    const providerAttachment = resolveTrustedProviderAttachment({
      projectId,
      agentId,
      providerPackageName,
      providerPackageInstallId,
      attachments,
      mode,
    });
    const resolvedBySlug = new Map<string, ResolvedSelectedSkill>();
    const drift: SelectedSkillDriftEntry[] = [];

    if (providerAttachment) {
      const providerImports = readyImports.filter(
        (imp) => imp.packageInstallId === providerPackageInstallId,
      );

      for (const imp of providerImports) {
        const skillsRoot = path.join(
          /* turbopackIgnore: true */ imp.installedPath,
          "skills",
        );
        const rootStat = await safeLstat(skillsRoot);

        if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink())
          continue;
        const entries = await readdir(/* turbopackIgnore: true */ skillsRoot, {
          withFileTypes: true,
        });

        for (const entry of entries.sort((a, b) =>
          a.name.localeCompare(b.name),
        )) {
          if (
            !entry.isDirectory() ||
            !ADDRESSED_PACKAGE_SKILL_SLUG.test(entry.name)
          )
            continue;
          if (
            declaredSkills !== undefined &&
            !declaredSkills.includes(entry.name)
          )
            continue;
          const skillDir = path.join(skillsRoot, entry.name);
          let treeDigest: string;

          try {
            treeDigest = await assertSafeSelectedSkillDirectory(
              imp.installedPath,
              skillDir,
            );
          } catch (error) {
            drift.push(
              classifyInheritedSkillValidationError(
                error,
                {
                  packageName: providerPackageName,
                  slug: entry.name,
                  bundleId: imp.bundleId,
                  pinnedInstallId: providerPackageInstallId,
                },
                mode,
              ),
            );
            continue;
          }

          addInheritedSkillCandidate({
            resolvedBySlug,
            providerAttachment,
            providerPackageName,
            imp,
            slug: entry.name,
            skillDir,
            treeDigest,
            mode,
          });
        }
      }
    }

    return finalizeInheritedSkillResolution({
      projectId,
      agentId,
      providerPackageName,
      declaredSkills,
      mode,
      resolvedBySlug,
      drift,
    });
  }

  return resolveExplicitSelectedSkillPins({
    projectId,
    agentId,
    selectedSkillPins,
    attachments,
    readyImports,
    mode,
    verifySkillDirectory: assertSafeSelectedSkillDirectory,
  });
}
