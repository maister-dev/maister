import type { HostStateContext } from "./context";
import type { HostState } from "./types";

import {
  WORKSPACE_COMMAND_SCHEMA,
  WORKSPACE_RUN_OPERATION,
  isWorkspaceGenerationTarget,
  workspaceEvidenceDigest,
} from "../../../runtime/workspace-prepare";

import { isUnconfirmedWorkspaceReceipt } from "./types";

export function reconcileStaleIsolationScopes(
  { db, storeId, hostKey, bootId, now }: HostStateContext,
  state: HostState,
): number {
  const { isolation, isolationMcpFacades } = state;
  let recoveredCount = 0;

  // Hold ALL stale-boot non-retired pending isolation scopes (and companion
  // MCP facades) on the same OS boot. Prior-OS-boot scopes were already
  // retired above by retireIsolationScopesFromPriorOsBoot(). Never fabricate
  // no_start when a native launch may have started before restart.
  const staleBootPendingFacades = db
    .prepare(
      `SELECT f.parent_execution_id, f.execution_id, f.authority_digest
       FROM isolation_mcp_facades f
       JOIN isolation_process_scopes p ON p.execution_id = f.parent_execution_id
       WHERE p.store_id = ?
         AND p.host_key = ?
         AND p.supervisor_boot_id <> ?
         AND f.phase = 'pending'
       ORDER BY f.parent_execution_id ASC`,
    )
    .all(storeId, hostKey, bootId) as Array<{
    parent_execution_id: string;
    execution_id: string;
    authority_digest: string;
  }>;

  for (const staleFacade of staleBootPendingFacades) {
    isolationMcpFacades.hold({
      parentExecutionId: staleFacade.parent_execution_id,
      executionId: staleFacade.execution_id,
      authorityDigest: staleFacade.authority_digest,
    });
  }

  const staleBootPendingScopes = db
    .prepare(
      `SELECT execution_id, capability_digest, policy_digest, request_digest
       FROM isolation_process_scopes
       WHERE store_id = ?
         AND host_key = ?
         AND phase = 'pending'
         AND registered_at IS NULL
         AND supervisor_boot_id <> ?
       ORDER BY execution_id ASC`,
    )
    .all(storeId, hostKey, bootId) as Array<{
    execution_id: string;
    capability_digest: string;
    policy_digest: string;
    request_digest: string;
  }>;

  for (const stale of staleBootPendingScopes) {
    isolation.hold({
      executionId: stale.execution_id,
      capabilityDigest: stale.capability_digest,
      policyDigest: stale.policy_digest,
      requestDigest: stale.request_digest,
      reason: "scope_unverified",
      nextRetryAt: now().toISOString(),
    });
  }

  for (;;) {
    const workspaceRows = db
      .prepare(
        `SELECT r.command_id
         FROM command_receipts r
         JOIN isolation_process_scopes s ON s.command_id = r.command_id
         WHERE r.kind = 'workspace.run'
           AND r.request_schema = ?
           AND (r.phase = 'accepted' OR (r.phase = 'rejected' AND json_extract(r.body_json, '$.workspacePhase') = 'indeterminate'))
           AND s.owner_kind = 'workspace_command'
           AND s.phase = 'retired'
         ORDER BY r.received_at ASC, r.command_id ASC
         LIMIT 100`,
      )
      .all(WORKSPACE_COMMAND_SCHEMA) as Array<{ command_id: string }>;

    if (workspaceRows.length === 0) break;
    let settledAny = false;

    for (const { command_id: commandId } of workspaceRows) {
      if (state.recoverIsolatedWorkspaceCommand(commandId)) {
        recoveredCount += 1;
        settledAny = true;
      }
    }
    if (!settledAny) break;
  }

  return recoveredCount;
}

export function recoverIsolatedWorkspaceCommand(
  { hostKey, bootId, processContext, now }: HostStateContext,
  state: HostState,
  commandId: string,
): boolean {
  const { isolation } = state;
  const row = state.getReceipt(commandId);

  if (
    !row ||
    row.kind !== "workspace.run" ||
    row.requestSchema !== WORKSPACE_COMMAND_SCHEMA ||
    row.assignmentId === null ||
    row.requestDigest === null ||
    (row.phase !== "accepted" && !isUnconfirmedWorkspaceReceipt(row))
  )
    return false;

  let scope = isolation.getCommand(commandId);

  if (
    !scope ||
    scope.owner_kind !== "workspace_command" ||
    scope.run_id !== row.runId ||
    scope.assignment_id !== row.assignmentId ||
    scope.epoch !== row.epoch ||
    scope.request_digest !== row.requestDigest ||
    scope.host_key !== hostKey ||
    scope.workspace_handle === null ||
    scope.workspace_generation === null
  )
    return false;

  if (
    scope.phase !== "retired" &&
    scope.os_boot_identity !== processContext.osBootIdentity
  ) {
    state.retireIsolationScopesFromPriorOsBoot();
    scope = isolation.getCommand(commandId);
  } else if (
    scope.phase === "pending" &&
    scope.registered_at === null &&
    scope.supervisor_boot_id !== bootId
  ) {
    // A new supervisor boot on the same OS boot cannot prove that native
    // bootstrap never ran. Hold the scope until positive retirement proof
    // or an authoritative OS reboot.
    isolation.hold({
      executionId: scope.execution_id,
      capabilityDigest: scope.capability_digest,
      policyDigest: scope.policy_digest,
      requestDigest: scope.request_digest,
      reason: "scope_unverified",
      nextRetryAt: now().toISOString(),
    });

    return false;
  }

  if (!scope || scope.phase !== "retired" || !scope.retirement_kind)
    return false;
  if (
    scope.retirement_kind !== "os_boot_changed" &&
    (scope.applied_at !== null || scope.applied_digest !== null)
  )
    return false;

  const workspaceHandle = scope.workspace_handle;
  const workspaceGeneration = scope.workspace_generation;

  if (workspaceHandle === null || workspaceGeneration === null) return false;

  const existingBody =
    row.body && typeof row.body === "object"
      ? (row.body as {
          workspaceTarget?: unknown;
          sourceDigest?: string | null;
          workspaceProcess?: unknown;
        })
      : undefined;

  if (
    scope.retirement_kind === "no_start" &&
    existingBody?.workspaceProcess !== undefined
  )
    return false;
  const workspaceTarget = isWorkspaceGenerationTarget(
    existingBody?.workspaceTarget,
  )
    ? existingBody.workspaceTarget
    : {
        kind: "workspace" as const,
        handle: workspaceHandle,
        generation: workspaceGeneration,
      };
  const refusal =
    scope.retirement_kind === "no_start"
      ? {
          code: "PRECONDITION",
          message: "Workspace preparation was refused",
          details: { reason: "isolation_unavailable" },
        }
      : {
          code: "EXECUTOR_UNAVAILABLE",
          message: "Workspace workload was interrupted before completion",
          details: { reason: "effect_unconfirmed" },
        };
  const outcomeSha256 = workspaceEvidenceDigest({ refusal });
  const completedAt = now().toISOString();
  const provedProcessRetired =
    scope.retirement_kind === "scope_empty" ||
    scope.retirement_kind === "os_boot_changed";

  const assignmentId = row.assignmentId;

  state.putReceiptWithRuntimeEvent(
    {
      ...row,
      hostKey: row.hostKey ?? scope.host_key,
      phase: "rejected",
      completedAt,
      body: {
        refusal,
        sourceDigest: existingBody?.sourceDigest ?? null,
        ...(isUnconfirmedWorkspaceReceipt(row) && row.eventId
          ? { priorWorkspaceReceipt: row }
          : {}),
        workspacePhase: "rejected",
        outcomeSha256,
        workspaceTarget,
        ...(existingBody?.workspaceProcess !== undefined
          ? {
              workspaceProcess: existingBody.workspaceProcess,
              ...(provedProcessRetired
                ? { workspaceProcessRetired: true }
                : {}),
            }
          : {}),
      },
    },
    {
      terminal: true,
      draft: {
        runId: row.runId,
        assignmentId,
        assignmentEpoch: row.epoch,
        hostSessionId: null,
        eventType: "workspace.command.terminal",
        occurredAt: completedAt,
        payload: {
          operationId: WORKSPACE_RUN_OPERATION,
          target: workspaceTarget,
          owner: {
            kind: "assignment",
            hostKey: scope.host_key,
            runId: row.runId,
            assignmentId,
            assignmentEpoch: row.epoch,
          },
          commandId: row.commandId,
          requestSha256: scope.request_digest,
          phase: "rejected",
          outcomeSha256,
        },
      },
    },
  );

  return true;
}
