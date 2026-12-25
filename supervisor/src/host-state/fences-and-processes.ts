import type { DatabaseSync } from "node:sqlite";
import type { IsolationProcessScope } from "../isolation-store";
import type { WorkspacesStore } from "./workspaces";
import type { HostStateContext } from "./context";
import type {
  HostState,
  RegisterSessionProcess,
  SessionProcessObligation,
} from "./types";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { workspaceIsolationKey } from "../isolation-store";
import { SupervisorError } from "../types";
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

type ProcessDependencies = Pick<
  HostState,
  "isolation" | "isolationMcpFacades"
> & {
  workspaces: Pick<
    WorkspacesStore,
    "hasActiveSessionProcessForWorkspace" | "hasActiveWorkspaceWorkload"
  >;
};

function registerSessionProcessInTx(
  ctx: HostStateContext,
  { isolation, workspaces }: ProcessDependencies,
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
  if (!input.isolation && isolation.hasCommandHold(input.commandId))
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "Protected ACP registration requires its native isolation proof",
    );
  const workspacePaths = (
    input.workspaceId
      ? (db
          .prepare(
            "SELECT DISTINCT real_path FROM workspaces WHERE id = ? AND released_at IS NULL",
          )
          .all(input.workspaceId) as Array<{ real_path: string }>)
      : (db
          .prepare(
            "SELECT DISTINCT real_path FROM workspaces WHERE run_id = ? AND released_at IS NULL",
          )
          .all(input.runId) as Array<{ real_path: string }>)
  ).map((row) => row.real_path);

  for (const realPath of workspacePaths) {
    const physicalKey = workspaceIsolationKey(realPath);

    if (!input.isolation) {
      if (isolation.hasWorkspaceHold(physicalKey))
        throw new SupervisorError(
          "CONFLICT",
          "An isolated scope still owns the workspace",
          { details: { reason: "workspace_in_use" } },
        );
    } else {
      if (
        workspaces.hasActiveSessionProcessForWorkspace(
          realPath,
          input.commandId,
        ) ||
        workspaces.hasActiveWorkspaceWorkload(physicalKey, {
          realPath,
          excludeCommandId: input.commandId,
        })
      )
        throw new SupervisorError(
          "CONFLICT",
          "Another session or workspace workload already owns this physical workspace",
          { details: { reason: "workspace_in_use" } },
        );
    }
  }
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
  if (input.isolation)
    isolation.registerInTransaction(input.isolation, input.commandId);
}

export type FencesAndProcessesStore = Pick<
  HostState,
  | "getFence"
  | "setFence"
  | "registerSessionProcess"
  | "outstandingWorkspaceWorkloads"
  | "hasUnretiredIsolationScopes"
  | "unretiredAcpScopesForRun"
  | "retireIsolationScopesFromPriorOsBoot"
  | "pendingSessionProcesses"
  | "sessionProcessesForRun"
  | "releaseSessionProcess"
  | "releaseSessionProcessesFromPriorBoot"
>;

export function createFencesAndProcessesStore(
  ctx: HostStateContext,
  deps: ProcessDependencies,
): FencesAndProcessesStore {
  const { db, storage, processContext, storeId, hostKey, now } = ctx;
  const { isolation, isolationMcpFacades } = deps;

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
          registerSessionProcessInTx(ctx, deps, input),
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
          (phase = 'rejected' AND json_extract(body_json, '$.workspacePhase') = 'indeterminate'
            AND NOT EXISTS (
              SELECT 1 FROM isolation_process_scopes s
              WHERE s.command_id = command_receipts.command_id
                AND s.owner_kind = 'workspace_command'
                AND s.phase = 'retired'
            )) OR
          (phase = 'completed' AND json_extract(body_json, '$.result.quiescence') = 'uncertain')
        ) LIMIT 1
      `,
          )
          .get(),
      );
    },
    hasUnretiredIsolationScopes() {
      return Boolean(
        db
          .prepare(
            `SELECT 1 FROM isolation_process_scopes
             WHERE store_id = ? AND host_key = ? AND phase <> 'retired'
             LIMIT 1`,
          )
          .get(storeId, hostKey) ||
        db
          .prepare(
            `SELECT 1 FROM isolation_mcp_facades f
               JOIN isolation_process_scopes p ON p.execution_id = f.parent_execution_id
               WHERE p.store_id = ? AND p.host_key = ? AND f.phase <> 'retired'
               LIMIT 1`,
          )
          .get(storeId, hostKey),
      );
    },
    unretiredAcpScopesForRun(runId) {
      return db
        .prepare(
          `SELECT * FROM isolation_process_scopes
           WHERE store_id = ? AND host_key = ? AND owner_kind = 'acp_session'
             AND run_id = ? AND phase <> 'retired'
           ORDER BY execution_id ASC`,
        )
        .all(storeId, hostKey, runId) as IsolationProcessScope[];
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
        if (isolation.hasCommandHold(commandId))
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "Protected ACP retirement requires its native isolation proof",
          );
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
    retireIsolationScopesFromPriorOsBoot() {
      const observedOsBootIdentity = processContext.osBootIdentity;
      let retired = 0;

      // 1. Retire companion MCP facades from prior OS boots FIRST so the
      //    parent-update trigger permits retiring their owning ACP scopes.
      const priorFacades = db
        .prepare(
          `SELECT f.parent_execution_id, f.execution_id, f.authority_digest
           FROM isolation_mcp_facades f
           JOIN isolation_process_scopes p ON p.execution_id = f.parent_execution_id
           WHERE p.store_id = ?
             AND p.host_key = ?
             AND p.os_boot_identity <> ?
             AND f.phase <> 'retired'
           ORDER BY f.parent_execution_id ASC`,
        )
        .all(storeId, hostKey, observedOsBootIdentity) as Array<{
        parent_execution_id: string;
        execution_id: string;
        authority_digest: string;
      }>;

      for (const facade of priorFacades) {
        isolationMcpFacades.retire({
          parentExecutionId: facade.parent_execution_id,
          executionId: facade.execution_id,
          authorityDigest: facade.authority_digest,
          kind: "os_boot_changed",
          observedOsBootIdentity,
          retirementDigest: workspaceEvidenceDigest({
            protocol: "isolation-mcp-facade-os-boot-changed.v1",
            parentExecutionId: facade.parent_execution_id,
            executionId: facade.execution_id,
            authorityDigest: facade.authority_digest,
            observedOsBootIdentity,
          }),
        });
        retired += 1;
      }

      // 2. Retire ALL non-retired isolation scopes (pending, registered,
      //    applied, retiring, held) across every owner_kind from prior OS boots.
      //    For acp_session scopes, isolation.retire() atomically releases the
      //    linked session_process_obligations row as well.
      const priorScopes = db
        .prepare(
          `SELECT execution_id, owner_kind, capability_digest, policy_digest, request_digest
           FROM isolation_process_scopes
           WHERE store_id = ?
             AND host_key = ?
             AND os_boot_identity <> ?
             AND phase <> 'retired'
           ORDER BY execution_id ASC`,
        )
        .all(storeId, hostKey, observedOsBootIdentity) as Array<{
        execution_id: string;
        owner_kind: string;
        capability_digest: string;
        policy_digest: string;
        request_digest: string;
      }>;

      for (const scope of priorScopes) {
        isolation.retire({
          executionId: scope.execution_id,
          capabilityDigest: scope.capability_digest,
          policyDigest: scope.policy_digest,
          requestDigest: scope.request_digest,
          kind: "os_boot_changed",
          observedOsBootIdentity,
          retirementDigest: workspaceEvidenceDigest({
            protocol: "isolation-scope-os-boot-changed.v1",
            ownerKind: scope.owner_kind,
            executionId: scope.execution_id,
            capabilityDigest: scope.capability_digest,
            policyDigest: scope.policy_digest,
            requestDigest: scope.request_digest,
            observedOsBootIdentity,
          }),
        });
        retired += 1;
      }

      return retired;
    },
    releaseSessionProcessesFromPriorBoot() {
      const current = readHostProcessContext();

      return storage.write(() =>
        Number(
          db
            .prepare(
              `UPDATE session_process_obligations
        SET phase='released',retired_at=?,retired_os_boot_identity=?
        WHERE phase<>'released' AND os_boot_identity IS NOT NULL AND os_boot_identity<>?
          AND NOT EXISTS (SELECT 1 FROM isolation_process_scopes s
            WHERE s.command_id=session_process_obligations.command_id AND s.phase<>'retired')`,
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
