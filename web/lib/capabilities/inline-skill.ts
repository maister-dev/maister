import "server-only";

import type { AddressedPackageSkill } from "../../../runtime/package-skill-tree";
import type { WorkspaceInputFile } from "@/lib/execution-host/workspace-inputs";

import { rewritePackageSkillFile } from "../../../runtime/package-skill-rewrite";
import { MaisterError } from "@/lib/errors";
import { postgresTextSchema } from "@/lib/text-schema";

export const QUALIFICATION_SKILL = "task-qualification";
export const inlineSkillSchema = postgresTextSchema.min(1).max(65536);

/** A read-only runner may have no file reader. Keep the complete selected entry, never a truncated procedure. */
export function inlineSkillText(bytes: Uint8Array): string {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);

  if (!text.trim() || !inlineSkillSchema.safeParse(text).success)
    throw new MaisterError(
      "CONFIG",
      "Inline SKILL.md must contain 1–65536 characters of valid text",
    );

  return text;
}

/** Use the same sealed input bytes and selected siblings as the execution host. */
export function capturedQualificationSkill(input: {
  skills: readonly AddressedPackageSkill[];
  files: readonly WorkspaceInputFile[];
}): string {
  const selected = input.skills.find(
    ({ slug }) => slug === QUALIFICATION_SKILL,
  );
  const entries = input.files.filter(({ path }) =>
    /^bundles\/\d+\/skills\/task-qualification\/SKILL\.md$/.test(path),
  );

  if (!selected || entries.length !== 1)
    throw new MaisterError(
      "PRECONDITION",
      "Expected one selected task-qualification skill",
      { details: { reason: "package_skill_view_integrity" } },
    );
  const bytes = Buffer.from(entries[0].bytes);

  if (!selected.projection) return inlineSkillText(bytes);
  const owner = selected.projection.packageName;
  const names = new Map(
    input.skills.flatMap(({ slug, projection }) =>
      projection?.packageName === owner
        ? [[slug, projection.alias] as const]
        : [],
    ),
  );

  return inlineSkillText(
    rewritePackageSkillFile("SKILL.md", bytes, names, selected.slug),
  );
}
