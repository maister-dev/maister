import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AgentTurn, ExecutionHost, Run } from "@/lib/db/schema";
import type { BoundClient, ExecutionHosts } from "@/lib/execution-host";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { SteerSettlement } from "@/lib/execution-host/steer-settlement";
import type { ChildInputOrigin } from "@/lib/orchestrator/native-child-input";
import type { StateTransitionResult } from "@/lib/runs/state-transitions";
import type { ReserveMessage } from "@/lib/tokens/operator-admission";
import type {
  ReworkChildRunResult,
  SendAgentMessageResult,
} from "./launch-types";

import { and, eq } from "drizzle-orm";
import pino from "pino";

import { admitAgentGenerationTurn } from "./generation-turn";
import { startAgentSession } from "./session-driver";
import {
  acceptAgentSteer,
  steerAnswerTurn,
  type AgentSteerAcceptance,
} from "./steering";
import { claimAgentMessage } from "./turn-claim";
import { acceptAgentMessage } from "./turns";

import { getDb } from "@/lib/db/client";
import { agentTurns, runResults, runs, workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { createExecutionHosts, mintPlacement } from "@/lib/execution-host";
import { resolveRunPlacementHost } from "@/lib/execution-host/resolver";
import {
  settleSteerCommand,
  steerRefusalReason,
  steerRequeueKey,
} from "@/lib/execution-host/steer-settlement";
import { requireDelegatedChildInput } from "@/lib/orchestrator/native-child-input";
import { resolveSharedTreeWorkspaceForUpdate } from "@/lib/runs/shared-tree";
import { markReworkFromReview } from "@/lib/runs/state-transitions";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  checkAttachmentCapacityForRun,
} from "@/lib/scheduler/attachment-capacity";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import { takeSchedulerLock } from "@/lib/scheduler/lock";

const log = pino({
  name: "agents-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

export type SendAgentMessageOptions = {
  db?: ExecutionDb | NodePgDatabase;
  executionHosts?: ExecutionHosts;
  requestKey?: string;
  signal?: AbortSignal;
  // ADR-182 D-C1: `steer` reaches the running turn when it can and queues
  // otherwise; `queue` (the default) always queues.
  mode?: "steer" | "queue";
  requestedByUserId?: string;
  reserveMessage?: ReserveMessage;
  recordAccepted?: (tx: ExecutionDb, turn: AgentTurn) => Promise<void>;
};

export type ReworkChildRunOptions = {
  db?: ExecutionDb | NodePgDatabase;
  executionHosts?: ExecutionHosts;
};

// The bound client of the run's current generation, or null when the run has
// none to steer through (the acceptance then queues).
async function steerClientFor(
  db: ExecutionDb,
  hosts: ExecutionHosts,
  runId: string,
): Promise<BoundClient | null> {
  const [run]: Run[] = await db.select().from(runs).where(eq(runs.id, runId));

  if (!run?.executionAssignmentId) return null;
  try {
    return await hosts.forAssignment({ id: run.executionAssignmentId });
  } catch (err) {
    log.info(
      {
        runId,
        assignmentId: run.executionAssignmentId,
        code: isMaisterError(err) ? err.code : "UNKNOWN",
      },
      "agent-steer-unbound",
    );

    return null;
  }
}

// ADR-182 D-C5 live path: deliver after the intent commit; the settlement runs
// in the transaction that writes the ledger's terminal state. Returns the
// successor a refusal created (the caller claims it like any message), or null
// when the steer reached the running turn. An unknown outcome settles nothing
// and surfaces as EXECUTOR_UNAVAILABLE; the receipt fold settles it later.
async function deliverAgentSteer(
  accepted: Extract<AgentSteerAcceptance, { kind: "issued" }>,
  authorize?: () => Promise<void>,
): Promise<AgentTurn | null> {
  const command = {
    id: accepted.prepared.commandId,
    runId: accepted.steerTurn.runId,
  };
  const settled: { value: SteerSettlement | null } = { value: null };

  try {
    await accepted.prepared.deliver({
      authorize,
      onAck: async (tx) => {
        settled.value = await settleSteerCommand(tx, command, {
          kind: "injected",
        });
      },
      onReject: async (tx, error) => {
        settled.value = await settleSteerCommand(tx, command, {
          kind: "refused",
          reason: steerRefusalReason(error),
        });
      },
    });
  } catch (err) {
    if (!settled.value) throw err;
  }

  const settlement: SteerSettlement | null = settled.value;

  if (settlement?.domain !== "agent") return null;

  return settlement.kind === "applied" ? null : settlement.successor;
}

async function agentMessageAnswer(
  db: ExecutionDb,
  childRunId: string,
  turnId: string,
): Promise<SendAgentMessageResult> {
  const [current]: Run[] = await db
    .select()
    .from(runs)
    .where(eq(runs.id, childRunId));
  const [stored]: AgentTurn[] = await db
    .select()
    .from(agentTurns)
    .where(eq(agentTurns.id, turnId));

  if (!current || !stored)
    throw new MaisterError(
      "PRECONDITION",
      "agent message was removed before acknowledgment",
      { details: { runId: childRunId, turnId } },
    );

  const { turn: message, delivery } =
    stored.variant === "steer"
      ? await steerAnswerTurn(db, stored)
      : { turn: stored, delivery: "queued" as const };

  return {
    childRunId,
    messageId: message.id,
    status: current.status,
    messageState: message.state,
    delivery,
  };
}

/** Acceptance persists before any capacity or host operation. */
export async function sendAgentMessage(
  childRunId: string,
  prompt: string,
  opts: SendAgentMessageOptions = {},
): Promise<SendAgentMessageResult> {
  const _db = (opts.db ?? getDb()) as ExecutionDb;
  const hosts = opts.executionHosts ?? createExecutionHosts({ db: _db });
  let turn: AgentTurn;

  if (opts.mode === "steer") {
    const accepted = await acceptAgentSteer(
      _db,
      await steerClientFor(_db, hosts, childRunId),
      childRunId,
      prompt,
      { requestKey: opts.requestKey },
    );

    if (accepted.kind === "issued") {
      const successor = await deliverAgentSteer(accepted);

      if (!successor)
        return agentMessageAnswer(_db, childRunId, accepted.steerTurn.id);
      turn = successor;
    } else {
      turn = accepted.turn;
    }
  } else {
    turn = await acceptAgentMessage(_db, childRunId, prompt, {
      requestKey: opts.requestKey,
      requestedByUserId: opts.requestedByUserId,
      reserveMessage: opts.reserveMessage,
      recordAccepted: opts.recordAccepted,
    });
    // ADR-183 D-M3: a message the host parked mid-turn was superseded by a
    // successor carrying the same text; a same-key retry answers with it.
    if (turn.state === "superseded") {
      const [successor]: AgentTurn[] = await _db
        .select()
        .from(agentTurns)
        .where(
          and(
            eq(agentTurns.runId, childRunId),
            eq(agentTurns.logicalKey, steerRequeueKey(turn.id)),
          ),
        );

      if (successor) turn = successor;
    }
  }
  // D-C6: a same-key retry of a steer answers the row it created, or the
  // successor a refusal left behind; nothing is issued again.
  if (turn.variant === "steer")
    return agentMessageAnswer(_db, childRunId, turn.id);

  const host = await resolveRunPlacementHost(_db, childRunId, {
    transport: hosts.transport,
  });
  const claim = await claimAgentMessage(_db, turn.id, host);

  if (claim.kind === "claimed") {
    await startAgentSession(childRunId, {
      db: _db,
      executionHosts: hosts,
      agentTurnId: claim.turn.id,
      assignmentId: claim.turn.executionAssignmentId,
      signal: opts.signal,
    });
  }

  return agentMessageAnswer(_db, childRunId, turn.id);
}

/** Retain one live-only clarification under the actual professional's authority. */
export async function sendDelegatedAgentSteer(
  dbHandle: ExecutionDb | NodePgDatabase,
  childRunId: string,
  prompt: string,
  origin: ChildInputOrigin,
  requestKey: string,
): Promise<SendAgentMessageResult> {
  const db = dbHandle as ExecutionDb;
  const accepted = await acceptAgentSteer(
    db,
    await steerClientFor(db, createExecutionHosts({ db }), childRunId),
    childRunId,
    prompt,
    { origin, requestKey },
  );

  if (accepted.kind === "issued")
    await deliverAgentSteer(accepted, () =>
      db.transaction((tx: ExecutionDb) =>
        requireDelegatedChildInput(tx, origin, childRunId),
      ),
    );

  const turn = accepted.kind === "issued" ? accepted.steerTurn : accepted.turn;
  const result = await agentMessageAnswer(db, childRunId, turn.id);

  if (result.messageState === "applied" && result.delivery === "steered")
    return result;
  if (result.messageState === "dispatched")
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Clarification delivery is unconfirmed. Retry with the same request key.",
      { details: { reason: "native_steer_reconciliation_required" } },
    );

  throw new MaisterError(
    "PRECONDITION",
    "The delegated child did not receive the clarification",
    { details: { reason: "delegated_steer_refused" } },
  );
}

// The rework claim + its driver generation, in the caller's transaction.
async function claimReworkGeneration(
  tx: ExecutionDb,
  childRunId: string,
  placementHost: ExecutionHost,
  prompt: string,
): Promise<StateTransitionResult> {
  const flip = await markReworkFromReview(childRunId, { db: tx });

  if (!flip.ok) return flip;

  const assignment = await mintPlacement(tx, {
    runId: childRunId,
    reason: "rework_return",
    host: placementHost,
  });
  const turn = await admitAgentGenerationTurn(tx, {
    runId: childRunId,
    assignmentId: assignment.id,
    variant: "rework",
    prompt,
  });

  await tx
    .update(runResults)
    .set({ validity: "stale" })
    .where(
      and(eq(runResults.runId, childRunId), eq(runResults.validity, "valid")),
    );
  log.info(
    { runId: childRunId, turnId: turn.id, assignmentId: assignment.id },
    "agent rework admitted",
  );

  return { ok: true, assignment };
}

async function claimAgentReworkCapacity(
  tx: ExecutionDb,
  runId: string,
): Promise<void> {
  await takeSchedulerLock(tx);

  const { cap, fence } = await effectivePoolCap(tx, "agent");

  if ((await countLiveRuns(tx, "agent")) >= cap)
    throw new MaisterError(
      "CONFLICT",
      fence
        ? "the execution host is behind on its event outbox; retry rework when it recovers"
        : "agent pool is full; retry rework when a slot is available",
      {
        details: { reason: fence ?? "agent_pool_full", runId },
      },
    );

  const [runRow] = await tx
    .select({
      id: runs.id,
      runKind: runs.runKind,
      companyId: runs.companyId,
      projectId: runs.projectId,
      agentLinkId: runs.agentLinkId,
      sourceAgentId: runs.sourceAgentId,
      agentId: runs.agentId,
      taskLaunchIntentId: runs.taskLaunchIntentId,
    })
    .from(runs)
    .where(eq(runs.id, runId));

  if (runRow) {
    const attachmentCap = await checkAttachmentCapacityForRun(tx, runRow);

    if (attachmentCap && !attachmentCap.available) {
      throw new MaisterError(
        "CONFLICT",
        "agent attachment concurrency limit reached; retry rework when a slot is available",
        {
          details: {
            reason: ATTACHMENT_CAPACITY_WAIT_REASON,
            runId,
            linkId: attachmentCap.linkId,
          },
        },
      );
    }
  }
}

// FOR UPDATE load of an OWN (non-shared) child's `workspaces` row promotion_state —
// the row the promote claim/finalize lock. Returns null for a workspace-less child
// (workspace 'none'/'repo_read', no row), which can't be promoted (no branch).
async function loadOwnWorkspacePromotionStateForUpdate(
  db: ExecutionDb,
  runId: string,
): Promise<{ promotionState: string | null } | null> {
  const rows = await db
    .select({ promotionState: workspaces.promotionState })
    .from(workspaces)
    .where(eq(workspaces.runId, runId))
    .for("update");

  return rows[0] ?? null;
}

async function claimAgentReworkInTx(
  tx: ExecutionDb,
  args: {
    childRunId: string;
    run: {
      workspaceMode: string | null;
      agentWorkspace: string | null;
      rootRunId: string | null;
    };
    placementHost: ExecutionHost;
    prompt: string;
  },
): Promise<StateTransitionResult> {
  await claimAgentReworkCapacity(tx, args.childRunId);

  const isSharedWorktree =
    args.run.workspaceMode === "shared" &&
    args.run.agentWorkspace === "worktree";
  const ws: { promotionState: string | null } | null = isSharedWorktree
    ? await resolveSharedTreeWorkspaceForUpdate(tx, args.run)
    : await loadOwnWorkspacePromotionStateForUpdate(tx, args.childRunId);

  if (
    ws &&
    (ws.promotionState === "claiming" || ws.promotionState === "done")
  ) {
    if (isSharedWorktree) {
      log.info(
        {
          childRunId: args.childRunId,
          rootRunId: args.run.rootRunId ?? null,
          promotionState: ws.promotionState,
        },
        "rework refused — shared tree promote in progress",
      );
      throw new MaisterError(
        "CONFLICT",
        `child run ${args.childRunId} rework refused — a tree promote is in progress / the tree is already promoted`,
      );
    }
    log.info(
      { childRunId: args.childRunId, promotionState: ws.promotionState },
      "rework refused — promote in progress",
    );
    throw new MaisterError(
      "CONFLICT",
      `child run ${args.childRunId} rework refused — a promote is in progress / the run is already promoted`,
    );
  }

  return claimReworkGeneration(
    tx,
    args.childRunId,
    args.placementHost,
    args.prompt,
  );
}

// M37 (ADR-100): re-open a DELEGATED child whose turn produced a diff (Review)
// for another turn with the coordinator's rework prompt. CAS Review → Running
// (single-winner — a concurrent promote/rework loses → CONFLICT), then
// startAgentSession respawns + session/resumes (run.acpSessionId, preserved on
// the delegated Review flip) and delivers the rework prompt as a fresh turn; the
// consume loop re-reviews on the next clean end_turn. The caller (rework route)
// has already verified the child is a direct child of the bound orchestrator and
// in Review. Never exposes acp_session_id. Mirrors sendAgentMessage's parked
// claim-then-startAgentSession mechanics.
export async function reworkChildRun(
  childRunId: string,
  prompt: string,
  opts: ReworkChildRunOptions = {},
): Promise<ReworkChildRunResult> {
  const _db = (opts.db ?? getDb()) as ExecutionDb;
  const hosts = opts.executionHosts ?? createExecutionHosts({ db: _db });

  const rows = await _db
    .select({
      status: runs.status,
      runKind: runs.runKind,
      workspaceMode: runs.workspaceMode,
      agentWorkspace: runs.agentWorkspace,
      rootRunId: runs.rootRunId,
    })
    .from(runs)
    .where(eq(runs.id, childRunId));
  const run = rows[0];

  if (!run || run.runKind !== "agent") {
    throw new MaisterError(
      "PRECONDITION",
      `run ${childRunId} is not an agent run`,
    );
  }

  if (run.status !== "Review") {
    throw new MaisterError(
      "PRECONDITION",
      `child run ${childRunId} is not in Review (status=${run.status})`,
    );
  }

  // F1 + F1-twin (Codex adversarial review): a worktree-backed child (shared OR own)
  // is promotable — the promote claim mints promotion_state='claiming' under the
  // workspaces-row FOR UPDATE lock, runs its merge LOCKLESS between the claim and
  // finalize tx, then the finalize flips → Done. An UNFENCED rework that CASes
  // Review→Running in that claim→finalize window is clobbered back to Done by the
  // finalize (a lost update — both report success). Fence the rework on the SAME row
  // the promote claim/finalize lock: refuse CONFLICT while a promote is claiming/done,
  // else CAS Review→Running in the same tx. The promote claim ALSO re-reads run.status
  // under this lock (see promoteWorkspaceRun), so a rework that wins the lock FIRST
  // makes the promote abort instead of clobber. Single consistent single-row lock
  // (shared: tree allocator row; own: this run's row) → no deadlock. A workspace-less
  // child (workspace 'none'/'repo_read', no row) can't be promoted → unfenced CAS.
  // F1 shipped the shared half; this adds the own half (sibling-sweep miss).
  // ADR-166 D3: a rework re-entry is a new driver generation (`rework_return`)
  // minted inside the claim transaction; the local host resolves first.
  const placementHost = await resolveRunPlacementHost(_db, childRunId, {
    transport: hosts.transport,
  });
  const claim = await _db.transaction((tx: ExecutionDb) =>
    claimAgentReworkInTx(tx, {
      childRunId,
      run,
      placementHost,
      prompt,
    }),
  );

  if (!claim.ok) {
    throw new MaisterError(
      "CONFLICT",
      `child run ${childRunId} left Review concurrently (promoted or reworked)`,
    );
  }

  await startAgentSession(childRunId, {
    db: _db,
    executionHosts: hosts,
    assignmentId: claim.assignment?.id ?? null,
  });

  const [current]: Array<{ status: Run["status"] }> = await _db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, childRunId));

  if (!current)
    throw new MaisterError(
      "PRECONDITION",
      "agent run was removed before rework acknowledgment",
      { details: { runId: childRunId } },
    );

  return { childRunId, status: current.status };
}
