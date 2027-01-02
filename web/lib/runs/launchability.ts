import "server-only";

import type { Run, RunStatus, TaskStatus } from "@/lib/db/schema";
import type { TriageFlagOrigin } from "@/lib/tasks/manual-launch-hold";

import { and, desc, eq } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isManualTriageHold } from "@/lib/tasks/manual-launch-hold";
export {
  getLatestPrimaryRun,
  getLatestPrimaryRunsByTaskIds,
  isPrimaryExecutionRun,
  type PrimaryExecutionRun,
} from "@/lib/tasks/primary-execution";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { runs, workspaces } = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

export type TaskLaunchability =
  | "launchable"
  | "busy"
  | "crashed"
  | "target_terminal"
  | "flagged"
  | "queue_paused"
  | "clarification_pending"
  | "blocked"
  | "unconfigured";

// ADR-078 D5: open relation blockers (X blocks T / T depends_on Y with the
// counterpart in Backlog|InFlight), computed by getOpenRelationBlockers.
export type RelationGate =
  | { openBlockers: Array<{ key: string; number: number }> }
  | { relationBlocked: boolean };

export type ClarificationGate = { openBlocking: number };

// `tasks.status` is a one-way latch (create→Backlog, launch→InFlight; nothing
// writes Backlog back), so the latest flow run — not the task row — decides
// relaunchability. The `satisfies` map is compile-time exhaustive: adding a
// RunStatus fails the build until it is classified here.
const RUN_STATUS_LAUNCHABILITY = {
  Pending: "busy",
  Running: "busy",
  NeedsInput: "busy",
  NeedsInputIdle: "busy",
  HumanWorking: "busy",
  // M37 (ADR-098): a parked orchestrator is active (task in-flight) — the task
  // is not relaunchable while it awaits its children.
  WaitingOnChildren: "busy",
  Waiting: "busy",
  Review: "busy",
  Crashed: "crashed",
  Done: "target_terminal",
  Abandoned: "launchable",
  Failed: "launchable",
} as const satisfies Record<RunStatus, TaskLaunchability>;

const MANUAL_RUN_STATUS_LAUNCHABILITY = {
  Pending: "busy",
  Running: "busy",
  NeedsInput: "busy",
  NeedsInputIdle: "busy",
  HumanWorking: "busy",
  WaitingOnChildren: "busy",
  Waiting: "busy",
  Review: "launchable",
  Crashed: "launchable",
  Done: "launchable",
  Abandoned: "launchable",
  Failed: "launchable",
} as const satisfies Record<RunStatus, TaskLaunchability>;

export function classifyTaskLaunchability(
  task: {
    status: TaskStatus;
    flowId: string | null;
    assignedAgentLinkId?: string | null;
    triageStatus: "triaged" | "flagged" | null;
  },
  latestRun: { status: RunStatus; workspaceRemoved?: boolean } | null,
  relationGate: RelationGate | undefined,
  clarificationGate: ClarificationGate,
): TaskLaunchability {
  if (task.status === "Done" || task.status === "Abandoned") {
    return "target_terminal";
  }

  const base =
    latestRun === null
      ? task.status === "Backlog"
        ? "launchable"
        : "busy"
      : latestRun.workspaceRemoved === true &&
          (latestRun.status === "Review" || latestRun.status === "Crashed")
        ? "launchable"
        : RUN_STATUS_LAUNCHABILITY[latestRun.status];

  // Precedence: target_terminal > crashed > busy > flagged > blocked >
  // unconfigured > launchable (M34 ADR-089; flagged ADR-112) — relations gate
  // LAUNCHING only; they never mask an active run's state. `flagged` (a
  // confirmed duplicate / triage-rejected intake) is HELD even with a flow
  // set — a human must resolve it before launch; a flowless simple-intent task
  // is `unconfigured` until triage (or a human) fills the flow.
  if (base === "launchable") {
    if (task.triageStatus === "flagged") {
      return "flagged";
    }

    if (clarificationGate.openBlocking > 0) {
      return "clarification_pending";
    }

    if (hasOpenBlockers(relationGate)) {
      return "blocked";
    }

    if (task.flowId === null && !task.assignedAgentLinkId) {
      return "unconfigured";
    }
  }

  return base;
}

function hasOpenBlockers(relationGate?: RelationGate): boolean {
  if (!relationGate) return false;

  return "relationBlocked" in relationGate
    ? relationGate.relationBlocked
    : relationGate.openBlockers.length > 0;
}

export function classifyManualTaskLaunchability(
  task: {
    status: TaskStatus;
    triageStatus: "triaged" | "flagged" | null;
    triageFlagOrigin?: TriageFlagOrigin | null;
    queuePaused?: boolean;
  },
  latestRun: {
    status: RunStatus;
    workspacePromotionState?: string | null;
  } | null,
  relationGate: RelationGate | undefined,
  clarificationGate: ClarificationGate,
): TaskLaunchability {
  const base =
    latestRun === null
      ? task.status === "InFlight"
        ? "busy"
        : "launchable"
      : latestRun.status === "Review" &&
          latestRun.workspacePromotionState === "reopened"
        ? "busy"
        : MANUAL_RUN_STATUS_LAUNCHABILITY[latestRun.status];

  // Qualification findings advise manual launch. Independent and historical
  // holds remain effective until a separate authorized decision resolves them.
  if (base === "launchable") {
    if (task.queuePaused) return "queue_paused";
    if (isManualTriageHold(task)) {
      return "flagged";
    }

    if (clarificationGate.openBlocking > 0) {
      return "clarification_pending";
    }

    if (hasOpenBlockers(relationGate)) {
      return "blocked";
    }
  }

  return base;
}

// ADR-119: the FORCE-relaunch classifier. Mirrors classifyManualTaskLaunchability's
// signature (no flowId ⇒ no `unconfigured` arm) but NEVER returns the `busy`
// run-status verdict — `latestRun` is deliberately ignored so an additive
// concurrent run can start while a prior run is active. Only the TASK gates
// refuse, at precedence `flagged > blocked > launchable`. The allow-list (only
// these two refusals) is the documented contract: a future RunStatus must not
// silently change force behaviour. `latestRun` is part of the signature for
// symmetry with the manual classifier and is intentionally unused.
export function classifyForceRelaunchLaunchability(
  task: {
    status: TaskStatus;
    triageStatus: "triaged" | "flagged" | null;
    triageFlagOrigin?: TriageFlagOrigin | null;
    queuePaused?: boolean;
  },
  _latestRun: { status: RunStatus } | null,
  relationGate: RelationGate | undefined,
  clarificationGate: ClarificationGate,
): TaskLaunchability {
  if (task.queuePaused) return "queue_paused";
  if (isManualTriageHold(task)) {
    return "flagged";
  }

  if (clarificationGate.openBlocking > 0) {
    return "clarification_pending";
  }

  if (hasOpenBlockers(relationGate)) {
    return "blocked";
  }

  return "launchable";
}

export async function getLatestFlowRun(
  taskId: string,
  db?: Db,
): Promise<(Run & { workspaceRemoved: boolean }) | null> {
  // FIXME(any): dual drizzle-orm peer-dep variants.
  const _db = (db ?? getDb()) as unknown as { select: any };
  const rows = (await _db
    .select()
    .from(runs)
    .where(and(eq(runs.taskId, taskId), eq(runs.runKind, "flow")))
    .orderBy(desc(runs.startedAt))
    .limit(1)) as Run[];

  const latestRun = rows[0];

  if (!latestRun) return null;

  const workspaceRows = (await _db
    .select({ removedAt: workspaces.removedAt })
    .from(workspaces)
    .where(eq(workspaces.runId, latestRun.id))) as Array<{
    removedAt: Date | null;
  }>;

  return {
    ...latestRun,
    workspaceRemoved: workspaceRows[0]?.removedAt != null,
  };
}
