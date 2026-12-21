import type { FlowYamlV1 } from "@/lib/config.schema";

// The node-form free-text list control (StringListField) lets the author keep a
// transient blank row mid-edit — good UX — but every field it edits is
// `z.array(z.string().min(1))`, so a persisted "" or whitespace-only entry fails
// validation at compile/launch (CONFIG). The legacy comma inputs filtered these
// via `.split(",").map(trim).filter(Boolean)`; the structured control does not,
// so we re-establish the same guarantee at the one canvas→YAML serialize
// boundary — NOT per-keystroke, which would erase the row the author is mid-way
// through typing. (MultiSelectField trims and rejects empties at add-time, so it
// never leaks a blank — only StringListField does.)
//
// Scoped to the KNOWN DSL list-field keys below, never an arbitrary string
// array: the flow manifest and every node shape are `.passthrough()`, so author
// extension keys (e.g. `x-*` string arrays) survive parsing and MUST be
// preserved verbatim — a blanket prune would silently corrupt them. Trims kept
// values (matching the legacy filter) and omits a list that becomes empty
// (sparse convention). Pure; never mutates the input.
const PRUNED_LIST_FIELDS: ReadonlySet<string> = new Set([
  "restrictions", // ai_coding / orchestrator / judge settings
  "decisions", // human settings + finish.human
  "roles", // human / form settings
  "assignees", // human settings
  "allowedTargets", // rework
  "allowedPaths", // settings.hooks.pathGuard
  "material_axes", // consensus
  "required_sections", // output.produces[] (ADR-247)
]);

function stripUndefined(
  record: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(record)) {
    if (v !== undefined) out[k] = v;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Remove empty/undefined ADR-247 sub-objects from a node's `output` block so
 * set → clear → re-set leaves YAML strictly sparse (RWS-08).
 */
export function compactSparseOutput(
  output: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!output) return undefined;
  const next: Record<string, unknown> = { ...output };

  for (const key of ["result", "repair", "changes"] as const) {
    const sub = next[key];

    if (sub !== null && typeof sub === "object" && !Array.isArray(sub)) {
      const cleaned = stripUndefined(sub as Record<string, unknown>);

      if (cleaned) {
        if (key === "repair" && cleaned.enabled === false) {
          next[key] = { enabled: false };
        } else if (key === "changes") {
          if (Array.isArray(cleaned.paths) && cleaned.paths.length === 0) {
            delete cleaned.paths;
          }
          next[key] = cleaned;
        } else {
          next[key] = cleaned;
        }
      } else {
        delete next[key];
      }
    } else if (sub === undefined) {
      delete next[key];
    }
  }

  if (Array.isArray(next.produces)) {
    if (next.produces.length === 0) delete next.produces;
  } else if (next.produces === undefined) {
    delete next.produces;
  }

  return stripUndefined(next);
}

/**
 * Remove empty/undefined `defaults.output_repair` and `defaults.session_policy`
 * so Flow metadata stays strictly sparse for `< 3.18.0` manifests (RWS-08).
 */
export function compactSparseDefaults(
  defaults: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!defaults) return undefined;
  const next: Record<string, unknown> = { ...defaults };

  if (
    next.output_repair !== null &&
    typeof next.output_repair === "object" &&
    !Array.isArray(next.output_repair)
  ) {
    const cleaned = stripUndefined(next.output_repair as Record<string, unknown>);

    if (cleaned) {
      next.output_repair =
        cleaned.enabled === false ? { enabled: false } : cleaned;
    } else {
      delete next.output_repair;
    }
  } else if (next.output_repair === undefined) {
    delete next.output_repair;
  }

  if (next.session_policy === "" || next.session_policy === undefined) {
    delete next.session_policy;
  }

  return stripUndefined(next);
}

export function pruneEmptyListEntries(manifest: FlowYamlV1): FlowYamlV1 {
  return prune(manifest) as FlowYamlV1;
}

function prune(value: unknown, parentKey?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => prune(item));

  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};

    for (const [key, entry] of Object.entries(value)) {
      const shouldPruneList =
        PRUNED_LIST_FIELDS.has(key) ||
        (key === "paths" && parentKey === "changes");

      if (shouldPruneList && isNonEmptyStringArray(entry)) {
        const cleaned = entry
          .map((item) => item.trim())
          .filter((item) => item.length > 0);

        if (cleaned.length > 0) out[key] = cleaned;
        // else: omit the now-empty list (sparse — matches the legacy filter).
      } else {
        out[key] = prune(entry, key);
      }
    }

    return out;
  }

  return value;
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === "string")
  );
}
