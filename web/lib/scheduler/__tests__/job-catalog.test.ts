import { describe, expect, it } from "vitest";

import { createSchedulerJobSchema } from "@/lib/scheduler/job-admin-schema";
import {
  ALL_SCHEDULER_JOB_KINDS,
  CREATABLE_SCHEDULER_JOB_KINDS,
  FILTERABLE_SCHEDULER_JOB_KINDS,
  isCreatableSchedulerJobKind,
  isReservedSingletonIdMismatch,
  isSeededSingletonSchedulerJob,
  isSystemManagedSchedulerJobKind,
  NON_SINGLETON_SCHEDULER_JOB_KINDS,
  SCHEDULER_JOB_KIND_CATALOG,
  SEEDED_SINGLETON_JOB_IDS,
  SEEDED_SINGLETON_JOB_ID_SET,
} from "@/lib/scheduler/job-catalog";

describe("scheduler job catalog", () => {
  it("describes every scheduler job kind consistently across catalog exports", () => {
    expect(FILTERABLE_SCHEDULER_JOB_KINDS).toEqual(ALL_SCHEDULER_JOB_KINDS);
    expect(Object.keys(SCHEDULER_JOB_KIND_CATALOG)).toEqual(
      ALL_SCHEDULER_JOB_KINDS,
    );
    expect(SEEDED_SINGLETON_JOB_IDS).toHaveLength(9);
    expect(SEEDED_SINGLETON_JOB_ID_SET.size).toBe(9);
    // Every kind in ALL_SCHEDULER_JOB_KINDS is either creatable or system-managed (disjoint partition)
    for (const kind of ALL_SCHEDULER_JOB_KINDS) {
      expect(
        isCreatableSchedulerJobKind(kind) !==
          isSystemManagedSchedulerJobKind(kind),
      ).toBe(true);
    }
  });

  it("keeps creatable job kinds aligned with createSchedulerJobSchema", () => {
    for (const kind of ALL_SCHEDULER_JOB_KINDS) {
      const parsed = createSchedulerJobSchema.safeParse({
        jobKind: kind,
        cadenceIntervalSeconds: 60,
      });

      expect(parsed.success).toBe(isCreatableSchedulerJobKind(kind));
    }
    expect(CREATABLE_SCHEDULER_JOB_KINDS).toEqual(
      ALL_SCHEDULER_JOB_KINDS.filter((kind) =>
        isCreatableSchedulerJobKind(kind),
      ),
    );
  });

  it("classifies seeded singletons separately from custom jobs and detects reserved ID mismatches", () => {
    for (const id of SEEDED_SINGLETON_JOB_IDS) {
      const kind = id.split(".")[0] as (typeof ALL_SCHEDULER_JOB_KINDS)[number];

      expect(isSeededSingletonSchedulerJob({ id, jobKind: kind })).toBe(true);
      expect(isReservedSingletonIdMismatch({ id, jobKind: kind })).toBe(false);
      const otherKind = kind === "command" ? "system_sweep" : "command";

      expect(isReservedSingletonIdMismatch({ id, jobKind: otherKind })).toBe(
        true,
      );
    }

    // Custom IDs of creatable or per-project scanner kinds are NOT seeded singletons
    for (const nonSingleton of [
      { id: "system_sweep.custom", jobKind: "system_sweep" as const },
      { id: "webhook_delivery.custom", jobKind: "webhook_delivery" as const },
      {
        id: "repo_delivery_scan.proj-1",
        jobKind: "repo_delivery_scan" as const,
      },
      { id: "pr_state_scan.proj-1", jobKind: "pr_state_scan" as const },
      { id: "custom-healthcheck", jobKind: "command" as const },
    ]) {
      expect(isSeededSingletonSchedulerJob(nonSingleton)).toBe(false);
      expect(isReservedSingletonIdMismatch(nonSingleton)).toBe(false);
    }

    // Every non-singleton kind must be present in ALL_SCHEDULER_JOB_KINDS
    for (const kind of NON_SINGLETON_SCHEDULER_JOB_KINDS) {
      expect(ALL_SCHEDULER_JOB_KINDS).toContain(kind);
    }
  });
});
