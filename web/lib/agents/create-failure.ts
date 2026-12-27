import "server-only";

import type { AgentPreparationOwner } from "./preparation-workspace";
import type { OperationalProbeContext } from "./operational-diagnostics";
import type { AgentFinalizeOptions } from "@/lib/agents/finalization";
import type { Db } from "@/lib/execution-host/db";
import type { AgentTurn } from "@/lib/db/schema";
import type { BoundClient, ExecutionHosts } from "@/lib/execution-host/client";
import type { AgentFinalizationApplication } from "./finalization";
import type { AgentParkApplication } from "./park";

import { and, eq } from "drizzle-orm";
import pino from "pino";

import { readUnsupportedAcpMessage } from "../../../runtime/unsupported-acp-message";

import {
  prepareAgentRunFinalization,
  prepareUndispatchedAgentFailure,
} from "./finalization";
import { releaseAgentPreparationAfterFailure } from "./preparation-workspace";
import { readAgentDispatchEvidence } from "./execution-quiescence";
import { operationalFailureDiagnostic } from "./operational-diagnostics";
import { afterPersistentAgentPark, applyAgentPark } from "./park";
import { insertHostParkSuccessor } from "./host-park-settlement";

import { agentTurns, runs } from "@/lib/db/schema";
import {
  latestOwnedCreate,
  readCreateIntent,
} from "@/lib/execution-host/create-intent";
import { lockCurrentSessionAssignment } from "@/lib/execution-host/session-binding";
import { UNKNOWN_OUTCOME_DETAIL } from "@/lib/execution-host/contracts";
import { isMaisterError } from "@/lib/errors";
import { isMaisterErrorCode } from "@/lib/errors-core";
import { isHostPressureFailure } from "@/lib/execution-host/host-pressure";

const log = pino({
  name: "agent-create-failure",
  level: process.env.LOG_LEVEL ?? "info",
});

/** Settle only a proven pre-dispatch failure; owned or uncertain commands retain recovery. */
export async function settleUndispatchedAgentFailure(
  db: Db,
  runId: string,
  reason: "agent_workspace_prepare_failed" | "agent_dispatch_failed",
  diagnostic: Pick<
    AgentFinalizeOptions,
    "causeReason" | "infrastructureFailure" | "expectedAssignmentId"
  > = {},
): Promise<boolean> {
  const prepared = await prepareUndispatchedAgentFailure(runId, {
    db,
    reason,
    ...diagnostic,
  });
  const application = await db.transaction(prepared.apply);

  await prepared.afterCommit(application);
  log.warn(
    { runId, reason, finalized: application.finalized },
    "agent-undispatched-failure-settled",
  );

  return application.finalized;
}

/** Commit a preparation failure before releasing its physical owner; cleanup runs afterwards. */
export async function settleAgentPreparationFailure(
  db: Db,
  runId: string,
  preparation: AgentPreparationOwner,
  primaryError: unknown,
  context: OperationalProbeContext,
): Promise<boolean> {
  let application: AgentFinalizationApplication;
  let prepared: Awaited<ReturnType<typeof prepareUndispatchedAgentFailure>>;

  log.warn(
    {
      ...context,
      preparationId: preparation.operation.id,
      primaryFailure: operationalFailureDiagnostic(primaryError, context),
    },
    "agent-preparation-failure-settlement",
  );
  try {
    preparation.assertHeld();
    const options: AgentFinalizeOptions = {
      db,
      reason: "agent_workspace_prepare_failed",
      expectedAssignmentId: preparation.operation.assignmentId,
      expectedPreparation: preparation,
      infrastructureFailure: operationalFailureDiagnostic(
        primaryError,
        context,
      ),
      causeReason:
        isMaisterError(primaryError) &&
        typeof primaryError.details?.reason === "string"
          ? primaryError.details.reason
          : "operational_preparation_failed",
    };
    const evidence = await readAgentDispatchEvidence(db, runId);

    prepared =
      evidence.hasOwnedCommand || evidence.hasBoundSession
        ? await prepareAgentRunFinalization(runId, "Failed", options)
        : await prepareUndispatchedAgentFailure(runId, options);

    application = await db.transaction(prepared.apply);
  } finally {
    await releaseAgentPreparationAfterFailure(
      preparation,
      primaryError,
      context,
    );
  }
  await prepared.afterCommit(application);

  return application.finalized;
}

/** A refused create produced no prompt; close only its original admitted input.
 * A message whose create the host refused for outbox pressure parks instead
 * (below). `hostPressureRefusal`: the host refused the dispatch for outbox
 * pressure before any create was sent (its workspace adoption), which settles a
 * generation turn like a refused create. */
export async function settleAgentCreateFailure(
  db: Db,
  client: BoundClient,
  source: AgentTurn,
  opts: {
    hostPressureRefusal?: boolean;
    executionHosts?: ExecutionHosts;
    preCreateFailureReason?: string;
  } = {},
): Promise<boolean> {
  const owner = await db.transaction((tx) =>
    lockCurrentSessionAssignment(tx, {
      runId: source.runId,
      assignmentId: client.assignment.id,
    }),
  );
  if (!owner) return false;
  // An addressed Stop can cause the create refusal itself. Its owner settles
  // the Run after retirement, so the dispatch driver must not race it to Failed.
  if (owner.addressedStopRequestedAt) return true;
  const prepared = await prepareAgentRunFinalization(source.runId, "Failed", {
    db,
    ...(opts.executionHosts ? { executionHosts: opts.executionHosts } : {}),
    expectedAssignmentId: owner.id,
    reason: opts.preCreateFailureReason ?? "agent_session_create_failed",
    ...(opts.preCreateFailureReason
      ? {
          causeReason: opts.preCreateFailureReason,
          closeOpenHitl: true,
        }
      : {}),
  });
  let hostPressured = false;
  const application = await db.transaction(
    async (tx): Promise<AgentFinalizationApplication | "stopping"> => {
      const assignment = await lockCurrentSessionAssignment(tx, {
        runId: source.runId,
        assignmentId: client.assignment.id,
      });

      if (!assignment) return { finalized: false };
      if (assignment.addressedStopRequestedAt) return "stopping";
      const [turn] = await tx
        .select()
        .from(agentTurns)
        .where(eq(agentTurns.id, source.id))
        .for("update");

      if (
        !turn ||
        turn.state !== "claimed" ||
        turn.commandId !== null ||
        turn.executionAssignmentId !== assignment.id ||
        turn.assignmentEpoch !== assignment.epoch
      )
        return { finalized: false };
      const create = await latestOwnedCreate(tx, {
        runId: turn.runId,
        assignmentId: assignment.id,
        owner: {
          variant: "agent",
          turnId: turn.id,
          promptOrdinal: turn.ordinal,
        },
      });

      const message =
        turn.variant === "live_message" ||
        turn.variant === "persistent_message";
      const unsupportedAcpMessage = readUnsupportedAcpMessage(
        create?.lastError,
      );

      if (!create) {
        // Nothing reached the host except a refused adoption or pre-create/pre-resume operational gate.
        if (
          (!opts.hostPressureRefusal && !opts.preCreateFailureReason) ||
          message
        )
          return { finalized: false };
      } else {
        if (create.state !== "failed") return { finalized: false };
        const details = create.lastError?.details;

        if (
          details &&
          typeof details === "object" &&
          "transport" in details &&
          details.transport === UNKNOWN_OUTCOME_DETAIL
        )
          return { finalized: false };
        readCreateIntent(create, client.host.hostKey);
        // Only a message can be re-queued from a refused dispatch; a
        // generation keeps the failure settlement below.
        if (isHostPressureFailure(create.lastError) && message) {
          hostPressured = true;

          return { finalized: false };
        }
        const code = create.lastError?.code;

        log.warn(
          {
            runId: turn.runId,
            turnId: turn.id,
            turnVariant: turn.variant,
            assignmentEpoch: assignment.epoch,
            commandId: create.id,
            code: isMaisterErrorCode(code) ? code : null,
            ...unsupportedAcpMessage,
          },
          "agent-session-create-failure-confirmed",
        );
      }
      const result = await prepared.apply(tx, unsupportedAcpMessage);

      if (!result.finalized) return result;
      // A message turn the finalization already superseded keeps its stamp:
      // `completed_at` is immutable once set (agent_turns_binding_immutable).
      await tx
        .update(agentTurns)
        .set({
          state: "superseded",
          completedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(eq(agentTurns.id, turn.id), eq(agentTurns.state, "claimed")),
        );

      return result;
    },
  );

  if (application === "stopping") return true;
  if (hostPressured)
    return parkClaimedAgentTurnForHostPressure(db, client, source);
  await prepared.afterCommit(application);

  return application.finalized;
}

/** ADR-183 D-M3: the host refused this turn's dispatch (its create, or a
 * command before it) because its outbox is behind. That is not a failure for
 * a MESSAGE: the claimed turn — whose binding is immutable — is superseded and
 * re-queued as its successor, and the run parks until the host catches up. A
 * generation turn cannot be repeated from a refused dispatch (the resume
 * invariant needs an applied predecessor with the same input), so it keeps its
 * existing settlement — reachable only in the W9 window, since the refusal
 * itself writes the pressure record and later admissions queue.
 */
export async function parkClaimedAgentTurnForHostPressure(
  db: Db,
  client: BoundClient,
  source: AgentTurn,
): Promise<boolean> {
  let park: AgentParkApplication = { parked: false };

  await db.transaction(async (tx) => {
    const assignment = await lockCurrentSessionAssignment(tx, {
      runId: source.runId,
      assignmentId: client.assignment.id,
    });

    if (!assignment || assignment.addressedStopRequestedAt) return;
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, source.runId))
      .for("update");
    const [turn] = await tx
      .select()
      .from(agentTurns)
      .where(eq(agentTurns.id, source.id))
      .for("update");

    if (
      !turn ||
      (turn.variant !== "live_message" &&
        turn.variant !== "persistent_message") ||
      turn.state !== "claimed" ||
      turn.commandId !== null ||
      turn.executionAssignmentId !== assignment.id ||
      turn.assignmentEpoch !== assignment.epoch
    )
      return;
    const now = new Date();

    await tx
      .update(agentTurns)
      .set({ state: "superseded", completedAt: now, updatedAt: now })
      .where(and(eq(agentTurns.id, turn.id), eq(agentTurns.state, "claimed")));
    const successor = await insertHostParkSuccessor(tx, turn);

    park = await applyAgentPark(tx, turn.runId, { cause: "host_pressure" });
    log.warn(
      {
        runId: turn.runId,
        turnId: turn.id,
        successorTurnId: successor.id,
        parked: park.parked,
      },
      "agent-dispatch-host-pressure-requeued",
    );
  });

  if (!park.parked) return false;
  await afterPersistentAgentPark(db, source.runId, park);

  return true;
}
