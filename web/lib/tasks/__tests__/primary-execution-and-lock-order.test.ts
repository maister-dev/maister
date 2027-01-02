import type { Db } from "@/lib/execution-host/db";
import type { SqlTransaction } from "@/lib/db/sql-types";

import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { lockTaskLaunchRowsByTaskIdsForEditMock } = vi.hoisted(() => ({
  lockTaskLaunchRowsByTaskIdsForEditMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/tasks/launch-edit", () => ({
  lockTaskLaunchRowsByTaskIdsForEdit: lockTaskLaunchRowsByTaskIdsForEditMock,
}));

import { lockBindingImpact } from "@/lib/agents/binding-review";
import { resolveAssignedTaskLaunchSelection } from "@/lib/tasks/launch-target-assignment";
import {
  hasNewerPrimaryRunSql,
  primaryAttemptOrderSql,
  primaryExecutionFilterSql,
} from "@/lib/tasks/primary-execution";

const dialect = new PgDialect();

function sqlText(query: Parameters<PgDialect["sqlToQuery"]>[0]): string {
  return dialect.sqlToQuery(query).sql;
}

describe("primary-execution shared SQL predicates", () => {
  it("enforces primary_attempt_number IS NOT NULL in both primaryExecutionFilterSql and hasNewerPrimaryRunSql", () => {
    expect(sqlText(primaryExecutionFilterSql())).toContain(
      '"runs"."primary_attempt_number" IS NOT NULL',
    );
    expect(sqlText(primaryExecutionFilterSql("newer"))).toContain(
      "newer.primary_attempt_number IS NOT NULL",
    );
    expect(sqlText(primaryAttemptOrderSql("r"))).toContain(
      "r.primary_attempt_number DESC NULLS LAST",
    );
    const newerSql = sqlText(
      hasNewerPrimaryRunSql({ alias: "newer", sameProject: true }),
    );

    expect(newerSql).toContain("newer.project_id =");
    expect(newerSql).toContain("newer.primary_attempt_number IS NOT NULL");
  });
});

describe("resolveAssignedTaskLaunchSelection ralph_retry early refusal", () => {
  it("rejects ralph_retry with 409 CONFLICT (assignment_changed) when task is assigned to a project agent", async () => {
    const db = {
      select: vi.fn(() => {
        throw new Error("should reject before querying agent_project_links");
      }),
    } as unknown as Db;

    await expect(
      resolveAssignedTaskLaunchSelection(
        db,
        {
          id: "task-1",
          projectId: "proj-1",
          assignedAgentLinkId: "link-1",
          targetRevision: 2,
        } as never,
        {},
        {
          serverSource: {
            version: 1,
            kind: "ralph_retry",
            id: "run-old",
            projectId: "proj-1",
            taskId: "task-1",
            revisionDigest: "a".repeat(64),
            execution: { triggerSource: "domain_event", triggerPayload: {} },
          },
        },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "assignment_changed" },
    });
  });
});

describe("binding-review lockBindingImpact canonical lock order", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lockTaskLaunchRowsByTaskIdsForEditMock.mockResolvedValue(new Map());
  });

  function recordingTx(taskIds: string[]) {
    const events: string[] = [];
    const tx = {
      execute: vi.fn(async (query: Parameters<PgDialect["sqlToQuery"]>[0]) => {
        const text = sqlText(query).replace(/\s+/g, " ").trim();

        if (text.includes("FROM projects WHERE id=") && text.includes("FOR NO KEY UPDATE")) {
          events.push("projects:FOR_NO_KEY_UPDATE");
        } else if (text.includes("pg_advisory_xact_lock(1818326383")) {
          events.push("advisory:1818326383");
        } else if (text.includes("FROM tasks WHERE project_id") && text.includes("ORDER BY id FOR UPDATE")) {
          events.push("tasks:FOR_UPDATE");
        } else if (text.includes("FROM agent_project_links WHERE project_id") && text.includes("FOR UPDATE")) {
          events.push("agent_project_links:FOR_UPDATE");
        } else if (text.includes("FROM agent_project_links WHERE project_id") && text.includes("FOR NO KEY UPDATE")) {
          events.push("agent_project_links:FOR_NO_KEY_UPDATE");
        } else if (text.includes("FROM agent_schedules WHERE project_id") && text.includes("FOR UPDATE")) {
          events.push("agent_schedules:FOR_UPDATE");
        }

        if (text.startsWith("SELECT tk.id FROM tasks tk")) {
          return { rows: taskIds.map((id) => ({ id })) };
        }
        if (text.includes("AS assigned_tasks")) {
          return {
            rows: [
              {
                agent_id: "pkg:coder",
                install: "inst-1",
                enabled: true,
                quarantined_at: null,
                id: "link-1",
                link_revision: 1,
                schedules_revision: 0,
                runner_override_id: null,
                task_participation: "automatic",
                max_concurrent_runs: null,
                selected_skill_pins: [],
                tool_authority_override: null,
                native_subagent_policy: null,
                delivery_policy_override: null,
                schedules: [],
                attempts: [],
                work: [],
                related: [],
                assigned_tasks: taskIds,
                active_assigned_tasks: [],
                terminal_assigned_tasks: [],
              },
            ],
          };
        }

        return { rows: [] };
      }),
    } as unknown as SqlTransaction;

    return { tx, events };
  }

  it("detach mode locks projects FOR NO KEY UPDATE before advisory 1818326383, tasks FOR UPDATE, and agent_project_links FOR UPDATE", async () => {
    const { tx, events } = recordingTx(["task-a", "task-b"]);

    await lockBindingImpact(
      tx,
      { projectId: "proj-1", agentId: "pkg:coder" },
      undefined,
      { lockMode: "detach" },
    );

    expect(events).toEqual([
      "projects:FOR_NO_KEY_UPDATE",
      "advisory:1818326383",
      "advisory:1818326383",
      "tasks:FOR_UPDATE",
      "agent_project_links:FOR_UPDATE",
      "agent_schedules:FOR_UPDATE",
    ]);
  });

  it("disarm mode locks projects FOR NO KEY UPDATE before advisory 1818326383, tasks FOR UPDATE, and agent_project_links FOR NO KEY UPDATE", async () => {
    const { tx, events } = recordingTx(["task-a", "task-b"]);

    const summary = await lockBindingImpact(
      tx,
      { projectId: "proj-1", agentId: "pkg:coder" },
      undefined,
      { lockMode: "disarm" },
    );

    expect(summary.armedTaskIds).toEqual(["task-a", "task-b"]);
    expect(events).toEqual([
      "projects:FOR_NO_KEY_UPDATE",
      "advisory:1818326383",
      "advisory:1818326383",
      "tasks:FOR_UPDATE",
      "agent_project_links:FOR_NO_KEY_UPDATE",
      "agent_schedules:FOR_UPDATE",
    ]);
  });
});
