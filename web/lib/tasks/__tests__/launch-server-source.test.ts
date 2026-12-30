import { describe, expect, it } from "vitest";

import {
  isPrimaryFlowServerSourceKind,
  type TaskLaunchServerSourceKind,
} from "@/lib/tasks/launch-server-source";

describe("isPrimaryFlowServerSourceKind (F07)", () => {
  it("stamps primary Flow server sources while excluding auxiliary/child/evaluation sources", () => {
    const primaryKinds: TaskLaunchServerSourceKind[] = [
      "budget_restart",
      "ralph_retry",
      "scheduled_task",
      "run_schedule",
      "scheduled_job",
    ];
    const nonPrimaryKinds: TaskLaunchServerSourceKind[] = [
      "agent_trigger",
      "evaluation",
      "agent_retry",
      "execution_plan",
      "delegated_child",
    ];

    for (const kind of primaryKinds) {
      expect(isPrimaryFlowServerSourceKind(kind)).toBe(true);
    }
    for (const kind of nonPrimaryKinds) {
      expect(isPrimaryFlowServerSourceKind(kind)).toBe(false);
    }
    expect(isPrimaryFlowServerSourceKind(null)).toBe(false);
    expect(isPrimaryFlowServerSourceKind(undefined)).toBe(false);
  });
});
