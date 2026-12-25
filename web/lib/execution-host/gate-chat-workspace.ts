import "server-only";

import type { Db } from "./db";
import type { ExecutionCommand } from "@/lib/db/schema";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { WORKSPACE_GIT_RECOVERY } from "../../../runtime/execution-host-profile";
import { recoveryClaimSchema } from "../../../runtime/workspace-recovery";
import {
  executionCommands,
  gateChatMessages,
  gateChatTurns,
  hitlRequests,
  nodeAttempts,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { getCommand } from "./commands";
import { COMMAND_POLICY } from "@/lib/execution-host/deliverer-policy";
import { issueCommand } from "./ledger";
import { readAddressedWorkspaceChangeSummary } from "./workspace-preparation";
import {
  admitsRecovery,
  recoveryOwner,
  staleRecovery,
} from "./workspace-recovery-authority";

const log = pino({
  name: "gate-chat-workspace",
  level: process.env.LOG_LEVEL ?? "info",
});

type Turn = Readonly<{ runId: string; hitlRequestId: string; turnId: string }>;
type Action = "gate_chat_baseline" | "gate_chat_rollback";

async function pauseBaseline(db: Db, turn: Turn) {
  const [row, duplicate] = await db
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, turn.runId),
        eq(executionCommands.kind, "workspace.checkpoint"),
        eq(executionCommands.state, "succeeded"),
        sql`${executionCommands.payload}->'recovery'->>'action'='gate_chat_baseline'`,
        sql`${executionCommands.payload}->'recovery'->>'claimId'=${turn.hitlRequestId}`,
        sql`NOT EXISTS (
          SELECT 1 FROM execution_commands dirty
          WHERE dirty.run_id = ${executionCommands.runId}
            AND dirty.kind = 'workspace.checkpoint'
            AND dirty.state = 'succeeded'
            AND dirty.payload->'recovery'->>'action' = 'dirty_resolution'
            AND dirty.payload->'recovery'->>'claimId' = ${turn.hitlRequestId}
            AND CASE WHEN dirty.payload->'recovery'->>'fence' ~ '^[0-9]+$'
                     AND ${executionCommands.payload}->'recovery'->>'fence' ~ '^[0-9]+$'
                THEN (dirty.payload->'recovery'->>'fence')::bigint > (${executionCommands.payload}->'recovery'->>'fence')::bigint
                ELSE false END
        )`,
      ),
    )
    .limit(2);
  if (duplicate) staleRecovery();
  return row;
}

/** A pending turn excludes response, rework and later turns until the host confirms its final tree. */
async function lockTurn(tx: Db, turn: Turn) {
  const { runId, hitlRequestId, turnId } = turn;
  const [run] = await tx
    .select({ step: runs.currentStepId, status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId))
    .for("no key update");
  if (
    !run?.step ||
    (run.status !== "NeedsInput" && run.status !== "NeedsInputIdle")
  )
    staleRecovery();
  const [pause] = await tx
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, runId),
        eq(hitlRequests.id, hitlRequestId),
        eq(hitlRequests.stepId, run.step),
        isNull(hitlRequests.response),
        isNull(hitlRequests.respondedAt),
        isNull(hitlRequests.supersededAt),
      ),
    )
    .for("update");
  if (!pause) staleRecovery();
  const [source, duplicate] = await tx
    .select({
      actorId: gateChatMessages.authorUserId,
      attemptId: nodeAttempts.id,
    })
    .from(gateChatTurns)
    .innerJoin(
      gateChatMessages,
      eq(gateChatMessages.id, gateChatTurns.userMessageId),
    )
    .innerJoin(
      nodeAttempts,
      and(
        eq(nodeAttempts.runId, runId),
        eq(nodeAttempts.nodeId, run.step),
        eq(nodeAttempts.status, "NeedsInput"),
      ),
    )
    .where(
      and(
        eq(gateChatTurns.runId, runId),
        eq(gateChatTurns.id, turnId),
        eq(gateChatTurns.hitlRequestId, hitlRequestId),
        eq(gateChatTurns.state, "pending"),
      ),
    )
    .limit(2)
    .for("update", { of: gateChatTurns });
  if (!source?.actorId || duplicate) staleRecovery();
  await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.runId, runId))
    .for("update");
  return { actorId: source.actorId, attemptId: source.attemptId };
}

async function reserve(db: Db, turn: Turn, action: Action) {
  const { runId, hitlRequestId, turnId } = turn;
  const observed = await recoveryOwner(db, runId);
  const previous = observed.workspace.gitRecoveryClaim;
  const prior = previous ? await getCommand(db, previous.commandId) : null;
  // A definitive rejection did not change the tree. The pending turn retains
  // exclusive access while the next delivery gets its own command and fence.
  const retryRollback =
    action === "gate_chat_rollback" &&
    prior?.state === "failed" &&
    prior.transportState !== "reconciliation_required";
  const summary =
    previous && !retryRollback
      ? null
      : await readAddressedWorkspaceChangeSummary(
          db,
          observed.workspace,
          { fingerprint: "current" },
          AbortSignal.timeout(20_000),
        );
  return db.transaction(async (tx) => {
    const { actorId, attemptId } = await lockTurn(tx, turn);
    const {
      workspace: w,
      assignment,
      host,
      storeId,
    } = await recoveryOwner(tx, runId);
    const claim = w.gitRecoveryClaim;
    if (claim) {
      const command = await getCommand(tx, claim.commandId);
      if (
        !command ||
        claim.turnId !== turnId ||
        claim.recovery.claimId !== hitlRequestId ||
        claim.recovery.action !== action ||
        !(await admitsRecovery(tx, command))
      )
        staleRecovery();
      if (
        !retryRollback ||
        command.id !== prior?.id ||
        command.state !== "failed"
      )
        return { command, reverted: claim.reverted === true };
    }
    const current = summary?.restart;
    if (
      !w.executionWorkspaceId ||
      !w.workspaceGeneration ||
      !current ||
      summary.handle !== w.executionWorkspaceId ||
      summary.generation !== w.workspaceGeneration ||
      observed.assignment.id !== assignment.id ||
      observed.storeId !== storeId ||
      w.retainedFence !== observed.workspace.retainedFence
    )
      staleRecovery();
    const base = await pauseBaseline(tx, turn);
    let reverted = false;
    if (base) {
      const proof = recoveryClaimSchema.parse(base.payload.recovery);
      if (
        proof.action !== "gate_chat_baseline" ||
        base.targetSessionId !== w.executionWorkspaceId ||
        base.executionHostId !== host.id ||
        base.payload.generation !== w.workspaceGeneration ||
        proof.storeId !== storeId ||
        base.result?.tree !== proof.expectedTree
      )
        staleRecovery();
      reverted =
        current.tree !== proof.expectedTree ||
        current.head !== proof.expectedHead ||
        current.indexDigest !== proof.indexDigest;
      if (action === "gate_chat_baseline") {
        if (reverted) staleRecovery();
        return { command: base, reverted: false };
      }
    } else if (action === "gate_chat_rollback") staleRecovery();
    const id = randomUUID();
    const recovery = recoveryClaimSchema.parse({
      variant: WORKSPACE_GIT_RECOVERY,
      action,
      actorId,
      claimId: hitlRequestId,
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      hostId: host.id,
      storeId,
      checkpointId: base?.id ?? id,
      expectedTree: base?.result?.tree ?? current.tree,
      ...(action === "gate_chat_baseline"
        ? { expectedHead: current.head, indexDigest: current.indexDigest }
        : {}),
      fence: w.retainedFence + 1,
    });
    await tx
      .update(workspaces)
      .set({
        retainedFence: recovery.fence,
        gitRecoveryClaim: {
          commandId: id,
          attemptId,
          turnId,
          recovery,
          reverted,
        },
      })
      .where(eq(workspaces.id, w.id));
    const kind = base ? "workspace.restore" : "workspace.checkpoint";
    const { row: command } = await issueCommand(tx, {
      id,
      host,
      assignment,
      kind,
      targetSessionId: w.executionWorkspaceId,
      maxAttempts: COMMAND_POLICY[kind].maxAttempts,
      driverless: true,
      payload: {
        generation: w.workspaceGeneration,
        recovery,
        ...(base ? { checkpointId: base.id } : {}),
      },
    });
    log.info(
      {
        runId,
        hitlRequestId,
        turnId,
        action,
        commandId: id,
        checkpointId: recovery.checkpointId,
      },
      "Gate chat workspace command reserved",
    );
    return { command, reverted };
  });
}

async function confirm(db: Db, command: ExecutionCommand) {
  const { settleAddressedGitOperation } =
    await import("@/lib/flows/addressed-workload");
  const result = await settleAddressedGitOperation(
    db,
    command,
    AbortSignal.timeout(20_000),
  );
  const claim = recoveryClaimSchema.parse(command.payload.recovery);
  if (
    result.checkpointId !== claim.checkpointId ||
    result.tree !== claim.expectedTree ||
    result.generation !== command.payload.generation
  )
    staleRecovery();
  log.info(
    {
      runId: command.runId,
      hitlRequestId: claim.claimId,
      commandId: command.id,
      action: claim.action,
    },
    "Gate chat workspace result verified",
  );
}

async function retireChatSession(db: Db, turn: Turn) {
  const { createExecutionHosts } = await import("./client");
  const owner = await db.transaction(async (tx) => {
    await lockTurn(tx, turn);
    return recoveryOwner(tx, turn.runId);
  });
  const hosts = createExecutionHosts({ db });
  const live = (await hosts.inventoryForRun(turn.runId)).filter(
    (session) => session.status === "live",
  );
  if (live.length > 1)
    throw new MaisterError(
      "CONFLICT",
      "Multiple active sessions own the review workspace",
    );
  if (live.length) {
    const session = await loadActiveRunSession(db, turn.runId);
    if (session?.hostSessionId !== live[0].sessionId) staleRecovery();
    const client = await hosts.forAssignment(owner.assignment);
    await client.checkpoint(live[0].sessionId);
  }
}

export async function prepareHostGateChat(db: Db, turn: Turn): Promise<void> {
  await retireChatSession(db, turn);
  const { command } = await reserve(db, turn, "gate_chat_baseline");
  await confirm(db, command);
  await db.transaction(async (tx) => {
    await lockTurn(tx, turn);
    await tx
      .update(workspaces)
      .set({ gitRecoveryClaim: null })
      .where(
        and(
          eq(workspaces.runId, turn.runId),
          sql`${workspaces.gitRecoveryClaim}->>'commandId'=${command.id}`,
          sql`${workspaces.gitRecoveryClaim}->>'turnId'=${turn.turnId}`,
        ),
      );
  });
}

function isReleasableBaselineFailure(
  command: ExecutionCommand | null | undefined,
  recovery: { checkpointId: string; expectedTree: string },
): boolean {
  if (!command) return false;
  if (
    (command.state === "failed" || command.state === "fenced") &&
    command.transportState !== "reconciliation_required"
  ) {
    return true;
  }
  return (
    command.state === "succeeded" &&
    (command.result?.checkpointId !== recovery.checkpointId ||
      command.result?.tree !== recovery.expectedTree ||
      command.result?.generation !== command.payload.generation)
  );
}

/** Retry a lost baseline reply before deciding whether a model process could have started. */
export async function rollbackHostGateChat(db: Db, turn: Turn) {
  const [workspace] = await db
    .select({ claim: workspaces.gitRecoveryClaim })
    .from(workspaces)
    .where(eq(workspaces.runId, turn.runId));
  if (workspace?.claim?.recovery.action === "gate_chat_baseline") {
    const command = await getCommand(db, workspace.claim.commandId);
    if (workspace.claim.turnId !== turn.turnId || !command) staleRecovery();
    if (
      command.state !== "failed" &&
      command.state !== "fenced" &&
      !isReleasableBaselineFailure(command, workspace.claim.recovery)
    )
      await prepareHostGateChat(db, turn);
    return { reverted: false };
  }
  const [created] = await db
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, turn.runId),
        sql`(${executionCommands.createIntent}->'owner'->>'turnId'=${turn.turnId} OR ${executionCommands.ownerRef}->>'turnId'=${turn.turnId})`,
      ),
    )
    .limit(1);
  if (!created) return { reverted: false };
  if (!(await pauseBaseline(db, turn))) staleRecovery();
  await retireChatSession(db, turn);
  const { command, reverted } = await reserve(db, turn, "gate_chat_rollback");
  await confirm(db, command);
  return { reverted };
}

export async function releaseGateChatRollback(
  tx: Db,
  turn: Turn,
): Promise<void> {
  const [workspace] = await tx
    .select({ claim: workspaces.gitRecoveryClaim })
    .from(workspaces)
    .where(eq(workspaces.runId, turn.runId))
    .for("update");
  const claim = workspace?.claim;
  if (!claim) return;
  if (
    claim.turnId !== turn.turnId ||
    claim.recovery.claimId !== turn.hitlRequestId
  )
    staleRecovery();
  const command = await getCommand(tx, claim.commandId);
  const refusedBaseline =
    claim.recovery.action === "gate_chat_baseline" &&
    isReleasableBaselineFailure(command, claim.recovery);
  const restored =
    claim.recovery.action === "gate_chat_rollback" &&
    command?.state === "succeeded" &&
    command.result?.tree === claim.recovery.expectedTree &&
    command.result?.checkpointId === claim.recovery.checkpointId &&
    command.result?.generation === command.payload.generation;
  if (!refusedBaseline && !restored) staleRecovery();
  await tx
    .update(workspaces)
    .set({ gitRecoveryClaim: null })
    .where(eq(workspaces.runId, turn.runId));
}
