import "server-only";

import { SLUG_PATTERN } from "@/lib/capabilities/token-normalizer";
import { MaisterError } from "@/lib/errors";

import { packageSkillAlias } from "../../../runtime/package-names";

type SkillSource = Readonly<{ packageName: string | null; slug: string }>;

/** Only selected members of the same package may be rewritten as siblings. */
export function packageSkillSelection(
  sources: readonly SkillSource[],
  selectedSkills?: readonly string[],
): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const names = new Map<string, Map<string, string>>();
  const native = new Set<string>();
  const aliases = new Set<string>();
  const missing = new Set(selectedSkills);

  for (const { packageName, slug } of sources) {
    if (packageName === null) {
      native.add(slug);
      continue;
    }
    if (selectedSkills && !selectedSkills.includes(slug)) continue;
    if (!SLUG_PATTERN.test(slug))
      throw new MaisterError("CONFIG", `Invalid package skill: ${slug}`);
    const siblings = names.get(packageName) ?? new Map<string, string>();
    const alias = packageSkillAlias(packageName, slug);

    if (aliases.has(alias))
      throw new MaisterError("CONFIG", `Duplicate package skill: ${alias}`);
    aliases.add(alias);
    missing.delete(slug);
    siblings.set(slug, alias);
    names.set(packageName, siblings);
  }

  for (const alias of aliases) {
    if (native.has(alias))
      throw new MaisterError(
        "CONFIG",
        `Package skill conflicts with a native skill: ${alias}`,
      );
  }
  for (const slug of missing)
    throw new MaisterError(
      "CONFIG",
      `Selected package skill is missing: ${slug}`,
    );

  return names;
}
