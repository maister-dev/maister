import {
  type AdapterId,
  capabilitySurfaceFor,
} from "@/lib/acp-runners/adapter-support";

// Pure, dependency-free, client-safe: the composer (browser) and the send-path
// (server) both import this. No logging/node deps here — callers log the
// returned warnings/decisions.

export type CapabilityKind = "skill" | "subagent";

/** Canonical slug grammar: starts + ends alphanumeric; internal `. _ -` allowed. */
const slugSource = /[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?/.source;
export const SLUG_PATTERN = new RegExp(`^${slugSource}$`);
export const SKILL_REF_SOURCE = `(?:[A-Za-z0-9._-]+:)?${slugSource}`;

export type NormalizeWarning = {
  kind: CapabilityKind;
  slug: string;
  agent: AdapterId;
  reason: string;
};

export type NormalizeResult = {
  text: string;
  warnings: NormalizeWarning[];
};

// The first group is a skill (optionally package-qualified), the second an
// agent. Keep parsing identical in the composer and on the dispatch path.
export const CANONICAL_TOKEN_RE = new RegExp(
  String.raw`@(?:skill:(${SKILL_REF_SOURCE})|agent:(${slugSource}))(?![\w-]|[.:][\w.-])`,
  "g",
);

/** Wire form for a skill on the given adapter — table-driven (FR-E2). */
export function surfaceFormForSkill(slug: string, agent: AdapterId): string {
  return `${capabilitySurfaceFor(agent).skillSigil}${slug}`;
}

/**
 * Expand canonical capability tokens (`@skill:<slug>` / `@agent:<slug>`) to the
 * adapter's wire form. Web-side only; raw non-token text is left verbatim
 * (verbatim-forward invariant). A capability the runner cannot honor — a
 * subagent on a non-claude runner — degrades to its bare display name and is
 * reported as a warning, never a hard fail and never a silent rewrite (FR-E5).
 */
export function normalizeCapabilityTokens(
  content: string,
  agent: AdapterId,
): NormalizeResult {
  const surface = capabilitySurfaceFor(agent);
  const warnings: NormalizeWarning[] = [];

  const text = content.replace(
    CANONICAL_TOKEN_RE,
    (raw: string, skill: string | undefined, slug: string) => {
      if (skill !== undefined) {
        // Only the server can resolve a qualified reference against a pinned
        // session. Never send a partial package name as a native command.
        return skill.includes(":") ? raw : `${surface.skillSigil}${skill}`;
      }

      if (surface.subagents) {
        return `@${slug}`;
      }

      warnings.push({
        kind: "subagent",
        slug,
        agent,
        reason: `subagent "${slug}" is not available on ${agent} (claude-only)`,
      });

      return slug;
    },
  );

  return { text, warnings };
}
