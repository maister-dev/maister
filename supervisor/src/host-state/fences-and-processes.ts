import type { DatabaseSync } from "node:sqlite";
import type { HostStateContext } from "./context";
import type {
  HostState,
  RegisterSessionProcess,
  SessionProcessObligation,
} from "./types";

import { readHostProcessContext } from "../session-process-context";

import { withImmediateTransaction } from "./context";
import { HostRuntimeEventError } from "./types";

export const SESSION_PROCESS_COLUMNS = `command_id AS commandId, run_id AS runId,
  assignment_id AS assignmentId, epoch, host_session_id AS hostSessionId,
  process_group AS processGroup, process_owner_token AS processOwnerToken, phase, registered_at AS registeredAt, retired_at AS retiredAt,
  os_boot_identity AS osBootIdentity,pid_namespace AS pidNamespace,retired_os_boot_identity AS retiredOsBootIdentity`;

export function pendingSessionProcesses(
  db: DatabaseSync,
): readonly SessionProcessObligation[] {
  return db
    .prepare(
      `SELECT ${SESSION_PROCESS_COLUMNS} FROM session_process_obligations
        WHERE phase<>'released' ORDER BY registered_at,command_id`,
    )
    .all() as SessionProcessObligation[];
}

function registerSessionProcessInTx(
  ctx: HostStateContext,
  input: RegisterSessionProcess,
): void {
  const { db, hostKey, processContext, now } = ctx;
  const admitted = db
    .prepare(
      `SELECT 1 FROM command_receipts receipt
        JOIN runtime_event_wallets wallet ON wallet.wallet_id=receipt.command_id
        JOIN run_fences fence ON fence.run_id=receipt.run_id
        WHERE receipt.command_id=? AND receipt.kind='session.create' AND receipt.phase='accepted'
          AND receipt.run_id=? AND receipt.assignment_id=? AND receipt.epoch=?
          AND wallet.run_id=receipt.run_id AND wallet.assignment_id=receipt.assignment_id
          AND wallet.assignment_epoch=receipt.epoch AND wallet.closed=0
          AND (wallet.host_session_id IS NULL OR wallet.host_session_id=?)
          AND (receipt.host_session_id IS NULL OR receipt.host_session_id=?)
          AND (receipt.host_key IS NULL OR receipt.host_key=?)
          AND fence.assignment_id=receipt.assignment_id AND fence.epoch=receipt.epoch
          AND NOT EXISTS (
            SELECT 1 FROM workspaces owned JOIN workspaces physical ON physical.real_path=owned.real_path
            JOIN workspace_execution_state operation ON operation.workspace_id=physical.id
            WHERE owned.run_id=receipt.run_id AND operation.operation_claim_id IS NOT NULL
          )`,
    )
    .get(
      input.commandId,
      input.runId,
      input.assignmentId,
      input.epoch,
      input.hostSessionId,
      input.hostSessionId,
      hostKey,
    );

  if (
    !admitted ||
    !input.hostSessionId ||
    !Number.isSafeInteger(input.processGroup) ||
    input.processGroup <= 0 ||
    (process.platform === "win32") !== Boolean(input.processOwnerToken) ||
    (input.processOwnerToken !== undefined &&
      !/^[a-f0-9]{32}$/u.test(input.processOwnerToken))
  )
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "Session process registration requires its current accepted create and open producer wallet",
    );
  const existing = db
    .prepare(
      `SELECT ${SESSION_PROCESS_COLUMNS} FROM session_process_obligations WHERE command_id=?`,
    )
    .get(input.commandId) as SessionProcessObligation | undefined;

  if (existing) {
    if (
      existing.runId !== input.runId ||
      existing.assignmentId !== input.assignmentId ||
      existing.epoch !== input.epoch ||
      existing.hostSessionId !== input.hostSessionId ||
      existing.processGroup !== input.processGroup ||
      existing.processOwnerToken !== (input.processOwnerToken ?? null) ||
      existing.osBootIdentity !== processContext.osBootIdentity ||
      existing.pidNamespace !== processContext.pidNamespace ||
      existing.phase !== "registered"
    )
      throw new HostRuntimeEventError(
        "command_invariant_conflict",
        "Session process identity cannot be replaced or reactivated",
      );
  } else {
    db.prepare(
      `INSERT INTO session_process_obligations
        (command_id,run_id,assignment_id,epoch,host_session_id,process_group,phase,registered_at,retired_at,os_boot_identity,pid_namespace,process_owner_kind,process_owner_token)
        VALUES (?,?,?,?,?,?,'registered',?,NULL,?,?,?,?)`,
    ).run(
      input.commandId,
      input.runId,
      input.assignmentId,
      input.epoch,
      input.hostSessionId,
      input.processGroup,
      now().toISOString(),
      processContext.osBootIdentity,
      processContext.pidNamespace,
      input.processOwnerToken ? "win32_job" : "posix_pgid",
      input.processOwnerToken ?? null,
    );
  }
}

export type FencesAndProcessesStore = Pick<
  HostState,
  | "getFence"
  | "setFence"
  | "registerSessionProcess"
  | "outstandingWorkspaceWorkloads"
  | "pendingSessionProcesses"
  | "sessionProcessesForRun"
  | "releaseSessionProcess"
  | "releaseSessionProcessesFromPriorBoot"
>;

export function createFencesAndProcessesStore(
  ctx: HostStateContext,
): FencesAndProcessesStore {
  const { db, storage, processContext, now } = ctx;

  return {
    getFence(runId) {
      const row = db
        .prepare(
          "SELECT run_id, assignment_id, epoch, updated_at FROM run_fences WHERE run_id = ?",
        )
        .get(runId) as
        | {
            run_id: string;
            assignment_id: string;
            epoch: number;
            updated_at: string;
          }
        | undefined;

      return row
        ? {
            runId: row.run_id,
            assignmentId: row.assignment_id,
            epoch: Number(row.epoch),
            updatedAt: row.updated_at,
          }
        : null;
    },
    setFence(runId, assignmentId, epoch) {
      return storage.write(() => {
        db.prepare(
          `INSERT INTO run_fences (run_id, assignment_id, epoch, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (run_id) DO UPDATE SET
           assignment_id = excluded.assignment_id,
           epoch = excluded.epoch,
           updated_at = excluded.updated_at`,
        ).run(runId, assignmentId, epoch, now().toISOString());
      });
    },
    registerSessionProcess(input) {
      return storage.write(() =>
        withImmediateTransaction(db, () =>
          registerSessionProcessInTx(ctx, input),
        ),
      );
    },
    outstandingWorkspaceWorkloads() {
      return Boolean(
        db
          .prepare(
            `
        SELECT 1 FROM command_receipts
        WHERE kind IN ('workspace.run', 'workspace.cancel') AND (
          phase = 'accepted' OR
          (phase = 'rejected' AND json_extract(body_json, '$.workspacePhase') = 'indeterminate') OR
          (phase = 'completed' AND json_extract(body_json, '$.result.quiescence') = 'uncertain')
        ) LIMIT 1
      `,
          )
          .get(),
      );
    },
    pendingSessionProcesses() {
      return pendingSessionProcesses(db);
    },
    sessionProcessesForRun(runId) {
      return db
        .prepare(
          `SELECT ${SESSION_PROCESS_COLUMNS} FROM session_process_obligations
        WHERE run_id=? ORDER BY registered_at,command_id`,
        )
        .all(runId) as SessionProcessObligation[];
    },
    releaseSessionProcess(commandId, retiredAt) {
      return storage.write(() => {
        const existing = db
          .prepare(
            `SELECT ${SESSION_PROCESS_COLUMNS} FROM session_process_obligations WHERE command_id=?`,
          )
          .get(commandId) as SessionProcessObligation | undefined;

        if (
          !existing ||
          existing.processGroup === null ||
          !Number.isFinite(Date.parse(retiredAt))
        )
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "Session process retirement requires its known registered group and explicit retirement time",
          );
        if (existing.phase === "released") return;
        if (
          existing.osBootIdentity !== processContext.osBootIdentity ||
          existing.pidNamespace !== processContext.pidNamespace
        )
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "A different OS boot or PID namespace cannot retire a stored numeric process group",
          );
        db.prepare(
          `UPDATE session_process_obligations SET phase='released',retired_at=?
          WHERE command_id=? AND phase='registered'`,
        ).run(retiredAt, commandId);
      });
    },
    releaseSessionProcessesFromPriorBoot() {
      const current = readHostProcessContext();

      return storage.write(() =>
        Number(
          db
            .prepare(
              `UPDATE session_process_obligations
        SET phase='released',retired_at=?,retired_os_boot_identity=?
        WHERE phase<>'released' AND os_boot_identity IS NOT NULL AND os_boot_identity<>?`,
            )
            .run(
              now().toISOString(),
              current.osBootIdentity,
              current.osBootIdentity,
            ).changes,
        ),
      );
    },
  };
}
