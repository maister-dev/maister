import "server-only";

import type { NoProgressDiagnostics } from "./no-progress-diagnostics";
import type { HookTripHaltRule } from "./hook-trip-rule";
import type { ParkedWritableWorktreeSnapshot } from "@/lib/agents/writable-resume-snapshot";
import type { BoundClient } from "@/lib/execution-host/client";
import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import path from "node:path";

import { and, asc, eq, sql } from "drizzle-orm";
import pino from "pino";

import { atomicWriteJson } from "@/lib/atomic";
import { captureParkedWritableWorktreeSnapshot } from "@/lib/agents/writable-resume-snapshot";
import { createHitlRequest } from "@/lib/runs/hitl-create";
import { createHitlAssignmentForRun } from "@/lib/assignments/service";
import { getDb } from "@/lib/db/client";
import { nodeAttempts, projects, runs } from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { MaisterError, isMaisterError } from "@/lib/errors";
import { markNodeNeedsInput } from "@/lib/flows/graph/ledger";
import { runDirPath } from "@/lib/flows/graph/mutation-check";
import { runtimeRoot as configuredRuntimeRoot } from "@/lib/instance-config";
import { reconcileHookOverlap } from "@/lib/runs/agent-pause-checkpoint";
import { currentBudgetTermination } from "@/lib/runs/budget-termination";
import { logExecPolicyAction } from "@/lib/runs/exec-policy-audit";
import { onStuckFromSnapshot } from "@/lib/runs/execution-policy";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { captureAgentPauseSource } from "@/lib/execution-host/agent-pause-source";
import {
  isAgentPermissionPause,
  supersedeAgentPausePermissions,
} from "@/lib/execution-host/agent-pause-permissions";

const log = pino({
  name: "hook-trip",
  level: process.env.LOG_LEVEL ?? "info",
});

// The halt-rule type + mapper live in a pure module (no server-only / DB deps) so
// consumers can use them without the escalation machinery. Re-exported here for the
// existing import surface.
export { haltRuleFromEvent } from "./hook-trip-rule";
export type { HookTripHaltRule } from "./hook-trip-rule";

type HookTrip = {
  db: Db;
  runId: string;
  // flow → the node id; agent → the constant "agent" (no node_attempts row).
  stepId: string;
  supervisorSessionId: string;
  rule: HookTripHaltRule;
  toolCall?: unknown;
  diagnostics?: NoProgressDiagnostics;
  runKind: "flow" | "agent";
};

export type EscalateHookTripArgs = HookTrip & (
  | { client: BoundClient; checkpointSession?: never }
  | { client?: never; checkpointSession: (sessionId: string) => Promise<unknown> }
);

type HookCheckpoint = { assignmentId: string; promptCommandId: string; checkpointCommandId: string };

export type EscalateHookTripResult = { escalated: boolean };

/** Only this display string may cross the durable checkpoint and card boundary. */
function haltToolTitle(toolCall: unknown): string | undefined {
  if (!toolCall || typeof toolCall !== "object" || !("title" in toolCall) || typeof toolCall.title !== "string")
    return undefined;

  const title = toolCall.title.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();

  return Array.from(title).slice(0, 160).join("").trimEnd() || undefined;
}

function hookTripPrompt(rule: HookTripHaltRule, title: string | undefined): string {
  const which =
    rule === "repetition"
      ? "repeated the same tool call too many times"
      : rule === "capability_guard"
        ? "requested tool calls outside its enforced allow-list too many times"
        : "completed too many operations without new evidence";

  return title
    ? `Guardrail "${rule}" tripped: the agent ${which} (last tool: ${title}). Resume the run or abort.`
    : `Guardrail "${rule}" tripped: the agent ${which}. Resume the run or abort.`;
}

function hookTripSchema(
  rule: HookTripHaltRule,
  title: string | undefined,
  diagnostics: NoProgressDiagnostics | undefined,
): Record<string, unknown> {
  return {
    kind: "hook_trip",
    rule,
    decisions: ["resume", "abort"],
    ...(title ? { toolCall: { title } } : {}),
    ...(diagnostics ? { diagnostics } : {}),
  };
}

type RunRow = {
  projectId: string | null;
  taskId: string | null;
  status: string;
  executionPolicy: unknown;
  projectSlug: string | null;
};

async function loadRun(db: Db, runId: string): Promise<RunRow | null> {
  const rows = await db
    .select({
      projectId: runs.projectId,
      taskId: runs.taskId,
      status: runs.status,
      executionPolicy: runs.executionPolicy,
      projectSlug: projects.slug,
    })
    .from(runs)
    .leftJoin(projects, eq(projects.id, runs.projectId))
    .where(eq(runs.id, runId));

  return rows[0] ?? null;
}

async function fetchActiveAttempt(
  db: Db,
  runId: string,
  nodeId: string,
): Promise<{ id: string } | null> {
  const rows = await db
    .select({ id: nodeAttempts.id })
    .from(nodeAttempts)
    .where(
      and(
        eq(nodeAttempts.runId, runId),
        eq(nodeAttempts.nodeId, nodeId),
        eq(nodeAttempts.status, "Running"),
      ),
    )
    .orderBy(asc(nodeAttempts.attempt));

  return rows.length > 0 ? rows[rows.length - 1] : null;
}

/** Record the halt and its command under the same Run lock as budget
 * admission. If the watchdog already issued one, recovery delivers that
 * exact command. A halt must never be converted into a budget decision. */
async function claimHookCheckpoint(
  tx: Db, client: BoundClient, { runId, supervisorSessionId, rule, diagnostics, toolCall }: HookTrip,
): Promise<{ owner: HookCheckpoint; deliver: () => Promise<void> } | "deferred" | null> {
  const halt = {
    haltRule: rule,
    haltToolTitle: haltToolTitle(toolCall),
    ...(rule === "no_progress" && diagnostics ? { haltDiagnostics: diagnostics } : {}),
  };
  const assignmentId = client.assignment.id;
  const source = await captureAgentPauseSource(tx, {
    runId, assignmentId, sessionId: supervisorSessionId,
  });

  if (!source) return null;
  const promptCommandId = source.agentPrompt.commandId;
  const [run] = await tx.select().from(runs).where(eq(runs.id, runId));

  if (run.status !== "Running" && !(run.status === "NeedsInput" &&
      await isAgentPermissionPause(tx, runId, promptCommandId))) return "deferred";
  if (await currentBudgetTermination(tx, run))
    throw new MaisterError("CONFLICT", "Budget termination already owns this session", {
      details: { reason: "budget_termination_pending", runId },
    });
  let prior = run.budgetState?.pauseCheckpoint;

  if (prior && prior.promptCommandId !== promptCommandId) {
    if (await reconcileHookOverlap(tx, runId) !== "retired")
      throw new MaisterError("CONFLICT", "Checkpoint belongs to another prompt");
    prior = undefined;
  }
  if (prior) {
    if (!prior.haltRule) await tx.update(runs).set({
      budgetState: { ...run.budgetState, pauseCheckpoint: { ...prior, ...halt } },
    }).where(eq(runs.id, runId));

    return "deferred";
  }
  const prepared = await client.prepareQuestionCheckpoint(tx, supervisorSessionId, null);
  const claim = { promptCommandId, checkpointCommandId: prepared.commandId, ...halt };

  await tx.update(runs).set({
    budgetState: { ...run.budgetState, pauseCheckpoint: claim },
  }).where(eq(runs.id, runId));

  return { owner: { assignmentId, promptCommandId, checkpointCommandId: prepared.commandId }, deliver: prepared.deliver };
}

export async function escalateHookTrip(
  args: EscalateHookTripArgs,
): Promise<EscalateHookTripResult> {
  const { runId, supervisorSessionId, client } = args;
  const db = args.db ?? getDb();
  const run = await loadRun(db, runId);

  if (!run) {
    log.warn({ runId }, "escalateHookTrip: run not found");

    return { escalated: false };
  }
  const claim = client
    ? await db.transaction((tx: Db) => claimHookCheckpoint(tx, client, args))
    : null;

  if (claim === "deferred" || (!claim && run.status !== "Running"))
    return { escalated: false };

  try {
    if (claim) await claim.deliver();
    else if (client) await client.checkpoint(supervisorSessionId);
    else await args.checkpointSession(supervisorSessionId);
  } catch (err) {
    if (claim && isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE") {
      log.warn({ runId, checkpointCommandId: claim.owner.checkpointCommandId },
        "[FIX:Z05] retained guardrail checkpoint for delivery");

      return { escalated: false };
    }
    // Unowned sessions have no durable retry. A live halt must surface
    // a recoverable crash, while an already-gone session can still pause.
    if (claim || (isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE")) throw err;
    log.warn(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "[hook-trip] escalate checkpoint terminal failure — session unrecoverable, proceeding to pause",
    );
  }

  return publishHookTrip(args, claim?.owner, run);
}

/** Shared by the event consumer and recovery after a lost checkpoint delivery. */
export async function publishHookTrip(
  args: HookTrip, owner: HookCheckpoint | undefined, loadedRun?: RunRow,
): Promise<EscalateHookTripResult> {
  const { runId, stepId, supervisorSessionId, rule, toolCall, runKind } = args;
  const db = args.db ?? getDb();
  const run = loadedRun ?? await loadRun(db, runId);

  if (!run) return { escalated: false };
  const onStuck = onStuckFromSnapshot(run.executionPolicy ?? null);
  let parkedWorkspaceSnapshot: ParkedWritableWorktreeSnapshot | null = null;

  if (owner) {
    try {
      parkedWorkspaceSnapshot = await captureParkedWritableWorktreeSnapshot(db, runId);
    } catch (error) {
      if (!isMaisterError(error) || error.code !== "EXECUTOR_UNAVAILABLE") throw error;
      log.warn({ runId, checkpointCommandId: owner.checkpointCommandId },
        "[FIX:Z05] retained guardrail checkpoint for workspace verification");

      return { escalated: false };
    }
  }
  const assign = onStuck !== "notify_only";
  const title = haltToolTitle(toolCall);
  const schema = hookTripSchema(rule, title, args.diagnostics);
  const prompt = hookTripPrompt(rule, title);
  const hitlRequestId = randomUUID();

  // 2. needs-input.json pre-tx (unlink on tx failure) — mirrors actBudgetEscalate.
  const needsInputPath = run.projectSlug
    ? path.join(
        runDirPath(configuredRuntimeRoot(), run.projectSlug, runId),
        "needs-input.json",
      )
    : null;

  // flow runs carry node_attempts; agent runs do not (stepId is the constant
  // "agent"). markNodeNeedsInput so a flow resume re-runs the node.
  const attempt =
    runKind === "flow" ? await fetchActiveAttempt(db, runId, stepId) : null;

  if (needsInputPath) {
    await atomicWriteJson(needsInputPath, {
      nodeId: stepId,
      kind: "hook_trip",
      schema,
      prompt,
      requestedAt: new Date().toISOString(),
    });
  }

  let paused = false;

  try {
    paused = await db.transaction(async (tx: Db) => {
      const source = owner
        ? await captureAgentPauseSource(tx, {
            runId,
            assignmentId: owner.assignmentId,
            sessionId: supervisorSessionId,
          })
        : null;
      if (owner && source?.agentPrompt.commandId !== owner.promptCommandId) return false;
      const upd = await tx
        .update(runs)
        .set(
          runKind === "flow"
            ? { status: "NeedsInput", currentStepId: stepId }
            : {
                status: "NeedsInput",
                ...(owner ? { budgetState: sql`${runs.budgetState} - 'pauseCheckpoint'` } : {}),
              },
        )
        .where(
          and(
            eq(runs.id, runId),
            owner ? and(
              sql`${runs.budgetState}->'pauseCheckpoint'->>'checkpointCommandId' = ${owner.checkpointCommandId}`,
              sql`${runs.budgetState}->'pauseCheckpoint'->>'promptCommandId' = ${owner.promptCommandId}`,
              sql`${runs.budgetState}->'pauseCheckpoint'->>'haltRule' = ${rule}`,
            ) : undefined,
            eq(
              runs.status,
              source &&
                (await isAgentPermissionPause(
                  tx,
                  runId,
                  source.agentPrompt.commandId,
                ))
                ? "NeedsInput"
                : "Running",
            ),
          ),
        )
        .returning({ id: runs.id });

      if (upd.length === 0) return false;

      if (attempt) {
        await markNodeNeedsInput(attempt.id, tx);
      }

      await createHitlRequest(tx, {
        id: hitlRequestId,
        runId,
        stepId,
        kind: "hook_trip",
        schema: {
          ...schema, ...source,
          ...(source && parkedWorkspaceSnapshot ? { parkedWorkspaceSnapshot } : {}),
        },
        prompt,
      });
      if (source) await supersedeAgentPausePermissions(tx, hitlRequestId);

      // Project-less local-package runs never arm guardrails, but guard the
      // project-scoped emits/assignment defensively (mirrors the budget path).
      if (run.projectId) {
        if (assign) {
          await createHitlAssignmentForRun({
            db: tx,
            runId,
            hitlRequestId,
            nodeId: stepId,
            actionKind: "hook_trip",
            roleRefs: [],
            title: prompt,
          });
        }
        await emitWebhookEvent({
          db: tx,
          type: "run.needs_input",
          projectId: run.projectId,
          runId,
          data: { reason: "hook_trip", nodeId: stepId },
        });
        await emitDomainEvent({
          db: tx,
          kind: "run.escalated",
          projectId: run.projectId,
          runId,
          taskId: run.taskId,
          actor: { type: "system", id: null },
          payload: { runId, reason: "hook_trip", rule },
        });
        await emitWebhookEvent({
          db: tx,
          type: "run.escalated",
          projectId: run.projectId,
          runId,
          data: { reason: "hook_trip", rule },
        });
      }

      return true;
    });
  } catch (err) {
    if (needsInputPath) {
      await unlink(needsInputPath).catch(() => undefined);
    }
    throw err;
  }

  if (!paused) {
    log.debug(
      { runId },
      "[hook-trip] escalate CAS lost — run advanced concurrently",
    );

    return { escalated: false };
  }

  logExecPolicyAction({
    runId,
    kind: "escalated",
    detail: { reason: "hook_trip", rule, nodeId: stepId },
  });
  log.warn(
    { runId, rule, runKind, assign, diagnostics: args.diagnostics },
    "[hook-trip] escalated → NeedsInput (hook_trip HITL)",
  );

  return { escalated: true };
}
