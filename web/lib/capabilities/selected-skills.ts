import "server-only";

import type { AgentSelectedSkillPin } from "@/lib/agents/capability-controls-schema";
import type { SqlTransaction } from "@/lib/db/sql-types";

import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";

import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  ADDRESSED_PACKAGE_SKILL_SLUG,
  packageSkillTreeDigest,
} from "../../../runtime/package-skill-tree";

import { agentSelectedSkillPinsSchema } from "@/lib/agents/capability-controls-schema";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "agent-selected-skills",
  level: process.env.LOG_LEVEL ?? "info",
});

const FORBIDDEN_SKILL_ENTRIES = new Set(["hooks", "hooks.json", "agents"]);

export type AvailableProjectPackageSkill = Readonly<{
  packageName: string;
  attachmentId: string;
  packageInstallId: string;
  resolvedRevision: string;
  bundleId: string;
  bundleImportId: string;
  slug: string;
  sourceDir: string;
  treeDigest: string;
}>;

export type ResolvedSelectedSkill = Readonly<{
  packageName: string;
  attachmentId: string;
  packageInstallId: string;
  resolvedRevision: string;
  bundleId: string;
  bundleImportId: string;
  slug: string;
  sourceDir: string;
  treeDigest: string;
}>;

export type SelectedSkillDriftEntry =
  | Readonly<{
      kind: "package_detached";
      packageName: string;
      slug: string;
      bundleId: string;
      pinnedInstallId: string;
    }>
  | Readonly<{
      kind: "package_untrusted";
      packageName: string;
      slug: string;
      bundleId: string;
      pinnedInstallId: string;
      trustStatus: string;
    }>
  | Readonly<{
      kind: "package_upgraded";
      packageName: string;
      slug: string;
      bundleId: string;
      pinnedAttachmentId: string;
      currentAttachmentId: string;
      pinnedInstallId: string;
      currentInstallId: string;
      pinnedRevision: string;
      currentRevision: string;
    }>
  | Readonly<{
      kind: "setup_incomplete";
      packageName: string;
      slug: string;
      bundleId: string;
      pinnedInstallId: string;
    }>
  | Readonly<{
      kind: "skill_missing";
      packageName: string;
      slug: string;
      bundleId: string;
      pinnedInstallId: string;
    }>
  | Readonly<{
      kind: "unsafe_content";
      packageName: string;
      slug: string;
      bundleId: string;
      pinnedInstallId: string;
      reason: string;
    }>
  | Readonly<{
      kind: "digest_changed";
      packageName: string;
      slug: string;
      bundleId: string;
      pinnedInstallId: string;
      pinnedDigest: string;
      currentDigest: string;
    }>;

export type SelectedSkillsMode =
  | "inherited_all"
  | "inherited_empty"
  | "inherited_declared"
  | "explicit_pinned";

export type SelectedSkillsResolution = Readonly<{
  mode: SelectedSkillsMode;
  resolved: readonly ResolvedSelectedSkill[];
  drift: readonly SelectedSkillDriftEntry[];
}>;

const attachedPackageRowSchema = z.object({
  attachmentId: z.string(),
  packageName: z.string(),
  packageInstallId: z.string(),
  resolvedRevision: z.string(),
  packageStatus: z.string(),
  trustStatus: z.string(),
});

const readyImportRowSchema = z.object({
  importId: z.string(),
  bundleId: z.string(),
  packageInstallId: z.string(),
  resolvedRevision: z.string(),
  installedPath: z.string(),
});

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

  if (!skillFileStat || !skillFileStat.isFile() || skillFileStat.isSymbolicLink()) {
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
        const resolvedChild = await realpath(/* turbopackIgnore: true */ entryPath);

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
): Promise<{
  attachments: z.infer<typeof attachedPackageRowSchema>[];
  readyImports: z.infer<typeof readyImportRowSchema>[];
}> {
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
  source?: Awaited<ReturnType<typeof loadAttachedPackagesAndReadyImports>>,
): Promise<AvailableProjectPackageSkill[]> {
  const { attachments, readyImports } =
    source ?? await loadAttachedPackagesAndReadyImports(db, projectId);
  const trustedByInstall = new Map(
    attachments
      .filter(
        (att) =>
          att.packageStatus === "Installed" &&
          (att.trustStatus === "trusted" ||
            att.trustStatus === "trusted_by_policy"),
      )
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
      if (!entry.isDirectory() || !ADDRESSED_PACKAGE_SKILL_SLUG.test(entry.name))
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

  return available.sort((left, right) => {
    const byPkg = left.packageName.localeCompare(right.packageName);

    if (byPkg !== 0) return byPkg;
    const byBundle = left.bundleId.localeCompare(right.bundleId);

    if (byBundle !== 0) return byBundle;

    return left.slug.localeCompare(right.slug);
  });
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
  input: {
    projectId: string;
    agentId: string;
    providerPackageName: string;
    providerPackageInstallId: string;
    declaredSkills: readonly string[] | undefined;
    selectedSkillPins: readonly AgentSelectedSkillPin[] | null;
    mode: "inspect" | "enforce";
  },
  source?: Awaited<ReturnType<typeof loadAttachedPackagesAndReadyImports>>,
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
    source ?? await loadAttachedPackagesAndReadyImports(db, projectId);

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

    const providerAttachment = attachments.find(
      (att) =>
        att.packageName === providerPackageName &&
        att.packageInstallId === providerPackageInstallId,
    );
    const providerImports = readyImports.filter(
      (imp) => imp.packageInstallId === providerPackageInstallId,
    );
    const resolvedBySlug = new Map<string, ResolvedSelectedSkill>();
    const drift: SelectedSkillDriftEntry[] = [];

    if (!providerAttachment) {
      log.warn(
        {
          projectId,
          agentId,
          packageName: providerPackageName,
          pinnedInstallId: providerPackageInstallId,
        },
        "selected-skill-provider-package-detached",
      );
      if (mode === "enforce") {
        throw new MaisterError(
          "PRECONDITION",
          `Provider package "${providerPackageName}" is not attached to this project at its pinned revision`,
          { details: { reason: "selected_skill_pin_drift" } },
        );
      }
    } else if (
      providerAttachment.packageStatus !== "Installed" ||
      (providerAttachment.trustStatus !== "trusted" &&
        providerAttachment.trustStatus !== "trusted_by_policy")
    ) {
      log.warn(
        {
          projectId,
          agentId,
          packageName: providerPackageName,
          pinnedInstallId: providerPackageInstallId,
          packageStatus: providerAttachment.packageStatus,
          trustStatus: providerAttachment.trustStatus,
        },
        "selected-skill-provider-package-untrusted",
      );
      if (mode === "enforce") {
        throw new MaisterError(
          "PRECONDITION",
          `Provider package "${providerPackageName}" is untrusted or not installed`,
          { details: { reason: "selected_skill_untrusted" } },
        );
      }
    } else {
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
            treeDigest = await assertSafeSelectedSkillDirectory(imp.installedPath, skillDir);
          } catch (error) {
            if (mode === "enforce" || !(error instanceof MaisterError)) throw error;
            const owner = {
              packageName: providerPackageName, slug: entry.name,
              bundleId: imp.bundleId, pinnedInstallId: providerPackageInstallId,
            };
            if (error.details?.reason === "selected_skill_unsafe_content")
              drift.push({ ...owner, kind: "unsafe_content", reason: error.message });
            else if (error.details?.reason === "selected_skill_missing")
              drift.push({ ...owner, kind: "skill_missing" });
            else throw error;
            continue;
          }

          if (resolvedBySlug.has(entry.name)) {
            if (mode === "enforce") {
              throw new MaisterError(
                "CONFIG",
                `Declared skill "${entry.name}" collides across multiple bundles in package "${providerPackageName}"`,
                { details: { reason: "selected_skill_collision" } },
              );
            }
            continue;
          }
          resolvedBySlug.set(entry.name, {
            packageName: providerAttachment.packageName,
            attachmentId: providerAttachment.attachmentId,
            packageInstallId: providerAttachment.packageInstallId,
            resolvedRevision: providerAttachment.resolvedRevision,
            bundleId: imp.bundleId,
            bundleImportId: imp.importId,
            slug: entry.name,
            sourceDir: skillDir,
            treeDigest,
          });
        }
      }
    }

    if (declaredSkills !== undefined && mode === "enforce") {
      for (const requiredSlug of declaredSkills) {
        if (!resolvedBySlug.has(requiredSlug)) {
          throw new MaisterError(
            "PRECONDITION",
            `Declared skill "${requiredSlug}" is not available in ready catalog imports for package "${providerPackageName}"`,
            { details: { reason: "selected_skill_setup_incomplete" } },
          );
        }
      }
    }

    const resolved = [...resolvedBySlug.values()].sort((a, b) =>
      a.slug.localeCompare(b.slug),
    );
    const resolvedMode: SelectedSkillsMode =
      declaredSkills === undefined ? "inherited_all" : "inherited_declared";

    log.info(
      {
        projectId,
        agentId,
        mode: resolvedMode,
        selectedCount: resolved.length,
        driftCount: drift.length,
      },
      "agent-selected-skills-resolved",
    );

    return { mode: resolvedMode, resolved, drift };
  }

  // Explicit pinned selection mode
  const parsedPins = agentSelectedSkillPinsSchema.safeParse(selectedSkillPins);

  if (!parsedPins.success) {
    const message = parsedPins.error.issues.map((i) => i.message).join("; ");

    if (mode === "enforce") {
      throw new MaisterError("CONFIG", `Invalid selected skill pins: ${message}`, {
        details: {
          reason: message.includes("collision")
            ? "selected_skill_collision"
            : "invalid_selected_skill_pins",
        },
      });
    }

    return { mode: "explicit_pinned", resolved: [], drift: [] };
  }

  if (parsedPins.data.length === 0) {
    log.info(
      {
        projectId,
        agentId,
        mode: "explicit_pinned",
        selectedCount: 0,
        driftCount: 0,
      },
      "agent-selected-skills-resolved",
    );

    return { mode: "explicit_pinned", resolved: [], drift: [] };
  }

  const attachmentByPkg = new Map(
    attachments.map((att) => [att.packageName, att] as const),
  );
  const resolved: ResolvedSelectedSkill[] = [];
  const drift: SelectedSkillDriftEntry[] = [];

  for (const pin of parsedPins.data) {
    const att = attachmentByPkg.get(pin.packageName);

    if (!att) {
      log.warn(
        {
          projectId,
          agentId,
          packageName: pin.packageName,
          bundleId: pin.bundleId,
          slug: pin.slug,
          pinnedInstallId: pin.packageInstallId,
        },
        "selected-skill-pin-mismatch",
      );
      drift.push({
        kind: "package_detached",
        packageName: pin.packageName,
        slug: pin.slug,
        bundleId: pin.bundleId,
        pinnedInstallId: pin.packageInstallId,
      });
      if (mode === "enforce") {
        throw new MaisterError(
          "PRECONDITION",
          `Selected skill "${pin.packageName}:${pin.slug}" references a package that is not attached to this project`,
          { details: { reason: "selected_skill_pin_drift" } },
        );
      }
      continue;
    }

    if (
      att.packageStatus !== "Installed" ||
      (att.trustStatus !== "trusted" &&
        att.trustStatus !== "trusted_by_policy")
    ) {
      log.warn(
        {
          projectId,
          agentId,
          packageName: pin.packageName,
          slug: pin.slug,
          trustStatus: att.trustStatus,
          packageStatus: att.packageStatus,
        },
        "selected-skill-pin-untrusted",
      );
      drift.push({
        kind: "package_untrusted",
        packageName: pin.packageName,
        slug: pin.slug,
        bundleId: pin.bundleId,
        pinnedInstallId: pin.packageInstallId,
        trustStatus: att.trustStatus,
      });
      if (mode === "enforce") {
        throw new MaisterError(
          "PRECONDITION",
          `Selected skill "${pin.packageName}:${pin.slug}" is from an untrusted or uninstalled package`,
          { details: { reason: "selected_skill_untrusted" } },
        );
      }
      continue;
    }

    if (
      att.attachmentId !== pin.attachmentId ||
      att.packageInstallId !== pin.packageInstallId ||
      att.resolvedRevision !== pin.resolvedRevision
    ) {
      log.warn(
        {
          projectId,
          agentId,
          packageName: pin.packageName,
          slug: pin.slug,
          pinnedInstallId: pin.packageInstallId,
          currentInstallId: att.packageInstallId,
          pinnedRevision: pin.resolvedRevision,
          currentRevision: att.resolvedRevision,
        },
        "selected-skill-pin-mismatch",
      );
      drift.push({
        kind: "package_upgraded",
        packageName: pin.packageName,
        slug: pin.slug,
        bundleId: pin.bundleId,
        pinnedAttachmentId: pin.attachmentId,
        currentAttachmentId: att.attachmentId,
        pinnedInstallId: pin.packageInstallId,
        currentInstallId: att.packageInstallId,
        pinnedRevision: pin.resolvedRevision,
        currentRevision: att.resolvedRevision,
      });
      if (mode === "enforce") {
        throw new MaisterError(
          "PRECONDITION",
          `Selected skill "${pin.packageName}:${pin.slug}" is pinned to a previous package release; remap or restore defaults before launching`,
          { details: { reason: "selected_skill_pin_drift" } },
        );
      }
      continue;
    }

    const readyImport = readyImports.find(
      (imp) =>
        imp.packageInstallId === pin.packageInstallId &&
        imp.bundleId === pin.bundleId,
    );

    if (!readyImport) {
      log.warn(
        {
          projectId,
          agentId,
          packageName: pin.packageName,
          bundleId: pin.bundleId,
          slug: pin.slug,
        },
        "selected-skill-setup-incomplete",
      );
      drift.push({
        kind: "setup_incomplete",
        packageName: pin.packageName,
        slug: pin.slug,
        bundleId: pin.bundleId,
        pinnedInstallId: pin.packageInstallId,
      });
      if (mode === "enforce") {
        throw new MaisterError(
          "PRECONDITION",
          `Selected skill bundle "${pin.packageName}:${pin.bundleId}" is not ready or not enabled in the project capability catalog`,
          { details: { reason: "selected_skill_setup_incomplete" } },
        );
      }
      continue;
    }

    const skillDir = path.join(
      /* turbopackIgnore: true */ readyImport.installedPath,
      "skills",
      pin.slug,
    );

    try {
      const liveDigest = await assertSafeSelectedSkillDirectory(
        readyImport.installedPath,
        skillDir,
      );

      if (liveDigest !== pin.treeDigest) {
        log.warn(
          {
            projectId,
            agentId,
            packageName: pin.packageName,
            bundleId: pin.bundleId,
            slug: pin.slug,
            pinnedDigest: pin.treeDigest,
            currentDigest: liveDigest,
          },
          "selected-skill-pin-mismatch",
        );
        drift.push({
          kind: "digest_changed",
          packageName: pin.packageName,
          slug: pin.slug,
          bundleId: pin.bundleId,
          pinnedInstallId: pin.packageInstallId,
          pinnedDigest: pin.treeDigest,
          currentDigest: liveDigest,
        });
        if (mode === "enforce") {
          throw new MaisterError(
            "PRECONDITION",
            `Selected skill "${pin.packageName}:${pin.slug}" tree digest no longer matches its pinned digest`,
            { details: { reason: "selected_skill_pin_drift" } },
          );
        }
        continue;
      }

      resolved.push({
        packageName: pin.packageName,
        attachmentId: pin.attachmentId,
        packageInstallId: pin.packageInstallId,
        resolvedRevision: pin.resolvedRevision,
        bundleId: pin.bundleId,
        bundleImportId: readyImport.importId,
        slug: pin.slug,
        sourceDir: skillDir,
        treeDigest: liveDigest,
      });
    } catch (error) {
      if (
        error instanceof MaisterError &&
        error.details?.reason === "selected_skill_unsafe_content"
      ) {
        drift.push({
          kind: "unsafe_content",
          packageName: pin.packageName,
          slug: pin.slug,
          bundleId: pin.bundleId,
          pinnedInstallId: pin.packageInstallId,
          reason: error.message,
        });
        if (mode === "enforce") throw error;
        continue;
      }
      if (
        error instanceof MaisterError &&
        error.details?.reason === "selected_skill_missing"
      ) {
        drift.push({
          kind: "skill_missing",
          packageName: pin.packageName,
          slug: pin.slug,
          bundleId: pin.bundleId,
          pinnedInstallId: pin.packageInstallId,
        });
        if (mode === "enforce") {
          throw new MaisterError(
            "PRECONDITION",
            `Selected skill "${pin.packageName}:${pin.slug}" is missing from its pinned bundle`,
            { details: { reason: "selected_skill_pin_drift" } },
          );
        }
        continue;
      }
      throw error;
    }
  }

  log.info(
    {
      projectId,
      agentId,
      mode: "explicit_pinned",
      selectedCount: resolved.length,
      driftCount: drift.length,
    },
    "agent-selected-skills-resolved",
  );

  return {
    mode: "explicit_pinned",
    resolved: resolved.sort((a, b) => a.slug.localeCompare(b.slug)),
    drift,
  };
}
