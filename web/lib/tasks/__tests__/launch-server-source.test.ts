import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import {
  assertTaskLaunchServerSource,
  createTaskLaunchServerSource,
  isPrimaryFlowServerSourceKind,
  type TaskLaunchServerSourceKind,
  type TaskLaunchServerSourceSnapshot,
  type TaskLaunchServerSourceValidator,
} from "@/lib/tasks/launch-server-source";

const primary = {
  budget_restart: true,
  ralph_retry: true,
  scheduled_task: true,
  run_schedule: true,
  scheduled_job: true,
  agent_trigger: false,
  evaluation: false,
  agent_retry: false,
  execution_plan: false,
  delegated_child: false,
} satisfies Record<TaskLaunchServerSourceKind, boolean>;

describe("server launch source authority (F07)", () => {
  it("mints only current, complete sources and rejects serialized lookalikes", async () => {
    const db = drizzle.mock({ schema });
    const validate = vi.fn<TaskLaunchServerSourceValidator>(async () => {});
    const snapshot: TaskLaunchServerSourceSnapshot = {
      version: 1, kind: "scheduled_task", taskId: "task", id: "source",
      projectId: "project", revisionDigest: "a".repeat(64), execution: {},
    };

    for (const bad of [{ id: "" }, { id: "x".repeat(181) }, { revisionDigest: "bad" }]) {
      await expect(createTaskLaunchServerSource(db, { ...snapshot, ...bad }, validate))
        .rejects.toMatchObject({ details: { reason: "launch_source_snapshot_incomplete" } });
    }
    expect(validate).not.toHaveBeenCalled();
    const stale = new Error("source changed");

    validate.mockRejectedValueOnce(stale);
    await expect(createTaskLaunchServerSource(db, snapshot, validate)).rejects.toBe(stale);

    const source = await createTaskLaunchServerSource(db, snapshot, validate);

    expect(validate).toHaveBeenLastCalledWith(db, snapshot);
    expect(() => assertTaskLaunchServerSource(source)).not.toThrow();
    const copy: typeof source = JSON.parse(JSON.stringify(source));

    expect(() => assertTaskLaunchServerSource(copy)).toThrow(
      expect.objectContaining({ details: { reason: "launch_source_authority_required" } }),
    );
  });

  it("stamps only primary Flow launches", () => {
    for (const kind of Object.keys(primary) as TaskLaunchServerSourceKind[]) {
      expect(isPrimaryFlowServerSourceKind(kind), kind).toBe(primary[kind]);
    }
    expect(isPrimaryFlowServerSourceKind(null)).toBe(false);
    expect(isPrimaryFlowServerSourceKind(undefined)).toBe(false);
  });
});
