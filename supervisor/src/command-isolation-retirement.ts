import type {
  IsolationOwner,
  IsolationRetirement,
  IsolationTarget,
} from "../../runtime/execution-isolation";
import type {
  CommandReceiptRow,
  HostState,
  SessionProcessObligation,
} from "./host-state";
import type { IsolationProcessScope } from "./isolation-store";

import { ZodError } from "zod";

import { canonicalCommandJson } from "../../runtime/command-json";
import {
  parseIsolationApplied,
  parseIsolationRetirement,
} from "../../runtime/execution-isolation";
import {
  isWorkspaceGenerationTarget,
  WORKSPACE_COMMAND_SCHEMA,
  workspaceEvidenceDigest,
} from "../../runtime/workspace-prepare";

import { ProtectedSessionCreateResultSchema } from "./runtime-events";

function processAgrees(
  scope: IsolationProcessScope,
  process: SessionProcessObligation | undefined,
): boolean {
  const {
    registered_at: registered,
    native_scope_key: nativeKey,
    session_process_command_id: commandId,
  } = scope;

  if (!registered)
    return (
      nativeKey === null &&
      commandId === null &&
      (process === undefined ||
        (process.phase === "released" && process.processGroup === null))
    );

  return Boolean(
    nativeKey &&
    commandId === scope.command_id &&
    process &&
    process.phase === "released" &&
    process.processGroup !== null &&
    process.hostSessionId &&
    process.runId === scope.run_id &&
    process.assignmentId === scope.assignment_id &&
    process.epoch === scope.epoch &&
    process.osBootIdentity === scope.os_boot_identity &&
    process.pidNamespace === scope.pid_namespace &&
    process.retiredAt === scope.retired_at &&
    process.retiredOsBootIdentity === scope.retired_os_boot_identity,
  );
}

/** Project positive scope retirement separately from the original receipt body. */
export function readCommandIsolationRetirement(
  state: HostState,
  receipt: CommandReceiptRow,
): IsolationRetirement | undefined {
  if (
    receipt.kind !== "session.create" ||
    receipt.requestVersion !== 2 ||
    receipt.hostSessionId !== null ||
    receipt.requestSchema !== "maister.command.request.v2"
  )
    return;
  const scope = state.isolation.getCommand(receipt.commandId);

  if (!scope) {
    if (receipt.phase !== "rejected" || !receipt.assignmentId) return;
    const rawPreLaunch = (
      receipt.body as { _preLaunchNoStartRetirement?: unknown } | null
    )?._preLaunchNoStartRetirement;

    if (!rawPreLaunch) return;
    if (
      state
        .sessionProcessesForRun(receipt.runId)
        .some(({ commandId }) => commandId === receipt.commandId)
    )
      return;
    try {
      const proof = parseIsolationRetirement(rawPreLaunch);

      if (
        proof.reason === "no_start" &&
        proof.executionId === undefined &&
        proof.owner.kind === "acp_session" &&
        proof.owner.commandId === receipt.commandId &&
        proof.owner.runId === receipt.runId &&
        proof.owner.assignmentId === receipt.assignmentId &&
        proof.owner.assignmentEpoch === receipt.epoch &&
        proof.target.hostKey === state.hostKey &&
        proof.target.storeId === state.storeId
      )
        return proof;
    } catch {
      return;
    }

    return;
  }

  if (
    scope.phase !== "retired" ||
    scope.owner_kind !== "acp_session" ||
    !matchesCommandScope(scope, state, receipt) ||
    !scope.assignment_id ||
    !scope.workspace_handle ||
    scope.workspace_generation === null ||
    !scope.retirement_kind ||
    !scope.retired_at ||
    !scope.retirement_digest
  )
    return;
  const { retirement_kind: kind } = scope;

  if (
    (kind === "scope_empty" && !scope.registered_at) ||
    (kind === "no_start" &&
      (scope.registered_at || scope.applied_at || scope.applied_digest)) ||
    (kind === "os_boot_changed"
      ? !scope.retired_os_boot_identity ||
        scope.retired_os_boot_identity === scope.os_boot_identity
      : scope.retired_os_boot_identity !== null)
  )
    return;
  const process = state
    .sessionProcessesForRun(receipt.runId)
    .find(({ commandId }) => commandId === receipt.commandId);

  if (!processAgrees(scope, process)) return;
  const binding = state.protectedSessionHomes.readBinding(receipt.commandId);
  const application = ProtectedSessionCreateResultSchema.safeParse(
    receipt.body,
  );
  const applied = application.success
    ? application.data.isolationApplied
    : undefined;
  const slot =
    binding?.slot ??
    scope.acp_slot ??
    (applied?.owner.kind === "acp_session" ? applied.owner.slot : undefined);

  if (
    !slot ||
    (binding?.hostSessionId && binding.hostSessionId !== process?.hostSessionId)
  )
    return;
  const owner = {
    kind: "acp_session",
    commandId: receipt.commandId,
    runId: receipt.runId,
    assignmentId: scope.assignment_id,
    assignmentEpoch: receipt.epoch,
    slot,
  } as const;
  const target: IsolationTarget = {
    hostKey: scope.host_key,
    storeId: scope.store_id,
    bootId: scope.supervisor_boot_id,
    capabilityDigest: scope.capability_digest,
    workspace: {
      id: scope.workspace_handle,
      generation: scope.workspace_generation,
    },
  };

  if (receipt.phase === "completed") {
    if (
      receipt.httpStatus !== 201 ||
      !receipt.eventId ||
      !receipt.completedAt ||
      !scope.applied_at ||
      !scope.applied_digest ||
      !process?.hostSessionId
    )
      return;
    if (scope.compacted_at) {
      if (
        (scope.driver !== "linux_bwrap" && !binding?.hostSessionId) ||
        canonicalCommandJson(receipt.body) !==
          canonicalCommandJson({ retired: true })
      )
        return;
    } else if (
      !applied ||
      applied.hostSessionId !== process.hostSessionId ||
      applied.executionId !== scope.execution_id ||
      applied.driver !== scope.driver ||
      applied.policyDigest !== scope.policy_digest ||
      applied.authorityDigest !== scope.authority_digest ||
      canonicalCommandJson(applied.owner) !== canonicalCommandJson(owner) ||
      canonicalCommandJson(applied.target) !== canonicalCommandJson(target) ||
      workspaceEvidenceDigest(applied) !== scope.applied_digest
    )
      return;
  } else if (scope.applied_at || scope.applied_digest || applied) {
    return;
  }

  return projectRetirement(
    scope,
    owner,
    target,
    kind,
    scope.retired_at,
    scope.retirement_digest,
  );
}

function matchesCommandScope(
  scope: IsolationProcessScope,
  state: HostState,
  receipt: CommandReceiptRow,
): boolean {
  return (
    scope.command_id === receipt.commandId &&
    scope.operation_id === null &&
    scope.host_key === state.hostKey &&
    scope.host_key === receipt.hostKey &&
    scope.store_id === state.storeId &&
    scope.run_id === receipt.runId &&
    scope.assignment_id === receipt.assignmentId &&
    scope.epoch === receipt.epoch &&
    scope.request_digest === receipt.requestDigest
  );
}

function projectRetirement(
  scope: IsolationProcessScope,
  owner: IsolationOwner,
  target: IsolationTarget,
  kind: NonNullable<IsolationProcessScope["retirement_kind"]>,
  observedAt: string,
  evidenceDigest: string,
): IsolationRetirement | undefined {
  try {
    return parseIsolationRetirement({
      version: 1,
      owner,
      target,
      policyDigest: scope.policy_digest,
      reason: kind === "os_boot_changed" ? "boot_changed" : kind,
      ...(kind === "no_start" ? {} : { executionId: scope.execution_id }),
      evidenceDigest,
      observedAt,
    });
  } catch (error) {
    if (error instanceof ZodError) return undefined;
    throw error;
  }
}

/** Read the original workspace scope independently of current workspace ownership. */
export function readWorkspaceIsolationRetirement(
  state: HostState,
  receipt: CommandReceiptRow,
): IsolationRetirement | undefined {
  if (
    receipt.kind !== "workspace.run" ||
    receipt.requestVersion !== 1 ||
    receipt.requestSchema !== WORKSPACE_COMMAND_SCHEMA ||
    receipt.hostSessionId !== null ||
    receipt.phase === "accepted" ||
    !receipt.eventId ||
    !receipt.completedAt
  )
    return;

  const scope = state.isolation.getCommand(receipt.commandId);
  const body = receipt.body as {
    workspaceTarget?: unknown;
    workspacePhase?: unknown;
    result?: { isolationApplied?: unknown; quiescence?: unknown };
    outcomeSha256?: unknown;
    refusal?: {
      code?: unknown;
      message?: unknown;
      details?: { reason?: unknown };
    };
    condition?: unknown;
  } | null;
  const workspace = body?.workspaceTarget;
  const compacted = scope?.compacted_at !== null && scope?.compacted_at !== undefined;

  if (
    !scope ||
    scope.owner_kind !== "workspace_command" ||
    scope.phase !== "retired" ||
    !matchesCommandScope(scope, state, receipt) ||
    !scope.assignment_id ||
    scope.session_process_command_id !== null ||
    !scope.workspace_handle ||
    scope.workspace_generation === null ||
    (!compacted &&
      (!isWorkspaceGenerationTarget(workspace) ||
        workspace.handle !== scope.workspace_handle ||
        workspace.generation !== scope.workspace_generation)) ||
    !scope.retirement_kind ||
    !scope.retired_at ||
    !scope.retirement_digest
  )
    return;

  const { retirement_kind: kind } = scope;

  if (
    (kind === "scope_empty" &&
      (!scope.registered_at || !scope.native_scope_key)) ||
    (kind === "no_start" &&
      (scope.registered_at ||
        scope.native_scope_key ||
        scope.applied_at ||
        scope.applied_digest)) ||
    (kind === "os_boot_changed"
      ? !scope.retired_os_boot_identity ||
        scope.retired_os_boot_identity === scope.os_boot_identity
      : scope.retired_os_boot_identity !== null)
  )
    return;

  const owner = {
    kind: "workspace_command",
    commandId: receipt.commandId,
    runId: receipt.runId,
    assignmentId: scope.assignment_id,
    assignmentEpoch: receipt.epoch,
  } as const;
  const target: IsolationTarget = {
    hostKey: scope.host_key,
    storeId: scope.store_id,
    bootId: scope.supervisor_boot_id,
    capabilityDigest: scope.capability_digest,
    workspace: {
      id: scope.workspace_handle,
      generation: scope.workspace_generation,
    },
  };

  if (!body) return;
  if (compacted) {
    if (canonicalCommandJson(receipt.body) !== canonicalCommandJson({ retired: true }))
      return;
    if (receipt.phase === "completed") {
      if (kind !== "scope_empty" || !scope.applied_at || !scope.applied_digest)
        return;
    } else if (scope.applied_at || scope.applied_digest) {
      return;
    }

    return projectRetirement(
      scope,
      owner,
      target,
      kind,
      scope.retired_at,
      scope.retirement_digest,
    );
  }
  if (receipt.phase === "completed") {
    if (
      body.workspacePhase !== "completed" ||
      kind !== "scope_empty" ||
      body.result?.quiescence !== "proved" ||
      body.refusal !== undefined ||
      body.condition !== undefined ||
      !scope.applied_at ||
      !scope.applied_digest ||
      body.outcomeSha256 !== workspaceEvidenceDigest({ result: body.result })
    )
      return;

    try {
      const applied = parseIsolationApplied(body.result.isolationApplied);

      if (
        applied.executionId !== scope.execution_id ||
        applied.driver !== scope.driver ||
        applied.policyDigest !== scope.policy_digest ||
        applied.authorityDigest !== scope.authority_digest ||
        canonicalCommandJson(applied.owner) !== canonicalCommandJson(owner) ||
        canonicalCommandJson(applied.target) !== canonicalCommandJson(target) ||
        workspaceEvidenceDigest(applied) !== scope.applied_digest
      )
        return;
    } catch (error) {
      if (error instanceof ZodError) return undefined;
      throw error;
    }
  } else {
    if (body.result !== undefined || scope.applied_at || scope.applied_digest)
      return;
    if (body.workspacePhase === "rejected") {
      if (
        body.condition !== undefined ||
        typeof body.refusal?.code !== "string" ||
        typeof body.refusal.message !== "string" ||
        typeof body.refusal.details?.reason !== "string" ||
        body.outcomeSha256 !==
          workspaceEvidenceDigest({ refusal: body.refusal })
      )
        return;
    } else if (
      body.workspacePhase !== "indeterminate" ||
      body.refusal !== undefined ||
      (body.condition !== "effect_unconfirmed" &&
        body.condition !== "quiescence_unconfirmed") ||
      body.outcomeSha256 !==
        workspaceEvidenceDigest({ condition: body.condition })
    )
      return;
  }

  return projectRetirement(
    scope,
    owner,
    target,
    kind,
    scope.retired_at,
    scope.retirement_digest,
  );
}
