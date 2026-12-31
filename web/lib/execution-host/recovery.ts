import type { Db } from "./db";
import type { ExecutionCommand, ExecutionHost } from "@/lib/db/schema";
import type { CommandReceipt, ExecutionHostTransport } from "./contracts";
import type { CommandEnvelope, CommandKind } from "./types";
import type { LegacyRunsSummary } from "./legacy";
import type { CommandRetirementSummary } from "./retirement";

import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import pino, { type Logger } from "pino";

import { MULTI_WINDOW_ATTEMPT_DEADLINE_MS } from "../../../runtime/execution-host-object-transfer";

import { recoverProjectOperations } from "./project-operation-recovery";
import { setAssignmentWorkspace } from "./assignments";
import {
  loadOpenCommands,
  casTransition,
  recordUnknownPromptAdmission,
  markFailed,
  markFenced,
  markSucceeded,
  OPEN_COMMANDS_PAGE_SIZE,
  requeueDelivering,
  type OpenCommandsCursor,
  type TransitionResult,
} from "./commands";
import {
  applyCreateAck,
  IsolationCreateAckError,
  settleOwnedCreateReceipt,
} from "./create-ack";
import { deliverCommand, startAsyncPrompt } from "./deliverer";
import {
  COMMAND_REQUEST_SCHEMA,
  promptEnvelopeFromCommand,
} from "./command-request";
import { classifyPromptTransportFailure } from "./prompt-transport";
import {
  holdOutboundCommandForReceipt,
  wasProvenUnsent,
} from "./outbound-command-continuity";
import { lostStreamHostIds } from "./events/stream-health";
import { reconcilePromptCommand } from "./prompt-reconciliation";
import { getHostById, STALE_ASSIGNMENT_RUN_STATUSES } from "./hosts";
import { buildEnvelope } from "./ledger";
import {
  defaultTransport,
  transportForExecutionHost,
} from "./default-transport";
import { commandReceiptFamily } from "./command-authority";
import {
  assertScopedCommand,
  isPrivatePromptReceipt,
} from "./conversation-command-authority";
import { redactPrivateLogger } from "./private-logger";
import { assertCommandReceipt } from "./command-receipt";
import { recoverWorkspacePreparation } from "./workspace-prepare-delivery";
import { recoverRetainedCaptures } from "./workspace-capture-recovery";
import {
  recoverWorkspaceInputCaptures,
  recoverWorkspacePreflight,
} from "./workspace-input-recovery";
import { reportLegacyActiveRuns } from "./legacy";
import {
  reportUnreconciledCommands,
  retireEligibleCommands,
} from "./retirement";
import { reconcileStoredPromptEvidence } from "./prompt-evidence";
import { foldProtectedCreateReceipt } from "./protected-create-receipt";
import {
  claimTerminalIsolationRetirements,
  claimWorkspaceIsolationRetirements,
  type TerminalIsolationClaim,
} from "./isolation-retirement-claims";
import {
  holdClaimedIsolationRetirement,
  readIsolationReceiptStore,
} from "./isolation-retirement";
import {
  holdWorkspaceIsolationBinding,
  settleWorkspaceWorkloadReceipt,
} from "./workspace-isolation-retirement";
import {
  DELIVERING_IN_FLIGHT_GRACE_MS,
  EXECUTION_HOST_PERMANENTLY_LOST,
} from "./types";
import {
  reduceRuntimeObjectEvidence,
  RuntimeObjectEvidenceError,
  type RuntimeObjectBinding,
} from "./runtime-object-evidence";
import {
  isRuntimeObjectMissingError,
  settleLostReserveDelete,
} from "./runtime-objects";
import { runEventWakeBus } from "./events/run-wake";
import { isAbandonedScratchAttachment } from "./runtime-object-holds";
import {
  settleSteerCommand,
  type SteerOutcome,
  type SteerSettlement,
} from "./steer-settlement";

import { parseRuntimeObjectWireMetadata } from "@/lib/supervisor-client";
import {
  executionAssignments,
  executionCommands,
  executionHosts,
  runs,
} from "@/lib/db/schema";
import { getDb } from "@/lib/db/client";
import { pgErrorOf } from "@/lib/db/pg-error";
import { MaisterError } from "@/lib/errors";

const defaultLog = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "recovery" });

const ISOLATION_RETIREMENT_READ_CONCURRENCY = 8;
const ISOLATION_RETIREMENT_READ_TIMEOUT_MS = 10_000;

async function settleTerminalIsolationClaims(
  claims: readonly TerminalIsolationClaim[],
  settle: (claim: TerminalIsolationClaim) => Promise<void>,
): Promise<void> {
  for (
    let start = 0;
    start < claims.length;
    start += ISOLATION_RETIREMENT_READ_CONCURRENCY
  ) {
    await Promise.all(
      claims
        .slice(start, start + ISOLATION_RETIREMENT_READ_CONCURRENCY)
        .map(settle),
    );
  }
}

async function readTerminalIsolationReceipt(
  transport: ExecutionHostTransport,
  commandId: string,
): Promise<CommandReceipt | null> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => timeout.reject(new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The original isolation receipt lookup timed out",
      { details: { reason: "retirement_receipt_timeout" } },
    )),
    ISOLATION_RETIREMENT_READ_TIMEOUT_MS,
  );

  try {
    return await Promise.race([
      transport.getCommandReceipt(commandId),
      timeout.promise,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export type ExecutionCommandRecoverySummary = {
  scanned: number;
  redelivered: number;
  orphaned: number;
  folded: number;
  turnLost: number;
  skippedInFlight: number;
  /** Open commands on a host whose event stream this manager has given up on.
   * A prompt can only terminalize from an INGESTED terminal event, so while the
   * stream is `lost` these are waiting for evidence that cannot arrive. Nothing
   * here writes state — the driver does not own the outcome — but an operator
   * can finally see the impasse instead of a silent `skippedInFlight`. */
  impasse: number;
  errors: string[];
};

export type RecoveryOptions = {
  db?: Db;
  transport?: ExecutionHostTransport;
  now?: () => Date;
  // Rows touched more recently than this are a LIVE driver's (in-flight
  // protection, X-EH-16). Startup passes 0 — no driver of this process exists
  // yet; the periodic pass keeps the 60 s default.
  graceMs?: number;
  logger?: Logger;
};

function ageMs(row: ExecutionCommand, now: Date): number {
  if (row.kind === "runtime_object.upload" && row.state === "delivering") {
    // ADR-245 Decision B: preserve deliveringSince as attempt start for the fixed
    // 120s attempt deadline, while reading updatedAt as the verified advancing
    // window_ack progress timestamp so healthy >60s uploads stay delivering.
    if (
      row.deliveringSince &&
      now.getTime() - row.deliveringSince.getTime() >= MULTI_WINDOW_ATTEMPT_DEADLINE_MS
    ) {
      return now.getTime() - row.deliveringSince.getTime();
    }
    const latestProgressMs = Math.max(
      row.deliveringSince?.getTime() ?? 0,
      row.updatedAt.getTime(),
    );
    return now.getTime() - latestProgressMs;
  }
  const since = row.deliveringSince ?? row.updatedAt;

  return now.getTime() - since.getTime();
}

// Legacy WSS progress used PostgreSQL microseconds. Drizzle returns a Date,
// so comparing that value to an untruncated timestamptz can never match.
function observedUpload(row: ExecutionCommand) {
  return and(
    eq(executionCommands.id, row.id),
    eq(executionCommands.state, row.state),
    eq(executionCommands.attempts, row.attempts),
    sql`date_trunc('milliseconds', ${executionCommands.updatedAt}) = ${row.updatedAt.toISOString()}::timestamptz`,
  );
}

/** A stopped or abandoned Scratch publisher cannot resume. Only its original
 * host's authoritative absence or explicit inactive V1 receipt proves that no
 * writer remains. A V2 receipt carries no liveness information. */
async function settleRetiredUpload(
  db: Db,
  row: ExecutionCommand,
  receipt: CommandReceipt | null,
  at: Date,
  logger: Logger,
): Promise<"folded" | "skippedInFlight" | null> {
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({
        id: executionAssignments.id,
        stop: executionAssignments.addressedStopRequestedAt,
        state: executionAssignments.state,
        current: runs.executionAssignmentId,
      })
      .from(executionAssignments)
      .innerJoin(runs, eq(runs.id, executionAssignments.runId))
      .where(
        and(
          eq(runs.id, row.runId),
          eq(runs.runKind, "scratch"),
          eq(executionAssignments.id, row.executionAssignmentId),
          eq(executionAssignments.epoch, row.assignmentEpoch),
          eq(executionAssignments.executionHostId, row.executionHostId),
        ),
      )
      .for("share", { of: executionAssignments });
    if (!owner) return null;
    const stopped =
      owner.stop && owner.state === "active" && owner.current === owner.id;
    if (
      !stopped &&
      (!row.targetSessionId ||
        !(await isAbandonedScratchAttachment(tx, row.targetSessionId)))
    )
      return null;
    if (
      (receipt && (receipt.evidenceV2 || receipt.inflight !== false)) ||
      (row.state === "delivering" &&
        (!row.deliveringSince ||
          at.getTime() - row.deliveringSince.getTime() <
            MULTI_WINDOW_ATTEMPT_DEADLINE_MS))
    )
      return "skippedInFlight";
    const reason = stopped
      ? "addressed_stop_after_object_interruption"
      : "scratch_input_abandoned";
    const [settled] = await tx
      .update(executionCommands)
      .set({
        state: "failed",
        transportState: receipt ? "acknowledged" : "not_sent",
        completedAt: at,
        updatedAt: at,
        deliveringSince: null,
        nextAttemptAt: null,
        lastError: { reason },
      })
      .where(observedUpload(row))
      .returning({ id: executionCommands.id });
    if (settled)
      logger.info(
        {
          commandId: row.id,
          runId: row.runId,
          assignmentId: owner.id,
          reason,
          receipt: receipt?.phase ?? "missing",
        },
        "scratch-upload-quiescent",
      );
    return settled ? "folded" : "skippedInFlight";
  });
}

function envelopeFor(
  row: ExecutionCommand,
  host: ExecutionHost,
): CommandEnvelope {
  return buildEnvelope({
    commandId: row.id,
    kind: row.kind as CommandKind,
    hostKey: host.hostKey,
    assignmentId: row.executionAssignmentId,
    assignmentEpoch: row.assignmentEpoch,
    runId: row.runId,
    payload: row.payload,
    issuedAt: row.createdAt,
  });
}

// The deliverer is the ONE send path — recovery only re-enters it for the
// driverless kinds (their effect needs no waiting driver).
function driverlessSend(
  row: ExecutionCommand,
  transport: ExecutionHostTransport,
): ((envelope: CommandEnvelope<unknown>) => Promise<unknown>) | null {
  const target = row.targetSessionId;

  if (!target) return null;
  switch (row.kind as CommandKind) {
    case "session.delete":
      return (envelope) =>
        transport.deleteSession(
          target,
          envelope as CommandEnvelope<Record<string, never>>,
        );
    case "workspace.release":
      return (envelope) =>
        transport.releaseWorkspace(
          target,
          envelope as CommandEnvelope<Record<string, never>>,
        );
    case "runtime_object.delete":
      return (envelope) =>
        transport.deleteRuntimeObject(
          target,
          envelope as CommandEnvelope<{ generation: number }>,
        );
    default:
      return null;
  }
}

function runtimeObjectBindingFromCommand(
  row: ExecutionCommand,
): RuntimeObjectBinding | null {
  const generation = row.payload.generation;

  if (
    !row.targetSessionId ||
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  )
    return null;

  return {
    objectId: row.targetSessionId,
    runId: row.runId,
    executionHostId: row.executionHostId,
    executionAssignmentId: row.executionAssignmentId,
    assignmentEpoch: row.assignmentEpoch,
    generation,
  };
}

async function applyRuntimeObjectReceipt(
  tx: Db,
  row: ExecutionCommand,
  body: unknown,
  now: Date,
): Promise<void> {
  if (
    row.kind !== "runtime_object.reserve" &&
    row.kind !== "runtime_object.upload" &&
    row.kind !== "runtime_object.delete"
  )
    return;
  const binding = runtimeObjectBindingFromCommand(row);

  if (!binding) throw new RuntimeObjectEvidenceError("identity_conflict");

  if (row.kind === "runtime_object.delete") {
    await reduceRuntimeObjectEvidence(tx, binding, {
      kind: "state",
      source: "delete_ack",
      state: "deleted",
      deletedAt: now,
    });
  } else {
    const metadata = parseRuntimeObjectWireMetadata(body);

    if (row.kind === "runtime_object.upload" || metadata.state === "available")
      await reduceRuntimeObjectEvidence(tx, binding, {
        kind: "seal",
        source: "ack",
        metadata,
      });
  }
}

// ADR-182 C26: a kind whose terminal state has a domain outcome settles it in
// the SAME transaction as the ledger write, run lock first (the live ack and
// refusal paths use that order too). Every other kind writes the ledger alone.
// A ledger write that changes nothing means another path terminalized the
// command, and that path settled the domain in its own transaction.
async function settleInLedgerTx(
  db: Db,
  row: ExecutionCommand,
  outcome: SteerOutcome,
  logger: Logger,
  now: Date,
  write: (tx: Db) => Promise<TransitionResult>,
): Promise<void> {
  if (row.kind !== "session.steer") {
    await write(db);

    return;
  }
  const settlement = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;

    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, row.runId))
      .for("update");
    const written = await write(txDb);

    if (!written.changed) return null;

    return settleSteerCommand(txDb, row, outcome, { logger, now });
  });

  await wakeRequeuedScratchMessage(db, settlement, logger);
}

// ADR-182 D-D3: a scratch message converted here may find its dialog already
// waiting — the previous turn's completion saw nothing queued — so recovery
// wakes the dispatcher exactly as the live refusal path does.
async function wakeRequeuedScratchMessage(
  db: Db,
  settlement: SteerSettlement | null,
  logger: Logger,
): Promise<void> {
  if (settlement?.domain !== "scratch" || settlement.kind !== "requeued")
    return;
  const { wakeQueuedScratchDispatch } =
    await import("@/lib/scratch-runs/service");

  logger.info(
    { runId: settlement.runId, messageId: settlement.messageId },
    "scratch-steer-requeued-by-recovery",
  );
  wakeQueuedScratchDispatch(db, settlement.runId);
}

// ADR-182: a steer goes back to `queued` between attempts after an unknown
// outcome, so a `queued` steer that was attempted may have been injected on an
// attempt whose answer was lost. It is reconciled from its receipt like a
// `delivering` row — orphaning it blind would deliver the message twice.
function isAttemptedSteer(row: ExecutionCommand): boolean {
  return row.kind === "session.steer" && row.attempts > 0;
}

// ADR-166 D5 W2/W4: fold a host receipt into the ledger together with the
// result-derived domain writes the lost ack tx would have made.
async function foldReceipt(
  db: Db,
  row: ExecutionCommand,
  receipt: CommandReceipt,
  now: Date,
  logger: Logger,
): Promise<"folded" | "turnLost" | "skippedInFlight"> {
  if (receipt.phase === "completed") {
    const folded = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      let createResult: typeof receipt.body = receipt.body;

      if (row.kind === "session.create" || row.kind === "session.steer")
        await tx
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.id, row.runId))
          .for("update");
      if (row.createIntent) {
        const completed = await settleOwnedCreateReceipt(txDb, row, receipt, {
          logger,
          now,
        });

        if (!completed) return false;
        createResult = completed;
      } else {
        if (
          row.kind === "session.create" &&
          receipt.body.isolationApplied !== undefined
        )
          throw new IsolationCreateAckError("isolation_ack_unexpected");
        const succeeded = await markSucceeded(
          txDb,
          row.id,
          null,
          receipt.body,
          { logger, now },
        );

        // Live deliverer ACK effects (`onAck`) commit in the same transaction as `markSucceeded`.
        if (!succeeded.changed) return false;
      }

      if (row.kind === "session.steer")
        await settleSteerCommand(
          txDb,
          row,
          { kind: "injected" },
          {
            logger,
            now,
          },
        );
      if (row.kind === "session.create") {
        const payload = row.payload as {
          sessionName?: unknown;
          nodeAttemptId?: unknown;
        };
        const body = createResult;

        if (typeof body.sessionId === "string") {
          const bindingDisposition = await applyCreateAck(txDb, {
            commandId: row.id,
            runId: row.runId,
            sessionName:
              typeof payload.sessionName === "string"
                ? payload.sessionName
                : "default",
            assignmentId: row.executionAssignmentId,
            nodeAttemptId:
              typeof payload.nodeAttemptId === "string"
                ? payload.nodeAttemptId
                : null,
            result: {
              sessionId: body.sessionId,
              acpSessionId:
                typeof body.acpSessionId === "string"
                  ? body.acpSessionId
                  : null,
              steeringSupported:
                typeof body.steeringSupported === "boolean"
                  ? body.steeringSupported
                  : null,
              isolationApplied: body.isolationApplied,
            },
          });

          logger.info(
            {
              commandId: row.id,
              runId: row.runId,
              assignmentId: row.executionAssignmentId,
              bindingDisposition,
            },
            "create-receipt-binding-reconciled",
          );
        }
      }
      if (row.kind === "workspace.adopt") {
        const body = receipt.body as { executionWorkspaceId?: unknown };

        if (typeof body.executionWorkspaceId === "string") {
          await setAssignmentWorkspace(
            txDb,
            row.executionAssignmentId,
            body.executionWorkspaceId,
            now,
          );
        }
      }
      await applyRuntimeObjectReceipt(txDb, row, receipt.body, now);

      return true;
    });

    if (!folded) return "skippedInFlight";
    runEventWakeBus.wake(row.runId);
    logger.info(
      {
        commandId: row.id,
        commandKind: row.kind,
        runId: row.runId,
        outcome: "succeeded",
      },
      "command-recovered-from-receipt",
    );

    return "folded";
  }

  if (receipt.phase === "rejected") {
    const body = receipt.body as {
      code?: unknown;
      message?: unknown;
      reason?: unknown;
      details?: unknown;
    };
    const details =
      body.details &&
      typeof body.details === "object" &&
      !Array.isArray(body.details)
        ? body.details
        : null;
    const reason =
      typeof body.reason === "string"
        ? body.reason
        : details && "reason" in details && typeof details.reason === "string"
          ? details.reason
          : null;
    const fenced = body.code === "FENCED";
    const error = {
      code: typeof body.code === "string" ? body.code : "ACP_PROTOCOL",
      ...(typeof body.message === "string" ? { message: body.message } : {}),
      ...(reason ? { reason } : {}),
    };

    if (row.kind === "runtime_object.delete") {
      let settledLostDelete = false;

      await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;

        await tx
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.id, row.runId))
          .for("update");
        const written = await (fenced ? markFenced : markFailed)(
          txDb,
          row.id,
          null,
          error,
          { logger, now, transportState: "acknowledged" },
        );

        if (!written.changed) return;
        const binding = runtimeObjectBindingFromCommand(row);

        if (
          binding &&
          error.code === "PRECONDITION" &&
          reason === "runtime_object_missing"
        ) {
          settledLostDelete = await settleLostReserveDelete(
            txDb,
            binding,
            new MaisterError(
              "PRECONDITION",
              "runtime object is missing on execution host",
              { details: { reason } },
            ),
            now,
          );
        }
      });
      if (settledLostDelete) runEventWakeBus.wake(row.runId);
    } else {
      await settleInLedgerTx(
        db,
        row,
        { kind: "refused", reason: reason ?? error.code },
        logger,
        now,
        (tx) =>
          (fenced ? markFenced : markFailed)(tx, row.id, null, error, {
            logger,
            now,
            transportState: "acknowledged",
          }),
      );
    }
    logger.warn(
      {
        commandId: row.id,
        commandKind: row.kind,
        runId: row.runId,
        outcome: fenced ? "fenced" : "failed",
      },
      "command-recovered-from-receipt",
    );

    return reason === "turn_lost" ? "turnLost" : "folded";
  }

  // V2 does not carry process liveness. Its normalized false cannot authorize
  // abandoning an accepted command or starting a replacement generation.
  if (row.kind === "session.create" || receipt.evidenceV2 || receipt.inflight)
    return "skippedInFlight";

  await settleInLedgerTx(
    db,
    row,
    { kind: "refused", reason: "turn_lost" },
    logger,
    now,
    (tx) =>
      markFailed(
        tx,
        row.id,
        null,
        { code: "ACP_PROTOCOL", reason: "turn_lost" },
        { logger, now, transportState: "acknowledged" },
      ),
  );
  logger.warn(
    {
      commandId: row.id,
      commandKind: row.kind,
      runId: row.runId,
      outcome: "failed",
    },
    "command-turn-lost",
  );

  return "turnLost";
}

async function orphan(
  db: Db,
  row: ExecutionCommand,
  reason: "ORPHANED" | "receipt_missing",
  now: Date,
  logger: Logger,
  transportState?: ExecutionCommand["transportState"],
): Promise<void> {
  const resolvedTransportState: ExecutionCommand["transportState"] =
    transportState ??
    (reason === "receipt_missing"
      ? "reconciliation_required"
      : row.transportState === "not_sent" ||
          row.attempts === 0 ||
          wasProvenUnsent(row)
        ? "not_sent"
        : "reconciliation_required");
  // ADR-182 W1: an orphaned steer never reached the host, so converting it
  // delivers the message exactly once.
  await settleInLedgerTx(
    db,
    row,
    { kind: "refused", reason },
    logger,
    now,
    (tx) =>
      markFailed(
        tx,
        row.id,
        null,
        { code: "CRASH", reason },
        { logger, now, transportState: resolvedTransportState },
      ),
  );
  logger.warn(
    {
      commandId: row.id,
      commandKind: row.kind,
      runId: row.runId,
      reason,
      transportState: resolvedTransportState,
    },
    "command-orphaned",
  );
}

// ADR-166 D5 crash windows W1/W2/W4 — startup and the periodic sweep pass.
export async function recoverExecutionCommands(
  opts: RecoveryOptions = {},
): Promise<ExecutionCommandRecoverySummary> {
  const db = opts.db ?? getDb();
  const defaultHostTransport = opts.transport ?? defaultTransport();
  const logger = opts.logger ?? defaultLog;
  const now = opts.now ?? (() => new Date());
  const graceMs = opts.graceMs ?? DELIVERING_IN_FLIGHT_GRACE_MS;
  const summary: ExecutionCommandRecoverySummary = {
    scanned: 0,
    redelivered: 0,
    orphaned: 0,
    folded: 0,
    turnLost: 0,
    skippedInFlight: 0,
    impasse: 0,
    errors: [],
  };
  const hosts = new Map<string, ExecutionHost | null>();
  // Batch classification before diagnostics. Treat a concurrently removed
  // Run as private even when its command or callback still exists.
  const sharedRunIds = async (runIds: readonly string[]) => {
    const rows = runIds.length
      ? await db.select({ id: runs.id }).from(runs).where(
          and(inArray(runs.id, [...new Set(runIds)]), isNull(runs.agentConversationId)),
        )
      : [];

    return new Set(rows.map(({ id }) => id));
  };
  const privateLogger = redactPrivateLogger(logger);
  const failures: { label: string; event: string; runId: string; error: unknown }[] = [];
  const collect = (label: string, event: string) => (runId: string, error: unknown) => {
    failures.push({ label, event, runId, error });
  };

  await recoverWorkspaceInputCaptures(db, defaultHostTransport,
    collect("workspace inputs", "workspace-input-recovery-failed"));
  await recoverRetainedCaptures(db, defaultHostTransport, now(),
    collect("retained capture", "retained-capture-reconciliation-failed"));
  await recoverWorkspacePreflight(db, defaultHostTransport,
    collect("workspace requirements", "workspace-requirement-recovery-failed"));
  const sharedFailures = await sharedRunIds(failures.map(({ runId }) => runId));
  for (const { runId, error, label, event } of failures) {
    const shared = sharedFailures.has(runId);
    const code = error instanceof MaisterError ? error.code : undefined;
    const reason = shared && error instanceof MaisterError ? error.details?.reason : code;

    (shared ? logger : privateLogger).warn({ runId, reason, code }, event);
    summary.errors.push(`${label} ${shared ? runId : "private"}: ${reason ?? "unexpected_error"}`);
  }
  const hostFor = async (id: string) => {
    if (!hosts.has(id)) hosts.set(id, await getHostById(db, id));

    return hosts.get(id) ?? null;
  };

  // Read once per pass: the stall detector runs earlier in the same sweep, so
  // this is the state it just wrote.
  const lostStreamHosts = await lostStreamHostIds({ db });
  const recoverRow = async (row: ExecutionCommand, rowLogger: Logger): Promise<void> => {
    const at = now();

    if ((await hostFor(row.executionHostId))?.readinessReason === EXECUTION_HOST_PERMANENTLY_LOST) {
      summary.impasse += 1;

      return;
    }
    if (row.kind === "stand.dispatch") {
      // Only the retained stand receipt and resource fence can settle a restart.
      summary.skippedInFlight += 1;

      return;
    }
    const receiptFamily = commandReceiptFamily(row);
    const addressedWorkspaceCommand = receiptFamily === "workspace";

    rowLogger.debug(
      {
        commandId: row.id,
        ownerKind: row.ownerKind ?? "assignment",
        receiptFamily,
        disposition: wasProvenUnsent(row) ? "unsent" : "lookup",
      },
      "command-recovery-authority",
    );
    const unattempted = row.state === "queued" && row.attempts === 0;
    if (ageMs(row, at) < graceMs && !(addressedWorkspaceCommand && unattempted)) {
      summary.skippedInFlight += 1;

      return;
    }
    if (addressedWorkspaceCommand) {
      if (row.nextAttemptAt && row.nextAttemptAt > at) {
        summary.skippedInFlight += 1;

        return;
      }
      const sent = await recoverWorkspacePreparation(db, row, defaultHostTransport, at);
      summary[sent ? "redelivered" : "skippedInFlight"] += 1;

      return;
    }

    const host = await hostFor(row.executionHostId);
    if (row.kind === "session.steer" || row.kind === "session.input" || row.kind === "session.checkpoint")
      await assertScopedCommand(db, row);

    // A session-scoped cancel may still arrive after a timeout. Keep its
    // successor fenced until the original host proves a terminal disposition.
    if (row.kind === "session.cancel" && row.attempts > 0) {
      const tracked = await db.execute(sql`SELECT 1 FROM external_operations
        WHERE native_receipt_kind='scratch_run' AND native_receipt_id=${row.runId} AND status='unknown'
          AND operation_kind='externalScratchInterrupt' AND projection->>'controlCommand'=${row.id} LIMIT 1`);

      if (tracked.rows.length) {
        const receipt = host
          ? await transportForExecutionHost(
              host,
              defaultHostTransport,
            ).getCommandReceipt(row.id)
          : null;

        if (!receipt || receipt.phase === "accepted") {
          summary.skippedInFlight += 1;

          return;
        }
        if (row.state === "queued") {
          const claimed = await casTransition(
            db,
            row.id,
            ["queued"],
            row.attempts,
            { state: "delivering", deliveringSince: at, nextAttemptAt: null },
            { logger: rowLogger, now: at },
          );

          if (!claimed.changed || !claimed.row) return;
          summary[await foldReceipt(db, claimed.row, receipt, at, rowLogger)] += 1;
        } else summary[await foldReceipt(db, row, receipt, at, rowLogger)] += 1;

        return;
      }
    }

    if (!host) {
      if (row.kind === "session.prompt" || row.createIntent) {
        if (row.createIntent) {
          summary.skippedInFlight += 1;

          return;
        }
        await reconcileStoredPromptEvidence(
          db,
          row.id,
          AbortSignal.timeout(30_000),
        );
        summary.skippedInFlight += 1;

        return;
      }
      await orphan(db, row, "ORPHANED", at, rowLogger);
      summary.orphaned += 1;

      return;
    }

    const transport = transportForExecutionHost(host, defaultHostTransport);
    const redeliver = async (queued: ExecutionCommand): Promise<void> => {
      const send = queued.driverless ? driverlessSend(queued, transport) : null;

      if (!send) {
        await orphan(db, queued, "ORPHANED", at, rowLogger);
        summary.orphaned += 1;

        return;
      }
      const runtimeObjectId =
        queued.kind === "runtime_object.delete" ? queued.targetSessionId : null;
      const deleteBinding =
        queued.kind === "runtime_object.delete"
          ? runtimeObjectBindingFromCommand(queued)
          : null;
      let settledLostDelete = false;

      try {
        await deliverCommand({
          db,
          command: queued,
          envelope: envelopeFor(queued, host),
          send,
          onAck: runtimeObjectId
            ? (tx, result) => applyRuntimeObjectReceipt(tx, queued, result, at)
            : undefined,
          onReject: deleteBinding
            ? async (tx, err) => {
                settledLostDelete = false;
                settledLostDelete = await settleLostReserveDelete(
                  tx,
                  deleteBinding,
                  err,
                  at,
                );
              }
            : undefined,
          logger: rowLogger,
          now,
        });
      } catch (err) {
        if (!settledLostDelete || !isRuntimeObjectMissingError(err)) throw err;
      }
      if (runtimeObjectId) runEventWakeBus.wake(queued.runId);
      summary.redelivered += 1;
    };

    if (row.kind === "session.prompt") {
      await isPrivatePromptReceipt(db, row);
      const evidence = await reconcilePromptCommand({
        db,
        commandId: row.id,
        lookupReceipt: (id) => transport.getCommandReceipt(id),
        now,
        logger: rowLogger,
      });

      if (
        evidence.disposition === "waiting" &&
        evidence.command.state !== "accepted" &&
        evidence.command.transportState !== "acknowledged" &&
        (evidence.receiptRead === "unavailable" ||
          (evidence.receiptRead === "missing" &&
            evidence.command.attempts >= evidence.command.maxAttempts))
      ) {
        await recordUnknownPromptAdmission(
          db,
          row.id,
          evidence.command.attempts,
          evidence.command.nextAttemptAt ?? new Date(at.getTime() + 5_000),
          evidence.command.attempts >= evidence.command.maxAttempts
            ? "reconciliation_required"
            : "unknown",
          { logger: rowLogger, now: at },
        );
        summary.skippedInFlight += 1;

        return;
      }

      // Only a reachable missing receipt permits replay, and only from the
      // exact immutable v2 request while its original assignment is current.
      const pending = evidence.command;

      if (host.kind === "outbound" && evidence.disposition === "waiting" &&
          evidence.receiptRead === "missing" && !wasProvenUnsent(pending)) {
        await holdOutboundCommandForReceipt(db, pending, at);
        summary.skippedInFlight += 1;
        return;
      }

      if (
        evidence.disposition === "waiting" &&
        evidence.receiptRead === "missing" &&
        pending.requestSchema === COMMAND_REQUEST_SCHEMA &&
        pending.transportState !== "reconciliation_required" &&
        pending.transportState !== "acknowledged" &&
        pending.attempts < pending.maxAttempts &&
        pending.state !== "accepted"
      ) {
        const [assignment] = await db
          .select({ id: executionAssignments.id })
          .from(executionAssignments)
          .innerJoin(
            runs,
            eq(runs.executionAssignmentId, executionAssignments.id),
          )
          .where(
            and(
              eq(executionAssignments.id, pending.executionAssignmentId),
              eq(executionAssignments.state, "active"),
              eq(executionAssignments.epoch, pending.assignmentEpoch),
              eq(runs.id, pending.runId),
            ),
          )
          .limit(1);

        if (assignment) {
          const envelope = promptEnvelopeFromCommand(pending, host.hostKey);
          const queued =
            pending.state === "delivering"
              ? await casTransition(
                  db,
                  pending.id,
                  ["delivering"],
                  pending.attempts,
                  { state: "queued", deliveringSince: null },
                  { logger: rowLogger, now: at },
                )
              : { changed: true, row: pending };

          if (queued.changed && queued.row) {
            await startAsyncPrompt({
              db,
              command: queued.row,
              envelope,
              start: (original) =>
                transport.startPrompt(
                  envelope.target!.hostSessionId,
                  original as typeof envelope,
                ),
              lookupReceipt: (id) => transport.getCommandReceipt(id),
              logger: rowLogger,
              now,
            });
            summary.redelivered += 1;

            return;
          }
        }
      }
      if (evidence.disposition === "settled") {
        const details = evidence.command.lastError?.details;

        if (
          details &&
          typeof details === "object" &&
          "reason" in details &&
          details.reason === "turn_lost"
        )
          summary.turnLost += 1;
        else summary.folded += 1;
      } else {
        summary.skippedInFlight += 1;
        if (lostStreamHosts.has(row.executionHostId)) {
          summary.impasse += 1;
          rowLogger.warn(
            {
              commandId: row.id,
              runId: row.runId,
              hostId: row.executionHostId,
              acceptedAt: row.acceptedAt,
              state: row.state,
            },
            "command-impasse-stream-lost",
          );
        }
      }

      return;
    }

    if (row.createIntent) {
      // Only the leased Flow driver may re-send the private create request.
      // Generic recovery may settle a receipt, never orphan a retained intent
      // or reconstruct its payload from the diagnostic projection.
      const receipt = await transport.getCommandReceipt(row.id);

      if (receipt?.evidenceV2?.isolationRetirement) {
        const result = await foldProtectedCreateReceipt(db, row, host, receipt, { now: at, logger: rowLogger });
        summary[result === "retired" ? "folded" : "skippedInFlight"] += 1;
        return;
      }
      if (receipt) assertCommandReceipt(row, host.hostKey, receipt);

      if (receipt)
        summary[await foldReceipt(db, row, receipt, at, rowLogger)] += 1;
      else summary.skippedInFlight += 1;

      return;
    }

    if (row.kind === "runtime_object.upload") {
      // The manager ledger does not carry the immutable bytes. Only the
      // original publisher can resume the upload; the sweep can fold a receipt.
      const receipt = await transport.getCommandReceipt(row.id);

      if (receipt) assertCommandReceipt(row, host.hostKey, receipt);
      if (receipt && receipt.phase !== "accepted") {
        if (row.state !== "queued") {
          summary[await foldReceipt(db, row, receipt, at, rowLogger)] += 1;
          return;
        }
        const claimed = await casTransition(
          db,
          row.id,
          ["queued"],
          row.attempts,
          {
            state: "delivering",
            deliveringSince: at,
            nextAttemptAt: null,
          },
          { logger: rowLogger, now: at },
        );
        if (claimed.changed && claimed.row)
          summary[await foldReceipt(db, claimed.row, receipt, at, rowLogger)] += 1;
        else summary.skippedInFlight += 1;
        return;
      }
      const retired = await settleRetiredUpload(db, row, receipt, at, rowLogger);
      if (retired) {
        summary[retired] += 1;
        return;
      }
      if (
        row.state === "delivering" &&
        !receipt?.inflight &&
        (!row.nextAttemptAt || row.nextAttemptAt <= at)
      ) {
        // ADR-245 Decision B: recheck verified progress timestamp (updated_at)
        // inside the recovery CAS so a racing verified window_ack cannot be
        // clobbered by a stale recovery sweep.
        const [requeued] = await db
          .update(executionCommands)
          .set({
            state: "queued",
            deliveringSince: null,
            nextAttemptAt: null,
            maxAttempts: Math.max(row.maxAttempts, row.attempts + 1),
            transportState: "reconciliation_required",
            updatedAt: at,
          })
          .where(observedUpload(row))
          .returning({ id: executionCommands.id });
        if (requeued) {
          rowLogger.info(
            { commandId: row.id, runId: row.runId, attempts: row.attempts },
            "runtime-object-upload-requeued-after-expiry",
          );
        }
      }
      summary.skippedInFlight += 1;
      return;
    }

    if (row.state === "queued" && !isAttemptedSteer(row) &&
        (host.kind !== "outbound" || wasProvenUnsent(row))) {
      await redeliver(row);

      return;
    }

    let open = row;

    if (row.state === "queued") {
      // Claimed back to `delivering` so the live deliverer cannot re-claim it
      // while its receipt is folded.
      const reclaimed = await casTransition(
        db,
        row.id,
        ["queued"],
        row.attempts,
        { state: "delivering", deliveringSince: at, nextAttemptAt: null },
        { logger: rowLogger, now: at },
      );

      if (!reclaimed.changed || !reclaimed.row) {
        summary.skippedInFlight += 1;

        return;
      }
      rowLogger.info(
        { commandId: row.id, runId: row.runId, attempts: row.attempts },
        "steer-attempted-reconciled-from-receipt",
      );
      open = reclaimed.row;
    }

    const receipt = await transport.getCommandReceipt(open.id);

    if (receipt) assertCommandReceipt(open, host.hostKey, receipt);

    if (!receipt) {
      if (host.kind === "outbound" && !wasProvenUnsent(open)) {
        await holdOutboundCommandForReceipt(db, open, at);
        summary.skippedInFlight += 1;
        return;
      }
      // W2 with no receipt: the host never saw it. A `delivering` row goes
      // back to `queued` first (the deliverer claims from `queued` only), then
      // follows W1; an `accepted` row without a receipt cannot be re-sent.
      if (open.state === "delivering") {
        const requeued = await requeueDelivering(db, open.id, {
          logger: rowLogger,
          now: at,
          transportState: "not_sent",
          // A delayed 404 cannot prove non-delivery for a newer dispatch.
          where: and(
            eq(executionCommands.attempts, open.attempts),
            eq(executionCommands.transportState, open.transportState),
          ),
        });

        if (requeued.changed && requeued.row) await redeliver(requeued.row);

        return;
      }
      await orphan(db, open, "receipt_missing", at, rowLogger);
      summary.orphaned += 1;

      return;
    }
    if (
      open.kind === "runtime_object.delete" &&
      open.state === "delivering" &&
      receipt.phase === "accepted" &&
      !receipt.inflight
    ) {
      // D5: the host re-runs an accepted delete against its durable object
      // row, so the exact same request is redelivered instead of losing the
      // turn and stranding the catalogue's delete intent.
      const requeued = await requeueDelivering(db, open.id, {
        logger: rowLogger,
        now: at,
        transportState: "acknowledged",
      });

      if (requeued.changed && requeued.row) await redeliver(requeued.row);

      return;
    }
    summary[await foldReceipt(db, open, receipt, at, rowLogger)] += 1;
  };

  const [sessionClaims, workspaceClaims] = await Promise.all([
    claimTerminalIsolationRetirements(db, now()),
    claimWorkspaceIsolationRetirements(db, now()),
  ]);
  const sharedClaims = await sharedRunIds([
    ...sessionClaims.receiptClaims,
    ...sessionClaims.unavailableClaims,
    ...workspaceClaims.receiptClaims,
    ...workspaceClaims.unavailableClaims,
  ].map(({ command }) => command.runId));

  const reportTerminalIsolationFailure = (
    command: ExecutionCommand,
    error: unknown,
    phase: "retirement_recovery" | "claim_release",
  ): string => {
    const reason =
      pgErrorOf(error)?.code === "55P03"
        ? "lock_timeout"
        : error instanceof MaisterError
          ? error.code
          : "unexpected_error";

    const commandId = sharedClaims.has(command.runId) ? command.id : "private";

    summary.errors.push(`session isolation retirement ${commandId}: ${reason}`);
    logger.warn(
      { commandId, phase, reason },
      "session-isolation-retirement-recovery-failed",
    );

    return reason;
  };

  const holdTerminalIsolation = async (
    { bindingId, claimToken, command }: TerminalIsolationClaim,
    holdReason: "receipt_unavailable" | "owner_conflict",
  ): Promise<void> => {
    try {
      await holdClaimedIsolationRetirement(db, {
        bindingId,
        claimToken,
        holdReason,
        now: now(),
      });
    } catch (error) {
      reportTerminalIsolationFailure(command, error, "claim_release");
    }
  };

  const recoverTerminalIsolation = async (
    claim: TerminalIsolationClaim,
  ): Promise<void> => {
    const { command, claimToken } = claim;
    let holdReason: "receipt_unavailable" | "owner_conflict" | null =
      "receipt_unavailable";

    try {
      const host = await getHostById(db, command.executionHostId);

      if (
        !host ||
        host.retiredAt ||
        host.readinessReason === EXECUTION_HOST_PERMANENTLY_LOST ||
        host.hostKey !== claim.hostKey ||
        (await readIsolationReceiptStore(db, host)) !== claim.hostStoreId
      )
        return;
      const receipt = await readTerminalIsolationReceipt(
        transportForExecutionHost(host, defaultHostTransport),
        command.id,
      );
      const result = await foldProtectedCreateReceipt(
        db,
        command,
        host,
        receipt,
        {
          now: now(),
          logger: sharedClaims.has(command.runId) ? logger : privateLogger,
          claimToken,
        },
      );

      holdReason =
        result === "retired" || result === "held" ? null : "owner_conflict";
      if (result === "retired") summary.folded += 1;
    } catch (error) {
      if (
        reportTerminalIsolationFailure(
          command,
          error,
          "retirement_recovery",
        ) === "lock_timeout"
      )
        holdReason = "owner_conflict";
    } finally {
      if (holdReason) await holdTerminalIsolation(claim, holdReason);
    }
  };

  const recoverWorkspaceIsolation = async (
    claim: TerminalIsolationClaim,
  ): Promise<void> => {
    const { command, claimToken } = claim;
    let holdReason: "receipt_unavailable" | "owner_conflict" | null =
      "receipt_unavailable";

    try {
      const host = await getHostById(db, command.executionHostId);

      if (
        !host ||
        host.retiredAt ||
        host.readinessReason === EXECUTION_HOST_PERMANENTLY_LOST ||
        host.hostKey !== claim.hostKey ||
        (await readIsolationReceiptStore(db, host)) !== claim.hostStoreId
      )
        return;
      const transport = transportForExecutionHost(host, defaultHostTransport);

      if (!transport.getWorkspaceCommandReceipt) return;
      const receipt = await transport.getWorkspaceCommandReceipt(command.id);
      const terminalReceipt =
        receipt &&
        receipt.operationId === "stageCRunWorkload" &&
        (receipt.phase === "completed" || receipt.phase === "rejected") &&
        (receipt.phase === "rejected" || receipt.result.quiescence === "proved") &&
        receipt.isolationRetirement
          ? receipt
          : null;

      if (terminalReceipt || receipt === null) {
        const result = await settleWorkspaceWorkloadReceipt(db, {
          command,
          host,
          receipt: terminalReceipt,
          now: now(),
          claimToken,
        });

        if (result === "retired") {
          holdReason = null;
          summary.folded += 1;

          return;
        }
        if (result === "superseded") {
          holdReason = null;

          return;
        }
      }

      const reason =
        receipt === null
          ? "receipt_unavailable"
          : receipt.operationId === "stageCRunWorkload" &&
              (receipt.phase === "completed" || receipt.phase === "rejected") &&
              receipt.isolationRetirement
            ? "proof_mismatch"
            : "scope_unverified";
      const held = await holdWorkspaceIsolationBinding(db, {
        commandId: command.id,
        holdReason: reason,
        now: now(),
        claimToken,
      });

      holdReason =
        held === "held" || held === "superseded" ? null : "owner_conflict";
    } catch (error) {
      if (
        reportTerminalIsolationFailure(
          command,
          error,
          "retirement_recovery",
        ) === "lock_timeout"
      )
        holdReason = "owner_conflict";
    } finally {
      if (holdReason) await holdTerminalIsolation(claim, holdReason);
    }
  };

  await Promise.all([
    settleTerminalIsolationClaims(
      sessionClaims.receiptClaims,
      recoverTerminalIsolation,
    ),
    settleTerminalIsolationClaims(sessionClaims.unavailableClaims, (claim) =>
      holdTerminalIsolation(claim, "receipt_unavailable"),
    ),
    settleTerminalIsolationClaims(
      workspaceClaims.receiptClaims,
      recoverWorkspaceIsolation,
    ),
    settleTerminalIsolationClaims(workspaceClaims.unavailableClaims, (claim) =>
      holdTerminalIsolation(claim, "receipt_unavailable"),
    ),
  ]);

  let cursor: OpenCommandsCursor | undefined;

  for (;;) {
    const page = await loadOpenCommands(db, {
      limit: OPEN_COMMANDS_PAGE_SIZE,
      after: cursor,
    });

    const sharedIds = await sharedRunIds(page.map(({ runId }) => runId));
    for (const row of page) {
      summary.scanned += 1;
      const shared = sharedIds.has(row.runId);
      const rowLogger = shared ? logger : privateLogger;

      try {
        await recoverRow(row, rowLogger);
      } catch (err) {
        const message = !shared
          ? err instanceof MaisterError ? err.code : "unexpected_error"
          : row.kind === "session.prompt"
            ? classifyPromptTransportFailure(err).causeCode
            : err instanceof Error
              ? err.message
              : String(err);

        summary.errors.push(`${row.kind} ${shared ? row.id : "private"}: ${message}`);
        rowLogger.error(
          { commandId: row.id, commandKind: row.kind, err: shared ? message : err },
          "command-recovery-failed",
        );
      }
    }

    if (page.length < OPEN_COMMANDS_PAGE_SIZE) break;
    const last = page[page.length - 1];

    cursor = { createdAt: last.createdAt, id: last.id };
  }

  logger.info(
    { ...summary, errorCount: summary.errors.length },
    "execution-command-recovery",
  );

  return summary;
}

// ADR-166 sweep backstop (V5): an `active` assignment whose run cannot have a
// driver waiting for it (parked, under review, terminal, crashed) was left
// behind by a crashed re-entry — release it so the next placement mints
// cleanly. Allow-listed by status: a queued `Pending` run keeps the assignment
// its claim minted for the driver that will pick it up.
export async function releaseStaleAssignments(
  opts: { db?: Db; now?: () => Date; graceMs?: number; logger?: Logger } = {},
): Promise<number> {
  const db = opts.db ?? getDb();
  const now = (opts.now ?? (() => new Date()))();
  const graceMs = opts.graceMs ?? DELIVERING_IN_FLIGHT_GRACE_MS;
  const staleRuns = db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        isNull(runs.agentConversationId),
        inArray(runs.status, [...STALE_ASSIGNMENT_RUN_STATUSES]),
      ),
    );
  const released = await db
    .update(executionAssignments)
    .set({
      state: "released",
      releasedReason: "sweep",
      endedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(executionAssignments.state, "active"),
        lt(executionAssignments.createdAt, new Date(now.getTime() - graceMs)),
        sql`(${executionAssignments.addressedStopRequestedAt} IS NULL OR EXISTS (
          SELECT 1 FROM runs terminal WHERE terminal.id = ${executionAssignments.runId}
            AND terminal.status IN ('Done', 'Failed', 'Abandoned')
        ))`,
        inArray(executionAssignments.runId, staleRuns),
        sql`NOT EXISTS (SELECT 1 FROM ${executionHosts} h
          WHERE h.id=${executionAssignments.executionHostId}
            AND h.readiness_reason=${EXECUTION_HOST_PERMANENTLY_LOST})`,
      ),
    )
    .returning({
      id: executionAssignments.id,
      runId: executionAssignments.runId,
      epoch: executionAssignments.epoch,
    });

  for (const row of released) {
    (opts.logger ?? defaultLog).warn(
      {
        runId: row.runId,
        assignmentId: row.id,
        assignmentEpoch: row.epoch,
        reason: "sweep",
      },
      "assignment-released",
    );
  }

  return released.length;
}

export type ExecutionHostSweepSummary = {
  commands: ExecutionCommandRecoverySummary;
  assignmentsReleased: number;
  commandRetirement: CommandRetirementSummary;
  unreconciledCommands: number;
  // D9: pre-ADR-166 runs still executing without a placement, reported on
  // every pass until they leave the live statuses.
  legacy: LegacyRunsSummary;
};

// Joins `runSystemSweep()` — no new scheduler job kind (D8).
export async function executionCommandReconcilePass(
  opts: RecoveryOptions = {},
): Promise<ExecutionHostSweepSummary> {
  const commands = await recoverExecutionCommands(opts);
  const logger = opts.logger ?? defaultLog;
  try {
    await recoverProjectOperations(opts.db ?? getDb());
  } catch (error) {
    logger.warn(
      {
        errorType: error instanceof Error ? error.name : "unknown",
        message: error instanceof Error ? error.message : String(error),
      },
      "recover-project-operations-failed",
    );
  }
  const legacy = await reportLegacyActiveRuns({
    db: opts.db,
    logger: opts.logger,
  });
  const assignmentsReleased = await releaseStaleAssignments({
    db: opts.db,
    now: opts.now,
    logger: opts.logger,
  });
  const commandRetirement = await retireEligibleCommands({
    ...(opts.db ? { db: opts.db } : {}),
    ...(opts.now ? { now: opts.now() } : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
  });
  const unreconciledCommands = await reportUnreconciledCommands({
    ...(opts.db ? { db: opts.db } : {}),
    ...(opts.now ? { now: opts.now() } : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
  });

  return {
    commands,
    assignmentsReleased,
    commandRetirement,
    unreconciledCommands,
    legacy,
  };
}
