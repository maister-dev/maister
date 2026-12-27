import type { WorkspaceInputObject } from "../../../runtime/workspace-prepare";
import type {
  IsolationApplication,
  IsolationProcessScope,
  IsolationRetirement,
} from "../isolation-store";
import type { HostStateContext } from "./context";
import type {
  AppendRuntimeEventInput,
  CommandReceiptRow,
  HostState,
  OutboxEventInput,
} from "./types";

import {
  WORKSPACE_RUN_OPERATION,
  isWorkspaceTerminalPayload,
  workspaceEvidenceDigest,
} from "../../../runtime/workspace-prepare";
import { commandReceiptPayloadV2 } from "../command-event";
import {
  ProtectedSessionCreatedPayloadSchema,
  ProtectedSessionCreateResultSchema,
} from "../runtime-events";

import {
  appendRuntimeEventInTransaction,
  hasIsolationApplication,
} from "./outbox";
import { HostRuntimeEventError } from "./types";

function verifyWorkspaceOutputs(
  state: HostState,
  receipt: CommandReceiptRow,
  events: readonly AppendRuntimeEventInput[],
): void {
  const body = receipt.body as {
    result?: { objects?: readonly WorkspaceInputObject[] };
  };
  const objects = body.result?.objects ?? [];
  const remaining = new Map(
    objects.map(({ objectId, sha256 }) => [objectId, sha256]),
  );
  const mismatch = () =>
    new HostRuntimeEventError(
      "command_invariant_conflict",
      "Workspace sealed output differs from the terminal receipt",
    );

  if (remaining.size !== objects.length || events.length !== remaining.size)
    throw mismatch();
  for (const { draft } of events) {
    const { objectId } = draft.payload as { objectId?: string };
    const row = objectId && state.getRuntimeObject(objectId);

    if (
      !row ||
      row.state !== "available" ||
      remaining.get(row.id) !== row.sha256 ||
      row.runId !== receipt.runId ||
      row.assignmentId !== receipt.assignmentId ||
      row.assignmentEpoch !== receipt.epoch ||
      row.hostSessionId !== null ||
      draft.eventType !== "runtime_object.available" ||
      draft.hostSessionId !== null ||
      draft.runId !== row.runId ||
      draft.assignmentId !== row.assignmentId ||
      draft.assignmentEpoch !== row.assignmentEpoch ||
      workspaceEvidenceDigest(draft.payload) !==
        workspaceEvidenceDigest({
          objectId: row.id,
          kind: row.kind,
          logicalName: row.logicalName,
          mimeType: row.mimeType,
          sizeBytes: row.sizeBytes,
          sha256: row.sha256,
          generation: row.generation,
          retentionClass: row.retentionClass,
          state: row.state,
          sealedAt: row.sealedAt,
          expiresAt: row.expiresAt,
          workspaceWorkloadCommandId: receipt.commandId,
        })
    )
      throw mismatch();
    remaining.delete(row.id);
  }
}

function matchesWorkspaceTerminal(
  scope: IsolationProcessScope,
  receipt: CommandReceiptRow,
  { draft }: OutboxEventInput,
): boolean {
  const { payload } = draft;
  const body = receipt.body as {
    workspacePhase?: string;
    outcomeSha256?: string;
    result?: unknown;
    refusal?: unknown;
    condition?: unknown;
  } | null;

  if (
    !body ||
    !isWorkspaceTerminalPayload(payload) ||
    payload.outcomeSha256 !== body.outcomeSha256 ||
    (body.workspacePhase !== undefined && body.workspacePhase !== payload.phase)
  )
    return false;
  if (payload.phase === "completed") {
    if (
      receipt.phase !== "completed" ||
      body.refusal !== undefined ||
      body.condition !== undefined ||
      payload.outcomeSha256 !== workspaceEvidenceDigest({ result: body.result })
    )
      return false;
  } else if (payload.phase === "indeterminate") {
    if (
      receipt.phase !== "rejected" ||
      body.workspacePhase !== "indeterminate" ||
      body.condition !== "effect_unconfirmed" ||
      body.result !== undefined ||
      body.refusal !== undefined ||
      payload.outcomeSha256 !==
        workspaceEvidenceDigest({ condition: body.condition })
    )
      return false;
  } else if (
    receipt.phase !== "rejected" ||
    body.result !== undefined ||
    body.condition !== undefined ||
    body.refusal === undefined ||
    payload.outcomeSha256 !== workspaceEvidenceDigest({ refusal: body.refusal })
  )
    return false;

  return (
    receipt.kind === "workspace.run" &&
    receipt.requestDigest === scope.request_digest &&
    receipt.runId === scope.run_id &&
    receipt.assignmentId === scope.assignment_id &&
    receipt.epoch === scope.epoch &&
    receipt.hostKey === scope.host_key &&
    receipt.hostSessionId === null &&
    draft.eventType === "workspace.command.terminal" &&
    draft.hostSessionId === null &&
    draft.runId === receipt.runId &&
    draft.assignmentId === receipt.assignmentId &&
    draft.assignmentEpoch === receipt.epoch &&
    payload.operationId === WORKSPACE_RUN_OPERATION &&
    payload.target.kind === "workspace" &&
    payload.target.handle === scope.workspace_handle &&
    payload.target.generation === scope.workspace_generation &&
    payload.owner.kind === "assignment" &&
    payload.owner.hostKey === scope.host_key &&
    payload.owner.runId === scope.run_id &&
    payload.owner.assignmentId === scope.assignment_id &&
    payload.owner.assignmentEpoch === scope.epoch &&
    payload.commandId === receipt.commandId &&
    payload.requestSha256 === scope.request_digest
  );
}

function appliedEvidenceForEvent(
  scope: IsolationProcessScope,
  receipt: CommandReceiptRow,
  event: OutboxEventInput,
  expectedDigest: string,
): unknown {
  const body = receipt.body as {
    result?: { isolationApplied?: unknown };
    outcomeSha256?: string;
  } | null;
  const draft = event.draft;

  if (
    draft.runId === receipt.runId &&
    draft.assignmentId === receipt.assignmentId &&
    draft.assignmentEpoch === receipt.epoch
  ) {
    if (scope.owner_kind === "workspace_command") {
      if (
        matchesWorkspaceTerminal(scope, receipt, event) &&
        body?.result?.isolationApplied !== undefined &&
        workspaceEvidenceDigest(body.result.isolationApplied) === expectedDigest
      )
        return body.result.isolationApplied;
    } else if (
      scope.owner_kind === "acp_session" &&
      draft.eventType === "session.created"
    ) {
      const result = ProtectedSessionCreateResultSchema.safeParse(receipt.body);
      const created = ProtectedSessionCreatedPayloadSchema.safeParse(
        draft.payload,
      );

      if (
        result.success &&
        created.success &&
        receipt.kind === "session.create" &&
        receipt.httpStatus === 201 &&
        receipt.requestDigest === scope.request_digest &&
        receipt.hostKey === scope.host_key &&
        receipt.hostSessionId === null &&
        draft.hostSessionId === result.data.sessionId &&
        created.data.createdByCommandId === receipt.commandId &&
        created.data.acpSessionId === result.data.acpSessionId &&
        created.data.steeringSupported === result.data.steeringSupported &&
        workspaceEvidenceDigest(result.data.isolationApplied) ===
          expectedDigest &&
        workspaceEvidenceDigest(created.data.isolationApplied) ===
          expectedDigest
      )
        return result.data.isolationApplied;
    }
  }
  throw new HostRuntimeEventError(
    "command_invariant_conflict",
    "The runtime event must carry the exact applied isolation evidence",
  );
}

/** Validate the immutable receipt, reserve native evidence, and publish sealed outputs inside one transaction. */
export function applyReceiptIsolation(
  { db, limits, hostKey, bootId, now }: HostStateContext,
  state: HostState,
  receipt: CommandReceiptRow,
  eventInput: OutboxEventInput,
  protectedApplication?: IsolationApplication,
  protectedRetirement?: IsolationRetirement,
): Readonly<{ protectedCreation: boolean; endsSession: boolean }> {
  const { isolation } = state;
  const protectedScope = isolation.getCommand(receipt.commandId);
  const protectedCreation =
    protectedScope?.owner_kind === "acp_session" &&
    receipt.phase === "completed";
  const protectedRejection =
    protectedScope?.owner_kind === "acp_session" &&
    receipt.kind === "session.create" &&
    receipt.requestVersion === 2 &&
    receipt.phase === "rejected";

  if (
    protectedRejection &&
    (protectedScope.phase !== "retired" ||
      state.getReceipt(receipt.commandId)?.phase !== "accepted" ||
      eventInput.draft.eventType !== "session.command" ||
      eventInput.draft.hostSessionId !== null ||
      eventInput.draft.runId !== receipt.runId ||
      eventInput.draft.assignmentId !== receipt.assignmentId ||
      eventInput.draft.assignmentEpoch !== receipt.epoch ||
      workspaceEvidenceDigest(eventInput.draft.payload) !==
        workspaceEvidenceDigest(commandReceiptPayloadV2(receipt, state)))
  )
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "Protected create rejection requires original retirement and canonical event evidence",
    );

  if (
    receipt.kind === "session.create" &&
    hasIsolationApplication(receipt.body) &&
    !protectedCreation
  )
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "Unprotected session receipt cannot carry isolation evidence",
    );
  if (
    protectedCreation &&
    (!protectedApplication ||
      state.getReceipt(receipt.commandId)?.phase !== "accepted")
  )
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "Protected ACP creation requires the original accepted receipt and application",
    );
  if (
    protectedApplication &&
    (receipt.phase !== "completed" ||
      protectedScope?.execution_id !== protectedApplication.executionId)
  )
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "Isolation application requires its own completed receipt",
    );
  const workspaceBody = receipt.body as {
    result?: { isolationApplied?: unknown; quiescence?: unknown };
    workspacePhase?: string;
  } | null;
  const protectedWorkspace = protectedScope?.owner_kind === "workspace_command";

  if (
    receipt.kind === "workspace.run" &&
    !protectedWorkspace &&
    workspaceBody?.result?.isolationApplied !== undefined
  )
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "Unprotected workspace receipt cannot carry isolation evidence",
    );
  if (
    protectedRetirement &&
    (!protectedWorkspace ||
      protectedRetirement.executionId !== protectedScope.execution_id ||
      state.getReceipt(receipt.commandId)?.phase !== "accepted" ||
      (receipt.phase === "completed"
        ? !protectedApplication ||
          workspaceBody?.result?.quiescence !== "proved"
        : receipt.phase !== "rejected" ||
          protectedRetirement.kind === "os_boot_changed"))
  )
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "Workspace retirement requires its own accepted command and terminal evidence",
    );
  if (
    protectedWorkspace &&
    !protectedRetirement &&
    protectedScope.phase !== "retired" &&
    (workspaceBody?.result?.quiescence === "proved" ||
      workspaceBody?.workspacePhase === "rejected")
  )
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "Settled protected workspace requires native retirement",
    );
  if (protectedScope && receipt.phase === "completed") {
    const expectedDigest =
      protectedApplication?.appliedDigest ?? protectedScope.applied_digest;

    if (expectedDigest === null)
      throw new HostRuntimeEventError(
        "command_invariant_conflict",
        "Protected completion requires its applied isolation evidence",
      );
    const evidence = appliedEvidenceForEvent(
      protectedScope,
      receipt,
      eventInput,
      expectedDigest,
    );

    if (protectedApplication)
      isolation.applyInTransaction(
        protectedApplication,
        evidence,
        protectedRetirement,
      );
  } else if (protectedRetirement && protectedScope) {
    if (!matchesWorkspaceTerminal(protectedScope, receipt, eventInput))
      throw new HostRuntimeEventError(
        "command_invariant_conflict",
        "Workspace rejection requires the original terminal event",
      );
    isolation.retireInTransaction(protectedRetirement);
  } else if (
    protectedWorkspace &&
    receipt.phase === "rejected" &&
    protectedScope.phase === "retired" &&
    workspaceBody?.workspacePhase === "rejected"
  ) {
    if (!matchesWorkspaceTerminal(protectedScope, receipt, eventInput))
      throw new HostRuntimeEventError(
        "command_invariant_conflict",
        "Workspace rejection requires the original terminal event",
      );
  }
  const outputs =
    "workspaceOutputs" in eventInput ? (eventInput.workspaceOutputs ?? []) : [];

  if (
    protectedWorkspace &&
    receipt.phase === "completed" &&
    protectedRetirement
  ) {
    verifyWorkspaceOutputs(state, receipt, outputs);
    for (const output of outputs)
      appendRuntimeEventInTransaction(db, {
        limits,
        hostKey,
        bootId,
        now,
        input: output,
      });
  } else if (outputs.length) {
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "Only retired workspace commands can publish staged outputs",
    );
  }

  const quiescence = (
    receipt.body as {
      details?: {
        sessionCreateQuiescence?: { version?: number; process?: string };
      };
    } | null
  )?.details?.sessionCreateQuiescence;

  return {
    protectedCreation,
    endsSession:
      protectedRejection &&
      (protectedScope.retirement_kind === "no_start" ||
        (quiescence?.version === 1 && quiescence.process === "terminated")),
  };
}
