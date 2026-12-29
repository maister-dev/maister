import "server-only";

import { CANONICAL_TOKEN_RE } from "@/lib/capabilities/token-normalizer";
import { MaisterError } from "@/lib/errors";

export type SelectedSkill = Readonly<{
  packageName: string;
  slug: string;
  alias?: string;
}>;

/** Bind literals to the author before rendering inserts user-supplied tokens. */
export function qualifyOwnedSkillTokens(
  template: string,
  skills: readonly SelectedSkill[],
  owner: string | null,
): string {
  if (!owner || !template.includes("@skill:")) return template;
  const owned = new Set(
    skills
      .filter((skill) => skill.packageName === owner)
      .map((skill) => skill.slug),
  );

  return template.replace(CANONICAL_TOKEN_RE, (raw, ref: string | undefined) =>
    ref && owned.has(ref) ? `@skill:${owner}:${ref}` : raw,
  );
}

/** Resolve only skills in the session's authorized, pinned selection. */
function selectedSkillLookup(
  skills: readonly SelectedSkill[],
  owner?: string | null,
): (ref: string) => SelectedSkill | undefined {
  const qualified = new Map<string, SelectedSkill>();
  const byName = new Map<string, SelectedSkill[]>();

  for (const skill of skills) {
    qualified.set(`${skill.packageName}:${skill.slug}`, skill);
    const candidates = byName.get(skill.slug);

    if (candidates) candidates.push(skill);
    else byName.set(skill.slug, [skill]);
  }

  return (ref) => {
    const explicit = ref.includes(":");
    const target = explicit
      ? qualified.get(ref)
      : owner && qualified.get(`${owner}:${ref}`);

    if (target) return target;
    if (explicit)
      throw new MaisterError(
        "CONFIG",
        `Packaged skill "${ref}" is unavailable in this session`,
      );
    const candidates = byName.get(ref);

    // An exact native import keeps its name, even when package members share
    // that local slug. Runner-generated skills also keep their original names.
    if (!candidates || candidates.some((skill) => !skill.alias))
      return undefined;
    if (candidates.length > 1)
      throw new MaisterError(
        "CONFIG",
        `Ambiguous skill "${ref}". Choose ${candidates.map((skill) => `@skill:${skill.packageName}:${ref}`).join(" or ")}`,
      );
    return candidates[0];
  };
}

/** Retained node settings use logical capability IDs, never runner names. */
export function retainedNodeSkillIds(
  refs: readonly string[],
  skills: readonly SelectedSkill[],
  owner: string | null,
): string[] {
  const resolve = selectedSkillLookup(skills, owner);

  return refs.map((ref) => {
    const skill = resolve(ref);

    return skill?.alias ? `${skill.packageName}:${skill.slug}` : ref;
  });
}

export function resolvePackageSkillTokens(
  content: string,
  skills: readonly SelectedSkill[],
  owner?: string | null,
): string {
  if (!content.includes("@skill:")) return content;
  const resolve = selectedSkillLookup(skills, owner);

  return content.replace(CANONICAL_TOKEN_RE, (raw, ref: string | undefined) => {
    const skill = ref && resolve(ref);

    return skill ? `@skill:${skill.alias ?? skill.slug}` : raw;
  });
}
