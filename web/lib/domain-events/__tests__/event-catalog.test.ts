import { describe, expect, it } from "vitest";

import {
  AGENT_EVENT_BUNDLES,
  AGENT_EVENT_CATALOG,
  AGENT_EVENT_CATEGORIES,
  getEventCatalogEntry,
  relevantFilterAxesForKinds,
} from "@/lib/domain-events/event-catalog";
import {
  AGENT_TRIGGER_EVENT_KINDS,
  INTERNAL_PROJECTION_EVENT_KINDS,
  PLATFORM_ONLY_EVENT_KINDS,
} from "@/lib/domain-events/taxonomy";

describe("AGENT_EVENT_CATALOG exhaustive invariants", () => {
  it("covers 100% of AGENT_TRIGGER_EVENT_KINDS with zero missing and zero leaks", () => {
    const catalogKinds = AGENT_EVENT_CATALOG.map((entry) => entry.kind);

    expect(new Set(catalogKinds).size).toBe(catalogKinds.length);
    expect([...catalogKinds].sort()).toEqual(
      [...AGENT_TRIGGER_EVENT_KINDS].sort(),
    );

    for (const internal of INTERNAL_PROJECTION_EVENT_KINDS) {
      expect(catalogKinds).not.toContain(internal);
    }
    for (const platformOnly of PLATFORM_ONLY_EVENT_KINDS) {
      expect(catalogKinds).not.toContain(platformOnly);
    }
  });

  it("assigns every catalog entry to a valid category and non-empty filter axes", () => {
    for (const entry of AGENT_EVENT_CATALOG) {
      expect(AGENT_EVENT_CATEGORIES).toContain(entry.category);
      expect(entry.filterAxes.length).toBeGreaterThan(0);
      expect(getEventCatalogEntry(entry.kind)).toEqual(entry);
    }
  });

  it("defines valid quick bundles referencing only AGENT_TRIGGER_EVENT_KINDS", () => {
    expect(AGENT_EVENT_BUNDLES.length).toBeGreaterThanOrEqual(4);
    for (const bundle of AGENT_EVENT_BUNDLES) {
      expect(bundle.kinds.length).toBeGreaterThan(0);
      for (const kind of bundle.kinds) {
        expect(AGENT_TRIGGER_EVENT_KINDS).toContain(kind);
      }
    }
  });

  it("computes relevant filter axes and matches real emitter cause/axis contracts", () => {
    expect(relevantFilterAxesForKinds(["task.created"])).toEqual([
      "actorTypes",
      "taskStatuses",
    ]);
    expect(relevantFilterAxesForKinds(["run.failed"])).toContain("causes");
    expect(relevantFilterAxesForKinds(["run.failed"])).toContain("flowIds");
    expect(relevantFilterAxesForKinds(["run.failed"])).toContain("runKinds");
    expect(relevantFilterAxesForKinds(["gate.failed"])).not.toContain("causes");
    expect(getEventCatalogEntry("run.escalated")?.suggestedCauses).toEqual([
      "budget_exceeded",
      "node_interrupt",
      "hook_trip",
    ]);
  });
});
