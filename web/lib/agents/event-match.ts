// Structured event match filter contract & pure matcher (ADR-239).
// Client-import-safe (zero `server-only`, zero DB imports).

import { z } from "zod";

import { postgresTextSchema } from "@/lib/text-schema";

export const AGENT_EVENT_FILTER_ACTOR_TYPES = [
  "user",
  "system",
  "agent",
] as const;
export type AgentEventFilterActorType =
  (typeof AGENT_EVENT_FILTER_ACTOR_TYPES)[number];

export const AGENT_EVENT_FILTER_TASK_STATUSES = [
  "Backlog",
  "InFlight",
  "Done",
  "Abandoned",
] as const;
export type AgentEventFilterTaskStatus =
  (typeof AGENT_EVENT_FILTER_TASK_STATUSES)[number];

export const AGENT_EVENT_FILTER_RUN_KINDS = [
  "flow",
  "agent",
  "scratch",
] as const;
export type AgentEventFilterRunKind =
  (typeof AGENT_EVENT_FILTER_RUN_KINDS)[number];

const MAX_EVENT_FILTERS_JSON_BYTES = 4096;

const nonEmptyTokenSchema = postgresTextSchema.trim().min(1).max(128);

export const agentEventMatchFiltersSchema = z
  .object({
    flowIds: z.array(nonEmptyTokenSchema).max(32).optional(),
    actorTypes: z.array(z.enum(AGENT_EVENT_FILTER_ACTOR_TYPES)).max(3).optional(),
    causes: z.array(nonEmptyTokenSchema).max(32).optional(),
    taskStatuses: z
      .array(z.enum(AGENT_EVENT_FILTER_TASK_STATUSES))
      .max(4)
      .optional(),
    runKinds: z.array(z.enum(AGENT_EVENT_FILTER_RUN_KINDS)).max(3).optional(),
  })
  .strict()
  .refine(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength <=
      MAX_EVENT_FILTERS_JSON_BYTES,
    `eventFilters serialized size must not exceed ${MAX_EVENT_FILTERS_JSON_BYTES} bytes`,
  );

export const nonEmptyAgentEventMatchFiltersSchema =
  agentEventMatchFiltersSchema.refine(
    (value) => {
      const entries = Object.values(value);

      return (
        entries.length > 0 &&
        entries.every((arr) => Array.isArray(arr) && arr.length > 0)
      );
    },
    "eventFilters snapshot must be a non-empty object with non-empty filter arrays when present",
  );

export type AgentEventMatchFilters = z.infer<typeof agentEventMatchFiltersSchema>;

export type AgentEventMatch = {
  kinds: string[];
  filters?: AgentEventMatchFilters;
};

export type AgentEventFilterContext = Readonly<{
  kind: string;
  actorType?: string | null;
  flowId?: string | null;
  flowAliases?: readonly string[];
  cause?: string | null;
  causeAliases?: readonly string[];
  taskStatus?: string | null;
  runKind?: string | null;
}>;

function dedupeSorted<T extends string>(values: readonly T[] | undefined): T[] | undefined {
  if (!values || values.length === 0) return undefined;
  const cleaned = [...new Set(values.map((v) => v.trim() as T).filter((v) => v.length > 0))].sort(
    (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  );

  return cleaned.length > 0 ? cleaned : undefined;
}

export function normalizeAgentEventFilters(
  filters?: AgentEventMatchFilters | null,
): AgentEventMatchFilters | undefined {
  if (!filters) return undefined;

  const actorTypes = dedupeSorted(filters.actorTypes);
  const causes = dedupeSorted(filters.causes);
  const flowIds = dedupeSorted(filters.flowIds);
  const runKinds = dedupeSorted(filters.runKinds);
  const taskStatuses = dedupeSorted(filters.taskStatuses);

  const normalized: AgentEventMatchFilters = {};

  if (actorTypes) normalized.actorTypes = actorTypes;
  if (causes) normalized.causes = causes;
  if (flowIds) normalized.flowIds = flowIds;
  if (runKinds) normalized.runKinds = runKinds;
  if (taskStatuses) normalized.taskStatuses = taskStatuses;

  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function normalizeAgentEventMatch(input: {
  kinds: readonly string[];
  filters?: AgentEventMatchFilters | null;
}): AgentEventMatch {
  const kinds = dedupeSorted(input.kinds) ?? [];
  const filters = normalizeAgentEventFilters(input.filters);

  return filters ? { kinds, filters } : { kinds };
}

export function countActiveEventFilters(
  filters?: AgentEventMatchFilters | null,
): number {
  const normalized = normalizeAgentEventFilters(filters);

  if (!normalized) return 0;

  return Object.keys(normalized).length;
}

export function areAgentEventFiltersEqual(
  a?: AgentEventMatchFilters | null,
  b?: AgentEventMatchFilters | null,
): boolean {
  const normA = normalizeAgentEventFilters(a);
  const normB = normalizeAgentEventFilters(b);

  if (!normA && !normB) return true;
  if (!normA || !normB) return false;

  return JSON.stringify(normA) === JSON.stringify(normB);
}

function logFilterRejection(kind: string, failedAxis: keyof AgentEventMatchFilters): void {
  if (
    typeof process !== "undefined" &&
    process.env.DEBUG &&
    typeof console.debug === "function"
  ) {
    // eslint-disable-next-line no-console -- DEBUG-gated pure matcher diagnostics
    console.debug("[event-match]", { kind, failedAxis });
  }
}

export type AgentEventFilterEvaluation =
  | { matched: true }
  | { matched: false; failedAxis: keyof AgentEventMatchFilters };

export function evaluateAgentEventFilter(
  filters: AgentEventMatchFilters | null | undefined,
  context: AgentEventFilterContext,
): AgentEventFilterEvaluation {
  const normalized = normalizeAgentEventFilters(filters);

  if (!normalized) return { matched: true };

  if (normalized.flowIds) {
    const candidates = [
      ...(context.flowId ? [context.flowId] : []),
      ...(context.flowAliases ?? []),
    ];
    const matchedFlow = candidates.some((id) =>
      normalized.flowIds!.includes(id),
    );

    if (!matchedFlow) {
      logFilterRejection(context.kind, "flowIds");

      return { matched: false, failedAxis: "flowIds" };
    }
  }

  if (normalized.actorTypes) {
    if (
      !context.actorType ||
      !(normalized.actorTypes as readonly string[]).includes(context.actorType)
    ) {
      logFilterRejection(context.kind, "actorTypes");

      return { matched: false, failedAxis: "actorTypes" };
    }
  }

  if (normalized.causes) {
    const causeCandidates = [
      ...(context.cause ? [context.cause] : []),
      ...(context.causeAliases ?? []),
    ];
    const matchedCause = causeCandidates.some((c) =>
      normalized.causes!.includes(c),
    );

    if (!matchedCause) {
      logFilterRejection(context.kind, "causes");

      return { matched: false, failedAxis: "causes" };
    }
  }

  if (normalized.taskStatuses) {
    if (
      !context.taskStatus ||
      !(normalized.taskStatuses as readonly string[]).includes(context.taskStatus)
    ) {
      logFilterRejection(context.kind, "taskStatuses");

      return { matched: false, failedAxis: "taskStatuses" };
    }
  }

  if (normalized.runKinds) {
    if (
      !context.runKind ||
      !(normalized.runKinds as readonly string[]).includes(context.runKind)
    ) {
      logFilterRejection(context.kind, "runKinds");

      return { matched: false, failedAxis: "runKinds" };
    }
  }

  return { matched: true };
}

export function matchesAgentEventFilter(
  filters: AgentEventMatchFilters | null | undefined,
  context: AgentEventFilterContext,
): boolean {
  return evaluateAgentEventFilter(filters, context).matched;
}

/**
 * Extracts all normalized token-only cause/reason candidates from a domain
 * event payload. Checks `payload.reason` (e.g. `run.escalated`:
 * `"budget_exceeded"`, `"node_interrupt"`, `"hook_trip"`), string
 * `payload.cause` (e.g. `run.review` or `node_interrupt` sub-cause), and
 * structured `TerminalCause` objects (`payload.cause.reason` / `.code`).
 */
export function extractEventCauseTokens(
  payload: Record<string, unknown> | null | undefined,
): string[] {
  if (!payload || typeof payload !== "object") return [];

  const tokens: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();

    if (trimmed.length > 0 && !tokens.includes(trimmed)) {
      tokens.push(trimmed);
    }
  };

  push(payload.reason);

  const rawCause = payload.cause;

  if (typeof rawCause === "string") {
    push(rawCause);
  } else if (rawCause && typeof rawCause === "object") {
    const causeObj = rawCause as Record<string, unknown>;

    push(causeObj.reason);
    push(causeObj.code);
  }

  return tokens;
}

/**
 * Extracts the primary normalized cause/reason token from a domain event payload.
 */
export function extractEventCauseToken(
  payload: Record<string, unknown> | null | undefined,
): string | null {
  return extractEventCauseTokens(payload)[0] ?? null;
}
