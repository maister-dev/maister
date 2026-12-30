import "server-only";

import type { Db } from "@/lib/execution-host/db";

import {
  flowRevisions,
  flowRunnerRemaps,
  platformRuntimeSettings,
  projectFlowRunnerDefaults,
  projects,
  runs,
  runSessions,
} from "@/lib/db/schema";

const ACTIVE_RUN_STATUSES = new Set([
  "Pending",
  "Running",
  "NeedsInput",
  "NeedsInputIdle",
  "HumanWorking",
  "WaitingOnChildren",
  "Waiting",
  "Review",
  "Crashed",
]);

export type RunnerUsageReference =
  | { readonly kind: "platformDefault"; readonly runnerId: string }
  | {
      readonly kind: "projectDefault";
      readonly projectId: string;
      readonly runnerId: string;
    }
  | {
      readonly kind: "platformFlowDefault";
      readonly flowRevisionId: string;
      readonly flowRefId: string;
      readonly runnerId: string;
    }
  | {
      readonly kind: "projectFlowDefault";
      readonly projectId: string;
      readonly flowId: string;
      readonly runnerId: string;
    }
  | {
      readonly kind: "flowStepRemap";
      readonly projectId: string | null;
      readonly flowRevisionId: string;
      readonly slotKey: string;
      readonly mappedRunnerId: string;
    }
  | {
      readonly kind: "activeRun";
      readonly runId: string;
      // ADR-097: null for a project-less local-package assistant run (still
      // pins its runner → still blocks deletion).
      readonly projectId: string | null;
      readonly runnerId: string;
    }
  | {
      // M42 (ADR-114): a logical session of an active run pins this runner —
      // a judge/named-session runner that differs from the run's primary runner
      // is referenced ONLY here, so it must block deletion too.
      readonly kind: "activeRunSession";
      readonly runId: string;
      readonly sessionName: string;
      readonly projectId: string | null;
      readonly runnerId: string;
    }
  | {
      readonly kind: "historicalRunSnapshot";
      readonly runId: string;
      readonly projectId: string | null;
      readonly runnerId: string;
    }
  | {
      readonly kind: "scratchRun";
      readonly runId: string;
      readonly projectId: string | null;
      readonly runnerId: string;
    };

type RunnerUsageInput = {
  readonly runnerId: string;
  readonly platformDefaultRunnerId?: string | null;
  readonly projectDefaults: readonly {
    readonly projectId: string;
    readonly runnerId?: string | null;
  }[];
  readonly platformFlowDefaults: readonly {
    readonly flowRevisionId: string;
    readonly flowRefId: string;
    readonly runnerId?: string | null;
  }[];
  readonly projectFlowDefaults: readonly {
    readonly projectId: string;
    readonly flowId: string;
    readonly runnerId?: string | null;
  }[];
  readonly flowStepRemaps: readonly {
    readonly projectId?: string | null;
    readonly flowRevisionId: string;
    readonly slotKey: string;
    readonly mappedRunnerId?: string | null;
  }[];
  readonly activeRuns: readonly {
    readonly runId: string;
    readonly projectId: string | null;
    readonly runnerId?: string | null;
  }[];
  readonly activeRunSessions: readonly {
    readonly runId: string;
    readonly sessionName: string;
    readonly projectId: string | null;
    readonly runnerId?: string | null;
  }[];
  readonly historicalRunSnapshots: readonly {
    readonly runId: string;
    readonly projectId: string | null;
    readonly runnerSnapshot?: { readonly id?: string | null } | null;
  }[];
  readonly scratchRuns: readonly {
    readonly runId: string;
    readonly projectId: string | null;
    readonly runnerId?: string | null;
  }[];
};

export function collectRunnerUsageReferences(
  input: RunnerUsageInput,
): RunnerUsageReference[] {
  const refs: RunnerUsageReference[] = [];

  if (input.platformDefaultRunnerId === input.runnerId) {
    refs.push({ kind: "platformDefault", runnerId: input.runnerId });
  }

  for (const project of input.projectDefaults) {
    if (project.runnerId !== input.runnerId) continue;
    refs.push({
      kind: "projectDefault",
      projectId: project.projectId,
      runnerId: input.runnerId,
    });
  }

  for (const flow of input.platformFlowDefaults) {
    if (flow.runnerId !== input.runnerId) continue;
    refs.push({
      kind: "platformFlowDefault",
      flowRevisionId: flow.flowRevisionId,
      flowRefId: flow.flowRefId,
      runnerId: input.runnerId,
    });
  }

  for (const flow of input.projectFlowDefaults) {
    if (flow.runnerId !== input.runnerId) continue;
    refs.push({
      kind: "projectFlowDefault",
      projectId: flow.projectId,
      flowId: flow.flowId,
      runnerId: input.runnerId,
    });
  }

  for (const remap of input.flowStepRemaps) {
    if (remap.mappedRunnerId !== input.runnerId) continue;
    refs.push({
      kind: "flowStepRemap",
      projectId: remap.projectId ?? null,
      flowRevisionId: remap.flowRevisionId,
      slotKey: remap.slotKey,
      mappedRunnerId: input.runnerId,
    });
  }

  for (const run of input.activeRuns) {
    if (run.runnerId !== input.runnerId) continue;
    refs.push({
      kind: "activeRun",
      runId: run.runId,
      projectId: run.projectId,
      runnerId: input.runnerId,
    });
  }

  for (const session of input.activeRunSessions) {
    if (session.runnerId !== input.runnerId) continue;
    refs.push({
      kind: "activeRunSession",
      runId: session.runId,
      sessionName: session.sessionName,
      projectId: session.projectId,
      runnerId: input.runnerId,
    });
  }

  for (const run of input.historicalRunSnapshots) {
    if (run.runnerSnapshot?.id !== input.runnerId) continue;
    refs.push({
      kind: "historicalRunSnapshot",
      runId: run.runId,
      projectId: run.projectId,
      runnerId: input.runnerId,
    });
  }

  for (const run of input.scratchRuns) {
    if (run.runnerId !== input.runnerId) continue;
    refs.push({
      kind: "scratchRun",
      runId: run.runId,
      projectId: run.projectId,
      runnerId: input.runnerId,
    });
  }

  return refs;
}

function snapshotRunnerId(snapshot: unknown): string | null {
  if (
    snapshot &&
    typeof snapshot === "object" &&
    "id" in snapshot &&
    typeof snapshot.id === "string"
  ) {
    return snapshot.id;
  }

  return null;
}

export async function loadRunnerUsageReferences(
  db: Pick<Db, "select">,
  runnerId: string,
): Promise<Readonly<{ inUse: boolean; visible: RunnerUsageReference[] }>> {
  const [
    platformRuntimeRows,
    projectRows,
    flowRevisionRows,
    projectFlowDefaultRows,
    flowStepRemapRows,
    runRows,
    runSessionRows,
  ] = await Promise.all([
    db.select().from(platformRuntimeSettings),
    db.select().from(projects),
    db.select().from(flowRevisions),
    db.select().from(projectFlowRunnerDefaults),
    db.select().from(flowRunnerRemaps),
    db
      .select({
        id: runs.id,
        projectId: runs.projectId,
        runKind: runs.runKind,
        status: runs.status,
        agentConversationId: runs.agentConversationId,
      })
      .from(runs),
    db
      .select({
        runId: runSessions.runId,
        sessionName: runSessions.sessionName,
        runnerId: runSessions.runnerId,
        runnerSnapshot: runSessions.runnerSnapshot,
      })
      .from(runSessions),
  ]);
  const runById = new Map(runRows.map((run) => [run.id, run]));

  const references = collectRunnerUsageReferences({
    runnerId,
    platformDefaultRunnerId: platformRuntimeRows[0]?.defaultRunnerId ?? null,
    projectDefaults: projectRows.map((project) => ({
      projectId: project.id,
      runnerId: project.defaultRunnerId ?? null,
    })),
    platformFlowDefaults: flowRevisionRows.map((revision) => ({
      flowRevisionId: revision.id,
      flowRefId: revision.flowRefId,
      runnerId: revision.defaultRunnerId ?? null,
    })),
    projectFlowDefaults: projectFlowDefaultRows.map((flow) => ({
      projectId: flow.projectId,
      flowId: flow.flowId,
      runnerId: flow.runnerId ?? null,
    })),
    flowStepRemaps: flowStepRemapRows.map((remap) => ({
      projectId: remap.projectId ?? null,
      flowRevisionId: remap.flowRevisionId,
      slotKey: remap.slotKey,
      mappedRunnerId: remap.mappedRunnerId ?? null,
    })),
    // M42 (ADR-114): active runs are now covered entirely by the per-session
    // refs below (the run-level runner mirror is gone) — leave this empty.
    activeRuns: [],
    activeRunSessions: runSessionRows
      .filter((session) => {
        const run = runById.get(session.runId);

        return run !== undefined && ACTIVE_RUN_STATUSES.has(run.status);
      })
      .map((session) => ({
        runId: session.runId,
        sessionName: session.sessionName,
        projectId: runById.get(session.runId)?.projectId ?? null,
        runnerId: session.runnerId ?? null,
      })),
    // M42 (ADR-114): historical (terminal-run) snapshot refs now come from each
    // run's `run_sessions` snapshot.
    historicalRunSnapshots: runSessionRows
      .filter((session) => snapshotRunnerId(session.runnerSnapshot) !== null)
      .map((session) => ({
        runId: session.runId,
        projectId: runById.get(session.runId)?.projectId ?? null,
        runnerSnapshot: { id: snapshotRunnerId(session.runnerSnapshot) },
      })),
    scratchRuns: runSessionRows
      .filter((session) => runById.get(session.runId)?.runKind === "scratch")
      .map((session) => ({
        runId: session.runId,
        projectId: runById.get(session.runId)?.projectId ?? null,
        runnerId: session.runnerId ?? null,
      })),
  });

  // ADR-065 still protects every pin. Only public references can appear in
  // the admin conflict text or contribute to its count.
  return {
    inUse: references.length > 0,
    visible: references.filter(
      (ref) =>
        !("runId" in ref) ||
        (runById.has(ref.runId) &&
          runById.get(ref.runId)?.agentConversationId == null),
    ),
  };
}
