import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { WorkspaceInputFile } from "@/lib/execution-host/workspace-inputs";

import { asc, eq } from "drizzle-orm";

import { packageSkillAlias } from "../../../runtime/package-names";
import { rewritePackageSkillFile } from "../../../runtime/package-skill-rewrite";

import { packageSkillSelection } from "@/lib/capabilities/package-skill-selection";
import {
  resolvePackageSkillTokens,
  type SelectedSkill,
} from "@/lib/capabilities/package-skill-tokens";
import { SLUG_PATTERN } from "@/lib/capabilities/token-normalizer";
import {
  capabilityImports,
  packageInstalls,
  scratchCapabilityProfiles,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { captureWorkspaceBundles } from "@/lib/execution-host/workspace-input-capture";
import { eligibleProjectImport } from "@/lib/project-dependencies/eligible-imports";
import {
  captureTaskLaunchCapabilityBundles,
  taskLaunchCapabilityChanged,
} from "@/lib/tasks/launch-capabilities";

/** Project chat has no owning package. Resolve against the launch selection, even after an upgrade. */
export async function resolveScratchPackageTokens(
  db: Pick<Db, "select">,
  runId: string,
  prompt: string,
): Promise<string> {
  if (!prompt.includes("@skill:")) return prompt;
  const skills = await loadScratchSelectedSkills(db, runId);

  return skills ? resolvePackageSkillTokens(prompt, skills) : prompt;
}

export async function loadScratchSelectedSkills(
  db: Pick<Db, "select">,
  runId: string,
): Promise<readonly SelectedSkill[] | undefined> {
  const [profile] = await db
    .select({
      selected: scratchCapabilityProfiles.selectedSkillIds,
      restrictions: scratchCapabilityProfiles.restrictions,
    })
    .from(scratchCapabilityProfiles)
    .where(eq(scratchCapabilityProfiles.runId, runId));
  const refs = profile?.restrictions.packageSkillRefs;

  // Older launches and Studio assistants retain their original adapter homes.
  if (refs === undefined) return undefined;

  return scratchProfileSkills(profile.selected, refs);
}

export function scratchProfileSkills(
  selected: readonly string[],
  refs: unknown,
): readonly SelectedSkill[] {
  if (
    !Array.isArray(refs) ||
    !refs.every((ref) => typeof ref === "string" && selected.includes(ref))
  )
    throw new MaisterError("CONFIG", "Invalid Scratch package skill selection");

  return selected.map((ref) => {
    if (!refs.includes(ref))
      return { packageName: "import:project", slug: ref };
    const [packageName, slug, extra] = ref.split(":");

    if (
      !packageName ||
      !slug ||
      !SLUG_PATTERN.test(slug) ||
      extra !== undefined
    )
      throw new MaisterError("CONFIG", `Invalid Scratch package skill: ${ref}`);

    return { packageName, slug, alias: packageSkillAlias(packageName, slug) };
  });
}

export async function scratchSkillImports(
  db: Db,
  projectId: string,
): Promise<
  { id: string; installedPath: string; packageName: string | null }[]
> {
  return db
    .select({
      id: capabilityImports.id,
      installedPath: capabilityImports.installedPath,
      packageName: packageInstalls.name,
    })
    .from(capabilityImports)
    .leftJoin(
      packageInstalls,
      eq(packageInstalls.id, capabilityImports.packageInstallId),
    )
    .where(eligibleProjectImport(projectId))
    .orderBy(asc(capabilityImports.id));
}

/** Project verified source bytes before sealing the host-owned Scratch capture. */
export async function captureScratchBundles(
  db: Db,
  input: { projectId: string; runId: string },
): Promise<readonly WorkspaceInputFile[]> {
  const acceptedBundles = await captureTaskLaunchCapabilityBundles(
    db,
    input.projectId,
  );
  const imports = await scratchSkillImports(db, input.projectId);

  if (
    imports.length !== acceptedBundles.length ||
    imports.some(({ id }, index) => id !== acceptedBundles[index].id)
  )
    throw taskLaunchCapabilityChanged();
  const files = await captureWorkspaceBundles(db, {
    ...input,
    acceptedBundles,
  });
  const sources: { packageName: string | null; slug: string }[] = [];

  for (const file of files) {
    const match = /^bundles\/(\d+)\/skills\/([^/]+)\/SKILL\.md$/.exec(
      file.path,
    );

    if (!match) continue;
    const [, index, slug] = match;
    sources.push({ packageName: imports[Number(index)].packageName, slug });
  }
  const byPackage = packageSkillSelection(sources);

  return files.map((file) => {
    const match = /^bundles\/(\d+)\/skills\/([^/]+)\/(.+)$/.exec(file.path);

    if (!match) return file;
    const [, index, slug, relative] = match;
    const owner = imports[Number(index)].packageName;
    const names = owner ? byPackage.get(owner) : undefined;

    if (!names?.has(slug)) return file;
    return {
      ...file,
      path: `bundles/${index}/skills/${names.get(slug)}/${relative}`,
      bytes: rewritePackageSkillFile(
        relative,
        Buffer.from(file.bytes),
        names,
        slug,
      ),
    };
  });
}
