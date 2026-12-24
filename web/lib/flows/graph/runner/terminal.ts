import "server-only";

import type { ResultStatus, RunResultContract } from "@/lib/run-results/types";
import type { SQL } from "drizzle-orm";
import type { Db, RunFlowOptions } from "../runner-core";
import type { RunnerGraphEnv, RunnerTraversalState } from "./admission";

import { and, eq, inArray, isNull, or } from "drizzle-orm";

import { asError, isCompanyFlowRun } from "../runner-core";

import {
  emitProjectFlowWebhook,
  graphDomainEventScope,
  graphLog,
  type RunGraphOptions,
} from "./types";

import { revokeOrchestratorRunTokensForRun } from "@/lib/agents/tokens";
import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import { finalizeClassifiedFlowFailure } from "@/lib/auto-promotion/classified-failure";
import { releaseRunContextMounts } from "@/lib/context-mounts/terminal";
import { nodeAttempts, runs } from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { releaseAssignmentForRun } from "@/lib/execution-host";
import { finalizeCompanyFlowRun } from "@/lib/run-results/company-flow-terminal";
import {
  decideFlowTerminalExit,
  emitResultOnlyDone,
  finalizeFlowRunDoneResultOnly,
  loadRunWorkspaceForTerminal,
} from "@/lib/run-results/flow-terminal";
import {
  recordInvalidRunResult,
  resolvePublicResult,
} from "@/lib/run-results/ledger";
import { deliverRunIfAutoReady } from "@/lib/runs/auto-delivery";
import { emitDelegatedReviewIfChild } from "@/lib/runs/delegated-review-emit";
import { closeFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";
import { promoteNextPending } from "@/lib/scheduler";

function toResultStatus(value: string): ResultStatus | undefined {
  switch (value) {
    case "pending":
    case "valid":
    case "absent":
    case "missing":
    case "stale":
    case "invalid":
    case "unavailable":
      return value;
    default:
      return undefined;
  }
}

export async function promoteAfterExit(
  db: Db,
  opts: RunFlowOptions,
  log2: typeof graphLog,
): Promise<void> {
  try {
    const nextOpts: RunFlowOptions = {
      db: opts.db,
      runtimeRoot: opts.runtimeRoot,
      // The promoted run is a DIFFERENT run: it binds its own assignment on
      // the same host seam — this run's bound execution never leaks into it.
      executionHosts: opts.executionHosts,
    };
    // Lazy import to avoid a static cycle with runner.ts (runFlow imports
    // runGraph). promoteNextPending re-enters via runFlow, which dispatches.
    const { runFlow } = await import("../../runner");

    await promoteNextPending({
      db,
      runFlow: (next) => runFlow(next, nextOpts),
    });
  } catch (err) {
    log2.error(
      { err: asError(err).message },
      "promoteNextPending after runGraph exit failed (non-fatal)",
    );
  }
}

type ReturnedRunRow = {
  projectId: string | null;
  taskId: string | null;
  flowId: string;
  runKind: "task_flow" | "company_flow";
  parentRunId: string | null;
};

type ProjectTerminalTransitionArgs = {
  db: Db;
  runId: string;
  runSet: Partial<typeof runs.$inferInsert>;
  whereStatus: SQL | undefined;
  questionCloseReason: string;
  webhookType: "run.crashed" | "run.failed" | "run.review";
  webhookData: Record<string, unknown>;
  onUpdated: (tx: Db, row: ReturnedRunRow) => Promise<void>;
};

async function applyProjectTerminalTransition(
  args: ProjectTerminalTransitionArgs,
): Promise<boolean> {
  return args.db.transaction(async (tx: Db): Promise<boolean> => {
    const rows = await tx
      .update(runs)
      .set(args.runSet)
      .where(and(eq(runs.id, args.runId), args.whereStatus))
      .returning({
        projectId: runs.projectId,
        taskId: runs.taskId,
        flowId: runs.flowId,
        runKind: runs.runKind,
        parentRunId: runs.parentRunId,
      });

    if (rows.length === 0) return false;

    const row = rows[0];

    await closeFlowNodeQuestions(tx, args.runId, args.questionCloseReason);
    await releaseAssignmentForRun(tx, args.runId, "run_terminal");
    await emitProjectFlowWebhook({
      db: tx,
      type: args.webhookType,
      projectId: row.projectId,
      runId: args.runId,
      data: args.webhookData,
    });
    await args.onUpdated(tx, row);

    return true;
  });
}

async function settleProjectFailure(args: {
  env: RunnerGraphEnv;
  state: RunnerTraversalState;
  status: "Crashed" | "Failed";
  endedAt: Date;
  failureStatus: SQL | undefined;
}): Promise<"settled" | "already_decided"> {
  const { env, state, status, endedAt, failureStatus } = args;
  const { loaded, db, rootDb, runId, graph, log: log2 } = env;
  const { currentNodeId, currentAttemptId, runErrorCode, runErrorReason } =
    state;
  const isCrashed = status === "Crashed";

  const updated = await applyProjectTerminalTransition({
    db,
    runId,
    runSet: isCrashed
      ? {
          status: "Crashed",
          endedAt,
          currentStepId: null,
          ...(currentNodeId &&
          graph.nodes.get(currentNodeId)?.nodeType === "consensus"
            ? { resumeTargetStepId: currentNodeId }
            : {}),
        }
      : {
          status: "Failed",
          endedAt,
          currentStepId: null,
          resumeStartedAt: null,
        },
    whereStatus: failureStatus,
    questionCloseReason: isCrashed ? "graph flow crashed" : "graph flow failed",
    webhookType: isCrashed ? "run.crashed" : "run.failed",
    webhookData: { errorCode: runErrorCode },
    onUpdated: async (tx, row) => {
      if (!isCrashed && currentAttemptId) {
        await tx
          .update(nodeAttempts)
          .set({ status: "Failed", endedAt, errorCode: runErrorCode })
          .where(
            and(
              eq(nodeAttempts.id, currentAttemptId),
              eq(nodeAttempts.runId, runId),
              inArray(nodeAttempts.status, [
                "Pending",
                "Running",
                "NeedsInput",
              ]),
              isNull(nodeAttempts.endedAt),
            ),
          );
      }

      await emitDomainEvent({
        db: tx,
        kind: isCrashed ? "run.crashed" : "run.failed",
        ...graphDomainEventScope(loaded),
        runId,
        taskId: row.taskId,
        actor: { type: "system", id: null },
        parentRunId: row.parentRunId,
        cause: {
          code: runErrorCode,
          ...(runErrorReason ? { reason: runErrorReason } : {}),
          source: "graph",
        },
        payload: {
          runId,
          taskId: row.taskId,
          flowId: row.flowId,
          runKind: row.runKind,
          reason: runErrorCode ?? null,
        },
      });
    },
  });

  if (!updated) {
    const [current] = await rootDb
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId));

    log2.info(
      {
        requestedStatus: status,
        retainedStatus: current?.status ?? null,
      },
      "runGraph terminal outcome already decided — preserving current state",
    );

    return "already_decided";
  }

  await systemCloseActiveAssignmentsForRun({
    db: rootDb,
    runId,
    reason: isCrashed ? "graph flow crashed" : "graph flow failed",
  });
  if (isCrashed) {
    log2.error({ runErrorCode }, "runGraph ended Crashed");
  } else {
    log2.warn({ runErrorCode }, "runGraph ended Failed");
  }

  return "settled";
}

async function settleProjectSuccessOrResultExit(args: {
  env: RunnerGraphEnv;
  endedAt: Date;
  opts: RunGraphOptions;
}): Promise<void> {
  const { env, endedAt, opts } = args;
  const { loaded, db, rootDb, runId, log: log2 } = env;

  const publicResult = await resolvePublicResult(db, runId);
  const terminalWorkspace = await loadRunWorkspaceForTerminal(db, runId);
  const terminal = await decideFlowTerminalExit({
    runStatus: "Review",
    contract: loaded.run.resultContract ?? null,
    newest: publicResult.newest,
    valid: publicResult.valid,
    workspace: terminalWorkspace,
  });

  log2.info(
    {
      exit: terminal.exit,
      resultStatus: terminal.resultStatus,
      clean: terminal.exit === "done_result_only",
    },
    "[run-result.terminal] flow terminal exit selected",
  );

  if (terminal.exit === "failed_result_missing") {
    const contract = loaded.run.resultContract as RunResultContract;

    await applyProjectTerminalTransition({
      db,
      runId,
      runSet: { status: "Failed", endedAt, currentStepId: null },
      whereStatus: eq(runs.status, "Running"),
      questionCloseReason: "required public result missing",
      webhookType: "run.failed",
      webhookData: { errorCode: "CONFIG" },
      onUpdated: async (tx, row) => {
        await recordInvalidRunResult(tx, {
          runId,
          contract,
          reason: "result_missing",
          producerKind: "flow_node",
          producerRef:
            contract.kind === "flow_export"
              ? (contract.producerNodeIds[0] ?? "(unknown)")
              : "(unknown)",
        });
        await emitDomainEvent({
          db: tx,
          kind: "run.failed",
          ...graphDomainEventScope(loaded),
          runId,
          taskId: row.taskId,
          actor: { type: "system", id: null },
          parentRunId: row.parentRunId,
          cause: { code: "CONFIG", reason: "result_missing", source: "graph" },
          payload: {
            runId,
            taskId: row.taskId,
            flowId: row.flowId,
            runKind: row.runKind,
            reason: "result_missing",
            resultStatus: "missing",
          },
        });
      },
    });
    await systemCloseActiveAssignmentsForRun({
      db: rootDb,
      runId,
      reason: "graph flow completed without its required public result",
    });
    log2.warn({}, "runGraph ended Failed — required public result missing");
  } else if (terminal.exit === "done_result_only") {
    await db.transaction(async (tx: Db) => {
      const row = await finalizeFlowRunDoneResultOnly(tx, {
        runId,
        endedAt,
        workspaceId: terminalWorkspace?.id ?? null,
      });

      if (!row) return;
      await closeFlowNodeQuestions(tx, runId, "result-only flow completed");
      await releaseAssignmentForRun(tx, runId, "run_terminal");
      await emitResultOnlyDone(tx, { runId, row });
    });
    await systemCloseActiveAssignmentsForRun({
      db: rootDb,
      runId,
      reason: "graph flow completed by result-only completion",
    });
    log2.info({}, "runGraph ended Done — result-only completion");
  } else {
    await applyProjectTerminalTransition({
      db,
      runId,
      runSet: {
        status: "Review",
        endedAt,
        reviewEnteredAt: endedAt,
        currentStepId: null,
      },
      whereStatus: eq(runs.status, "Running"),
      questionCloseReason: "flow completed for review",
      webhookType: "run.review",
      webhookData: { source: "runner" },
      onUpdated: async (tx, row) => {
        if (row.projectId !== null) {
          await emitDelegatedReviewIfChild(tx, {
            runId,
            ...row,
            projectId: row.projectId,
            cause: "graph_completed",
            resultStatus: toResultStatus(terminal.resultStatus),
          });
        }
      },
    });
    log2.info({}, "runGraph ended Review");
    await deliverRunIfAutoReady(runId, rootDb, undefined, opts.executionHosts);
  }
}

export async function settleTerminalRun(args: {
  env: RunnerGraphEnv;
  state: RunnerTraversalState;
  resumeNodeId: string | null;
  opts: RunGraphOptions;
  safeProject: () => Promise<void>;
}): Promise<void> {
  const { env, state, resumeNodeId, opts, safeProject } = args;
  const {
    loaded,
    db,
    rootDb,
    runId,
    isInFlightPermissionContinuation,
    log: log2,
  } = env;
  const {
    needsInput,
    checkpointed,
    failed,
    classifiedFailure,
    runErrorCode,
    runErrorReason,
    requiresSynthesisRecovery,
    integrityLimit,
    nativeTokenFamilyNeedsCleanup,
  } = state;

  if (needsInput) {
    log2.info({}, "runGraph paused on NeedsInput");
    await safeProject();

    return;
  }

  if (checkpointed) {
    log2.info({}, "runGraph paused on STEP_CHECKPOINTED — slot freed");
    await safeProject();
    await promoteAfterExit(rootDb, { ...opts, db: rootDb }, log2);

    return;
  }

  if (
    !failed &&
    !isCompanyFlowRun(loaded) &&
    opts.driver?.claim.scope === "assignment"
  ) {
    const { settleFlowNodeQuestionWait } =
      await import("@/lib/services/flow-node-question");
    const held = await db.transaction((tx: Db) =>
      settleFlowNodeQuestionWait(tx, runId, opts.driver!.claim.assignmentId!),
    );

    if (held) {
      await safeProject();
      await promoteAfterExit(rootDb, { ...opts, db: rootDb }, log2);

      return;
    }
  }

  const endedAt = new Date();

  // Independent company-flow settlement branch — kept separate from project
  // run terminal settlement by contract.
  if (isCompanyFlowRun(loaded)) {
    await finalizeCompanyFlowRun({
      db,
      rootDb,
      runId,
      requested: failed
        ? runErrorCode === "CRASH" || requiresSynthesisRecovery
          ? "Crashed"
          : "Failed"
        : "Done",
      errorCode: runErrorCode,
      driverToken: opts.driver?.claim.token,
      signal: opts.driver?.signal ?? opts.signal,
      reason: runErrorReason,
      integrityLimit,
      hosts: opts.executionHosts,
    });
    await safeProject();
    await promoteAfterExit(rootDb, { ...opts, db: rootDb }, log2);

    return;
  }

  const failureStatus = or(
    eq(runs.status, "Running"),
    isInFlightPermissionContinuation &&
      opts.driver?.claim.scope === "assignment"
      ? and(
          eq(runs.status, "NeedsInput"),
          eq(runs.executionAssignmentId, opts.driver.claim.assignmentId),
          eq(runs.currentStepId, resumeNodeId ?? ""),
        )
      : undefined,
  );

  if (failed && (runErrorCode === "CRASH" || requiresSynthesisRecovery)) {
    const settled = await settleProjectFailure({
      env,
      state,
      status: "Crashed",
      endedAt,
      failureStatus,
    });

    if (settled === "already_decided") return;
  } else if (failed) {
    const settled = await settleProjectFailure({
      env,
      state,
      status: "Failed",
      endedAt,
      failureStatus,
    });

    if (settled === "already_decided") return;
  } else if (classifiedFailure) {
    const input = classifiedFailure;
    const settled = await db.transaction((tx: Db) =>
      finalizeClassifiedFlowFailure(tx, {
        runId,
        projectId: loaded.run.projectId,
        ...input,
        at: endedAt,
      }),
    );

    if (settled === "Failed") {
      await systemCloseActiveAssignmentsForRun({
        db: rootDb,
        runId,
        reason: input.reason,
      });
    }
    log2.info(
      { status: settled, ...input },
      "classified Flow failure evaluated",
    );
  } else {
    await settleProjectSuccessOrResultExit({ env, endedAt, opts });
  }

  await releaseRunContextMounts({ runId, db: rootDb }).catch((err) => {
    log2.warn(
      { err: (err as Error).message },
      "context mount release after runGraph exit failed — left to the GC backstop",
    );
  });

  if (nativeTokenFamilyNeedsCleanup) {
    await revokeOrchestratorRunTokensForRun(runId, rootDb).catch(() => {});
  }

  await safeProject();
  await promoteAfterExit(rootDb, { ...opts, db: rootDb }, log2);
}
