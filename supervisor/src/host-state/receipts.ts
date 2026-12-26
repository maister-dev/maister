import type { DatabaseSync } from "node:sqlite";
import type { IsolationMcpFacadeReservation } from "../isolation-mcp-facade-store";
import type {
  IsolationApplication,
  IsolationReservation,
  IsolationRetirement,
  IsolationStore,
} from "../isolation-store";
import type { ReceiptAdmission } from "../outbox-budget";
import type { HostStateContext } from "./context";
import type {
  CommandReceiptRow,
  CommandRetirementProof,
  HostState,
  OutboxEventInput,
  ReceiptPhase,
  ReceiptRetirementOutcome,
  SessionProcessObligation,
  SettledReceiptRow,
} from "./types";

import { parseIsolationRetirement } from "../../../runtime/execution-isolation";
import {
  WORKSPACE_COMMAND_SCHEMA,
  isWorkspaceCancelTarget,
  isWorkspaceGenerationTarget,
} from "../../../runtime/workspace-prepare";
import { commandReceiptPayloadV2 } from "../command-event";
import { workspaceIsolationKey } from "../isolation-store";
import { persistProtectedCreateRejection } from "../protected-create-rejection";
import { outboxLimitOf } from "../host-runtime-errors";
import {
  admitReceipt,
  closeProducerWallet,
  outboxBudgetSnapshot,
  settleReceiptBudget,
} from "../outbox-budget";
import {
  refreshRuntimeFileBudget,
  reserveProducerFileWallet,
} from "../runtime-file-budget";
import { MAX_RECEIPT_BODY_BYTES } from "../runtime-limits";
import { SupervisorError } from "../types";

import { sumBudgetPartitions, withImmediateTransaction } from "./context";
import {
  pendingSessionProcesses,
  SESSION_PROCESS_COLUMNS,
} from "./fences-and-processes";
import { applyReceiptIsolation } from "./isolation-evidence";
import {
  reconcileStaleIsolationScopes,
  recoverIsolatedWorkspaceCommand,
} from "./isolation-recovery";
import {
  appendRuntimeEventInTransaction,
  ensureRuntimeEventStreamInTransaction,
  hasIsolationApplication,
} from "./outbox";
import { HostRuntimeEventError, isUnconfirmedWorkspaceReceipt } from "./types";

const RETIRED_RECEIPT_BODY = JSON.stringify({ retired: true });

const RECEIPT_COLUMNS =
  "command_id, run_id, kind, assignment_id, epoch, host_session_id, request_digest, request_schema, request_version, host_key, accepted_sequence, terminal_stream_id, terminal_sequence, event_id, phase, http_status, body_json, received_at, completed_at";

type CommandReceiptDbRow = {
  command_id: string;
  run_id: string;
  kind: string;
  assignment_id: string | null;
  epoch: number;
  host_session_id: string | null;
  request_digest: string | null;
  request_schema: string | null;
  request_version: 1 | 2;
  host_key: string | null;
  accepted_sequence: string | null;
  terminal_stream_id: string | null;
  terminal_sequence: string | null;
  event_id: string | null;
  phase: ReceiptPhase;
  http_status: number;
  body_json: string;
  received_at: string;
  completed_at: string | null;
};

type LostReceipt = {
  command_id: string;
  run_id: string;
  kind: string;
  assignment_id: string;
  epoch: number;
  host_session_id: string | null;
  request_digest: string | null;
  request_schema: string | null;
  request_version: 1 | 2;
  host_key: string | null;
  accepted_sequence: string | null;
  received_at: string;
};

type LostWallet = {
  wallet_id: string;
  run_id: string;
  assignment_id: string;
  assignment_epoch: number;
  host_session_id: string | null;
};

function toCommandReceiptRow(row: CommandReceiptDbRow): CommandReceiptRow {
  return {
    commandId: row.command_id,
    runId: row.run_id,
    kind: row.kind,
    assignmentId: row.assignment_id,
    epoch: Number(row.epoch),
    hostSessionId: row.host_session_id,
    requestDigest: row.request_digest,
    requestSchema: row.request_schema,
    requestVersion: row.request_version,
    hostKey: row.host_key,
    acceptedSequence: row.accepted_sequence,
    terminalStreamId: row.terminal_stream_id,
    terminalSequence: row.terminal_sequence,
    eventId: row.event_id,
    phase: row.phase,
    httpStatus: Number(row.http_status),
    body: JSON.parse(row.body_json) as unknown,
    receivedAt: row.received_at,
    completedAt: row.completed_at,
  };
}

function writeReceiptRow(db: DatabaseSync, row: CommandReceiptRow): void {
  const bodyJson = JSON.stringify(row.body ?? {});

  if (Buffer.byteLength(bodyJson, "utf8") > MAX_RECEIPT_BODY_BYTES)
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "command receipt exceeds the 2 MiB durable response bound",
    );
  db.prepare(
    `INSERT INTO command_receipts
       (command_id, run_id, kind, assignment_id, epoch, host_session_id, request_digest, request_schema, request_version, host_key, accepted_sequence, terminal_stream_id, terminal_sequence, event_id, phase, http_status, body_json, received_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (command_id) DO UPDATE SET
       assignment_id = COALESCE(command_receipts.assignment_id, excluded.assignment_id),
       host_session_id = COALESCE(command_receipts.host_session_id, excluded.host_session_id),
       request_digest = COALESCE(command_receipts.request_digest, excluded.request_digest),
       accepted_sequence = COALESCE(command_receipts.accepted_sequence, excluded.accepted_sequence),
       terminal_stream_id = COALESCE(command_receipts.terminal_stream_id, excluded.terminal_stream_id),
       terminal_sequence = COALESCE(command_receipts.terminal_sequence, excluded.terminal_sequence),
       event_id = excluded.event_id,
       phase = excluded.phase,
       http_status = excluded.http_status,
       body_json = excluded.body_json,
       completed_at = excluded.completed_at`,
  ).run(
    row.commandId,
    row.runId,
    row.kind,
    row.assignmentId,
    row.epoch,
    row.hostSessionId,
    row.requestDigest,
    row.requestSchema ?? null,
    row.requestVersion ?? 1,
    row.hostKey ?? null,
    row.acceptedSequence ?? null,
    row.terminalStreamId ?? null,
    row.terminalSequence ?? null,
    row.eventId,
    row.phase,
    row.httpStatus,
    bodyJson,
    row.receivedAt,
    row.completedAt,
  );
  if (
    row.kind === "workspace.attachment-capture" &&
    (row.phase === "completed" || row.phase === "rejected")
  )
    db.prepare(
      `UPDATE workspace_execution_state SET operation_claim_id=NULL
      WHERE operation_claim_id=? AND workspace_id IN (SELECT id FROM workspaces WHERE run_id=?)`,
    ).run(row.commandId, row.runId);
}

function admitRuntimeReceipt(
  ctx: HostStateContext,
  row: CommandReceiptRow,
  admission: ReceiptAdmission | undefined,
): void {
  if (row.phase !== "accepted") return;
  if (!admission)
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "an accepted receipt must name its admission",
    );
  const { db, limits, storage, now } = ctx;

  if (
    row.kind.startsWith("session.") &&
    admission.kind !== "teardown" &&
    refreshRuntimeFileBudget(db, limits).pressured
  )
    throw new HostRuntimeEventError(
      "runtime_storage_pressure",
      "runtime file capacity is reserved until usage drops below the low watermark",
    );
  admitReceipt(db, limits, row, admission, now().getTime());
  if (admission.kind === "producer")
    reserveProducerFileWallet(
      db,
      limits,
      row.commandId,
      admission.outputBindingCount,
      storage.snapshot().filesystemFreeBytes,
    );
}

// ADR-183: one line per refused admission, whichever gate refused it.
function logAdmissionRefusal(
  ctx: HostStateContext,
  row: CommandReceiptRow,
  admission: ReceiptAdmission | undefined,
  error: unknown,
): void {
  if (
    !admission ||
    row.phase !== "accepted" ||
    !(error instanceof HostRuntimeEventError) ||
    !error.reason.startsWith("event_outbox_")
  )
    return;
  const totals = sumBudgetPartitions(outboxBudgetSnapshot(ctx.db));

  ctx.log?.warn(
    {
      commandId: row.commandId,
      kind: row.kind,
      admission: admission.kind,
      reason: error.reason,
      outboxLimit: outboxLimitOf(error.reason),
      unacknowledgedCount: totals.unacknowledgedCount,
      retainedCount: totals.retainedCount,
    },
    "outbox-admission-refused",
  );
}

function getReceiptFromDb(
  db: DatabaseSync,
  commandId: string,
): CommandReceiptRow | null {
  const row = db
    .prepare(
      `SELECT ${RECEIPT_COLUMNS} FROM command_receipts WHERE command_id = ?`,
    )
    .get(commandId) as CommandReceiptDbRow | undefined;

  return row ? toCommandReceiptRow(row) : null;
}

function lostWalletFor(
  db: DatabaseSync,
  commandId: string,
  hostSessionId: string | null,
): LostWallet | undefined {
  return db
    .prepare(
      `SELECT wallet_id,run_id,assignment_id,assignment_epoch,host_session_id
      FROM runtime_event_wallets WHERE closed=0 AND (wallet_id=? OR host_session_id=?)`,
    )
    .get(commandId, hostSessionId) as LostWallet | undefined;
}

function settleLostSessionReceipt(
  ctx: HostStateContext,
  deps: ReceiptsStoreDeps,
  row: LostReceipt,
  wallet: LostWallet | undefined,
  putReceiptWithRuntimeEvent: HostState["putReceiptWithRuntimeEvent"],
): void {
  const { db, now } = ctx;

  if (
    wallet &&
    ["session.prompt", "session.create"].includes(row.kind) &&
    (wallet.run_id !== row.run_id ||
      wallet.assignment_id !== row.assignment_id ||
      wallet.assignment_epoch !== row.epoch)
  ) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "accepted producer receipt does not match its durable wallet fence",
    );
  }
  const process = db
    .prepare(
      `SELECT ${SESSION_PROCESS_COLUMNS} FROM session_process_obligations
      WHERE command_id=? AND run_id=? AND assignment_id=? AND epoch=? AND phase='released'`,
    )
    .get(row.command_id, row.run_id, row.assignment_id, row.epoch) as
    SessionProcessObligation | undefined;
  const previous = getReceiptFromDb(db, row.command_id)?.body as
    | {
        details?: { sessionCreateFailure?: unknown };
      }
    | undefined;
  const state = deps.getHostState();
  const protectedCreateV2 =
    row.kind === "session.create" && row.request_version === 2;
  const scope = protectedCreateV2
    ? state.isolation.getCommand(row.command_id)
    : null;
  const quiescence =
    scope?.retirement_kind === "no_start"
      ? "not_started"
      : process && row.kind === "session.create"
        ? "terminated"
        : null;
  const body = {
    code: "PRECONDITION",
    message: "the turn for this command id was lost in a host restart",
    details: {
      reason: "turn_lost",
      runId: row.run_id,
      ...(quiescence
        ? {
            sessionCreateQuiescence: {
              version: 1,
              process: quiescence,
            },
            ...(previous?.details?.sessionCreateFailure
              ? {
                  sessionCreateFailure: previous.details.sessionCreateFailure,
                }
              : {}),
          }
        : {}),
    },
  };
  const receipt: SettledReceiptRow = {
    commandId: row.command_id,
    runId: row.run_id,
    kind: row.kind,
    assignmentId: row.assignment_id,
    epoch: row.epoch,
    hostSessionId: protectedCreateV2
      ? row.host_session_id
      : (row.host_session_id ?? wallet?.host_session_id ?? null),
    requestDigest: row.request_digest,
    requestSchema: row.request_schema,
    requestVersion: row.request_version,
    hostKey: row.host_key,
    acceptedSequence: row.accepted_sequence,
    eventId: null,
    phase: "rejected",
    httpStatus: 409,
    body,
    receivedAt: row.received_at,
    completedAt: now().toISOString(),
  };

  if (protectedCreateV2) {
    persistProtectedCreateRejection(state, receipt);

    return;
  }

  putReceiptWithRuntimeEvent(receipt, {
    terminal: true,
    ...(wallet
      ? {
          funding: {
            partition: "control" as const,
            walletId: wallet.wallet_id,
            commandId: row.command_id,
          },
        }
      : {}),
    draft: {
      runId: row.run_id,
      assignmentId: wallet?.assignment_id ?? row.assignment_id,
      assignmentEpoch: wallet?.assignment_epoch ?? row.epoch,
      hostSessionId: receipt.hostSessionId,
      eventType: "session.command",
      occurredAt: now().toISOString(),
      payload:
        row.request_version === 2
          ? commandReceiptPayloadV2(receipt, deps.getHostState())
          : {
              commandId: row.command_id,
              kind: row.kind,
              phase: "completed",
              status: "failed",
              error: body,
            },
    },
  });
}

function settleLostSessionWallet(
  ctx: HostStateContext,
  deps: ReceiptsStoreDeps,
  wallet: LostWallet,
): void {
  if (wallet.host_session_id === null) {
    ctx.storage.write(() => {
      closeProducerWallet(ctx.db, wallet.wallet_id);
      ctx.notifyCapacity();
    });

    return;
  }
  deps.appendRuntimeEvent({
    terminal: true,
    funding: { partition: "control", walletId: wallet.wallet_id },
    draft: {
      runId: wallet.run_id,
      assignmentId: wallet.assignment_id,
      assignmentEpoch: wallet.assignment_epoch,
      hostSessionId: wallet.host_session_id,
      eventType: "session.crashed",
      occurredAt: ctx.now().toISOString(),
      payload: { exitCode: null, signal: null, reason: "host_restart" },
    },
  });
}

function markUnconfirmedCreateReceipts(ctx: HostStateContext): void {
  const { db, storage } = ctx;

  // This is an unresolved outcome update, not a fabricated terminal fact.
  // Keep the existing safe handshake cause and all producer credits open.
  for (const process of pendingSessionProcesses(db)) {
    const receipt = getReceiptFromDb(db, process.commandId);

    if (
      !receipt ||
      receipt.kind !== "session.create" ||
      receipt.phase !== "accepted"
    )
      continue;
    const prior = receipt.body as {
      details?: { sessionCreateFailure?: unknown };
    };
    const body = {
      code: "EXECUTOR_UNAVAILABLE",
      message:
        "Session creation still owns an unconfirmed process; reconcile its physical retirement before retrying",
      details: {
        reason: "session_create_exit_unconfirmed",
        runId: process.runId,
        ...(process.hostSessionId ? { sessionId: process.hostSessionId } : {}),
        stage: "process_exit",
        ...(prior?.details?.sessionCreateFailure
          ? { sessionCreateFailure: prior.details.sessionCreateFailure }
          : {}),
      },
    };

    storage.write(() =>
      db
        .prepare(
          `UPDATE command_receipts SET http_status=?,body_json=?
          WHERE command_id=? AND phase='accepted'`,
        )
        .run(
          receipt.requestVersion === 2 ? 202 : 503,
          JSON.stringify(body),
          process.commandId,
        ),
    );
  }
}

/** A reservation replay reads the original request and wallet, even after body compaction. */
function isProducerReservationReplay(
  db: DatabaseSync,
  row: CommandReceiptRow,
  outputBindingCount: number,
): boolean {
  const existing = db
    .prepare(
      `SELECT r.kind = ? AND r.run_id = ? AND r.assignment_id = ? AND r.epoch = ?
              AND r.host_session_id IS ? AND r.host_key IS ?
              AND r.request_schema IS ? AND r.request_version = ? AND r.request_digest = ?
              AND w.run_id = r.run_id AND w.assignment_id = r.assignment_id
              AND w.assignment_epoch = r.epoch AND w.output_binding_count = ? AS matches
       FROM command_receipts r LEFT JOIN runtime_event_wallets w ON w.wallet_id = r.command_id
       WHERE r.command_id = ?`,
    )
    .get(
      row.kind,
      row.runId,
      row.assignmentId,
      row.epoch,
      row.hostSessionId,
      row.hostKey ?? null,
      row.requestSchema ?? null,
      row.requestVersion ?? 1,
      row.requestDigest,
      outputBindingCount,
      row.commandId,
    );

  if (row.kind !== "session.create" || row.phase !== "accepted" || (existing && existing.matches !== 1))
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "Producer reservation requires the original accepted create request and wallet",
    );

  return existing !== undefined;
}

function assertFirstAcceptance(
  db: DatabaseSync,
  isolation: IsolationStore,
  row: CommandReceiptRow,
  protectedReservation: IsolationReservation | undefined,
): void {
  const existingRow = db
    .prepare(`SELECT phase FROM command_receipts WHERE command_id = ?`)
    .get(row.commandId) as { phase: string } | undefined;

  if (existingRow && existingRow.phase !== "accepted") {
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "Cannot overwrite a terminal receipt with an accepted receipt",
    );
  }
  if (
    !existingRow &&
    row.kind === "workspace.run" &&
    db
      .prepare(
        `SELECT 1 FROM workspace_workload_cancel_fences WHERE target_command_id = ?`,
      )
      .get(row.commandId)
  ) {
    throw new SupervisorError(
      "CONFLICT",
      "The retained cancellation forbids admitting this workload",
      { details: { reason: "workspace_workload_cancelled" } },
    );
  }
  if (!existingRow && row.kind === "workspace.run" && !protectedReservation) {
    const target = (row.body as { workspaceTarget?: { handle?: unknown } })
      ?.workspaceTarget;

    if (typeof target?.handle === "string") {
      const ws = db
        .prepare(
          "SELECT real_path FROM workspaces WHERE id = ? AND released_at IS NULL",
        )
        .get(target.handle) as { real_path: string } | undefined;

      if (
        ws &&
        isolation.hasWorkspaceHold(workspaceIsolationKey(ws.real_path))
      ) {
        throw new SupervisorError(
          "CONFLICT",
          "An isolated scope still owns the workspace",
          { details: { reason: "workspace_in_use" } },
        );
      }
    }
  }
  if (!existingRow && row.kind === "session.create" && !protectedReservation) {
    const workspaceId = (row.body as { _executionWorkspaceId?: unknown })
      ?._executionWorkspaceId;
    const wsRows = (
      typeof workspaceId === "string"
        ? (db
            .prepare(
              "SELECT DISTINCT real_path FROM workspaces WHERE id = ? AND released_at IS NULL",
            )
            .all(workspaceId) as Array<{ real_path: string }>)
        : (db
            .prepare(
              "SELECT DISTINCT real_path FROM workspaces WHERE run_id = ? AND released_at IS NULL",
            )
            .all(row.runId) as Array<{ real_path: string }>)
    ).map((entry) => entry.real_path);

    for (const realPath of wsRows) {
      if (isolation.hasWorkspaceHold(workspaceIsolationKey(realPath))) {
        throw new SupervisorError(
          "CONFLICT",
          "An isolated scope still owns the workspace",
          { details: { reason: "workspace_in_use" } },
        );
      }
    }
  }
}

function putReceiptInStore(
  ctx: HostStateContext,
  deps: ReceiptsStoreDeps,
  row: CommandReceiptRow,
  admission?: ReceiptAdmission,
  protectedReservation?: IsolationReservation,
  mcpFacade?: IsolationMcpFacadeReservation,
): void {
  const { db, storage } = ctx;
  const state = deps.getHostState();
  const { isolation, isolationMcpFacades } = state;
  const { reserveMcpFacade } = deps;
  const priorAccepted =
    row.phase === "accepted" &&
    !protectedReservation &&
    !mcpFacade &&
    state.getReceipt(row.commandId)?.phase === "accepted";

  if (priorAccepted) {
    state.updateAcceptedReceipt(row);

    return;
  }

  storage.write(() => {
    try {
      if (row.phase === "accepted" && admission?.kind !== "teardown")
        ctx.assertPhysicalAdmission();
      withImmediateTransaction(db, () => {
        if (
          row.kind === "session.create" &&
          hasIsolationApplication(row.body) &&
          (row.phase !== "completed" || !isolation.getCommand(row.commandId))
        )
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "Session receipt cannot carry unpaired isolation evidence",
          );
        if (
          row.kind === "session.create" &&
          row.requestVersion === 2 &&
          row.phase === "rejected" &&
          isolation.getCommand(row.commandId)?.owner_kind === "acp_session"
        )
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "Protected v2 create rejection requires its canonical event",
          );
        admitRuntimeReceipt(ctx, row, admission);
        if (row.phase === "accepted")
          assertFirstAcceptance(db, isolation, row, protectedReservation);
        const dispositionId = (row.body as { archiveDispositionId?: unknown })
          .archiveDispositionId;

        if (
          row.kind === "workspace.release" &&
          row.phase === "accepted" &&
          typeof dispositionId === "string" &&
          db
            .prepare(
              `SELECT 1 FROM command_receipts WHERE kind='workspace.release'
              AND command_id<>? AND json_extract(body_json, '$.archiveDispositionId')=?
              AND (phase IN ('accepted','completed') OR json_extract(body_json, '$.workspacePhase')='indeterminate')`,
            )
            .get(row.commandId, dispositionId)
        )
          throw new SupervisorError(
            "CONFLICT",
            "Another command owns this retained release",
            { details: { reason: "workspace_writer_active" } },
          );
        writeReceiptRow(db, row);
        if (protectedReservation) {
          if (
            row.phase !== "accepted" ||
            !("commandId" in protectedReservation.owner) ||
            protectedReservation.owner.commandId !== row.commandId
          )
            throw new HostRuntimeEventError(
              "command_invariant_conflict",
              "Isolation reservation requires its own accepted receipt",
            );
          const reserved = isolation.reserveInTransaction(protectedReservation);
          const existingFacade = isolationMcpFacades.get(
            protectedReservation.executionId,
          );

          if (mcpFacade) {
            if (
              protectedReservation.executionId !==
                mcpFacade.parentExecutionId ||
              (reserved === "existing" && !existingFacade)
            )
              throw new HostRuntimeEventError(
                "command_invariant_conflict",
                "MCP facade reservation requires its original ACP owner",
              );
            reserveMcpFacade(mcpFacade);
          } else if (existingFacade) {
            throw new HostRuntimeEventError(
              "command_invariant_conflict",
              "ACP reservation replay omitted its original MCP facade",
            );
          }
        } else if (mcpFacade) {
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "MCP facade reservation requires its original ACP owner",
          );
        }
        if (row.kind === "workspace.cancel" && row.phase === "accepted") {
          const target = (row.body as { workspaceTarget?: unknown })
            .workspaceTarget;

          if (!row.assignmentId || !isWorkspaceCancelTarget(target))
            throw new HostRuntimeEventError(
              "command_invariant_conflict",
              "Invalid workspace cancellation owner",
            );
          db.prepare(
            `
            INSERT INTO workspace_workload_cancel_fences (
              target_command_id, cancellation_command_id, run_id, assignment_id,
              assignment_epoch, workspace_id, generation
            ) SELECT ?, ?, ?, ?, ?, ?, ?
              WHERE NOT EXISTS (SELECT 1 FROM command_receipts WHERE command_id = ?)
            ON CONFLICT(target_command_id) DO NOTHING
          `,
          ).run(
            target.commandId,
            row.commandId,
            row.runId,
            row.assignmentId,
            row.epoch,
            target.handle,
            target.generation,
            target.commandId,
          );
        }
        settleReceiptBudget(db, row);
      });
    } catch (error) {
      logAdmissionRefusal(ctx, row, admission, error);
      throw error;
    }
    ctx.notifyCapacity();
  });
}

function updateAcceptedReceipt(
  ctx: HostStateContext,
  row: CommandReceiptRow,
): void {
  const { db, storage } = ctx;

  if (row.phase !== "accepted") {
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "updateAcceptedReceipt only updates an accepted receipt in place",
    );
  }
  const bodyJson = JSON.stringify(row.body ?? {});

  if (Buffer.byteLength(bodyJson, "utf8") > MAX_RECEIPT_BODY_BYTES) {
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "command receipt exceeds the 2 MiB durable response bound",
    );
  }
  storage.write(() =>
    withImmediateTransaction(db, () => {
      const existing = getReceiptFromDb(db, row.commandId);

      if (
        !existing ||
        existing.phase !== "accepted" ||
        existing.kind !== row.kind ||
        existing.runId !== row.runId ||
        existing.assignmentId !== row.assignmentId ||
        existing.epoch !== row.epoch ||
        existing.requestDigest !== row.requestDigest ||
        (existing.requestVersion ?? 1) !==
          (row.requestVersion ?? existing.requestVersion ?? 1) ||
        (existing.hostKey ?? null) !==
          (row.hostKey ?? existing.hostKey ?? null) ||
        existing.hostSessionId !== row.hostSessionId
      ) {
        throw new HostRuntimeEventError(
          "command_invariant_conflict",
          "accepted receipt identity changed during in-place update",
        );
      }
      db.prepare(
        `UPDATE command_receipts
       SET http_status = ?, body_json = ?
       WHERE command_id = ? AND phase = 'accepted'`,
      ).run(row.httpStatus, bodyJson, row.commandId);
    }),
  );
}

function retireReceiptInStore(
  ctx: HostStateContext,
  isolation: IsolationStore,
  commandId: string,
  request: CommandRetirementProof,
): ReceiptRetirementOutcome {
  const { db, storage, now } = ctx;

  // D6: the host's half of retirement. Age is NOT an input — every branch
  // below is evidence this host holds, so the two sides must agree before
  // either compacts. The receipt is compacted, never deleted: the tombstone
  // is what lets a stale replay still be recognised.
  return storage.write(() =>
    withImmediateTransaction(db, () => {
      const row = db
        .prepare(
          `SELECT command_id, kind, phase, http_status, request_digest, request_version,
          request_schema, epoch, terminal_sequence, retired_at,
          json_extract(body_json, '$.workspacePhase') AS workspace_phase,
          json_type(body_json, '$.workspaceProcess') AS has_ws_process,
          json_extract(body_json, '$.workspaceProcessRetired') AS ws_process_retired,
          json_extract(body_json, '$.result.quiescence') AS ws_quiescence
        FROM command_receipts WHERE command_id = ?`,
        )
        .get(commandId) as
        | {
            command_id: string;
            kind: string;
            phase: string;
            http_status: number;
            request_digest: string | null;
            request_version: number;
            request_schema: string | null;
            epoch: number;
            terminal_sequence: string | null;
            retired_at: string | null;
            workspace_phase: string | null;
            has_ws_process: string | null;
            ws_process_retired: number | null;
            ws_quiescence: string | null;
          }
        | undefined;

      const refuse = (outcome: ReceiptRetirementOutcome["outcome"]) =>
        ({ outcome }) as ReceiptRetirementOutcome;

      if (!row) return refuse("missing");
      if (row.phase === "accepted") return refuse("not_terminal");
      if (
        row.request_schema === WORKSPACE_COMMAND_SCHEMA &&
        row.workspace_phase === "indeterminate"
      ) {
        return refuse("not_terminal");
      }
      // A null digest is "not asserted", not "matches anything": the
      // manager only records a request digest for owned prompts, and the
      // command id, epoch and phase are compared either way. A digest the
      // manager DOES hold must agree.
      if (
        row.phase !== request.expectedPhase ||
        row.epoch !== request.assignmentEpoch ||
        (request.expectedRequestSha256 !== null &&
          request.expectedRequestSha256 !== row.request_digest)
      ) {
        return refuse("identity_mismatch");
      }

      const openProducer = db
        .prepare(
          "SELECT 1 FROM runtime_event_wallets WHERE wallet_id = ? AND closed = 0",
        )
        .get(commandId);
      const pendingProcess = db
        .prepare(
          "SELECT 1 FROM session_process_obligations WHERE command_id=? AND phase<>'released'",
        )
        .get(commandId);
      const workspaceWriter = db
        .prepare(
          "SELECT 1 FROM workspace_execution_state WHERE operation_claim_id=?",
        )
        .get(commandId);

      const unretiredWorkspaceProcess =
        row.request_schema === WORKSPACE_COMMAND_SCHEMA &&
        row.kind === "workspace.run" &&
        row.has_ws_process !== null &&
        row.ws_process_retired !== 1 &&
        row.ws_quiescence !== "proved";

      if (
        openProducer ||
        pendingProcess ||
        workspaceWriter ||
        unretiredWorkspaceProcess ||
        isolation.hasCommandHold(commandId)
      )
        return refuse("producer_open");

      if (
        row.request_version === 2 ||
        row.request_schema === WORKSPACE_COMMAND_SCHEMA
      ) {
        if (row.terminal_sequence === null)
          return refuse("terminal_event_unacked");
        const stream = ensureRuntimeEventStreamInTransaction(db, now);

        if (
          stream.acknowledged_through === null ||
          BigInt(stream.acknowledged_through) < BigInt(row.terminal_sequence)
        ) {
          return refuse("terminal_event_unacked");
        }
      }

      const alreadyRetired = row.retired_at !== null;
      const retiredAt = row.retired_at ?? now().toISOString();

      if (!alreadyRetired) {
        // Keep the original rejection classification (and pre-launch no-start
        // retirement witness, if present) after removing private details.
        let tombstone = RETIRED_RECEIPT_BODY;

        if (row.request_version === 2 && row.phase === "rejected") {
          const rejectionFields = db
            .prepare(
              `SELECT
                json_extract(body_json, '$.code') AS code,
                json_type(body_json, '$._preLaunchNoStartRetirement') AS pre_launch_type,
                json_extract(body_json, '$._preLaunchNoStartRetirement') AS pre_launch_json
              FROM command_receipts WHERE command_id = ?`,
            )
            .get(commandId) as
            | {
                code: unknown;
                pre_launch_type: string | null;
                pre_launch_json: string | null;
              }
            | undefined;
          const hasPreLaunchProof =
            rejectionFields?.pre_launch_type === "object" &&
            typeof rejectionFields.pre_launch_json === "string";
          const protectedRejection =
            row.kind === "session.create" &&
            (isolation.getCommand(commandId) !== null || hasPreLaunchProof);

          if (protectedRejection) {
            const code = rejectionFields?.code;

            if (typeof code !== "string" || !code || code.length > 128)
              return refuse("identity_mismatch");
            let preLaunchProof:
              ReturnType<typeof parseIsolationRetirement> | undefined;

            if (hasPreLaunchProof) {
              try {
                preLaunchProof = parseIsolationRetirement(
                  JSON.parse(rejectionFields.pre_launch_json!),
                );
              } catch {
                return refuse("identity_mismatch");
              }
            }
            tombstone = JSON.stringify({
              code,
              message: "The protected session rejection has been retired",
              ...(preLaunchProof
                ? { _preLaunchNoStartRetirement: preLaunchProof }
                : {}),
            });
          } else if (
            typeof rejectionFields?.code === "string" &&
            rejectionFields.code.length > 0 &&
            rejectionFields.code.length <= 128
          ) {
            tombstone = JSON.stringify({
              code: rejectionFields.code,
              message: "The command rejection has been retired",
            });
          }
        }
        db.prepare(
          "UPDATE command_receipts SET body_json = ?, retired_at = ? WHERE command_id = ?",
        ).run(tombstone, retiredAt, commandId);
      }

      return {
        outcome: alreadyRetired ? "already_retired" : "retired",
        commandId: row.command_id,
        requestSha256: row.request_digest ?? null,
        phase: row.phase as "completed" | "rejected",
        retiredAt,
      } as ReceiptRetirementOutcome;
    }),
  );
}

function putReceiptWithRuntimeEventInStore(
  ctx: HostStateContext,
  state: HostState,
  receipt: CommandReceiptRow,
  eventInput: OutboxEventInput,
  admission?: ReceiptAdmission,
  protectedApplication?: IsolationApplication,
  protectedRetirement?: IsolationRetirement,
) {
  const { db, storage, limits, hostKey, bootId, now } = ctx;

  return storage.write(() => {
    try {
      if (receipt.phase === "accepted" && admission?.kind !== "teardown")
        ctx.assertPhysicalAdmission();

      const event = withImmediateTransaction(db, () => {
        admitRuntimeReceipt(ctx, receipt, admission);
        const prior = (
          receipt.body as { priorWorkspaceReceipt?: CommandReceiptRow }
        ).priorWorkspaceReceipt;

        if (prior) {
          const current = getReceiptFromDb(db, receipt.commandId);

          if (
            !current ||
            current.eventId !== prior.eventId ||
            !prior.eventId ||
            current.requestDigest !== receipt.requestDigest ||
            !isUnconfirmedWorkspaceReceipt(current) ||
            receipt.phase === "accepted"
          )
            throw new HostRuntimeEventError(
              "command_invariant_conflict",
              "Workspace reconciliation lost its original terminal receipt",
            );
        }
        const { protectedCreation, endsSession } = applyReceiptIsolation(
          ctx,
          state,
          receipt,
          eventInput,
          protectedApplication,
          protectedRetirement,
        );
        const emitted = appendRuntimeEventInTransaction(db, {
          limits,
          hostKey,
          bootId,
          now,
          ...(protectedCreation
            ? { protectedCreateCommandId: receipt.commandId }
            : {}),
          input: eventInput,
        });

        writeReceiptRow(db, {
          ...receipt,
          eventId: emitted.eventId,
          ...(receipt.phase === "accepted"
            ? { acceptedSequence: emitted.sequence }
            : {
                terminalStreamId: emitted.streamId,
                terminalSequence: emitted.sequence,
              }),
        });
        if (prior)
          db.prepare(
            `UPDATE command_receipts SET terminal_stream_id=?, terminal_sequence=?
              WHERE command_id=? AND event_id=?`,
          ).run(
            emitted.streamId,
            emitted.sequence,
            receipt.commandId,
            emitted.eventId,
          );
        if (endsSession) {
          // A prospective host session can bind credits before startup.
          // Verified no-start or drained teardown ends its exact producer.
          db.prepare(
            `UPDATE runtime_event_wallets SET session_ended=1
            WHERE wallet_id=? AND run_id=? AND assignment_id=? AND assignment_epoch=?`,
          ).run(
            receipt.commandId,
            receipt.runId,
            receipt.assignmentId,
            receipt.epoch,
          );
        }
        settleReceiptBudget(db, receipt);
        if (
          receipt.kind === "workspace.checkpoint" ||
          receipt.kind === "workspace.restore" ||
          receipt.kind === "workspace.publish" ||
          receipt.kind === "workspace.sync" ||
          (receipt.kind === "workspace.preserve" &&
            receipt.phase === "rejected")
        ) {
          const body = receipt.body as {
            workspacePhase?: unknown;
            workspaceTarget?: unknown;
          };

          if (
            (body.workspacePhase === "completed" ||
              body.workspacePhase === "rejected") &&
            isWorkspaceGenerationTarget(body.workspaceTarget)
          )
            db.prepare(
              `UPDATE workspace_execution_state SET operation_claim_id=NULL
                WHERE workspace_id=? AND generation=? AND operation_claim_id=?`,
            ).run(
              body.workspaceTarget.handle,
              body.workspaceTarget.generation,
              receipt.commandId,
            );
        }
        if (receipt.kind === "workspace.release") {
          const body = receipt.body as {
            workspacePhase?: unknown;
            workspaceTarget?: unknown;
            result?: { dispositionId?: string };
          };

          if (
            body.workspacePhase === "completed" &&
            isWorkspaceGenerationTarget(body.workspaceTarget)
          ) {
            const { handle, generation } = body.workspaceTarget;
            const owner = db
              .prepare(
                `UPDATE workspace_execution_state SET operation_claim_id=NULL
                WHERE workspace_id=? AND generation=? AND operation_claim_id=?`,
              )
              .run(handle, generation, body.result?.dispositionId ?? null);
            const retained = state.getWorkspace(handle);

            if (
              retained &&
              state.isolation.hasWorkspaceHold(
                workspaceIsolationKey(retained.realPath),
              )
            )
              throw new SupervisorError(
                "CONFLICT",
                "A protected process still owns the workspace release",
                {
                  details: { reason: "workspace_writer_active" },
                },
              );
            const workspace = db
              .prepare(
                `UPDATE workspaces SET released_at=? WHERE id=? AND released_at IS NULL AND run_id=?`,
              )
              .run(receipt.completedAt, handle, receipt.runId);

            if (owner.changes !== 1 || workspace.changes !== 1)
              throw new SupervisorError(
                "FENCED",
                "The archive owner changed before settling release",
                { details: { reason: "stale_workspace_claim" } },
              );
          }
        }

        return emitted;
      });

      ctx.notifyCapacity();
      ctx.notifyRuntimeEventListeners(event);

      return event;
    } catch (error) {
      logAdmissionRefusal(ctx, receipt, admission, error);
      throw error;
    }
  });
}

export type ReceiptsStoreDeps = {
  reserveMcpFacade: (reservation: IsolationMcpFacadeReservation) => void;
  getHostState: () => HostState;
  appendRuntimeEvent: HostState["appendRuntimeEvent"];
};

export type ReceiptsStore = Pick<
  HostState,
  | "getReceipt"
  | "acceptedRuntimeObjectReceipts"
  | "putReceipt"
  | "updateAcceptedReceipt"
  | "producerWalletOpen"
  | "reserveProducerReceipt"
  | "bindProducerSession"
  | "closeProducerWallet"
  | "recoverReleasedSessionProcess"
  | "recoverAcceptedPromptReceipts"
  | "recoverIsolatedWorkspaceCommand"
  | "retainedReceiptCount"
  | "retireReceipt"
  | "putReceiptWithRuntimeEvent"
>;

export function createReceiptsStore(
  ctx: HostStateContext,
  deps: ReceiptsStoreDeps,
): ReceiptsStore {
  const { db, storage } = ctx;

  const putReceiptWithRuntimeEvent: HostState["putReceiptWithRuntimeEvent"] = (
    receipt: CommandReceiptRow,
    eventInput: OutboxEventInput,
    admission?: ReceiptAdmission,
    protectedApplication?: IsolationApplication,
    protectedRetirement?: IsolationRetirement,
  ) =>
    putReceiptWithRuntimeEventInStore(
      ctx,
      deps.getHostState(),
      receipt,
      eventInput,
      admission,
      protectedApplication,
      protectedRetirement,
    );

  const putReceipt: HostState["putReceipt"] = (
    row: CommandReceiptRow,
    admission?: ReceiptAdmission,
    protectedReservation?: IsolationReservation,
    mcpFacade?: IsolationMcpFacadeReservation,
  ) =>
    putReceiptInStore(
      ctx,
      deps,
      row,
      admission,
      protectedReservation,
      mcpFacade,
    );

  return {
    getReceipt(commandId) {
      return getReceiptFromDb(db, commandId);
    },
    acceptedRuntimeObjectReceipts(afterCommandId, limit) {
      return (
        db
          .prepare(
            `SELECT ${RECEIPT_COLUMNS} FROM command_receipts
             WHERE phase = 'accepted' AND host_session_id IS NOT NULL
               AND kind IN ('runtime_object.upload', 'runtime_object.delete')
               AND command_id > ? ORDER BY command_id LIMIT ?`,
          )
          .all(afterCommandId, limit) as CommandReceiptDbRow[]
      ).map(toCommandReceiptRow);
    },
    putReceipt,
    updateAcceptedReceipt(row) {
      return updateAcceptedReceipt(ctx, row);
    },
    producerWalletOpen(walletId) {
      return (
        db
          .prepare(
            "SELECT 1 FROM runtime_event_wallets WHERE wallet_id = ? AND closed = 0",
          )
          .get(walletId) !== undefined
      );
    },
    reserveProducerReceipt(row, outputBindingCount) {
      if (isProducerReservationReplay(db, row, outputBindingCount)) return;
      putReceipt(row, { kind: "producer", outputBindingCount });
    },
    bindProducerSession(walletId, hostSessionId) {
      return storage.write(() => {
        const result = db
          .prepare(
            `UPDATE runtime_event_wallets SET host_session_id = ?
        WHERE wallet_id = ? AND closed = 0 AND (host_session_id IS NULL OR host_session_id = ?)`,
          )
          .run(hostSessionId, walletId, hostSessionId);

        if (result.changes !== 1)
          throw new HostRuntimeEventError(
            "stream_identity_conflict",
            "producer session does not match its reserved wallet",
          );
      });
    },
    closeProducerWallet(walletId) {
      return storage.write(() => {
        closeProducerWallet(db, walletId);
        ctx.notifyCapacity();
      });
    },
    recoverReleasedSessionProcess(commandId) {
      if (deps.getHostState().isolation.hasCommandHold(commandId)) return 0;
      const process = db
        .prepare(
          `SELECT ${SESSION_PROCESS_COLUMNS} FROM session_process_obligations
        WHERE command_id=? AND phase='released'`,
        )
        .get(commandId) as SessionProcessObligation | undefined;

      if (!process) return 0;
      const rows = db
        .prepare(
          `SELECT command_id,run_id,kind,assignment_id,epoch,host_session_id,
        request_digest,request_schema,request_version,host_key,accepted_sequence,received_at
        FROM command_receipts WHERE phase='accepted' AND run_id=? AND assignment_id=? AND epoch=?
          AND (kind='session.create' AND command_id=? OR kind='session.prompt' AND host_session_id=?)
        ORDER BY received_at,command_id`,
        )
        .all(
          process.runId,
          process.assignmentId,
          process.epoch,
          commandId,
          process.hostSessionId,
        ) as LostReceipt[];

      for (const row of rows)
        settleLostSessionReceipt(
          ctx,
          deps,
          row,
          lostWalletFor(db, row.command_id, row.host_session_id),
          putReceiptWithRuntimeEvent,
        );
      const wallet = db
        .prepare(
          `SELECT wallet_id,run_id,assignment_id,assignment_epoch,host_session_id
        FROM runtime_event_wallets WHERE wallet_id=? AND run_id=? AND assignment_id=? AND assignment_epoch=?
          AND closed=0 AND session_ended=0`,
        )
        .get(commandId, process.runId, process.assignmentId, process.epoch) as
        LostWallet | undefined;

      if (wallet) settleLostSessionWallet(ctx, deps, wallet);

      return rows.length;
    },
    recoverAcceptedPromptReceipts() {
      let recoveredCount = 0;

      const state = deps.getHostState();
      const { isolation } = state;

      // OS boot evidence must precede lost-session and workspace settlement.
      state.retireIsolationScopesFromPriorOsBoot();
      markUnconfirmedCreateReceipts(ctx);

      // Each repair commits separately so both transient memory and the SQLite
      // write transaction are bounded even for an older receipt backlog.
      for (;;) {
        const rows = db
          .prepare(
            `SELECT command_id, run_id, kind, assignment_id, epoch,
            host_session_id, request_digest, request_schema, request_version, host_key, accepted_sequence, received_at FROM command_receipts
          WHERE phase = 'accepted' AND assignment_id IS NOT NULL AND (
            (kind = 'session.prompt' AND host_session_id IS NOT NULL) OR
            (kind='session.create' AND request_version=2 AND EXISTS (
              SELECT 1 FROM isolation_process_scopes s
              WHERE s.command_id=command_receipts.command_id AND s.owner_kind='acp_session'
                AND s.phase='retired')) OR
            EXISTS (SELECT 1 FROM runtime_event_wallets w WHERE w.closed = 0 AND
              (w.wallet_id = command_receipts.command_id OR w.host_session_id = command_receipts.host_session_id)))
            AND NOT EXISTS (SELECT 1 FROM session_process_obligations p
              WHERE p.phase<>'released' AND p.run_id=command_receipts.run_id
                AND p.assignment_id=command_receipts.assignment_id AND p.epoch=command_receipts.epoch
                AND (p.command_id=command_receipts.command_id OR p.host_session_id=command_receipts.host_session_id))
            AND NOT EXISTS (SELECT 1 FROM isolation_process_scopes s
              LEFT JOIN session_process_obligations p ON p.command_id=s.session_process_command_id
              WHERE s.phase<>'retired' AND s.run_id=command_receipts.run_id
                AND s.assignment_id=command_receipts.assignment_id AND s.epoch=command_receipts.epoch
                AND (s.command_id=command_receipts.command_id OR p.host_session_id=command_receipts.host_session_id))
          ORDER BY received_at ASC, command_id ASC LIMIT 100`,
          )
          .all() as LostReceipt[];

        if (rows.length === 0) break;
        for (const row of rows) {
          const wallet = lostWalletFor(db, row.command_id, row.host_session_id);

          settleLostSessionReceipt(
            ctx,
            deps,
            row,
            wallet,
            putReceiptWithRuntimeEvent,
          );
          recoveredCount += 1;
        }
      }
      const wallets = db
        .prepare(
          `SELECT wallet_id, run_id, assignment_id, assignment_epoch, host_session_id
        FROM runtime_event_wallets WHERE closed = 0 AND session_ended = 0`,
        )
        .all() as LostWallet[];

      for (const wallet of wallets) {
        if (
          isolation.hasCommandHold(wallet.wallet_id) ||
          db
            .prepare(
              "SELECT 1 FROM session_process_obligations WHERE command_id=? AND phase<>'released'",
            )
            .get(wallet.wallet_id)
        )
          continue;
        settleLostSessionWallet(ctx, deps, wallet);
      }

      return recoveredCount + reconcileStaleIsolationScopes(ctx, state);
    },
    recoverIsolatedWorkspaceCommand(commandId) {
      return recoverIsolatedWorkspaceCommand(
        ctx,
        deps.getHostState(),
        commandId,
      );
    },
    retainedReceiptCount() {
      const row = db
        .prepare("SELECT COUNT(*) AS n FROM command_receipts")
        .get() as { n: number };

      return Number(row.n);
    },
    retireReceipt(commandId, request) {
      return retireReceiptInStore(
        ctx,
        deps.getHostState().isolation,
        commandId,
        request,
      );
    },
    putReceiptWithRuntimeEvent,
  };
}
