import type {
  HitlDecisionControlsLabels,
  ReviewSchema,
} from "@/components/board/hitl/hitl-decision-labels";
import type { ConsensusResolutionSchema } from "@/lib/flows/consensus-resolution";
import type { FormSchemaFieldType } from "@/lib/flows/editor/form-schema-edit";
import type { HitlOption } from "@/lib/queries/hitl";
import type { NoProgressDiagnostics } from "@/lib/runs/no-progress-diagnostics";

import { decodeConsensusResolutionSchema } from "@/lib/flows/consensus-resolution";
import { parseNoProgressDiagnostics } from "@/lib/runs/no-progress-diagnostics";

export interface ReviewLoopInfo {
  gateAttempt: number;
  // Total allowed gate visits = maxLoops + 1 (the initial visit is attempt 1).
  totalVisits: number;
  // Mirrors the hitl-validate exhaustion rule: rework is rejected (422) when
  // gateAttempt > maxLoops — the UI disables it at the same boundary.
  exhausted: boolean;
}

// Loop visibility (ADR-071 D5): both fields must be server-stamped numbers —
// a legacy row (fields absent) or a no-rework node (maxLoops null) yields
// null: no chip, no boundary. Exactly the validate-rule applicability check.
export function reviewLoopInfo(
  reviewSchema: ReviewSchema | null,
): ReviewLoopInfo | null {
  if (!reviewSchema) return null;

  const { maxLoops, gateAttempt } = reviewSchema;

  if (typeof maxLoops !== "number" || typeof gateAttempt !== "number") {
    return null;
  }

  return {
    gateAttempt,
    totalVisits: maxLoops + 1,
    exhausted: gateAttempt > maxLoops,
  };
}

// Approval waits until every decision child is answered, here or kept from
// the previous round (the server rule). Without the pending list the plan's
// own decisions are the only evidence.
export function isPlanReviewApprovalBlocked(
  decisionCount: number | undefined,
  pendingPlanDecisionIds: readonly string[] | null | undefined,
): boolean {
  return (
    (decisionCount ?? 0) > 0 &&
    (pendingPlanDecisionIds == null || pendingPlanDecisionIds.length > 0)
  );
}

// A single field view derived from a stored `form_schema` doc (config.schema
// `formSchemaSchema`). Narrowed structurally so the pure presentational layer
// stays decoupled from the server-side Zod type.
export interface HitlFormFieldView {
  name: string;
  label?: string;
  type?: string;
  required?: boolean;
  options?: string[];
}

export function normalizeAgentQuestionField(
  kind: string,
  field: HitlFormFieldView,
): HitlFormFieldView {
  return kind === "agent_question" && field.type === "enum"
    ? { ...field, type: "string" }
    : field;
}

// ADR-162: the HITL form renders every field as a text input, so the submitted
// value is always a raw string and has to be coerced back to the field's
// declared type before the server re-validates it against the same
// `formSchemaSchema`. The map is keyed by the field-type union, so a new type
// added to the grammar is a COMPILE error here instead of silently falling
// through to the raw string — which is how `json` (the one type that accepts
// any value, and would therefore have stored the raw string as a silent
// success) was missed the first time.
const FORM_FIELD_COERCERS: Record<
  FormSchemaFieldType,
  (raw: string) => unknown
> = {
  string: (raw) => raw,
  enum: (raw) => raw,
  number: (raw) => {
    const n = Number(raw);

    return Number.isFinite(n) ? n : raw;
  },
  boolean: (raw) => raw === "true",
  // A text input cannot express an array/object; the raw string is submitted so
  // the server's validator rejects it with an actionable message rather than
  // this layer guessing a shape.
  array: (raw) => raw,
  object: (raw) => raw,
  json: (raw) => {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  },
};

// True when the raw text parses as JSON — i.e. `coerceFormFieldValue` will
// store structure rather than the string. Drives the `json` field's live hint so
// the operator sees which of the two happens BEFORE submitting.
export function isJsonText(raw: string): boolean {
  try {
    JSON.parse(raw);

    return true;
  } catch {
    return false;
  }
}

// Coerces one raw form input to its declared type. An unknown/absent type (a
// stored schema this build does not know) keeps the raw string.
export function coerceFormFieldValue(
  type: string | undefined,
  raw: string,
): unknown {
  const coerce = (
    FORM_FIELD_COERCERS as Record<string, (r: string) => unknown>
  )[type ?? ""];

  return coerce ? coerce(raw) : raw;
}

// A `form` or task-bound `agent_question` HITL renders option buttons +
// free-text per field ONLY when the stored schema is a form-schema doc with a
// non-empty `fields[]`. Any other schema falls back to the raw-JSON editor.
export function formFieldsFromSchema(
  schema: unknown,
): HitlFormFieldView[] | null {
  if (!schema || typeof schema !== "object") return null;
  const fields = (schema as { fields?: unknown }).fields;

  if (!Array.isArray(fields) || fields.length === 0) return null;

  const views = fields.filter(
    (f): f is HitlFormFieldView =>
      !!f &&
      typeof f === "object" &&
      typeof (f as { name?: unknown }).name === "string",
  );

  return views.length > 0 ? views : null;
}

type PermissionOptionMeaning =
  | "allow_once"
  | "allow_with_updates"
  | "allow_always"
  | "reject";

function normalizedPermissionOption(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
}

function permissionOptionMeaning(
  option: HitlOption,
): PermissionOptionMeaning | null {
  const values = new Set([
    normalizedPermissionOption(option.optionId),
    normalizedPermissionOption(option.label),
  ]);

  if (values.has("allow-once")) return "allow_once";
  if (values.has("allow-with-updates")) return "allow_with_updates";
  if (values.has("allow-always")) return "allow_always";
  if (values.has("reject") || values.has("reject-once")) return "reject";

  return null;
}

export function permissionOptionLabel(
  option: HitlOption,
  labels: Pick<
    HitlDecisionControlsLabels,
    | "permissionAllowOnce"
    | "permissionAllowWithUpdates"
    | "permissionAllowAlways"
    | "permissionReject"
  >,
): string {
  switch (permissionOptionMeaning(option)) {
    case "allow_once":
      return labels.permissionAllowOnce ?? option.label;
    case "allow_with_updates":
      return labels.permissionAllowWithUpdates ?? option.label;
    case "allow_always":
      return labels.permissionAllowAlways ?? option.label;
    case "reject":
      return labels.permissionReject ?? option.label;
    default:
      return option.label;
  }
}

export function isRejectPermissionOption(option: HitlOption): boolean {
  return permissionOptionMeaning(option) === "reject";
}

// Structural view of the watchdog-stamped budget_breach `schema` (LOCKED in the
// spec): { kind, scope, meter, current, limit, decisions }. Narrowed here so the
// pure card stays decoupled from the server type. Returns null for any other
// schema (the branch only renders for a real budget_breach row).
export interface BudgetBreachView {
  scope: "run" | "task" | "tree";
  meter: "tokens" | "failures" | "wallclock";
  current: number;
  limit: number;
}

export function budgetBreachFromSchema(
  schema: unknown,
): BudgetBreachView | null {
  if (!schema || typeof schema !== "object") return null;
  const s = schema as Record<string, unknown>;

  if (s.kind !== "budget_breach") return null;
  if (
    (s.scope !== "run" && s.scope !== "task" && s.scope !== "tree") ||
    (s.meter !== "tokens" &&
      s.meter !== "failures" &&
      s.meter !== "wallclock") ||
    typeof s.current !== "number" ||
    typeof s.limit !== "number"
  ) {
    return null;
  }

  return {
    scope: s.scope,
    meter: s.meter,
    current: s.current,
    limit: s.limit,
  };
}

// Structural view of the hook_trip `schema` (ADR-108 / M40):
// { kind: "hook_trip", rule, decisions: ["resume","abort"], toolCall? }. Only a
// `halt` rule escalates to a HITL (repetition / no_progress; path_guard is
// deny-and-continue and never reaches here). `toolCallTitle` is the offending
// call's display title when the adapter supplied one. Returns null for any other
// schema so the branch renders only for a real hook_trip row.
export interface HookTripView {
  rule: string;
  toolCallTitle?: string;
  diagnostics?: NoProgressDiagnostics;
}

export function hookTripFromSchema(schema: unknown): HookTripView | null {
  if (!schema || typeof schema !== "object") return null;
  const s = schema as Record<string, unknown>;

  if (s.kind !== "hook_trip" || typeof s.rule !== "string") return null;

  const toolCall = s.toolCall as { title?: unknown } | null | undefined;
  const title =
    toolCall && typeof toolCall.title === "string" ? toolCall.title : undefined;

  const diagnostics = parseNoProgressDiagnostics(s.diagnostics);

  return {
    rule: s.rule,
    ...(title ? { toolCallTitle: title } : {}),
    ...(diagnostics ? { diagnostics } : {}),
  };
}

// The card decodes the SAME record the server validates, through the shared
// client-safe decoder, so the slots it disables are exactly the slots the
// response route refuses. A record with no consensus decision is not a card.
export type ConsensusHitlView = ConsensusResolutionSchema;

export function consensusHitlFromSchema(
  schema: unknown,
): ConsensusHitlView | null {
  const decoded = decodeConsensusResolutionSchema(schema);

  if (!decoded) return null;

  return decoded.allowedDecisions.some(
    (decision) =>
      decision.startsWith("pick-draft-") ||
      decision === "provide-resolution" ||
      decision === "re-run-round" ||
      decision === "abort",
  )
    ? decoded
    : null;
}

// String-token variant of fillTemplate for the breach summary (scope/meter are
// localized words, current/limit are numbers stringified by the caller).
export function fillStringTemplate(
  template: string,
  tokens: Record<string, string>,
): string {
  return Object.entries(tokens).reduce(
    (out, [token, value]) => out.replace(token, value),
    template,
  );
}

// `$`-token label templates (house pattern — see flow-graph-view
// formatCount): the catalog stores literal `$count`/`$n`/`$m` placeholders.
export function fillTemplate(
  template: string,
  tokens: Record<string, number>,
): string {
  return Object.entries(tokens).reduce(
    (out, [token, value]) => out.replace(token, String(value)),
    template,
  );
}

export function labeledNumber(template: string, n: number): string {
  return fillTemplate(template, { $n: n });
}
