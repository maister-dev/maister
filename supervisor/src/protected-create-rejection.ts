import type { CommandReceiptRow, HostState } from "./host-state";

import { commandReceiptPayloadV2 } from "./command-event";
import { HostRuntimeEventError } from "./host-runtime-errors";

/** Record one targetless terminal event after the original protected scope retired. */
export function persistProtectedCreateRejection(
  state: HostState,
  row: CommandReceiptRow,
): void {
  const original = state.getReceipt(row.commandId);
  const scope = state.isolation.getCommand(row.commandId);

  if (
    row.kind !== "session.create" ||
    row.phase !== "rejected" ||
    !row.completedAt ||
    scope?.owner_kind !== "acp_session" ||
    scope.phase !== "retired" ||
    scope.command_id !== row.commandId ||
    !scope.retirement_kind ||
    !scope.retirement_digest ||
    !scope.retired_at ||
    scope.applied_at !== null ||
    scope.applied_digest !== null ||
    scope.host_key !== state.hostKey ||
    scope.store_id !== state.storeId ||
    scope.request_digest !== row.requestDigest ||
    scope.run_id !== row.runId ||
    !scope.assignment_id ||
    scope.assignment_id !== row.assignmentId ||
    scope.epoch !== row.epoch ||
    original?.kind !== row.kind ||
    original.phase !== "accepted" ||
    original.hostSessionId !== row.hostSessionId ||
    original.requestDigest !== row.requestDigest ||
    original.requestSchema !== row.requestSchema ||
    original.requestVersion !== row.requestVersion ||
    original.runId !== row.runId ||
    original.assignmentId !== row.assignmentId ||
    original.epoch !== row.epoch ||
    original.hostKey !== row.hostKey ||
    row.hostKey !== state.hostKey
  )
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "Protected create rejection requires its original receipt and positive retirement",
    );
  const rejected = { ...row, phase: "rejected" } as const;

  if (row.requestVersion !== 2) {
    state.putReceipt(rejected);

    return;
  }

  if (
    row.hostSessionId !== null ||
    row.requestSchema !== "maister.command.request.v2"
  )
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "Protected create rejection requires an exact targetless v2 receipt",
    );

  state.putReceiptWithRuntimeEvent(rejected, {
    terminal: true,
    ...(state.producerWalletOpen(row.commandId)
      ? { funding: { partition: "control", walletId: row.commandId } as const }
      : {}),
    draft: {
      runId: row.runId,
      assignmentId: scope.assignment_id,
      assignmentEpoch: row.epoch,
      hostSessionId: null,
      eventType: "session.command",
      occurredAt: row.completedAt,
      payload: commandReceiptPayloadV2(row, state),
    },
  });
}
