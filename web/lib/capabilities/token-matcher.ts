import {
  type CapabilityKind,
  SKILL_REF_SOURCE,
} from "@/lib/capabilities/token-normalizer";

// Pure, dependency-free, client-safe (same rationale as token-normalizer.ts).

export type MatchCatalogEntry = {
  kind: CapabilityKind | "command";
  slug: string;
  surfaceForm?: string;
};

export type PromotedToken = {
  raw: string;
  canonical: string;
  kind: CapabilityKind;
  slug: string;
  index: number;
};

export type MatchResult = {
  text: string;
  promoted: PromotedToken[];
};

// sigil + slug, boundary-anchored: lookbehind = start/whitespace/"(", lookahead
// = end/whitespace/sentence-punctuation. "/" is NOT a trailing boundary, so
// `/usr/bin` is rejected. The slug must start AND end alphanumeric so a trailing
// "." is a boundary (sentence end), not absorbed into the slug.
const CANDIDATE_RE = new RegExp(
  String.raw`(?<=^|[\s(])([/$@])(${SKILL_REF_SOURCE})(?=$|[\s).,;!?'"\]}]|:(?![\w.-]))`,
  "g",
);

/** A package may share its short name with another provider, never guess. */
function skillReferences(
  catalog: readonly MatchCatalogEntry[],
): Map<string, string | null> {
  const refs = new Map<string, string | null>();

  for (const { kind, slug, surfaceForm } of catalog) {
    if (kind === "command") {
      refs.set(slug, null);
      continue;
    }
    if (kind !== "skill") continue;
    const names = [slug, slug.slice(slug.indexOf(":") + 1)];

    if (surfaceForm) names.push(surfaceForm.replace(/^[/$]/, ""));
    for (const name of names) {
      const existing = refs.get(name);

      refs.set(name, existing === undefined || existing === slug ? slug : null);
    }
  }

  return refs;
}

/** [start, end) ranges covered by fenced code blocks or inline code spans. */
function codeMaskRanges(content: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const fence = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
  let m: RegExpExecArray | null;

  while ((m = fence.exec(content)) !== null) {
    ranges.push([m.index, m.index + m[0].length]);
  }

  const insideFence = (i: number) => ranges.some(([s, e]) => i >= s && i < e);
  const span = /`[^`\n]*`/g;

  while ((m = span.exec(content)) !== null) {
    if (!insideFence(m.index)) {
      ranges.push([m.index, m.index + m[0].length]);
    }
  }

  return ranges;
}

/**
 * Promote raw `/x` · `$x` · `@x` that EXACTLY match a catalog entry to a
 * canonical ref (`@skill:x` / `@agent:x`). Boundary-anchored, code-span
 * suppressed, sigil-agnostic for skills (`/x` and `$x` → same ref). Non-matches
 * are never deleted or mangled (FR-E3). `@` binds to the subagent kind only;
 * `/`·`$` bind to skills.
 */
export function matchCapabilityTokens(
  content: string,
  catalog: MatchCatalogEntry[],
): MatchResult {
  const skills = skillReferences(catalog);
  const subagents = new Set(
    catalog.filter((e) => e.kind === "subagent").map((e) => e.slug),
  );
  const masked = codeMaskRanges(content);
  const isMasked = (i: number) => masked.some(([s, e]) => i >= s && i < e);

  const promoted: PromotedToken[] = [];

  const text = content.replace(
    CANDIDATE_RE,
    (raw: string, sigil: string, name: string, offset: number) => {
      if (isMasked(offset)) {
        return raw;
      }

      const kind = sigil === "@" ? "subagent" : "skill";
      const slug =
        kind === "skill" ? skills.get(name) : subagents.has(name) ? name : null;

      if (!slug) return raw;

      // Canonical grammar uses `@agent:` for subagents (not `@subagent:`), so
      // the normalizer's CANONICAL_TOKEN_RE recognizes the promoted token.
      const prefix = kind === "skill" ? "skill" : "agent";
      const canonical = `@${prefix}:${slug}`;

      promoted.push({ raw, canonical, kind, slug, index: offset });

      return canonical;
    },
  );

  return { text, promoted };
}
