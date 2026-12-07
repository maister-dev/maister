import { describe, expect, it } from "vitest";

import {
  agentEventMatchFiltersSchema,
  areAgentEventFiltersEqual,
  countActiveEventFilters,
  evaluateAgentEventFilter,
  extractEventCauseToken,
  extractEventCauseTokens,
  matchesAgentEventFilter,
  nonEmptyAgentEventMatchFiltersSchema,
  normalizeAgentEventFilters,
  normalizeAgentEventMatch,
} from "@/lib/agents/event-match";
import { companyEventScheduleInputSchema } from "@/lib/agents/company-schedule-types";

describe("agentEventMatchFiltersSchema & normalization", () => {
  it("deduplicates, sorts axes, and omits empty filter axes so empty filters serialize without a filters key", () => {
    expect(
      normalizeAgentEventMatch({
        kinds: ["run.failed", "task.created", "run.failed"],
        filters: { flowIds: [], actorTypes: [] },
      }),
    ).toEqual({
      kinds: ["run.failed", "task.created"],
    });
    expect(
      "filters" in
        normalizeAgentEventMatch({
          kinds: ["task.created"],
          filters: { flowIds: [] },
        }),
    ).toBe(false);

    const normalized = normalizeAgentEventMatch({
      kinds: ["run.failed", "run.crashed"],
      filters: {
        flowIds: ["flow-b", "flow-a", "flow-b"],
        actorTypes: ["user", "agent", "user"],
        causes: ["budget_breach", "max_duration"],
      },
    });

    expect(normalized).toEqual({
      kinds: ["run.crashed", "run.failed"],
      filters: {
        actorTypes: ["agent", "user"],
        causes: ["budget_breach", "max_duration"],
        flowIds: ["flow-a", "flow-b"],
      },
    });
    expect(countActiveEventFilters(normalized.filters)).toBe(3);
  });

  it("rejects unknown keys, invalid enums, and oversize arrays", () => {
    expect(
      agentEventMatchFiltersSchema.safeParse({ unknownAxis: ["x"] }).success,
    ).toBe(false);
    expect(
      agentEventMatchFiltersSchema.safeParse({ actorTypes: ["robot"] }).success,
    ).toBe(false);
    expect(
      agentEventMatchFiltersSchema.safeParse({
        flowIds: Array.from({ length: 33 }, (_, i) => `flow-${i}`),
      }).success,
    ).toBe(false);
    expect(
      agentEventMatchFiltersSchema.safeParse({
        taskStatuses: ["NotAStatus"],
      }).success,
    ).toBe(false);
    expect(
      agentEventMatchFiltersSchema.safeParse({
        runKinds: ["unknown"],
      }).success,
    ).toBe(false);
  });
});

describe("matchesAgentEventFilter", () => {
  it("matches all events when filters are omitted or empty", () => {
    expect(matchesAgentEventFilter(undefined, { kind: "task.created" })).toBe(
      true,
    );
    expect(matchesAgentEventFilter({}, { kind: "run.failed" })).toBe(true);
    expect(normalizeAgentEventFilters({})).toBeUndefined();
  });

  it("enforces AND across axes and OR within each axis", () => {
    const filters = {
      flowIds: ["flow-a", "flow-b"],
      causes: ["budget_breach", "rework_exhausted"],
      runKinds: ["flow" as const],
    };

    expect(
      matchesAgentEventFilter(filters, {
        kind: "run.failed",
        flowId: "flow-b",
        cause: "budget_breach",
        runKind: "flow",
      }),
    ).toBe(true);

    expect(
      matchesAgentEventFilter(filters, {
        kind: "run.failed",
        flowId: "flow-c",
        cause: "budget_breach",
        runKind: "flow",
      }),
    ).toBe(false);

    expect(
      matchesAgentEventFilter(filters, {
        kind: "run.failed",
        flowId: "flow-a",
        cause: "budget_breach",
        runKind: "agent",
      }),
    ).toBe(false);
  });

  it("fails closed when the event context lacks a filtered attribute", () => {
    expect(
      matchesAgentEventFilter(
        { flowIds: ["flow-a"] },
        { kind: "task.created", flowId: null },
      ),
    ).toBe(false);
    expect(
      matchesAgentEventFilter(
        { taskStatuses: ["InFlight"] },
        { kind: "run.failed", taskStatus: undefined },
      ),
    ).toBe(false);
    expect(
      matchesAgentEventFilter(
        { causes: ["budget_breach"] },
        { kind: "run.failed", cause: null },
      ),
    ).toBe(false);
    expect(
      matchesAgentEventFilter(
        { actorTypes: ["user"] },
        { kind: "task.comment_added", actorType: null },
      ),
    ).toBe(false);
  });

  it("extracts all cause/reason candidate tokens including real run.escalated payloads and TerminalCause code fallback", () => {
    expect(
      extractEventCauseTokens({
        cause: { code: "BUDGET_EXCEEDED", reason: "budget_breach", source: "sweeper" },
      }),
    ).toEqual(["budget_breach", "BUDGET_EXCEEDED"]);
    expect(
      extractEventCauseTokens({
        cause: { code: "CONFIG" },
      }),
    ).toEqual(["CONFIG"]);
    expect(extractEventCauseToken({ cause: "graph_completed" })).toBe(
      "graph_completed",
    );
    expect(
      extractEventCauseTokens({
        reason: "node_interrupt",
        cause: "operator",
      }),
    ).toEqual(["node_interrupt", "operator"]);
    expect(
      extractEventCauseTokens({
        reason: "budget_exceeded",
      }),
    ).toEqual(["budget_exceeded"]);
    expect(extractEventCauseToken({})).toBeNull();
    expect(extractEventCauseTokens({})).toEqual([]);
  });

  it("matches causeAliases, flowAliases, codepoint-sorted normalization, and filter equality", () => {
    expect(
      normalizeAgentEventFilters({ flowIds: ["a-flow", "B-flow", "Z-flow"] })
        ?.flowIds,
    ).toEqual(["B-flow", "Z-flow", "a-flow"]);

    expect(
      matchesAgentEventFilter(
        { causes: ["node_interrupt"], flowIds: ["aif-dev"] },
        {
          kind: "run.escalated",
          cause: "operator",
          causeAliases: ["node_interrupt"],
          flowId: "uuid-1",
          flowAliases: ["aif-dev"],
        },
      ),
    ).toBe(true);

    expect(
      areAgentEventFiltersEqual(
        { flowIds: ["b", "a"], actorTypes: ["user"] },
        { actorTypes: ["user", "user"], flowIds: ["a", "b"] },
      ),
    ).toBe(true);
    expect(areAgentEventFiltersEqual({}, null)).toBe(true);
    expect(
      areAgentEventFiltersEqual({ actorTypes: ["user"] }, { actorTypes: ["agent"] }),
    ).toBe(false);

    // Rejects unpaired UTF-16 surrogates and oversized serialized filter objects (> 4096 bytes)
    expect(
      agentEventMatchFiltersSchema.safeParse({ flowIds: ["bad\uD800surrogate"] })
        .success,
    ).toBe(false);
    expect(
      agentEventMatchFiltersSchema.safeParse({
        flowIds: Array.from({ length: 32 }, (_, i) =>
          `flow-${i}-${"x".repeat(115)}`,
        ),
        causes: Array.from({ length: 32 }, (_, i) =>
          `cause-${i}-${"y".repeat(115)}`,
        ),
      }).success,
    ).toBe(false);

    // taskStatuses capped at 4 (enum cardinality), nonEmpty rejects {} and empty-array axes, and company schedules reject any taskStatuses property
    expect(
      agentEventMatchFiltersSchema.safeParse({
        taskStatuses: ["Backlog", "InFlight", "Done", "Abandoned", "Backlog"],
      }).success,
    ).toBe(false);
    expect(nonEmptyAgentEventMatchFiltersSchema.safeParse({}).success).toBe(
      false,
    );
    expect(
      nonEmptyAgentEventMatchFiltersSchema.safeParse({ flowIds: [] }).success,
    ).toBe(false);
    expect(
      nonEmptyAgentEventMatchFiltersSchema.safeParse({ causes: [] }).success,
    ).toBe(false);
    expect(
      companyEventScheduleInputSchema.safeParse({
        owner: { kind: "company", companyId: "co-1" },
        specialistBindingId: "spec-1",
        eventKinds: ["run.done"],
        eventFilters: { taskStatuses: ["InFlight"] },
        idempotencyKey: "key-1",
      }).success,
    ).toBe(false);
    expect(
      companyEventScheduleInputSchema.safeParse({
        owner: { kind: "company", companyId: "co-1" },
        specialistBindingId: "spec-1",
        eventKinds: ["run.done"],
        eventFilters: { taskStatuses: [] },
        idempotencyKey: "key-1",
      }).success,
    ).toBe(false);
  });

  it("reports exact failedAxis from evaluateAgentEventFilter and matches positive actorTypes/taskStatuses", () => {
    expect(
      evaluateAgentEventFilter(
        { actorTypes: ["user"], taskStatuses: ["InFlight"] },
        { kind: "task.created", actorType: "user", taskStatus: "InFlight" },
      ),
    ).toEqual({ matched: true });

    expect(
      evaluateAgentEventFilter(
        { actorTypes: ["user"] },
        { kind: "task.created", actorType: "agent" },
      ),
    ).toEqual({ matched: false, failedAxis: "actorTypes" });

    expect(
      evaluateAgentEventFilter(
        { flowIds: ["flow-a"] },
        { kind: "run.failed", flowId: "flow-b" },
      ),
    ).toEqual({ matched: false, failedAxis: "flowIds" });

    expect(
      evaluateAgentEventFilter(
        { causes: ["budget_breach"] },
        { kind: "run.failed", cause: "hook_trip" },
      ),
    ).toEqual({ matched: false, failedAxis: "causes" });

    expect(
      evaluateAgentEventFilter(
        { taskStatuses: ["Done"] },
        { kind: "run.failed", taskStatus: "InFlight" },
      ),
    ).toEqual({ matched: false, failedAxis: "taskStatuses" });

    expect(
      evaluateAgentEventFilter(
        { runKinds: ["flow"] },
        { kind: "run.failed", runKind: "agent" },
      ),
    ).toEqual({ matched: false, failedAxis: "runKinds" });
  });
});
