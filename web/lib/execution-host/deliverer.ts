import type { Db } from "./db";
import type { SessionBindingDisposition } from "./session-binding";
import type { PromptOwnerRegistry } from "./prompt-owners";
import type { ExecutionCommand } from "@/lib/db/schema";
import type { PromptAccepted, PromptResult } from "@/lib/supervisor-client";
import type { CommandReceipt } from "./contracts";
import type { CommandEnvelope, CommandKind } from "./types";

import pino, { type Logger } from "pino";
import { and, eq } from "drizzle-orm";

import {
  admitsCommandEffect,
  readCommandAssignment,
  requiresOrdinaryReceipt,
} from "./command-authority";
import {
  claimDelivering,
  casTransition,
  recordUnknownPromptAdmission,
  failRetryable,
  getCommand,
  markAccepted,
  markFailed,
  markFenced,
  markSucceeded,
} from "./commands";
import { UNKNOWN_OUTCOME_DETAIL } from "./contracts";
import { SessionInventoryPending } from "./session-inventory";
import {
  holdOutboundCommandForReceipt,
  OUTBOUND_RECEIPT_UNPROVEN,
} from "./outbound-command-continuity";
import {
  COMMAND_REQUEST_SCHEMA,
  promptEnvelopeFromCommand,
} from "./command-request";
import {
  classifyPromptTransportFailure,
  isPromptProtocolConflict,
} from "./prompt-transport";
import { reconcilePromptCommand } from "./prompt-reconciliation";
import { commandSignals } from "./signals";
import { staleSessionBinding } from "./session-binding";
import { applyPromptOwner } from "./prompt-owner-application";
import {
  depositPromptReceipt,
  quarantinePromptProtocol,
  reconcileStoredPromptEvidence,
  promptEvidenceConflict,
} from "./prompt-evidence";
import { commandStreamLost } from "./events/stream-health";
import { isAbandonedScratchAttachment } from "./runtime-object-holds";
import {
  hostPressuredError,
  isHostPressureRefusal,
  recordHostPressureRefusal,
  refusalClosesAdmissionFence,
} from "./host-pressure";

import { isMaisterError, MaisterError } from "@/lib/errors";
import { executionAssignments, runs } from "@/lib/db/schema";
import { assertProductScratchSourceAccess } from "@/lib/product-workspace/scratch-source";

const defaultLog = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "deliverer" });

// ADR-166 D5: per-kind delivery policy — a data table, never a switch (OCP).
// Budgets bound UNKNOWN-outcome retries of the SAME command id; a definitive
// error never retries. Prompt: 3 attempts before acceptance, 0 after.
export type KindPolicy = {
  maxAttempts: number;
  backoffBaseMs: number;
  driverless: boolean;
  timeoutMs: number | null;
};

export const COMMAND_POLICY = {
  "workspace.prepare": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: false,
    timeoutMs: 10_000,
  },
  "workspace.materialize": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: false,
    timeoutMs: 10_000,
  },
  "workspace.run": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: false,
    timeoutMs: 10_000,
  },
  "workspace.cancel": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: false,
    timeoutMs: 10_000,
  },
  "workspace.checkpoint": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: false,
    timeoutMs: 10_000,
  },
  "workspace.restore": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: false,
    timeoutMs: 10_000,
  },
  "workspace.publish": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: true,
    timeoutMs: 10_000,
  },
  "workspace.sync": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: true,
    timeoutMs: 10_000,
  },
  "workspace.preserve": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: true,
    timeoutMs: 10_000,
  },
  "workspace.integrity.capture": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: true,
    timeoutMs: 30_000,
  },
  "workspace.integrity.advance": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: true,
    timeoutMs: 30_000,
  },
  "workspace.integrity.verify": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: true,
    timeoutMs: 30_000,
  },
  "mcp.prepare": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: false,
    timeoutMs: 60_000,
  },
  "workspace.adopt": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: false,
    timeoutMs: 10_000,
  },
  "workspace.release": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: true,
    timeoutMs: 10_000,
  },
  "workspace.observe_head": {
    maxAttempts: 2,
    backoffBaseMs: 250,
    driverless: false,
    timeoutMs: 5000,
  },
  "workspace.publication": {
    maxAttempts: 2,
    backoffBaseMs: 500,
    driverless: false,
    timeoutMs: 50_000,
  },
  "session.create": {
    maxAttempts: 3,
    backoffBaseMs: 1_000,
    driverless: false,
    timeoutMs: 60_000,
  },
  "session.prompt": {
    maxAttempts: 3,
    backoffBaseMs: 1_000,
    driverless: false,
    timeoutMs: null,
  },
  "session.input": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: false,
    timeoutMs: 10_000,
  },
  // ADR-182: longer than the host's own 30 s bound on a steer (waiting
  // included), so a live host answers first — `injected` or a definitive
  // refusal; anything else is an unknown outcome the receipt decides.
  "session.steer": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: false,
    timeoutMs: 45_000,
  },
  "session.cancel": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: false,
    timeoutMs: 10_000,
  },
  "session.checkpoint": {
    maxAttempts: 3,
    backoffBaseMs: 1_000,
    driverless: false,
    timeoutMs: 30_000,
  },
  "session.delete": {
    maxAttempts: 3,
    backoffBaseMs: 1_000,
    driverless: true,
    timeoutMs: 30_000,
  },
  "runtime_object.reserve": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: false,
    timeoutMs: 10_000,
  },
  "runtime_object.upload": {
    maxAttempts: 3,
    backoffBaseMs: 1_000,
    driverless: false,
    timeoutMs: 60_000,
  },
  "runtime_object.delete": {
    maxAttempts: 3,
    backoffBaseMs: 500,
    driverless: true,
    timeoutMs: 30_000,
  },
  "stand.dispatch": {
    maxAttempts: 1,
    backoffBaseMs: 500,
    driverless: false,
    timeoutMs: 55_000,
  },
} as const satisfies Readonly<Record<CommandKind, KindPolicy>>;

export function isUnknownOutcome(err: unknown): boolean {
  return (
    isMaisterError(err) && err.details?.transport === UNKNOWN_OUTCOME_DETAIL
  );
}

export function isFencedError(err: unknown): boolean {
  return (
    isMaisterError(err) &&
    err.code === "CONFLICT" &&
    err.details?.reason === "assignment_fenced"
  );
}

/** The house shape for reporting a failure: a bare `error.name` cannot be
 * investigated after the fact. */
export function errorRecord(err: unknown): Record<string, unknown> {
  if (isMaisterError(err)) {
    return {
      code: err.code,
      message: err.message,
      ...(err.details === undefined ? {} : { details: err.details }),
    };
  }

  return {
    code: "UNKNOWN",
    message: err instanceof Error ? err.message : String(err),
  };
}

function backoffMs(base: number, attempt: number): number {
  return base * 2 ** Math.max(0, attempt - 1);
}

// Bounded wait for a host that is restarting: 0.5 s · 2ⁿ over 5 attempts
// (≈ 15 s). `null` is the host's definitive 404; a throw is the transport.
export const RECEIPT_LOOKUP_ATTEMPTS = 5;
export const RECEIPT_LOOKUP_BACKOFF_MS = 500;

async function lookupReceiptUntilReachable(
  lookup: (commandId: string) => Promise<CommandReceipt | null>,
  commandId: string,
  sleep: (ms: number) => Promise<void>,
): Promise<CommandReceipt | null> {
  let last: unknown;

  for (let attempt = 1; attempt <= RECEIPT_LOOKUP_ATTEMPTS; attempt += 1) {
    try {
      return await lookup(commandId);
    } catch (err) {
      last = err;
      if (classifyPromptTransportFailure(err).disposition !== "retry")
        throw err;
      if (attempt < RECEIPT_LOOKUP_ATTEMPTS) {
        await sleep(backoffMs(RECEIPT_LOOKUP_BACKOFF_MS, attempt));
      }
    }
  }

  throw last;
}

export type DeliverOptions<TResult> = {
  db: Db;
  command: ExecutionCommand;
  envelope: CommandEnvelope<unknown>;
  send: (envelope: CommandEnvelope<unknown>) => Promise<TResult>;
  // Result-derived domain writes commit in the SAME tx as the ack (E-EH-07).
  onAck?: (
    tx: Db,
    result: TResult,
  ) => Promise<void | SessionBindingDisposition>;
  // ADR-182 C26: refusal-derived domain writes commit in the SAME tx as the
  // ledger's `failed` / `fenced` write, so no crash window separates them. A
  // kind that passes it also keeps an exhausted UNKNOWN outcome open for the
  // receipt fold instead of marking it failed — the effect may have happened.
  onReject?: (tx: Db, error: unknown) => Promise<void>;
  retainForReceipt?: boolean;
  // The caller owns a durable continuation that can re-deliver this command ID.
  deferBeforeSend?: (error: unknown) => boolean;
  resultSummary?: (result: TResult) => Record<string, unknown> | null;
  logger?: Logger;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
};

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const RUN_LOCKED_ACK_KINDS: ReadonlySet<CommandKind> = new Set([
  "session.input",
  "session.create",
  "session.steer",
]);

// The ledger's terminal refusal and, when the caller owns a domain outcome,
// its settlement in ONE transaction (run lock first, like the ack path). A
// throwing settlement rolls the ledger write back: the row stays open and the
// recovery fold re-runs both from the host receipt.
async function terminalWithRejection<TResult>(
  opts: DeliverOptions<TResult>,
  state: "failed" | "fenced",
  attempts: number,
  err: unknown,
  transition: { logger: Logger; now: Date },
): Promise<void> {
  const transportState =
    attempts === 1 &&
    isMaisterError(err) &&
    err.details?.transport === "not_sent"
      ? "not_sent"
      : "acknowledged";
  const write = (db: Db) =>
    (state === "fenced" ? markFenced : markFailed)(
      db,
      opts.command.id,
      attempts,
      errorRecord(err),
      { ...transition, transportState },
    );

  if (!opts.onReject) {
    await write(opts.db);

    return;
  }
  const onReject = opts.onReject;

  await opts.db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;

    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, opts.command.runId))
      .for("update");
    const written = await write(txDb);

    // Recovery terminalized the row first and settled its domain then.
    if (!written.changed) return;
    await onReject(txDb, err);
  });
}

function summarize<T>(
  result: T,
  summary?: (result: T) => Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (summary) return summary(result);
  if (result && typeof result === "object")
    return result as Record<string, unknown>;

  return null;
}

async function assertDeliveryAuthority(
  db: Db,
  command: ExecutionCommand,
  envelope: CommandEnvelope<unknown>,
): Promise<void> {
  if (
    command.id !== envelope.command.id ||
    command.kind !== envelope.command.kind ||
    command.executionAssignmentId !== envelope.fence.assignmentId ||
    command.runId !== envelope.fence.runId ||
    command.assignmentEpoch !== envelope.fence.assignmentEpoch ||
    !(await admitsCommandEffect(
      db,
      command,
      await readCommandAssignment(db, command),
      envelope.payload,
    ))
  )
    throw new MaisterError(
      "CONFLICT",
      "The delivery no longer has its assignment authority",
      {
        details: {
          reason: "assignment_fenced",
          commandId: command.id,
          transport: "not_sent",
        },
      },
    );
}

// Stop locks the assignment before its command rows. A retry must observe that
// fence too, even when its original publisher was already past admission.
async function claimUpload(
  db: Db,
  command: ExecutionCommand,
  attempts: number,
  options: { logger: Logger; now: Date },
) {
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ stop: executionAssignments.addressedStopRequestedAt })
      .from(executionAssignments)
      .where(
        and(
          eq(executionAssignments.id, command.executionAssignmentId),
          eq(executionAssignments.epoch, command.assignmentEpoch),
        ),
      )
      .for("share");

    if (
      !owner ||
      owner.stop ||
      (command.targetSessionId &&
        (await isAbandonedScratchAttachment(tx, command.targetSessionId)))
    )
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Upload blocked by assignment retirement",
        {
          details: { reason: "delivery_deferred", commandId: command.id },
        },
      );

    return claimDelivering(tx, command.id, attempts, options);
  });
}

// ADR-166 D4/D5 for IMMEDIATE kinds: claim → wire → ack. Unknown-outcome
// failures retry the same id up to the kind's budget with exponential
// backoff; FENCED is terminal (`fenced`); everything else is a definitive
// `failed`. The caller sees the transport's MaisterError unchanged.
export async function deliverCommand<TResult>(
  opts: DeliverOptions<TResult>,
): Promise<TResult> {
  const logger = opts.logger ?? defaultLog;
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? (() => new Date());
  const kind = opts.command.kind as CommandKind;
  const policy = COMMAND_POLICY[kind];
  let attempts = opts.command.attempts;

  for (;;) {
    const claimOptions = { logger, now: now() };
    const claimed =
      kind === "runtime_object.upload"
        ? await claimUpload(opts.db, opts.command, attempts, claimOptions)
        : await claimDelivering(
            opts.db,
            opts.command.id,
            attempts,
            claimOptions,
          );

    if (!claimed.changed) {
      throw new MaisterError(
        "CONFLICT",
        `command ${opts.command.id} is no longer claimable (state ${claimed.row?.state ?? "missing"})`,
        {
          details: {
            reason: "command_not_claimable",
            commandId: opts.command.id,
          },
        },
      );
    }

    attempts = claimed.row?.attempts ?? attempts + 1;
    const startedAt = Date.now();

    let result: TResult;

    try {
      await assertDeliveryAuthority(
        opts.db,
        claimed.row ?? opts.command,
        opts.envelope,
      );
      result = await opts.send(opts.envelope);
    } catch (err) {
      const latencyMs = Date.now() - startedAt;

      // Losing authority or hitting a pre-send/non-host refusal blocks a resend,
      // but cannot disprove earlier acceptance when an ordinary receipt is required.
      const isHostRefusal =
        isMaisterError(err) && typeof err.details?.httpStatus === "number";
      const isControlFlowDeferral =
        err instanceof SessionInventoryPending ||
        (kind === "session.steer" &&
          isMaisterError(err) &&
          err.details?.reason === "native_steer_reconciliation_required");
      const isUploadInterruption =
        kind === "runtime_object.upload" &&
        isMaisterError(err) &&
        (err.details?.reason === "runtime_object_upload_interrupted" ||
          err.details?.reason === "command_in_progress");

      if (
        claimed.row &&
        requiresOrdinaryReceipt(claimed.row) &&
        !isHostRefusal &&
        !isUnknownOutcome(err) &&
        !isUploadInterruption &&
        !isControlFlowDeferral
      ) {
        await holdOutboundCommandForReceipt(opts.db, claimed.row, now());
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "The previous command still needs its original receipt",
          {
            cause: err,
            details: {
              reason: "effect_unconfirmed",
              commandId: claimed.row.id,
              transport: UNKNOWN_OUTCOME_DETAIL,
            },
          },
        );
      }

      if (
        claimed.row &&
        isMaisterError(err) &&
        (err.details?.reason === OUTBOUND_RECEIPT_UNPROVEN ||
          err.details?.reason === "effect_unconfirmed")
      ) {
        await holdOutboundCommandForReceipt(opts.db, claimed.row, now());
        throw err;
      }

      if (claimed.row && opts.deferBeforeSend?.(err)) {
        const deferredAt = now();

        await casTransition(
          opts.db,
          opts.command.id,
          ["delivering"],
          attempts,
          {
            state: "queued",
            deliveringSince: null,
            maxAttempts: claimed.row.maxAttempts + 1,
            lastError: errorRecord(err),
          },
          { logger, now: deferredAt },
        );
        logger.info(
          {
            commandId: opts.command.id,
            hostId: opts.command.executionHostId,
            kind,
          },
          "command-waiting-for-transport-capability",
        );
        throw err;
      }

      if (err instanceof SessionInventoryPending) {
        if (
          kind !== "session.create" ||
          err.runId !== opts.command.runId ||
          !claimed.row
        )
          throw new MaisterError(
            "CONFLICT",
            "Session inventory deferral does not match its command",
            {
              cause: err,
              details: {
                reason: "command_invariant_conflict",
                commandId: opts.command.id,
              },
            },
          );
        const primary = claimed.row.lastError ?? errorRecord(err);
        const previousDetails = primary.details;
        const source = isMaisterError(err.cause) ? err.cause : null;
        const readiness = {
          version: 1,
          reason: "session_inventory_pending",
          sourceCode: source?.code ?? null,
          sourceReason:
            typeof source?.details?.reason === "string"
              ? source.details.reason
              : null,
          observedAt: now().toISOString(),
          createPostSent: false,
        };
        const deferred = await casTransition(
          opts.db,
          opts.command.id,
          ["delivering"],
          attempts,
          {
            state: "queued",
            deliveringSince: null,
            maxAttempts: claimed.row.maxAttempts + 1,
            lastError: {
              ...primary,
              details: {
                ...(previousDetails &&
                typeof previousDetails === "object" &&
                !Array.isArray(previousDetails)
                  ? (previousDetails as Record<string, unknown>)
                  : {}),
                managerReadiness: readiness,
              },
            },
            nextAttemptAt: new Date(
              now().getTime() +
                Math.min(
                  30_000,
                  backoffMs(policy.backoffBaseMs, Math.min(attempts, 6)),
                ),
            ),
          },
          { logger, now: now() },
        );

        logger.warn(
          {
            commandId: opts.command.id,
            runId: opts.command.runId,
            attempt: attempts,
            deferred: deferred.changed,
            readiness,
          },
          "session-create-readiness-deferred-before-post",
        );
        throw err;
      }

      if (
        kind === "session.steer" &&
        isMaisterError(err) &&
        err.details?.reason === "native_steer_reconciliation_required"
      ) {
        logger.warn(
          {
            commandId: opts.command.id,
            runId: opts.command.runId,
            attempt: attempts,
            outcome: "left_for_recovery",
          },
          "steer-source-withheld-pending-reconciliation",
        );
        throw err;
      }

      if (isFencedError(err)) {
        await terminalWithRejection(opts, "fenced", attempts, err, {
          logger,
          now: now(),
        });
        logger.error(
          {
            commandId: opts.command.id,
            commandKind: kind,
            runId: opts.command.runId,
            assignmentEpoch: opts.command.assignmentEpoch,
            attempt: attempts,
            latencyMs,
            outcome: "fenced",
          },
          "command-fenced",
        );
        throw err;
      }

      // ADR-183 D-M0: the row keeps the host's verbatim refusal; the caller
      // gets the manager's non-terminal state token. Only a host-wide limit
      // closes the fence (amendment 2026-09-28).
      if (isHostPressureRefusal(err)) {
        try {
          if (refusalClosesAdmissionFence(err))
            await recordHostPressureRefusal(
              opts.db,
              opts.command.executionHostId,
              logger,
            );
        } catch (recordErr) {
          logger.warn(
            {
              commandId: opts.command.id,
              hostId: opts.command.executionHostId,
              err:
                recordErr instanceof Error
                  ? recordErr.message
                  : String(recordErr),
            },
            "execution-host-pressure-record-failed",
          );
        }
        await terminalWithRejection(opts, "failed", attempts, err, {
          logger,
          now: now(),
        });
        logger.warn(
          {
            commandId: opts.command.id,
            commandKind: kind,
            runId: opts.command.runId,
            hostId: opts.command.executionHostId,
            attempt: attempts,
            latencyMs,
            outcome: "host_pressured",
            outboxLimit: (err as MaisterError).details?.outboxLimit ?? null,
          },
          "command-refused-host-pressure",
        );
        throw hostPressuredError(err as MaisterError, opts.command.id);
      }

      const interruptedUpload =
        kind === "runtime_object.upload" &&
        isMaisterError(err) &&
        (err.details?.reason === "runtime_object_upload_interrupted" ||
          err.details?.reason === "command_in_progress");

      if (isUnknownOutcome(err) || interruptedUpload) {
        if (
          kind === "runtime_object.upload" &&
          (attempts >= opts.command.maxAttempts ||
            (isMaisterError(err) && err.details?.sourceRevoked === true))
        ) {
          const at = now();

          await casTransition(
            opts.db,
            opts.command.id,
            ["delivering"],
            attempts,
            {
              state: "queued",
              deliveringSince: null,
              transportState: "reconciliation_required",
              maxAttempts: Math.max(opts.command.maxAttempts, attempts + 1),
              nextAttemptAt: new Date(at.getTime() + 30_000),
              lastError: errorRecord(err),
            },
            { logger, now: at },
          );
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "The immutable upload awaits its original receipt or bytes",
            {
              cause: err,
              details: {
                reason: "delivery_deferred",
                commandId: opts.command.id,
              },
            },
          );
        }
        if (
          (opts.onReject || opts.retainForReceipt) &&
          attempts >= opts.command.maxAttempts
        ) {
          logger.warn(
            {
              commandId: opts.command.id,
              commandKind: kind,
              attempt: attempts,
              latencyMs,
              outcome: "left_for_recovery",
            },
            "command-unknown-outcome-left-for-recovery",
          );
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            `command ${kind} ${opts.command.id} exhausted its delivery budget with an unknown outcome: ${
              err instanceof Error ? err.message : String(err)
            }`,
            { cause: err, details: { reason: "delivery_budget_exhausted" } },
          );
        }
        if (opts.command.createIntent) {
          await casTransition(
            opts.db,
            opts.command.id,
            ["delivering"],
            attempts,
            {
              state: "queued",
              deliveringSince: null,
              lastError: errorRecord(err),
              transportState:
                claimed.row?.transportState === "reconciliation_required" ||
                attempts >= opts.command.maxAttempts
                  ? "reconciliation_required"
                  : "unknown",
              nextAttemptAt: new Date(
                now().getTime() +
                  Math.min(
                    30_000,
                    backoffMs(policy.backoffBaseMs, Math.min(attempts, 6)),
                  ),
              ),
            },
            { logger, now: now() },
          );
          logger.warn(
            { commandId: opts.command.id, attempt: attempts, latencyMs },
            "session-create-unknown-recoverable",
          );
          throw err;
        }
        const failed = await failRetryable(
          opts.db,
          opts.command.id,
          attempts,
          errorRecord(err),
          {
            nextAttemptAt: new Date(
              now().getTime() + backoffMs(policy.backoffBaseMs, attempts),
            ),
          },
          { logger, now: now() },
        );

        if (!failed.exhausted && policy.driverless) {
          // A driverless kind (`session.delete`, `workspace.release`) needs no
          // waiting driver: after one unknown outcome the row stays `queued`
          // for the recovery pass to re-deliver (ADR-166 D5 W1) instead of
          // holding the caller through the retry budget.
          logger.warn(
            {
              commandId: opts.command.id,
              commandKind: kind,
              attempt: attempts,
              latencyMs,
              outcome: "deferred",
            },
            "command-deferred-to-recovery",
          );
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            `command ${kind} ${opts.command.id} deferred to recovery: ${
              err instanceof Error ? err.message : String(err)
            }`,
            { cause: err, details: { reason: "delivery_deferred" } },
          );
        }

        if (!failed.exhausted) {
          logger.warn(
            {
              commandId: opts.command.id,
              commandKind: kind,
              attempt: attempts,
              maxAttempts: opts.command.maxAttempts,
              latencyMs,
              outcome: "retry",
            },
            "command-retry",
          );
          await sleep(backoffMs(policy.backoffBaseMs, attempts));
          continue;
        }

        logger.error(
          {
            commandId: opts.command.id,
            commandKind: kind,
            attempt: attempts,
            latencyMs,
            outcome: "failed",
          },
          "command-failed-budget-exhausted",
        );
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          `command ${kind} ${opts.command.id} exhausted its delivery budget: ${
            err instanceof Error ? err.message : String(err)
          }`,
          { cause: err, details: { reason: "delivery_budget_exhausted" } },
        );
      }

      await terminalWithRejection(opts, "failed", attempts, err, {
        logger,
        now: now(),
      });
      logger.warn(
        {
          commandId: opts.command.id,
          commandKind: kind,
          attempt: attempts,
          latencyMs,
          outcome: "failed",
          code: isMaisterError(err) ? err.code : "UNKNOWN",
        },
        "command-failed",
      );
      throw err;
    }

    const latencyMs = Date.now() - startedAt;

    const bindingDisposition = await opts.db.transaction(async (tx) => {
      // Permission intent/replay takes the run lock before its input row.
      // ACK application must use the same order when callers race a retry.
      // ADR-182: a steer's settlement locks the run before its domain row too.
      if (RUN_LOCKED_ACK_KINDS.has(kind))
        await tx
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.id, opts.command.runId))
          .for("update");
      const acknowledged = await markSucceeded(
        tx as unknown as Db,
        opts.command.id,
        attempts,
        summarize(result, opts.resultSummary),
        { logger, now: now() },
      );

      if (
        kind === "session.input" &&
        !acknowledged.changed &&
        acknowledged.row?.state !== "succeeded"
      )
        throw new MaisterError(
          "CONFLICT",
          "permission ACK no longer owns its delivery attempt",
          {
            details: {
              reason: "permission_ack_superseded",
              commandId: opts.command.id,
            },
          },
        );
      // ADR-182: a steer's domain outcome is settled only by the path whose
      // ledger write landed; recovery already settled a row it terminalized.
      if (kind === "session.steer" && !acknowledged.changed) {
        logger.warn(
          {
            commandId: opts.command.id,
            runId: opts.command.runId,
            state: acknowledged.row?.state ?? null,
          },
          "steer-ack-after-recovery-settled",
        );

        return undefined;
      }

      return opts.onAck?.(tx as unknown as Db, result);
    });

    if (bindingDisposition === "stale") {
      logger.info(
        {
          commandId: opts.command.id,
          runId: opts.command.runId,
          assignmentId: opts.command.executionAssignmentId,
          outcome: "historical",
        },
        "command-ack-binding-stale",
      );
      throw staleSessionBinding(
        opts.command.runId,
        opts.command.executionAssignmentId,
      );
    }

    logger.info(
      {
        commandId: opts.command.id,
        commandKind: kind,
        runId: opts.command.runId,
        assignmentEpoch: opts.command.assignmentEpoch,
        attempt: attempts,
        latencyMs,
        outcome: "succeeded",
      },
      "command-succeeded",
    );

    return result;
  }
}

export type PromptHandle = {
  commandId: string;
};

export type StartAsyncPromptOptions = {
  db: Db;
  command: ExecutionCommand;
  envelope: CommandEnvelope<unknown>;
  start: (envelope: CommandEnvelope<unknown>) => Promise<PromptAccepted>;
  lookupReceipt: (commandId: string) => Promise<CommandReceipt | null>;
  logger?: Logger;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
};

// Canonical mode never waits for an ACP response. The accepted command/receipt
// is the admission result; terminal state arrives through a committed canonical
// event and is reconciled against the same host receipt after acknowledgement
// loss. The command id remains unchanged across every retry.
export async function startAsyncPrompt(
  opts: StartAsyncPromptOptions,
): Promise<PromptHandle> {
  const logger = opts.logger ?? defaultLog;
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? (() => new Date());
  const commandId = opts.command.id;
  const policy = COMMAND_POLICY["session.prompt"];
  let current = await getCommand(opts.db, commandId);

  for (;;) {
    if (!current || current.kind !== "session.prompt")
      throw new MaisterError(
        "PRECONDITION",
        "prompt command is not available",
        {
          details: { reason: "prompt_command_missing", commandId },
        },
      );
    if (current.applicationError?.reason === "prompt_terminal_conflict")
      throw promptEvidenceConflict(commandId, current);
    if (
      current.state !== "queued" ||
      current.transportState === "acknowledged" ||
      current.transportState === "reconciliation_required" ||
      current.attempts >= current.maxAttempts
    )
      return { commandId };
    // Reparse the frozen request on every dispatch; caller payload is never a
    // replay source for v2 commands, including a retry after process restart.
    const envelope =
      current.requestSchema === COMMAND_REQUEST_SCHEMA
        ? promptEnvelopeFromCommand(current, opts.envelope.fence.hostKey)
        : opts.envelope;
    const claimed = await casTransition(
      opts.db,
      commandId,
      ["queued"],
      current.attempts,
      {
        state: "delivering",
        attempts: current.attempts + 1,
        deliveringSince: now(),
        nextAttemptAt: null,
        transportState: "dispatching",
      },
      { logger, now: now() },
    );

    if (!claimed.changed || !claimed.row) return { commandId };
    const attempts = claimed.row.attempts;
    let failure: ReturnType<typeof classifyPromptTransportFailure>;

    try {
      await assertDeliveryAuthority(opts.db, claimed.row, envelope);
      if (claimed.row.ownerKind === "scratch_message") {
        try {
          await assertProductScratchSourceAccess(opts.db, claimed.row.runId);
        } catch (error) {
          if (
            !isMaisterError(error) ||
            !["UNAUTHORIZED", "PRECONDITION"].includes(error.code)
          )
            throw error;
          throw new MaisterError(error.code, error.message, {
            cause: error,
            details: { ...error.details, transport: "not_sent" },
          });
        }
      }
      const accepted = await opts.start(envelope);

      if (accepted.commandId !== commandId || accepted.state !== "accepted")
        throw new MaisterError(
          "ACP_PROTOCOL",
          "execution host returned a mismatched prompt admission",
          {
            details: { reason: "prompt_admission_mismatch", commandId },
          },
        );
    } catch (error) {
      failure = classifyPromptTransportFailure(error);
      // A later preflight refusal says nothing about an earlier unknown send.
      if (
        failure.disposition === "not_sent" &&
        current.attempts === 0 &&
        current.transportState === "not_sent"
      ) {
        const record = errorRecord(error);
        const existingDetails =
          record.details &&
          typeof record.details === "object" &&
          !Array.isArray(record.details)
            ? (record.details as Record<string, unknown>)
            : {};

        await markFailed(
          opts.db,
          commandId,
          attempts,
          {
            ...record,
            details: {
              ...existingDetails,
              transport: "not_sent",
            },
          },
          { logger, now: now(), transportState: "not_sent" },
        );
        commandSignals.wake(commandId);
        throw error;
      }
      let receipt: CommandReceipt | null = null;
      let receiptAbsent = false;

      try {
        receipt = await lookupReceiptUntilReachable(
          opts.lookupReceipt,
          commandId,
          sleep,
        );
        receiptAbsent = receipt === null;
      } catch (lookupError) {
        const cause = classifyPromptTransportFailure(lookupError);

        if (isPromptProtocolConflict(lookupError)) {
          await quarantinePromptProtocol(opts.db, commandId, "receipt");
          throw promptEvidenceConflict(commandId);
        }
        if (cause.disposition !== "retry") failure = cause;
        logger.warn(
          { commandId, attempt: attempts, ...cause },
          "prompt-admission-receipt-unavailable",
        );
      }
      if (receipt) {
        const evidence = await depositPromptReceipt(
          opts.db,
          commandId,
          receipt,
        );

        if (evidence.disposition === "quarantined")
          throw promptEvidenceConflict(commandId, evidence.command);
        await markAccepted(opts.db, commandId, attempts, {
          logger,
          now: now(),
        });
        await reconcileStoredPromptEvidence(
          opts.db,
          commandId,
          AbortSignal.timeout(30_000),
        );

        return { commandId };
      }
      if (isPromptProtocolConflict(error)) {
        await quarantinePromptProtocol(opts.db, commandId, "admission");
        throw promptEvidenceConflict(commandId);
      }
      // ADR-183 D-M0: the host keeps no receipt for a refused admission, so a
      // refusal with no receipt under this id proves no attempt was admitted.
      if (receiptAbsent && isHostPressureRefusal(error)) {
        try {
          if (refusalClosesAdmissionFence(error))
            await recordHostPressureRefusal(
              opts.db,
              current.executionHostId,
              logger,
            );
        } catch (recordErr) {
          logger.warn(
            {
              commandId,
              hostId: current.executionHostId,
              err:
                recordErr instanceof Error
                  ? recordErr.message
                  : String(recordErr),
            },
            "execution-host-pressure-record-failed",
          );
        }
        await markFailed(opts.db, commandId, attempts, errorRecord(error), {
          logger,
          now: now(),
          transportState:
            attempts === 1 && current.transportState === "not_sent"
              ? "not_sent"
              : "acknowledged",
        });
        commandSignals.wake(commandId);
        logger.warn(
          {
            commandId,
            commandKind: "session.prompt",
            runId: current.runId,
            hostId: current.executionHostId,
            attempt: attempts,
            outcome: "host_pressured",
            outboxLimit: (error as MaisterError).details?.outboxLimit ?? null,
          },
          "command-refused-host-pressure",
        );
        throw hostPressuredError(error as MaisterError, commandId);
      }
      if (
        receiptAbsent &&
        attempts === 1 &&
        current.ownerKind === "flow_node_attempt" &&
        failure.disposition === "reconcile" &&
        isMaisterError(error) &&
        error.details?.transport !== "unknown" &&
        error.details?.transport !== "unknown_outcome" &&
        (error.details?.httpStatus === 404 ||
          error.details?.status === 404 ||
          /session_not_found|session_exited/i.test(
            `${String(error.details?.reason ?? "")} ${error.message}`,
          ))
      ) {
        await markFailed(opts.db, commandId, attempts, errorRecord(error), {
          logger,
          now: now(),
          transportState: "acknowledged",
        });
        commandSignals.wake(commandId);
        logger.warn(
          {
            commandId,
            commandKind: "session.prompt",
            runId: current.runId,
            hostId: current.executionHostId,
            outcome: "session_absent_pre_accept",
          },
          "command-refused-session-absent",
        );
        throw error;
      }
      const exhausted =
        attempts >= current.maxAttempts ||
        failure.disposition !== "retry" ||
        (isMaisterError(error) &&
          (error.details?.reason === OUTBOUND_RECEIPT_UNPROVEN ||
            error.details?.reason === "effect_unconfirmed"));
      const delayMs = exhausted
        ? 5_000
        : backoffMs(policy.backoffBaseMs, attempts);
      const transition = await recordUnknownPromptAdmission(
        opts.db,
        commandId,
        attempts,
        new Date(now().getTime() + delayMs),
        exhausted ? "reconciliation_required" : "unknown",
        { logger, now: now() },
      );

      commandSignals.wake(commandId);
      logger.warn(
        {
          commandId,
          attempt: attempts,
          ...failure,
          exhausted,
          nextAttemptAt: transition.row?.nextAttemptAt,
          transportState: transition.row?.transportState,
        },
        "prompt-admission-unknown",
      );
      if (
        exhausted ||
        !transition.changed ||
        transition.row?.state !== "queued"
      )
        return { commandId };
      await sleep(delayMs);
      current = await getCommand(opts.db, commandId);
      continue;
    }
    // DB failure after a valid ACK must escape as storage failure, never be
    // classified as a remote refusal or overwrite an already accepted command.
    await markAccepted(opts.db, commandId, attempts, { logger, now: now() });
    commandSignals.wake(commandId);
    logger.info(
      { commandId, commandKind: "session.prompt", attempt: attempts },
      "prompt-command-accepted",
    );

    return { commandId };
  }
}

function promptResultFromCommand(row: ExecutionCommand): PromptResult {
  const result = row.result;

  if (!result || typeof result.stopReason !== "string") {
    throw new MaisterError(
      "ACP_PROTOCOL",
      `prompt ${row.id} succeeded without a valid terminal result`,
      { details: { reason: "prompt_result_invalid", commandId: row.id } },
    );
  }

  return result as PromptResult;
}

function promptFailureFromCommand(row: ExecutionCommand): MaisterError {
  const error = row.lastError ?? {};
  const nestedDetails =
    error.details &&
    typeof error.details === "object" &&
    !Array.isArray(error.details)
      ? (error.details as Record<string, unknown>)
      : null;
  const reason =
    typeof error.reason === "string"
      ? error.reason
      : typeof nestedDetails?.reason === "string"
        ? nestedDetails.reason
        : undefined;
  const fenced =
    error.code === "FENCED" ||
    (error.code === "CONFLICT" && reason === "assignment_fenced");
  const code = fenced ? "CONFLICT" : "ACP_PROTOCOL";
  const message =
    typeof error.message === "string"
      ? error.message
      : `prompt ${row.id} ${row.state}`;

  return new MaisterError(code, message, {
    details: {
      ...nestedDetails,
      ...(reason ? { reason } : {}),
      commandId: row.id,
    },
  });
}

async function waitForCommandWake(
  commandId: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted) {
    throw new MaisterError("PRECONDITION", "prompt completion wait aborted", {
      details: { reason: "prompt_wait_aborted", commandId },
    });
  }

  await new Promise<void>((resolve, reject) => {
    const finish = (): void => {
      clearTimeout(timeout);
      unsubscribe();
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const abort = (): void => {
      clearTimeout(timeout);
      unsubscribe();
      signal?.removeEventListener("abort", abort);
      reject(
        new MaisterError("PRECONDITION", "prompt completion wait aborted", {
          details: { reason: "prompt_wait_aborted", commandId },
        }),
      );
    };
    const unsubscribe = commandSignals.subscribe(commandId, finish);
    const timeout = setTimeout(finish, 250);

    signal?.addEventListener("abort", abort, { once: true });
  });
}

export type PromptQueryOptions = {
  db: Db;
  handle: PromptHandle;
  owners?: PromptOwnerRegistry;
  signal?: AbortSignal;
  lookupReceipt?: (commandId: string) => Promise<CommandReceipt | null>;
  now?: () => Date;
  logger?: Logger;
};

export type PromptQueryResult =
  | { commandId: string; state: "succeeded"; result: PromptResult }
  | {
      commandId: string;
      state: "pending";
      transportState: ExecutionCommand["transportState"];
      nextReconcileAt: string | null;
      ownerApplicationPending?: true;
    };

/** Bounded query over the same evidence path as waits and startup recovery.
 * Private request/owner fields never leave this query result.
 */
export async function queryPrompt(
  input: PromptQueryOptions,
): Promise<PromptQueryResult> {
  const evidence = await reconcilePromptCommand({
    db: input.db,
    commandId: input.handle.commandId,
    signal: input.signal,
    lookupReceipt: input.lookupReceipt,
    logger: input.logger,
    now: input.now,
  });

  if (evidence.disposition === "quarantined")
    throw promptEvidenceConflict(input.handle.commandId, evidence.command);
  if (evidence.disposition === "settled") {
    if (
      input.owners &&
      evidence.command.ownerKind &&
      input.owners.has(evidence.command.ownerKind)
    ) {
      await applyPromptOwner({
        db: input.db,
        owners: input.owners,
        commandId: input.handle.commandId,
        signal: input.signal ?? new AbortController().signal,
      });
      const application = await getCommand(input.db, input.handle.commandId);

      if (!application)
        throw new MaisterError(
          "PRECONDITION",
          "prompt command disappeared during owner application",
        );
      if (
        application.applicationState === "poisoned" ||
        application.applicationState === "superseded"
      )
        throw new MaisterError(
          "CONFLICT",
          "prompt owner cannot apply this command",
          {
            details: {
              reason:
                application.applicationState === "poisoned"
                  ? "prompt_owner_poisoned"
                  : "prompt_owner_superseded",
              commandId: application.id,
            },
          },
        );
      if (application.applicationState !== "applied")
        return {
          commandId: application.id,
          state: "pending",
          transportState: application.transportState,
          nextReconcileAt:
            application.applicationNextRetryAt?.toISOString() ?? null,
          ownerApplicationPending: true,
        };
    }
    if (evidence.command.state === "succeeded")
      return {
        commandId: input.handle.commandId,
        state: "succeeded",
        result: promptResultFromCommand(evidence.command),
      };
    throw promptFailureFromCommand(evidence.command);
  }

  return {
    commandId: input.handle.commandId,
    state: "pending",
    transportState: evidence.command.transportState,
    nextReconcileAt: evidence.command.nextAttemptAt?.toISOString() ?? null,
  };
}

/** How often the unbounded wait below re-checks that the evidence it is waiting
 * for can still arrive. The wake loop itself spins at 4 Hz; this is a DB read. */
const STREAM_HEALTH_CHECK_MS = 30_000;

export async function waitForPromptCompletion(
  input: PromptQueryOptions & {
    assignmentIsCurrent?: () => Promise<boolean>;
  },
): Promise<PromptResult> {
  let nextHealthCheck = Date.now() + STREAM_HEALTH_CHECK_MS;

  for (;;) {
    const result = await queryPrompt(input);

    if (result.state === "succeeded") return result.result;
    if (Date.now() >= nextHealthCheck) {
      nextHealthCheck = Date.now() + STREAM_HEALTH_CHECK_MS;
      // This wait used to be unbounded with no exit but an abort. A prompt can
      // only terminalize from an ingested terminal event, so once the manager
      // has given up on the stream the wait can never end — yield instead of
      // spinning forever. The caller turns this into a continuation-pending
      // yield: no run state is written and a later driver can resume.
      if (
        await commandStreamLost({
          db: input.db,
          commandId: input.handle.commandId,
        })
      )
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "execution host event stream is lost; prompt evidence cannot arrive",
          { details: { reason: "event_stream_lost" } },
        );
    }
    await waitForCommandWake(input.handle.commandId, input.signal);
  }
}

/** A Flow owner can release its graph claim while a settled prompt's durable
 * application retries. Host output still waits through the normal event path.
 */
export async function waitForPromptOwnerApplication(
  input: PromptQueryOptions & {
    assignmentIsCurrent?: () => Promise<boolean>;
  },
): Promise<PromptResult | null> {
  let nextHealthCheck = Date.now() + STREAM_HEALTH_CHECK_MS;

  for (;;) {
    const result = await queryPrompt(input);

    if (result.state === "succeeded") return result.result;
    if (result.ownerApplicationPending) return null;
    if (Date.now() >= nextHealthCheck) {
      nextHealthCheck = Date.now() + STREAM_HEALTH_CHECK_MS;
      if (
        await commandStreamLost({
          db: input.db,
          commandId: input.handle.commandId,
        })
      )
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "execution host event stream is lost; prompt evidence cannot arrive",
          { details: { reason: "event_stream_lost" } },
        );
    }
    await waitForCommandWake(input.handle.commandId, input.signal);
  }
}
