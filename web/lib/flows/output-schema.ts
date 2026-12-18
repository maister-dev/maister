import "server-only";

import type { FormFieldItems, FormSchema } from "@/lib/config.schema";

// M26 (ADR-063): the single structured-output validator. HITL forms and graph
// node `output.result` both validate against the same `formSchemaSchema`
// grammar (string/number/boolean/enum/array/object-with-fields/json). Pure
// function, returns a discriminated result — never throws. The field/schema
// types are derived from the Zod-owned `FormSchema` so the validator can never
// drift from the parser grammar.
// ADR-162: a structural pre-pass runs BEFORE any field check — unsafe own keys
// and depth/key-count/array-length bounds. It applies to all three consumers of
// this validator (node output, HITL form/human responses, Brain lesson
// distillation), which all validate LLM-origin payloads.

type SchemaField = FormSchema["fields"][number];

// The shape shared by a named field and a nameless array-element declaration —
// everything the value check needs, nothing the authoring layer adds.
type ValueSpec = {
  type: SchemaField["type"];
  options?: readonly string[];
  fields?: readonly SchemaField[];
  items?: FormFieldItems;
};

// Structural bounds on an LLM-authored payload. Deliberately constants, not env
// vars: `MAISTER_NODE_OUTPUT_MAX_BYTES` is the capacity dial and already
// subsumes per-string length.
export const MAX_OUTPUT_DEPTH = 64;
export const MAX_OUTPUT_OBJECT_KEYS = 10_000;
export const MAX_OUTPUT_ARRAY_LENGTH = 10_000;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// ADR-165: the structural failure CLASS, so a caller that must persist a
// machine-readable reason (a `run_results.invalid_reason`) does not have to
// pattern-match the prose. Field-level failures carry no class — they are all
// "the payload did not satisfy the declared schema".
export type StructuredOutputFailureReason =
  "unsafe_key" | "depth_limit" | "key_limit" | "array_limit";

export type StructuredOutputIssue = {
  path: string;
  code: "required" | "type" | "enum" | "structural" | "schema";
  message: string;
  reason?: StructuredOutputFailureReason;
};

export const DEFAULT_MAX_STRUCTURED_ISSUES = 25;

type StructuralFailure = {
  message: string;
  reason: StructuredOutputFailureReason;
};

// Walks the payload once for the bounds that no per-field rule can express.
// Depth counts containers only, so a scalar leaf at MAX_OUTPUT_DEPTH is valid.
function checkStructure(root: unknown): StructuralFailure | null {
  let totalKeys = 0;

  function walk(
    value: unknown,
    path: string,
    depth: number,
  ): StructuralFailure | null {
    if (Array.isArray(value)) {
      if (depth > MAX_OUTPUT_DEPTH) {
        return {
          message: `payload exceeds the maximum nesting depth (${MAX_OUTPUT_DEPTH}) at ${path}`,
          reason: "depth_limit",
        };
      }
      if (value.length > MAX_OUTPUT_ARRAY_LENGTH) {
        return {
          message: `array at ${path} exceeds the maximum length (${MAX_OUTPUT_ARRAY_LENGTH})`,
          reason: "array_limit",
        };
      }
      for (let i = 0; i < value.length; i += 1) {
        const err = walk(value[i], `${path}[${i}]`, depth + 1);

        if (err) return err;
      }

      return null;
    }

    if (isPlainObject(value)) {
      if (depth > MAX_OUTPUT_DEPTH) {
        return {
          message: `payload exceeds the maximum nesting depth (${MAX_OUTPUT_DEPTH}) at ${path}`,
          reason: "depth_limit",
        };
      }
      const keys = Object.keys(value);

      totalKeys += keys.length;
      if (totalKeys > MAX_OUTPUT_OBJECT_KEYS) {
        return {
          message: `payload exceeds the maximum object key count (${MAX_OUTPUT_OBJECT_KEYS})`,
          reason: "key_limit",
        };
      }
      for (const key of keys) {
        const keyPath = `${path}.${key}`;

        if (UNSAFE_KEYS.has(key)) {
          return {
            message: `unsafe key "${key}" at ${keyPath}`,
            reason: "unsafe_key",
          };
        }
        const err = walk(value[key], keyPath, depth + 1);

        if (err) return err;
      }

      return null;
    }

    return null;
  }

  return walk(root, "$", 1);
}

// Type check for a value that is known to be present. `label` is the display
// name in the error message — a field name at the top, `name[i]` for an array
// element.
function checkValue(
  value: unknown,
  spec: ValueSpec,
  label: string,
): string | null {
  switch (spec.type) {
    case "string":
      if (typeof value !== "string") return `field "${label}" must be a string`;
      break;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return `field "${label}" must be a finite number`;
      }
      break;
    case "boolean":
      if (typeof value !== "boolean")
        return `field "${label}" must be a boolean`;
      break;
    case "enum": {
      if (typeof value !== "string") return `field "${label}" must be a string`;
      const opts = spec.options ?? [];

      if (!opts.includes(value)) {
        return `field "${label}" must be one of [${opts.join(", ")}]`;
      }
      break;
    }
    case "array": {
      if (!Array.isArray(value)) return `field "${label}" must be an array`;
      const items = spec.items;

      if (!items) break;
      for (let i = 0; i < value.length; i += 1) {
        const err = checkValue(value[i], items, `${label}[${i}]`);

        if (err) return err;
      }
      break;
    }
    case "object": {
      if (!isPlainObject(value)) return `field "${label}" must be an object`;
      for (const child of spec.fields ?? []) {
        const err = checkField(value[child.name], child);

        if (err) return `in "${label}": ${err}`;
      }
      break;
    }
    case "json":
      break;
  }

  return null;
}

function checkField(value: unknown, field: SchemaField): string | null {
  const required = field.required ?? false;
  // ADR-162 (C-4): for `json` — and only `json` — an explicit JSON null is a
  // PRESENT value; an opaque field whose legitimate value is null would
  // otherwise be unrepresentable. Every other type keeps the M26 rule.
  const present =
    field.type === "json"
      ? value !== undefined
      : value !== undefined && value !== null;

  if (!present) {
    if (required) return `field "${field.name}" is required`;

    return null;
  }

  return checkValue(value, field, field.name);
}

export function validateStructuredOutput(
  value: unknown,
  schema: unknown,
):
  | { ok: true }
  | { ok: false; message: string; reason?: StructuredOutputFailureReason } {
  if (!schema || typeof schema !== "object") {
    return { ok: false, message: "schema is missing or malformed" };
  }
  const rawFields = (schema as { fields?: unknown }).fields;

  if (!Array.isArray(rawFields)) {
    return { ok: false, message: "schema.fields is not an array" };
  }
  if (!isPlainObject(value)) {
    return { ok: false, message: "value must be a JSON object" };
  }

  const structural = checkStructure(value);

  if (structural) {
    return {
      ok: false,
      message: structural.message,
      reason: structural.reason,
    };
  }

  for (const field of rawFields as FormSchema["fields"]) {
    const err = checkField(value[field.name], field);

    if (err) return { ok: false, message: err };
  }

  return { ok: true };
}

function collectValueIssues(
  value: unknown,
  spec: ValueSpec,
  fieldPath: string,
  label: string,
  issues: StructuredOutputIssue[],
  scanCap: number,
  state: { overflow: boolean },
): void {
  const push = (issue: StructuredOutputIssue): void => {
    if (issues.length >= scanCap) {
      state.overflow = true;

      return;
    }
    issues.push(issue);
  };

  switch (spec.type) {
    case "string":
      if (typeof value !== "string") {
        push({
          path: fieldPath,
          code: "type",
          message: `field "${label}" must be a string`,
        });
      }
      break;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        push({
          path: fieldPath,
          code: "type",
          message: `field "${label}" must be a finite number`,
        });
      }
      break;
    case "boolean":
      if (typeof value !== "boolean") {
        push({
          path: fieldPath,
          code: "type",
          message: `field "${label}" must be a boolean`,
        });
      }
      break;
    case "enum": {
      if (typeof value !== "string") {
        push({
          path: fieldPath,
          code: "type",
          message: `field "${label}" must be a string`,
        });
        break;
      }
      const opts = spec.options ?? [];

      if (!opts.includes(value)) {
        push({
          path: fieldPath,
          code: "enum",
          message: `field "${label}" must be one of [${opts.join(", ")}]`,
        });
      }
      break;
    }
    case "array": {
      if (!Array.isArray(value)) {
        push({
          path: fieldPath,
          code: "type",
          message: `field "${label}" must be an array`,
        });
        break;
      }
      const items = spec.items;

      if (!items) break;
      for (let i = 0; i < value.length; i += 1) {
        if (state.overflow) break;
        collectValueIssues(
          value[i],
          items,
          `${fieldPath}[${i}]`,
          `${label}[${i}]`,
          issues,
          scanCap,
          state,
        );
      }
      break;
    }
    case "object": {
      if (!isPlainObject(value)) {
        push({
          path: fieldPath,
          code: "type",
          message: `field "${label}" must be an object`,
        });
        break;
      }
      for (const child of spec.fields ?? []) {
        if (state.overflow) break;
        collectFieldIssues(
          value[child.name],
          child,
          `${fieldPath}.${child.name}`,
          issues,
          scanCap,
          state,
        );
      }
      break;
    }
    case "json":
      break;
  }
}

function collectFieldIssues(
  value: unknown,
  field: SchemaField,
  fieldPath: string,
  issues: StructuredOutputIssue[],
  scanCap: number,
  state: { overflow: boolean },
): void {
  const required = field.required ?? false;
  const present =
    field.type === "json"
      ? value !== undefined
      : value !== undefined && value !== null;

  if (!present) {
    if (required) {
      if (issues.length >= scanCap) {
        state.overflow = true;

        return;
      }
      issues.push({
        path: fieldPath,
        code: "required",
        message: `field "${field.name}" is required`,
      });
    }

    return;
  }

  collectValueIssues(value, field, fieldPath, field.name, issues, scanCap, state);
}

/**
 * ADR-247: bounded, deterministically sorted multi-issue variant of
 * `validateStructuredOutput`. Leaves `validateStructuredOutput`'s single-error
 * return message untouched for backward compatibility.
 */
export function validateStructuredOutputAll(
  value: unknown,
  schema: unknown,
  maxIssues = DEFAULT_MAX_STRUCTURED_ISSUES,
):
  | { ok: true }
  | { ok: false; issues: StructuredOutputIssue[]; truncated: boolean } {
  const limit = Math.max(1, Math.floor(maxIssues));

  if (!schema || typeof schema !== "object") {
    return {
      ok: false,
      issues: [
        { path: "$", code: "schema", message: "schema is missing or malformed" },
      ],
      truncated: false,
    };
  }
  const rawFields = (schema as { fields?: unknown }).fields;

  if (!Array.isArray(rawFields)) {
    return {
      ok: false,
      issues: [
        { path: "$", code: "schema", message: "schema.fields is not an array" },
      ],
      truncated: false,
    };
  }
  if (!isPlainObject(value)) {
    return {
      ok: false,
      issues: [
        { path: "$", code: "type", message: "value must be a JSON object" },
      ],
      truncated: false,
    };
  }

  const structural = checkStructure(value);

  if (structural) {
    return {
      ok: false,
      issues: [
        {
          path: "$",
          code: "structural",
          message: structural.message,
          reason: structural.reason,
        },
      ],
      truncated: false,
    };
  }

  const issues: StructuredOutputIssue[] = [];
  const state = { overflow: false };
  const scanCap = Math.max(limit * 8, 200);
  const sortedFields = [...(rawFields as FormSchema["fields"])].sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  for (const field of sortedFields) {
    if (state.overflow) break;
    collectFieldIssues(value[field.name], field, field.name, issues, scanCap, state);
  }

  if (issues.length === 0) return { ok: true };

  issues.sort(
    (a, b) =>
      a.path.localeCompare(b.path) ||
      a.code.localeCompare(b.code) ||
      a.message.localeCompare(b.message),
  );
  const truncated = state.overflow || issues.length > limit;

  return {
    ok: false,
    issues: truncated ? issues.slice(0, limit) : issues,
    truncated,
  };
}
