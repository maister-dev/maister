import "server-only";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import type { Db } from "./db";
import type { ExecutionCommand } from "@/lib/db/schema";
import type { Run } from "@/lib/db/schema";

import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import pino from "pino";

import { CommandEvidenceError } from "../../../runtime/command-evidence";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";

import { addressedStopEffectKinds } from "./command-authority";
import { wasProvenUnsent } from "./outbound-command-continuity";
import { markFailed } from "./commands";
import { defaultTransport } from "./default-transport";
import { foldUnsentSessionIsolationRetirement } from "./isolation-retirement";
import { stopProtectedCreate, type CreateStopAuthority } from "./stop-protected-create";
import { foldUnsentWorkspaceIsolationRetirement } from "./workspace-isolation-retirement";
import { recoverWorkspacePreparation } from "./workspace-prepare-delivery";
import { COMMAND_POLICY } from "@/lib/execution-host/deliverer-policy";
import { issueCommand } from "./ledger";
import { deterministicRuntimeObjectId } from "./runtime-objects";
import { dispatchQueuedWorkspaceCommand } from "./workspace-dispatch";
import { runEventWakeBus } from "./events/run-wake";

import {
  executionAssignments,
  executionCommands,
  executionHosts,
  runs,
  workspaces,
  workspaceInputPublicationLeases,
  scratchTurnInputCaptures,
  scratchRuns,
} from "@/lib/db/schema";
import { authorizeCompanyRunUserAction } from "@/lib/agents/company-run-read-access";
import { MaisterError, isMaisterError } from "@/lib/errors";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";

const log = pino({
  name: "addressed-workspace-stop",
  level: process.env.LOG_LEVEL ?? "info",
});

export type AddressedStopClaim = Readonly<{
  runId: string;
  taskId: string | null;
  projectId: string | null;
  companyId: string | null;
  requestedBy: string;
  assignmentId: string;
  commands: readonly string[];
  alreadyStopped: boolean;
}>;

export const STOP_BLOCKING_COMMAND_KINDS = addressedStopEffectKinds.filter(
  (kind) =>
    kind !== "session.prompt" &&
    kind !== "session.input" &&
    kind !== "session.steer",
);
const preparationEffects = new Set<string>(
  STOP_BLOCKING_COMMAND_KINDS.filter((kind) => kind !== "workspace.run"),
);

export const addressedRunStopStates: readonly Run["status"][] = [
  "Pending", "Running", "NeedsInput", "NeedsInputIdle", "WaitingOnChildren",
  "Waiting", "HumanWorking", "Review", "Crashed",
];

function stopChanged(): MaisterError {
  return new MaisterError(
    "CONFLICT",
    "The addressed Run or its workspace changed before Stop",
    {
      details: { reason: "addressed_stop_owner_changed" },
    },
  );
}

function stopPending(): MaisterError {
  return new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "Stop is waiting for the selected supervisor to prove process retirement",
    {
      details: { reason: "addressed_stop_pending" },
    },
  );
}

const SCRATCH_PRE_CREATE_STAGES = [
  "pending_workspace",
  "pending_inputs",
  "ready_for_create",
  "claimed_for_create",
] as const;

function cancellationProved(command: ExecutionCommand): boolean {
  return (
    command.state === "succeeded" &&
    command.result?.quiescence === "proved" &&
    command.result.targetCommandId === command.payload.targetCommandId
  );
}

function isWorkspaceRunProved(
  command: ExecutionCommand,
  provedRunIds?: ReadonlySet<string>,
): boolean {
  if (command.payload.isolationIntent !== undefined) {
    if ((command.state === "failed" || command.state === "fenced") && wasProvenUnsent(command)) {
      const proof = command.lastError?.isolationRetirement;
      return typeof proof === "object" && proof !== null && "reason" in proof && proof.reason === "no_start";
    }
    if (command.transportState !== "acknowledged") return false;
    if (command.state === "failed")
      return Boolean(command.lastError?.eventId && command.lastError.isolationRetirement);
    return command.state === "succeeded" && command.result?.quiescence === "proved" &&
      Boolean(command.result.eventId && command.result.isolationApplied && command.result.isolationRetirement);
  }
  if (provedRunIds?.has(command.id)) return true;
  if (
    command.transportState === "unknown" ||
    command.transportState === "reconciliation_required"
  ) {
    return false;
  }
  if (command.state === "failed" && command.attempts === 0) return true;
  if (
    command.state === "fenced" &&
    (command.transportState === "not_sent" ||
      command.transportState === "acknowledged")
  ) {
    return true;
  }
  if (
    command.state === "succeeded" &&
    command.result?.quiescence === "proved"
  ) {
    return true;
  }
  if (
    command.state === "failed" &&
    command.lastError !== null &&
    Object.hasOwn(command.lastError, "eventId") &&
    Boolean(command.lastError.eventId)
  ) {
    return true;
  }

  return false;
}

export function hasPendingStopBlockingCommands(
  commands: readonly ExecutionCommand[],
): boolean {
  const provedRunIds = new Set(
    commands
      .filter(
        (command) =>
          command.kind === "workspace.cancel" &&
          cancellationProved(command) &&
          typeof command.payload.targetCommandId === "string",
      )
      .map((command) => command.payload.targetCommandId as string),
  );

  return commands.some((command) => {
    const { kind, state, transportState } = command;

    if (!(STOP_BLOCKING_COMMAND_KINDS as readonly string[]).includes(kind)) {
      return false;
    }
    if (kind === "workspace.run") {
      return !isWorkspaceRunProved(command, provedRunIds);
    }

    return (
      state === "accepted" ||
      state === "delivering" ||
      state === "queued" ||
      transportState === "unknown" ||
      transportState === "reconciliation_required"
    );
  });
}

/** Claim Stop and queue cancellation before talking to the selected supervisor. */
export async function claimAddressedRunStop(
  db: Db,
  runId: string,
  userId: string,
): Promise<AddressedStopClaim> {
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(runs)
      .where(sharedRunById(runId))
      .for("no key update");
    const isProjectStoppable =
      run?.projectId !== null &&
      run?.projectId !== undefined &&
      run.companyId === null &&
      (run.runKind === "flow" ||
        run.runKind === "scratch" ||
        (run.runKind === "agent" &&
          (run.agentKind === "code_delivery" ||
            run.agentKind === "operational")));
    const isCompanyStoppable =
      run?.companyId !== null &&
      run?.companyId !== undefined &&
      run.projectId === null &&
      (run.runKind === "flow" ||
        (run.runKind === "agent" && run.agentKind === "operational"));
    if ((!isProjectStoppable && !isCompanyStoppable) || !run.executionAssignmentId)
      throw stopChanged();
    const projectId = run.projectId;
    const companyId = run.companyId;
    if (projectId !== null) {
      await assertTaskLaunchUserAuthority(tx, projectId, userId, [
        run.runKind === "scratch" ? "operateScratchRun" : "recoverRun",
      ]);
    } else {
      await authorizeCompanyRunUserAction(tx, userId, runId, "assignments:cancel");
    }
    const [assignment] = await tx
      .select()
      .from(executionAssignments)
      .where(
        and(
          eq(executionAssignments.id, run.executionAssignmentId),
          eq(executionAssignments.runId, runId),
        ),
      )
      .for("no key update");
    if (!assignment) throw stopChanged();
    const claim = {
      runId,
      taskId: run.taskId,
      projectId,
      companyId,
      assignmentId: assignment.id,
      requestedBy: assignment.addressedStopRequestedBy ?? userId,
    };
    if (
      ((run.projectId !== null && run.status === "Review") ||
        ((run.runKind === "scratch" ||
          run.runKind === "agent" ||
          run.companyId !== null) &&
          run.status === "Abandoned")) &&
      assignment.state === "released" &&
      assignment.releasedReason === "stopped" &&
      assignment.addressedStopRequestedAt
    )
      return { ...claim, commands: [], alreadyStopped: true };
    if (
      assignment.state !== "active" ||
      !addressedRunStopStates.includes(run.status)
    )
      throw stopChanged();
    const [workspace] = await tx
      .select({ generation: workspaces.workspaceGeneration })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.runId, runId),
          eq(workspaces.executionHostId, assignment.executionHostId),
          sql`(${workspaces.executionWorkspaceId} IS NOT DISTINCT FROM ${assignment.executionWorkspaceId}
            OR (${workspaces.rootWorkspaceId} IS NOT NULL AND ${workspaces.preparationAssignmentId} = ${assignment.id}))`,
          eq(workspaces.ownershipKind, "host_owned"),
          isNull(workspaces.removedAt),
        ),
      )
      .for("share");
    const generation = workspace?.generation;
    if (!generation) throw stopChanged();
    const [host] = await tx
      .select()
      .from(executionHosts)
      .where(eq(executionHosts.id, assignment.executionHostId));
    if (!host || host.retiredAt) throw stopPending();

    if (!assignment.addressedStopRequestedAt) {
      await tx
        .update(executionAssignments)
        .set({
          addressedStopRequestedAt: new Date(),
          addressedStopRequestedBy: userId,
        })
        .where(eq(executionAssignments.id, assignment.id));
      await tx
        .update(runs)
        .set({
          flowDriverToken: null,
          flowDriverLeaseExpiresAt: null,
          ...(companyId !== null && run.companyCancellationIntent === null
            ? {
                companyCancellationIntent: {
                  version: 1 as const,
                  userId,
                  requestedAt: new Date().toISOString(),
                  assignmentId: assignment.id,
                  driverToken: run.flowDriverToken,
                },
              }
            : {}),
        })
        .where(sharedRunById(runId));
      log.info(
        {
          runId,
          assignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          userId,
        },
        "addressed-stop-retained",
      );
    }
    if (run.runKind === "scratch") {
      const stopNow = new Date();
      await tx
        .update(scratchRuns)
        .set({
          preCreateStage: sql`CASE WHEN ${scratchRuns.preCreateStage} IN ('pending_workspace', 'pending_inputs', 'ready_for_create', 'claimed_for_create') THEN 'blocked' ELSE ${scratchRuns.preCreateStage} END`,
          preCreateLeaseToken: null,
          preCreateLeaseExpiresAt: null,
          preCreateNextAttemptAt: null,
          updatedAt: stopNow,
        })
        .where(
          and(
            eq(scratchRuns.runId, runId),
            or(
              inArray(scratchRuns.preCreateStage, [
                ...SCRATCH_PRE_CREATE_STAGES,
              ]),
              isNotNull(scratchRuns.preCreateLeaseToken),
              isNotNull(scratchRuns.preCreateLeaseExpiresAt),
            ),
          ),
        );
    }
    const commands = await tx
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.executionAssignmentId, assignment.id))
      .for("no key update");
    const cancellations = new Map(
      commands
        .filter(({ kind }) => kind === "workspace.cancel")
        .map((command) => [command.payload.targetCommandId, command]),
    );
    const pending: string[] = [];
    for (const target of commands) {
      const protectedWorkload = target.kind === "workspace.run" && target.payload.isolationIntent !== undefined;
      const protectedSessionCreate = target.kind === "session.create" && target.createIntent?.isolationIntent !== undefined;
      if (
        (preparationEffects.has(target.kind) || protectedWorkload) &&
        (target.state === "queued" || target.state === "delivering") &&
        wasProvenUnsent(target)
      ) {
        const reason =
          target.kind === "session.create"
            ? "addressed_stop_before_session_delivery"
            : "addressed_stop_before_workspace_delivery";

        const isolationRetirement = protectedWorkload
          ? await foldUnsentWorkspaceIsolationRetirement(tx, target, host.hostKey)
          : protectedSessionCreate
            ? await foldUnsentSessionIsolationRetirement(tx, target, host.hostKey)
            : undefined;
        // Inventory may have consumed an attempt without sending a create. Keep
        // its proven transport state when replacing the deferral with Stop.
        const unsentCreate = target.kind === "session.create" && !!target.createIntent;
        const transitioned = await markFailed(tx, target.id, target.attempts, {
          code: "CONFLICT",
          reason,
          details: {
            reason,
            ...((isolationRetirement || unsentCreate) && { transport: "not_sent" }),
            ...(unsentCreate && { commandId: target.id }),
          },
          ...(isolationRetirement && { isolationRetirement }),
        }, isolationRetirement ? { transportState: "not_sent" } : undefined);
        if (isolationRetirement && !transitioned.changed) throw stopChanged();
        if (
          transitioned.changed &&
          (target.kind === "workspace.checkpoint" ||
            target.kind === "workspace.restore")
        ) {
            await tx
              .update(workspaces)
              .set({ gitRecoveryClaim: null })
              .where(
                and(
                  eq(workspaces.runId, runId),
                  sql`${workspaces.gitRecoveryClaim}->>'commandId' = ${target.id}`,
                ),
              );
        }
        if (protectedWorkload && transitioned.changed) continue;
      }
      if (target.kind !== "workspace.run") continue;
      if (!assignment.executionWorkspaceId) throw stopChanged();
      const previous = cancellations.get(target.id);
      if (previous) {
        pending.push(previous.id);
        continue;
      }
      if (isWorkspaceRunProved(target)) continue;
      const id = deterministicRuntimeObjectId({
        runId,
        sourceKey: `workspace-stop:${assignment.id}:${target.id}`,
        sha256: workspaceEvidenceDigest("workspace-stop-v1"),
      });
      const { row } = await issueCommand(tx, {
        id,
        kind: "workspace.cancel",
        assignment,
        host,
        payload: { generation, targetCommandId: target.id },
        targetSessionId: assignment.executionWorkspaceId,
        maxAttempts: COMMAND_POLICY["workspace.cancel"].maxAttempts,
      });
      pending.push(row.id);
    }

    return { ...claim, commands: pending, alreadyStopped: false };
  });
}

/** Wait for canonical proof. An unknown or refused effect keeps the assignment pinned. */
export async function settleAddressedWorkloadStops(
  db: Db,
  claim: Pick<AddressedStopClaim, "runId" | "assignmentId" | "commands">,
  opts: Readonly<{ timeoutMs?: number; createStop: CreateStopAuthority }>,
): Promise<boolean> {
  let stopped = false;
  for (const commandId of claim.commands)
    await dispatchQueuedWorkspaceCommand(db, { runId: claim.runId, commandId });
  const outstanding = await db.select().from(executionCommands)
    .where(and(eq(executionCommands.executionAssignmentId, claim.assignmentId),
      sql`(${executionCommands.kind} IN ('workspace.prepare','workspace.materialize','workspace.integrity.capture','workspace.integrity.advance')
        OR (${executionCommands.kind} = 'workspace.run' AND ${executionCommands.payload} ? 'isolationIntent'))`,
      sql`${executionCommands.state} IN ('delivering','accepted')`));
  log.debug({ runId: claim.runId, assignmentId: claim.assignmentId,
    preparation: outstanding.map(({ id }) => id), workloads: claim.commands }, "addressed Stop awaiting quiescence");
  for (const command of outstanding) {
    try {
      await recoverWorkspacePreparation(db, command, defaultTransport(), new Date());
    } catch (error) {
      if (!isMaisterError(error) || error.code !== "EXECUTOR_UNAVAILABLE") throw error;
      log.warn({ runId: claim.runId, commandId: command.id, reason: error.details?.reason },
        "addressed Stop awaits the original workspace peer");
      throw stopPending();
    }
  }
  const deadline = AbortSignal.timeout(opts.timeoutMs ?? 10_000);
  while (!deadline.aborted) {
    const commands = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.executionAssignmentId, claim.assignmentId));
    let createHeld = false;
    for (const command of commands) {
      if (
        command.kind !== "session.create" || command.state === "succeeded" ||
        !command.createIntent?.isolationIntent || wasProvenUnsent(command) ||
        command.retiredAt
      ) continue;
      try {
        const result = await stopProtectedCreate(db, command, opts.createStop, log);

        if (result === "stopped") stopped = true;
        if (result === "waiting") createHeld = true;
      } catch (error) {
        if (!(error instanceof CommandEvidenceError) &&
            (!isMaisterError(error) || error.code !== "EXECUTOR_UNAVAILABLE")) throw error;
        const reason = error instanceof CommandEvidenceError ? error.reason : error.details?.reason;

        log.warn({ runId: claim.runId, commandId: command.id, reason },
          "addressed Stop awaits protected create retirement");
        throw stopPending();
      }
    }
    const pendingExecution = hasPendingStopBlockingCommands(commands);
    const [inputLease] = await db.select({ id: workspaceInputPublicationLeases.workspaceId })
      .from(workspaceInputPublicationLeases)
      .innerJoin(workspaces, eq(workspaces.id, workspaceInputPublicationLeases.workspaceId))
      .where(and(eq(workspaces.preparationAssignmentId, claim.assignmentId),
        sql`${workspaceInputPublicationLeases.expiresAt} > clock_timestamp()`));
    const [turnLease] = await db.select({ id: scratchTurnInputCaptures.id })
      .from(scratchTurnInputCaptures)
      .where(and(eq(scratchTurnInputCaptures.runId, claim.runId),
        eq(scratchTurnInputCaptures.state, "publishing"),
        sql`${scratchTurnInputCaptures.leaseExpiresAt} > clock_timestamp()`))
      .limit(1);
    const cancellations = commands.filter(({ id }) =>
      claim.commands.includes(id),
    );
    if (
      cancellations.some(
        (command) =>
          command.state === "failed" ||
          command.state === "fenced" ||
          command.transportState === "reconciliation_required",
      )
    )
      throw stopPending();
    if (
      !pendingExecution && !createHeld && !inputLease && !turnLease &&
      cancellations.length === claim.commands.length &&
      cancellations.every(cancellationProved)
    ) {
      log.info({ runId: claim.runId, assignmentId: claim.assignmentId }, "addressed workspaces quiescent");
      return stopped;
    }
    await runEventWakeBus.wait(claim.runId, 500, deadline);
  }
  throw stopPending();
}
