import type { Logger } from "pino";
import type { IsolationRetirement } from "../../runtime/execution-isolation";
import type { ReceiptAdmission } from "./outbox-budget";
import type {
  CommandReceiptRow,
  CommandRetirementProof,
  HostState,
  ReceiptPhase,
  ReceiptRetirementOutcome,
} from "./host-state";
import type { CommandEnvelope, SupervisorErrorBody } from "./types";

import { createHash } from "node:crypto";

import {
  parseCommandReceiptV2,
  type CommandReceiptV2,
  type ImmutableObjectReference,
} from "../../runtime/command-evidence";
import {
  canonicalCommandJson,
  CommandJsonError,
} from "../../runtime/command-json";

import { WORKSPACE_COMMAND_SCHEMA } from "../../runtime/workspace-prepare";
import { redactEvidenceText } from "../../runtime/evidence-redaction";

import { HostRuntimeEventError } from "./host-runtime-errors";
import { redactRuntimeEventPayload } from "./runtime-events";
import {
  isUnsettledSessionCreateReceipt,
  observeUnsettledSessionCreate,
  UnsettledSessionCreateError,
  UnstartedSessionProcessError,
} from "./session-create-outcome";
import {
  errorBody,
  httpStatusForCode,
  isSupervisorError,
  SupervisorError,
} from "./types";
import { classifyUploadFailure } from "./upload-failure-classification";

// ADR-166 D6: a command id executes at most once per host. A duplicate with a
// completed/rejected receipt is replayed verbatim; a duplicate while the
// original is in flight joins it (any kind); an `accepted` receipt with no
// in-flight promise means the host restarted mid-turn (`turn_lost`).

export type CommandOutcome = {
  status: number;
  body: unknown;
  responseReference?: ImmutableObjectReference;
};

export type ExecutedCommand = CommandOutcome & { replayed: boolean };

export type ReceiptTransition = {
  admission: ReceiptAdmission;
  row: CommandReceiptRow;
  phase: ReceiptPhase;
  outcome: CommandOutcome;
};

type ExecuteCommandArgs = {
  envelope: CommandEnvelope;
  receiptVersion?: 2;
  hostSessionId?: string;
  beforeAdmission?: () => void;
  onAccepted?: () => void;
  onCompletionFailure?: (cause: unknown) => Promise<never>;
  persistReceipt?: (transition: ReceiptTransition) => void;
  afterReceipt?: (transition: ReceiptTransition) => void;
  admission: ReceiptAdmission;
  run: () => Promise<CommandOutcome>;
};

export const REPLAYED_HEADER = "x-maister-command-replayed";

// D5: reserve and delete are idempotent over the durable object row, so an
// accepted receipt with no live request is an interrupted effect to re-run
// against that row, never a lost ACP turn.
const RESTARTABLE_OBJECT_KINDS = new Set<string>([
  "runtime_object.reserve",
  "runtime_object.delete",
]);

export class CommandReceipts {
  private readonly inflight = new Map<string, Promise<CommandOutcome>>();
  private readonly logger: Logger;

  constructor(
    private readonly state: HostState,
    logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.logger = logger.child({ component: "command-receipts" });
  }

  lookup(commandId: string): CommandReceiptRow | null {
    const row = this.state.getReceipt(commandId);

    return row?.requestSchema === WORKSPACE_COMMAND_SCHEMA ? null : row;
  }

  hasInflight(commandId: string): boolean {
    return this.inflight.has(commandId);
  }

  /**
   * Prevalidates any existing receipt (both accepted and terminal) before
   * advancing run fences or evicting prior-epoch sessions, and reports whether
   * a terminal reply can be replayed without re-entering admission.
   */
  isTerminalReplay(
    envelope: CommandEnvelope,
    hostSessionId?: string,
    receiptVersion?: 1 | 2,
  ): boolean {
    const existing = this.state.getReceipt(envelope.command.id);

    if (!existing) return false;
    assertRequestTarget(envelope, hostSessionId);
    const scopedLegacyCreate =
      receiptVersion === 2 &&
      existing.requestVersion !== 2 &&
      this.state.isolation.getCommand(envelope.command.id)?.owner_kind ===
        "acp_session";

    assertReceiptInvariant(
      existing,
      envelope,
      hostSessionId,
      scopedLegacyCreate ? 1 : receiptVersion,
    );

    return existing.phase !== "accepted";
  }

  // ACP processes are intentionally not recovered across a supervisor restart.
  // Canonical receipts backed by producer wallets therefore become an
  // explicit terminal `turn_lost` pair before the host accepts new traffic.
  recoverAcceptedPrompts(): number {
    const recovered = this.state.recoverAcceptedPromptReceipts();

    if (recovered > 0) {
      this.logger.warn(
        { recovered },
        "accepted-producer-receipts-terminalized-after-restart",
      );
    }

    return recovered;
  }

  // D6: eligibility is re-derived from this host's own receipt. The manager's
  // proof is compared, never trusted.
  retire(
    commandId: string,
    proof: CommandRetirementProof,
  ): ReceiptRetirementOutcome {
    if (this.state.getReceipt(commandId)?.requestSchema === WORKSPACE_COMMAND_SCHEMA)
      return { outcome: "identity_mismatch" };
    const outcome = this.state.retireReceipt(commandId, proof);

    this.logger.info(
      { commandId, outcome: outcome.outcome, phase: proof.expectedPhase },
      "command-retirement",
    );

    return outcome;
  }

  async execute(args: ExecuteCommandArgs): Promise<ExecutedCommand> {
    const { envelope } = args;
    const commandId = envelope.command.id;

    assertRequestTarget(envelope, args.hostSessionId);
    if (
      args.receiptVersion === 2 &&
      (envelope.command.kind !== "session.create" ||
        envelope.target !== undefined ||
        args.hostSessionId !== undefined ||
        !Object.hasOwn(envelope.payload, "isolationIntent"))
    )
      throw new SupervisorError(
        "PRECONDITION",
        "An internal create receipt requires the qualified targetless request",
        { details: { reason: "command_invariant_conflict" } },
      );
    const existing = this.state.getReceipt(commandId);

    if (existing) {
      const scopedLegacyCreate =
        args.receiptVersion === 2 &&
        existing.requestVersion !== 2 &&
        this.state.isolation.getCommand(commandId)?.owner_kind === "acp_session";

      assertReceiptInvariant(
        existing, envelope, args.hostSessionId,
        scopedLegacyCreate ? 1 : args.receiptVersion,
      );
    }

    if (existing && existing.phase !== "accepted") {
      this.logger.info(
        { commandId, kind: envelope.command.kind, phase: existing.phase },
        "command-replayed",
      );

      return {
        status: existing.httpStatus,
        body:
          existing.body && typeof existing.body === "object"
            ? publicReceiptBody(existing.body as Record<string, unknown>)
            : existing.body,
        replayed: true,
      };
    }

    const joined = this.inflight.get(commandId);

    if (joined) {
      this.logger.info(
        { commandId, kind: envelope.command.kind },
        "command-joined-inflight",
      );

      return { ...(await joined), replayed: true };
    }

    if (existing && RESTARTABLE_OBJECT_KINDS.has(envelope.command.kind)) {
      const promise = this.runFresh(args, existing.receivedAt);

      this.inflight.set(commandId, promise);
      try {
        return { ...(await promise), replayed: false };
      } finally {
        this.inflight.delete(commandId);
      }
    }

    if (existing) {
      const unsettled = isUnsettledSessionCreateReceipt(existing);

      if (unsettled ||
        (existing.kind === "session.create" && this.state.isolation.hasCommandHold(commandId))) {
        return {
          status: unsettled && existing.requestVersion === 2 ? 503 : existing.httpStatus,
          body: existing.body,
          replayed: true,
        };
      }
      const turnLost = new SupervisorError(
        "PRECONDITION",
        "the turn for this command id was lost in a host restart",
        { details: { reason: "turn_lost", runId: envelope.fence.runId } },
      );
      const rejected: CommandOutcome = {
        status: httpStatusForCode(turnLost.code),
        body: errorBody(turnLost),
      };

      this.writeReceipt(
        envelope,
        "rejected",
        rejected,
        existing.receivedAt,
        args,
      );
      this.logger.warn(
        { commandId, kind: envelope.command.kind },
        "command-turn-lost",
      );

      return { ...rejected, replayed: false };
    }

    const receivedAt = this.now().toISOString();
    const promise = this.runFresh(args, receivedAt);

    this.inflight.set(commandId, promise);

    try {
      return { ...(await promise), replayed: false };
    } finally {
      this.inflight.delete(commandId);
    }
  }

  // Upload bodies are replayable from byte zero. An accepted receipt with no
  // live request therefore represents a durable upload intent, not a lost ACP
  // turn. A concurrent duplicate is rejected immediately so its request body
  // is never mistaken for the original stream.
  async executeRestartableUpload(
    args: ExecuteCommandArgs,
  ): Promise<ExecutedCommand> {
    const { envelope } = args;
    const commandId = envelope.command.id;

    assertRequestTarget(envelope, args.hostSessionId);
    const existing = this.state.getReceipt(commandId);

    if (existing)
      assertReceiptInvariant(existing, envelope, args.hostSessionId);
    if (existing && existing.phase !== "accepted") {
      return {
        status: existing.httpStatus,
        body: existing.body,
        replayed: true,
      };
    }
    if (this.inflight.has(commandId)) {
      const conflict = new SupervisorError(
        "PRECONDITION",
        "runtime object upload with this command id is already in progress",
        { details: { reason: "command_in_progress" } },
      );

      return {
        status: httpStatusForCode(conflict.code),
        body: errorBody(conflict),
        replayed: true,
      };
    }
    const receivedAt = existing?.receivedAt ?? this.now().toISOString();
    const promise = this.runFresh(args, receivedAt);

    this.inflight.set(commandId, promise);
    try {
      return { ...(await promise), replayed: false };
    } finally {
      this.inflight.delete(commandId);
    }
  }

  // The asynchronous prompt lifecycle commits acceptance before the ACP turn
  // starts, returns a stable 202 receipt, and settles the same receipt/event
  // pair when the background turn finishes. A lost HTTP acknowledgement is
  // therefore reconciled from GET /commands or the canonical event stream.
  async executeAsync(args: {
    envelope: CommandEnvelope;
    hostSessionId?: string;
    persistReceipt?: (transition: ReceiptTransition) => void;
    afterReceipt?: (transition: ReceiptTransition) => void;
    admission: ReceiptAdmission;
    onFinally?: () => void;
    run: () => Promise<CommandOutcome>;
  }): Promise<ExecutedCommand> {
    const { envelope } = args;
    const commandId = envelope.command.id;

    assertRequestTarget(envelope, args.hostSessionId);
    const existing = this.state.getReceipt(commandId);

    if (existing)
      assertReceiptInvariant(existing, envelope, args.hostSessionId);

    if (existing && existing.phase !== "accepted") {
      return {
        status: 202,
        body: { commandId, state: "accepted" },
        replayed: true,
      };
    }
    if (this.inflight.has(commandId)) {
      return {
        status: 202,
        body: { commandId, state: "accepted" },
        replayed: true,
      };
    }
    if (existing) {
      const turnLost = new SupervisorError(
        "PRECONDITION",
        "the turn for this command id was lost in a host restart",
        { details: { reason: "turn_lost", runId: envelope.fence.runId } },
      );
      const rejected = {
        status: httpStatusForCode(turnLost.code),
        body: errorBody(turnLost),
      } satisfies CommandOutcome;

      this.writeReceipt(
        envelope,
        "rejected",
        rejected,
        existing.receivedAt,
        args,
      );

      return { ...rejected, replayed: false };
    }

    const receivedAt = this.now().toISOString();
    const accepted = {
      status: 202,
      body: { commandId, state: "accepted" },
    } satisfies CommandOutcome;

    this.writeReceipt(envelope, "accepted", accepted, receivedAt, args);
    const completion = this.completeAsync(args, receivedAt).finally(args.onFinally);

    this.inflight.set(commandId, completion);
    void completion
      .catch((error) => {
        this.state.reportRuntimeStorageFailure(error);
        this.logger.error(
          {
            commandId,
            kind: envelope.command.kind,
            err: error instanceof Error ? error.message : String(error),
          },
          "async-command-completion-persist-failed",
        );
      })
      .finally(() => this.inflight.delete(commandId));

    return { ...accepted, replayed: false };
  }

  private async completeAsync(
    args: {
      envelope: CommandEnvelope;
      hostSessionId?: string;
      persistReceipt?: (transition: ReceiptTransition) => void;
      afterReceipt?: (transition: ReceiptTransition) => void;
      admission: ReceiptAdmission;
      run: () => Promise<CommandOutcome>;
    },
    receivedAt: string,
  ): Promise<CommandOutcome> {
    let outcome: CommandOutcome;
    let phase: "completed" | "rejected" = "completed";

    try {
      outcome = await args.run();
    } catch (error) {
      this.state.reportRuntimeStorageFailure(error);
      const supervisorError = isSupervisorError(error)
        ? error
        : new SupervisorError(
            "ACP_PROTOCOL",
            error instanceof Error
              ? error.message
              : "asynchronous prompt failed",
            { cause: error },
          );

      outcome = {
        status: httpStatusForCode(supervisorError.code),
        body: errorBody(supervisorError),
      };
      phase = "rejected";
    }
    this.writeReceipt(args.envelope, phase, outcome, receivedAt, args);

    return outcome;
  }

  private async runFresh(
    args: ExecuteCommandArgs,
    receivedAt: string,
  ): Promise<CommandOutcome> {
    const { envelope } = args;
    const rejection = (error: SupervisorError): CommandOutcome => {
      const body = errorBody(error);
      const redactedBody: SupervisorErrorBody = {
        ...body,
        message: redactEvidenceText(body.message).text,
      };

      return {
        status: httpStatusForCode(error.code),
        body:
          args.receiptVersion === 2
            ? redactRuntimeEventPayload(redactedBody)
            : redactedBody,
      };
    };

    args.beforeAdmission?.();
    const acceptedBody =
      envelope.command.kind === "session.create" &&
      typeof envelope.payload.executionWorkspaceId === "string"
        ? { _executionWorkspaceId: envelope.payload.executionWorkspaceId }
        : {};
    this.writeReceipt(
      envelope,
      "accepted",
      { status: 202, body: acceptedBody },
      receivedAt,
      args,
    );
    args.onAccepted?.();

    let outcome: CommandOutcome;

    try {
      outcome = await args.run();
      if (args.onCompletionFailure) {
        try {
          this.writeReceipt(envelope, "completed", outcome, receivedAt, args);
        } catch (error) {
          await args.onCompletionFailure(error);
          throw error;
        }

        return outcome;
      }
    } catch (err) {
      if (err instanceof UnstartedSessionProcessError) {
        const rejected = rejection(err);

        // Persist the positive no-child fact before an artifact-storage fault
        // closes further writes. This remains the normal fenced receipt path.
        this.writeReceipt(envelope, "rejected", rejected, receivedAt, args);
        this.state.reportRuntimeStorageFailure(err);

        return rejected;
      }
      if (err instanceof UnsettledSessionCreateError) {
        try {
          this.writeReceipt(
            envelope,
            "accepted",
            rejection(err),
            receivedAt,
            args,
          );
        } finally {
          observeUnsettledSessionCreate({
            error: err,
            state: this.state,
            logger: this.logger,
          });
          this.state.reportRuntimeStorageFailure(err);
        }
        throw err;
      }
      this.state.reportRuntimeStorageFailure(err);
      if (
        envelope.command.kind === "runtime_object.upload" &&
        classifyUploadFailure(err) === "retryable_interrupted"
      ) {
        // ADR-245 Decision B: mid-stream abort/truncation leaves the receipt
        // in `accepted` so restart-from-zero under the same commandId succeeds.
        const retryable = isSupervisorError(err)
          ? err
          : new SupervisorError(
              "EXECUTOR_UNAVAILABLE",
              "runtime object upload stream was interrupted before completion",
              { details: { reason: "runtime_object_upload_interrupted" } },
            );
        return {
          status: httpStatusForCode(retryable.code),
          body: errorBody(retryable),
        };
      }
      if (!isSupervisorError(err)) throw err;

      outcome = rejection(err);
      this.writeReceipt(envelope, "rejected", outcome, receivedAt, args);

      return outcome;
    }

    this.writeReceipt(envelope, "completed", outcome, receivedAt, args);

    return outcome;
  }

  private writeReceipt(
    envelope: CommandEnvelope,
    phase: "accepted" | "completed" | "rejected",
    outcome: CommandOutcome,
    receivedAt: string,
    callbacks: {
      envelope: CommandEnvelope;
      receiptVersion?: 2;
      hostSessionId?: string;
      admission: ReceiptAdmission;
      onAccepted?: () => void;
      persistReceipt?: (transition: ReceiptTransition) => void;
      afterReceipt?: (transition: ReceiptTransition) => void;
      run: () => Promise<CommandOutcome>;
    },
  ): void {
    const prior = this.state.getReceipt(envelope.command.id);
    const requestVersion = prior?.requestVersion ?? callbacks.receiptVersion ?? envelope.requestVersion ?? 1;
    const row: CommandReceiptRow = {
      commandId: envelope.command.id,
      runId: envelope.fence.runId,
      kind: envelope.command.kind,
      assignmentId: envelope.fence.assignmentId,
      epoch: envelope.fence.assignmentEpoch,
      hostSessionId: callbacks.hostSessionId ?? null,
      requestVersion,
      requestSchema: prior
        ? (prior.requestSchema ?? null)
        : "maister.command.request.v2",
      hostKey: prior ? (prior.hostKey ?? null) : this.state.hostKey,
      requestDigest: prior
        ? prior.requestDigest
        : commandRequestDigest(envelope, callbacks.hostSessionId ?? null),
      eventId: null,
      phase,
      httpStatus: phase === "accepted" && callbacks.receiptVersion === 2 && requestVersion === 2 ? 202 : outcome.status,
      body: outcome.body ?? {},
      receivedAt,
      completedAt: phase === "accepted" ? null : this.now().toISOString(),
    };

    try {
      const transition = {
        row,
        phase,
        outcome,
        admission: callbacks.admission,
      } satisfies ReceiptTransition;

      if (callbacks.persistReceipt) {
        callbacks.persistReceipt(transition);
      } else if (phase === "accepted" && prior?.phase === "accepted") {
        this.state.updateAcceptedReceipt(row);
      } else {
        this.state.putReceipt(row, transition.admission);
      }
      callbacks.afterReceipt?.(transition);
    } catch (err) {
      if (err instanceof HostRuntimeEventError || isSupervisorError(err))
        throw err;
      const safeMessage =
        err instanceof Error ? redactEvidenceText(err.message).text : String(err);
      this.logger.error(
        {
          commandId: envelope.command.id,
          phase,
          err: safeMessage,
        },
        "command-receipt-write-failed",
      );
      throw new SupervisorError(
        "ACP_PROTOCOL",
        `command receipt write failed for ${envelope.command.id}: ${safeMessage}`,
        { cause: err },
      );
    }

    this.logger.debug(
      {
        commandId: envelope.command.id,
        kind: envelope.command.kind,
        phase,
        httpStatus: outcome.status,
      },
      "command-receipt",
    );
  }
}

type LegacyCommandReceipt = {
  commandId: string;
  runId: string;
  kind: string;
  assignmentEpoch: number;
  phase: CommandReceiptRow["phase"];
  httpStatus: number;
  body: Record<string, unknown>;
  eventId: string | null;
  receivedAt: string;
  completedAt: string | null;
  inflight: boolean;
};

function publicReceiptBody(
  body: Record<string, unknown>,
): Record<string, unknown> {
  if (
    !Object.hasOwn(body, "_preLaunchNoStartRetirement") &&
    !Object.hasOwn(body, "_executionWorkspaceId")
  )
    return body;
  const {
    _preLaunchNoStartRetirement: _ignoredRetirement,
    _executionWorkspaceId: _ignoredWorkspaceId,
    ...rest
  } = body;

  return rest;
}

/** V2 evidence is formatted only from durable native fields. Legacy rows keep
 * their original wire protocol until their owners are explicitly migrated.
 */
export function receiptToResponse(
  row: CommandReceiptRow,
  inflight: boolean,
  isolationRetirement?: IsolationRetirement,
): LegacyCommandReceipt | CommandReceiptV2 {
  const cleanBody =
    row.body && typeof row.body === "object"
      ? publicReceiptBody(row.body as Record<string, unknown>)
      : {};

  if (row.requestVersion === 2) {
    const failed = row.phase === "rejected";
    const error = failed && isErrorBody(cleanBody) ? cleanBody : null;

    return parseCommandReceiptV2({
      receiptVersion: 2,
      commandId: row.commandId,
      kind: row.kind,
      hostKey: row.hostKey,
      runId: row.runId,
      assignmentId: row.assignmentId,
      assignmentEpoch: row.epoch,
      hostSessionId: row.hostSessionId,
      requestSchema: row.requestSchema,
      requestSha256: row.requestDigest,
      phase: row.phase,
      httpStatus: row.httpStatus,
      receivedAt: row.receivedAt,
      terminal:
        row.phase === "accepted"
          ? null
          : {
              outcomeVersion: 2,
              status: failed
                ? error?.code === "FENCED"
                  ? "fenced"
                  : "failed"
                : "succeeded",
              eventId: row.eventId,
              streamId: row.terminalStreamId,
              sequence: row.terminalSequence,
              result: failed ? null : cleanBody,
              error,
            },
      ...(isolationRetirement ? { isolationRetirement } : {}),
    });
  }

  return {
    commandId: row.commandId,
    runId: row.runId,
    kind: row.kind,
    assignmentEpoch: row.epoch,
    phase: row.phase,
    httpStatus: row.httpStatus,
    body: cleanBody,
    eventId: row.eventId,
    receivedAt: row.receivedAt,
    completedAt: row.completedAt,
    inflight,
  };
}

function assertRequestTarget(
  envelope: CommandEnvelope,
  hostSessionId: string | undefined,
): void {
  if (
    envelope.requestVersion === 2 &&
    (envelope.command.kind !== "session.prompt" ||
      !hostSessionId ||
      envelope.target?.hostSessionId !== hostSessionId)
  ) {
    throw new SupervisorError(
      "PRECONDITION",
      "command target does not match its route",
      {
        details: { reason: "command_invariant_conflict" },
      },
    );
  }
}

// Command IDs are idempotency keys, not permission to substitute a different
// request. The digest is over a stable, unredacted representation and never
// leaves the host except through the manager command ledger's existing digest.
export function commandRequestDigest(
  envelope: CommandEnvelope,
  hostSessionId: string | null,
): string {
  return requestDigest({
    requestVersion: 2,
    command: envelope.command,
    fence: envelope.fence,
    target: { hostSessionId },
    payload: envelope.payload,
  });
}

function requestDigest(value: unknown): string {
  try {
    return createHash("sha256")
      .update(canonicalCommandJson(value), "utf8")
      .digest("hex");
  } catch (error) {
    if (error instanceof CommandJsonError)
      throw new SupervisorError(
        "PRECONDITION",
        "command request is not valid canonical JSON",
        { details: { reason: "command_invariant_conflict" } },
      );
    throw error;
  }
}

function assertReceiptInvariant(
  existing: CommandReceiptRow,
  envelope: CommandEnvelope,
  hostSessionId: string | undefined,
  receiptVersion = envelope.requestVersion ?? 1,
): void {
  const digest =
    existing.requestSchema === "maister.command.request.v2"
      ? commandRequestDigest(envelope, hostSessionId ?? null)
      : requestDigest({
          command: envelope.command,
          fence: envelope.fence,
          payload: envelope.payload,
        });
  const mismatch =
    existing.requestSchema === WORKSPACE_COMMAND_SCHEMA ||
    (existing.requestVersion ?? 1) !== receiptVersion ||
    existing.runId !== envelope.fence.runId ||
    existing.kind !== envelope.command.kind ||
    existing.epoch !== envelope.fence.assignmentEpoch ||
    (existing.hostKey != null && existing.hostKey !== envelope.fence.hostKey) ||
    (existing.assignmentId !== null &&
      existing.assignmentId !== envelope.fence.assignmentId) ||
    existing.hostSessionId !== (hostSessionId ?? null) ||
    (existing.requestDigest !== null && existing.requestDigest !== digest);

  if (mismatch) {
    throw new SupervisorError(
      "PRECONDITION",
      `command id ${envelope.command.id} was already used for a different request`,
      { details: { reason: "command_invariant_conflict" } },
    );
  }
}

export function isErrorBody(body: unknown): body is SupervisorErrorBody {
  return (
    typeof body === "object" &&
    body !== null &&
    typeof (body as { code?: unknown }).code === "string" &&
    typeof (body as { message?: unknown }).message === "string"
  );
}
