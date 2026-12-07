// Structured catalog for `AGENT_TRIGGER_EVENT_KINDS` (ADR-240).
// Exhaustive 1:1 membership with `AGENT_TRIGGER_EVENT_KINDS` is enforced by
// `web/lib/domain-events/__tests__/event-catalog.test.ts`.

import {
  AGENT_TRIGGER_EVENT_KINDS,
  type DomainEventKind,
} from "@/lib/domain-events/taxonomy";

export type AgentTriggerEventKind = (typeof AGENT_TRIGGER_EVENT_KINDS)[number];

export const AGENT_EVENT_CATEGORIES = [
  "tasks",
  "run_outcomes",
  "review_rework",
  "attention_ops",
] as const;

export type EventCategoryId = (typeof AGENT_EVENT_CATEGORIES)[number];

export const EVENT_FILTER_AXES_ORDER = [
  "flowIds",
  "actorTypes",
  "causes",
  "taskStatuses",
  "runKinds",
] as const;

export type EventFilterAxis = (typeof EVENT_FILTER_AXES_ORDER)[number];

export type AgentEventCatalogEntry = Readonly<{
  kind: AgentTriggerEventKind;
  category: EventCategoryId;
  filterAxes: readonly EventFilterAxis[];
  suggestedCauses?: readonly string[];
}>;

export const AGENT_EVENT_CATALOG: readonly AgentEventCatalogEntry[] = [
  // Tasks & comments
  {
    kind: "task.created",
    category: "tasks",
    filterAxes: ["actorTypes", "taskStatuses"],
  },
  {
    kind: "task.comment_added",
    category: "tasks",
    filterAxes: ["actorTypes", "taskStatuses"],
  },
  {
    kind: "task.triage_requeued",
    category: "tasks",
    filterAxes: ["actorTypes", "taskStatuses"],
  },
  {
    kind: "task.clarification_answered",
    category: "tasks",
    filterAxes: ["actorTypes", "taskStatuses"],
  },
  {
    kind: "task.clarification_cancelled",
    category: "tasks",
    filterAxes: ["actorTypes", "taskStatuses"],
  },

  // Run outcomes & failures
  {
    kind: "run.done",
    category: "run_outcomes",
    filterAxes: ["flowIds", "runKinds", "taskStatuses", "actorTypes"],
  },
  {
    kind: "run.failed",
    category: "run_outcomes",
    filterAxes: ["flowIds", "causes", "runKinds", "taskStatuses", "actorTypes"],
    suggestedCauses: [
      "budget_breach",
      "rework_exhausted",
      "max_duration",
      "result_invalid",
      "prompt_failed",
    ],
  },
  {
    kind: "run.crashed",
    category: "run_outcomes",
    filterAxes: ["flowIds", "causes", "runKinds", "taskStatuses", "actorTypes"],
    suggestedCauses: [
      "session_crashed",
      "stream_lost",
      "worktree_gone",
      "owner_poisoned",
    ],
  },
  {
    kind: "run.abandoned",
    category: "run_outcomes",
    filterAxes: ["flowIds", "causes", "runKinds", "taskStatuses", "actorTypes"],
    suggestedCauses: ["user", "stop", "discard", "budget_abandoned"],
  },
  {
    kind: "gate.failed",
    category: "run_outcomes",
    filterAxes: ["flowIds", "runKinds", "taskStatuses"],
  },

  // Review & rework
  {
    kind: "run.review",
    category: "review_rework",
    filterAxes: ["flowIds", "causes", "runKinds", "taskStatuses"],
    suggestedCauses: [
      "graph_completed",
      "agent_exit",
      "operator_stop",
      "classified_failure_review",
    ],
  },
  {
    kind: "run.review_opened",
    category: "review_rework",
    filterAxes: ["flowIds", "runKinds", "taskStatuses"],
  },
  {
    kind: "run.rework_claimed",
    category: "review_rework",
    filterAxes: ["flowIds", "actorTypes", "runKinds", "taskStatuses"],
  },
  {
    kind: "run.rework_returned",
    category: "review_rework",
    filterAxes: ["flowIds", "actorTypes", "runKinds", "taskStatuses"],
  },

  // Human attention & operations
  {
    kind: "task.clarification_requested",
    category: "attention_ops",
    filterAxes: ["actorTypes", "taskStatuses"],
  },
  {
    kind: "run.needs_input",
    category: "attention_ops",
    filterAxes: ["flowIds", "runKinds", "taskStatuses"],
  },
  {
    kind: "run.escalated",
    category: "attention_ops",
    filterAxes: ["flowIds", "causes", "runKinds", "taskStatuses"],
    suggestedCauses: ["budget_exceeded", "node_interrupt", "hook_trip"],
  },
  {
    kind: "run.operational_attention_acknowledged",
    category: "attention_ops",
    filterAxes: ["actorTypes", "runKinds"],
  },
  {
    kind: "run.operational_cleanup_changed",
    category: "attention_ops",
    filterAxes: ["actorTypes", "runKinds"],
  },
] as const;

const CATALOG_BY_KIND = new Map<string, AgentEventCatalogEntry>(
  AGENT_EVENT_CATALOG.map((entry) => [entry.kind, entry]),
);

export function getEventCatalogEntry(
  kind: string,
): AgentEventCatalogEntry | undefined {
  return CATALOG_BY_KIND.get(kind);
}

export type AgentEventBundleId =
  | "tasks_triage"
  | "failures"
  | "review"
  | "needs_attention";

export type AgentEventBundle = Readonly<{
  id: AgentEventBundleId;
  kinds: readonly AgentTriggerEventKind[];
}>;

export const AGENT_EVENT_BUNDLES: readonly AgentEventBundle[] = [
  {
    id: "tasks_triage",
    kinds: ["task.created", "task.comment_added", "task.triage_requeued"],
  },
  {
    id: "failures",
    kinds: ["run.failed", "run.crashed", "gate.failed"],
  },
  {
    id: "review",
    kinds: [
      "run.review",
      "run.review_opened",
      "run.rework_claimed",
      "run.rework_returned",
    ],
  },
  {
    id: "needs_attention",
    kinds: [
      "run.needs_input",
      "run.escalated",
      "task.clarification_requested",
    ],
  },
] as const;

export function relevantFilterAxesForKinds(
  kinds: readonly string[],
): EventFilterAxis[] {
  const present = new Set<EventFilterAxis>();

  for (const kind of kinds) {
    const entry = CATALOG_BY_KIND.get(kind);

    if (!entry) continue;
    for (const axis of entry.filterAxes) {
      present.add(axis);
    }
  }

  return EVENT_FILTER_AXES_ORDER.filter((axis) => present.has(axis));
}

export function suggestedCausesForKinds(kinds: readonly string[]): string[] {
  const causes = new Set<string>();

  for (const kind of kinds) {
    const entry = CATALOG_BY_KIND.get(kind);

    if (!entry?.suggestedCauses) continue;
    for (const c of entry.suggestedCauses) causes.add(c);
  }

  return [...causes].sort((a, b) => a.localeCompare(b));
}

export function eventCatalogMessageKey(kind: string): string {
  return kind.replaceAll(".", "_");
}

export function filterCatalogByAllowedKinds(
  allowedKinds?: readonly DomainEventKind[],
): readonly AgentEventCatalogEntry[] {
  if (!allowedKinds) return AGENT_EVENT_CATALOG;
  const allowSet = new Set<string>(allowedKinds);

  return AGENT_EVENT_CATALOG.filter((entry) => allowSet.has(entry.kind));
}
