import type { AgentSelectedSkillPin } from "@/lib/agents/capability-controls-schema";

import { z } from "zod";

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

export const attachedPackageRowSchema = z.object({
  attachmentId: z.string(),
  packageName: z.string(),
  packageInstallId: z.string(),
  resolvedRevision: z.string(),
  packageStatus: z.string(),
  trustStatus: z.string(),
});

export type AttachedPackageRow = z.infer<typeof attachedPackageRowSchema>;

export const readyImportRowSchema = z.object({
  importId: z.string(),
  bundleId: z.string(),
  packageInstallId: z.string(),
  resolvedRevision: z.string(),
  installedPath: z.string(),
});

export type ReadyImportRow = z.infer<typeof readyImportRowSchema>;

export type AttachedPackagesAndReadyImports = {
  attachments: AttachedPackageRow[];
  readyImports: ReadyImportRow[];
};

export type ResolveAgentSelectedSkillsInput = {
  projectId: string;
  agentId: string;
  providerPackageName: string;
  providerPackageInstallId: string;
  declaredSkills: readonly string[] | undefined;
  selectedSkillPins: readonly AgentSelectedSkillPin[] | null;
  mode: "inspect" | "enforce";
};
