import { createHash } from "node:crypto";

const portable = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const maxAliasLength = 63;

/** Escape both separator letters only in whole package segments.
 * The first unescaped marker therefore separates the two original names.
 * The single-letter package is reserved for bounded aliases. Never parse a
 * physical alias to infer ownership: the installed member owns that identity.
 */
function memberAlias(pkg: string, marker: "s" | "f", member: string): string {
  const escaped = pkg
    .split("-")
    .map((part) => (/^(?:s+|f+)$/.test(part) ? part + part[0] : part))
    .join("-");
  const name = `${escaped}-${marker}-${member}`;
  if (
    name.length <= maxAliasLength &&
    portable.test(pkg) &&
    portable.test(member)
  )
    return name;

  const digest = createHash("sha256")
    .update(JSON.stringify([pkg, marker, member]))
    .digest("hex")
    .slice(0, 24);
  const prefix = `${marker}-${marker}-`;
  const hint = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, maxAliasLength - prefix.length - digest.length - 1)
    .replace(/^-|-$/g, "");
  return prefix + (hint ? hint + "-" : "") + digest;
}

export function packageSkillAlias(packageName: string, slug: string): string {
  return memberAlias(packageName, "s", slug);
}

export function packageFlowAlias(packageName: string, localId: string): string {
  return memberAlias(packageName, "f", localId);
}
