import "server-only";

import type {
  AttachedPackageRow,
  AvailableProjectPackageSkill,
  ReadyImportRow,
  ResolvedSelectedSkill,
  SelectedSkillDriftEntry,
  SelectedSkillsMode,
  SelectedSkillsResolution,
} from "./selected-skills-types";
import type { AgentSelectedSkillPin } from "@/lib/agents/capability-controls-schema";

import path from "node:path";

import pino from "pino";

import { agentSelectedSkillPinsSchema } from "@/lib/agents/capability-controls-schema";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "agent-selected-skills",
  level: process.env.LOG_LEVEL ?? "info",
});

export function isTrustedInstalledPackage(att: AttachedPackageRow): boolean {
  return (
    att.packageStatus === "Installed" &&
    (att.trustStatus === "trusted" || att.trustStatus === "trusted_by_policy")
  );
}

export function sortAvailableProjectPackageSkills(
  available: AvailableProjectPackageSkill[],
): AvailableProjectPackageSkill[] {
  return available.sort((left, right) => {
    const byPkg = left.packageName.localeCompare(right.packageName);

    if (byPkg !== 0) return byPkg;
    const byBundle = left.bundleId.localeCompare(right.bundleId);

    if (byBundle !== 0) return byBundle;

    return left.slug.localeCompare(right.slug);
  });
}

export function resolveTrustedProviderAttachment(input: {
  projectId: string;
  agentId: string;
  providerPackageName: string;
  providerPackageInstallId: string;
  attachments: readonly AttachedPackageRow[];
  mode: "inspect" | "enforce";
}): AttachedPackageRow | null {
  const providerAttachment = input.attachments.find(
    (att) =>
      att.packageName === input.providerPackageName &&
      att.packageInstallId === input.providerPackageInstallId,
  );

  if (!providerAttachment) {
    log.warn(
      {
        projectId: input.projectId,
        agentId: input.agentId,
        packageName: input.providerPackageName,
        pinnedInstallId: input.providerPackageInstallId,
      },
      "selected-skill-provider-package-detached",
    );
    if (input.mode === "enforce") {
      throw new MaisterError(
        "PRECONDITION",
        `Provider package "${input.providerPackageName}" is not attached to this project at its pinned revision`,
        { details: { reason: "selected_skill_pin_drift" } },
      );
    }

    return null;
  }

  if (!isTrustedInstalledPackage(providerAttachment)) {
    log.warn(
      {
        projectId: input.projectId,
        agentId: input.agentId,
        packageName: input.providerPackageName,
        pinnedInstallId: input.providerPackageInstallId,
        packageStatus: providerAttachment.packageStatus,
        trustStatus: providerAttachment.trustStatus,
      },
      "selected-skill-provider-package-untrusted",
    );
    if (input.mode === "enforce") {
      throw new MaisterError(
        "PRECONDITION",
        `Provider package "${input.providerPackageName}" is untrusted or not installed`,
        { details: { reason: "selected_skill_untrusted" } },
      );
    }

    return null;
  }

  return providerAttachment;
}

export function classifyInheritedSkillValidationError(
  error: unknown,
  owner: Readonly<{
    packageName: string;
    slug: string;
    bundleId: string;
    pinnedInstallId: string;
  }>,
  mode: "inspect" | "enforce",
): SelectedSkillDriftEntry {
  if (mode === "enforce" || !(error instanceof MaisterError)) throw error;
  if (error.details?.reason === "selected_skill_unsafe_content") {
    return { ...owner, kind: "unsafe_content", reason: error.message };
  }
  if (error.details?.reason === "selected_skill_missing") {
    return { ...owner, kind: "skill_missing" };
  }
  throw error;
}

export function addInheritedSkillCandidate(params: {
  resolvedBySlug: Map<string, ResolvedSelectedSkill>;
  providerAttachment: AttachedPackageRow;
  providerPackageName: string;
  imp: ReadyImportRow;
  slug: string;
  skillDir: string;
  treeDigest: string;
  mode: "inspect" | "enforce";
}): void {
  if (params.resolvedBySlug.has(params.slug)) {
    if (params.mode === "enforce") {
      throw new MaisterError(
        "CONFIG",
        `Declared skill "${params.slug}" collides across multiple bundles in package "${params.providerPackageName}"`,
        { details: { reason: "selected_skill_collision" } },
      );
    }

    return;
  }

  params.resolvedBySlug.set(params.slug, {
    packageName: params.providerAttachment.packageName,
    attachmentId: params.providerAttachment.attachmentId,
    packageInstallId: params.providerAttachment.packageInstallId,
    resolvedRevision: params.providerAttachment.resolvedRevision,
    bundleId: params.imp.bundleId,
    bundleImportId: params.imp.importId,
    slug: params.slug,
    sourceDir: params.skillDir,
    treeDigest: params.treeDigest,
  });
}

export function finalizeInheritedSkillResolution(params: {
  projectId: string;
  agentId: string;
  providerPackageName: string;
  declaredSkills: readonly string[] | undefined;
  mode: "inspect" | "enforce";
  resolvedBySlug: ReadonlyMap<string, ResolvedSelectedSkill>;
  drift: readonly SelectedSkillDriftEntry[];
}): SelectedSkillsResolution {
  if (params.declaredSkills !== undefined && params.mode === "enforce") {
    for (const requiredSlug of params.declaredSkills) {
      if (!params.resolvedBySlug.has(requiredSlug)) {
        throw new MaisterError(
          "PRECONDITION",
          `Declared skill "${requiredSlug}" is not available in ready catalog imports for package "${params.providerPackageName}"`,
          { details: { reason: "selected_skill_setup_incomplete" } },
        );
      }
    }
  }

  const resolved = [...params.resolvedBySlug.values()].sort((a, b) =>
    a.slug.localeCompare(b.slug),
  );
  const resolvedMode: SelectedSkillsMode =
    params.declaredSkills === undefined
      ? "inherited_all"
      : "inherited_declared";

  log.info(
    {
      projectId: params.projectId,
      agentId: params.agentId,
      mode: resolvedMode,
      selectedCount: resolved.length,
      driftCount: params.drift.length,
    },
    "agent-selected-skills-resolved",
  );

  return { mode: resolvedMode, resolved, drift: params.drift };
}

export async function resolveExplicitSelectedSkillPins(params: {
  projectId: string;
  agentId: string;
  selectedSkillPins: readonly AgentSelectedSkillPin[];
  attachments: readonly AttachedPackageRow[];
  readyImports: readonly ReadyImportRow[];
  mode: "inspect" | "enforce";
  verifySkillDirectory: (
    bundleRoot: string,
    skillDir: string,
  ) => Promise<string>;
}): Promise<SelectedSkillsResolution> {
  const {
    projectId,
    agentId,
    selectedSkillPins,
    attachments,
    readyImports,
    mode,
    verifySkillDirectory,
  } = params;

  const parsedPins = agentSelectedSkillPinsSchema.safeParse(selectedSkillPins);

  if (!parsedPins.success) {
    const message = parsedPins.error.issues.map((i) => i.message).join("; ");

    if (mode === "enforce") {
      throw new MaisterError(
        "CONFIG",
        `Invalid selected skill pins: ${message}`,
        {
          details: {
            reason: message.includes("collision")
              ? "selected_skill_collision"
              : "invalid_selected_skill_pins",
          },
        },
      );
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

    if (!isTrustedInstalledPackage(att)) {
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
      const liveDigest = await verifySkillDirectory(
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
