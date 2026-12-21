import type { HostState } from "./host-state";
import type { RegistryEntry } from "./registry";

import { ZodError } from "zod";

import { parseIsolationBinding } from "../../runtime/execution-isolation";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { workspaceIsolationKey } from "./isolation-store";
import { ProtectedSessionCreateResultSchema } from "./runtime-events";
import { SupervisorError } from "./types";

function unavailable(): never {
  throw new SupervisorError(
    "PRECONDITION",
    "This session requires a current verified isolation binding",
    { details: { reason: "isolation_unavailable" } },
  );
}

function readBinding(value: unknown): ReturnType<typeof parseIsolationBinding> {
  try {
    return parseIsolationBinding(value);
  } catch (error) {
    if (error instanceof ZodError) return unavailable();
    throw error;
  }
}

function carriesApplication(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    Object.hasOwn(body, "isolationApplied")
  );
}

/** Recheck immediately before resuming or affecting an ACP session. Teardown uses its own owner. */
export function assertSessionIsolationEffect(
  state: HostState,
  entry: RegistryEntry,
  binding: unknown,
): void {
  const { record } = entry;
  const {
    createdByCommandId,
    runId,
    assignmentId,
    assignmentEpoch,
    sessionId,
  } = record;
  const scope = state.isolation.getCommand(createdByCommandId);
  const receipt = state.getReceipt(createdByCommandId);
  const processes = state.sessionProcessesForRun(runId);

  if (
    binding === undefined &&
    record.isolationExpiresAt === undefined &&
    !scope &&
    !carriesApplication(receipt?.body) &&
    !processes.some(
      (process) =>
        process.hostSessionId === sessionId &&
        state.isolation.getCommand(process.commandId),
    )
  )
    return;

  if (!scope) return unavailable();
  const fence = state.getFence(runId);

  if (
    record.fencedByEpoch !== undefined ||
    fence?.assignmentId !== assignmentId ||
    fence.epoch !== assignmentEpoch
  ) {
    throw new SupervisorError(
      "FENCED",
      "The session no longer has the current assignment",
      {
        details: { reason: "assignment_fenced", runId },
      },
    );
  }

  const effect = readBinding(binding);
  const expiresAt = Date.parse(record.isolationExpiresAt ?? "");
  const process = processes.find((row) => row.commandId === createdByCommandId);

  if (
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now() ||
    record.status !== "live" ||
    record.terminalPublished ||
    record.outputTerminal ||
    record.outputTeardownStarted ||
    entry.intentionalShutdown ||
    scope.phase !== "applied" ||
    scope.owner_kind !== "acp_session" ||
    scope.command_id !== createdByCommandId ||
    scope.session_process_command_id !== createdByCommandId ||
    scope.run_id !== runId ||
    scope.assignment_id !== assignmentId ||
    scope.epoch !== assignmentEpoch ||
    scope.host_key !== state.hostKey ||
    scope.store_id !== state.storeId ||
    scope.supervisor_boot_id !== state.bootId ||
    effect.createCommandId !== createdByCommandId ||
    effect.executionId !== scope.execution_id ||
    effect.policyDigest !== scope.policy_digest ||
    process?.phase !== "registered" ||
    process.hostSessionId !== sessionId ||
    process.assignmentId !== assignmentId ||
    process.epoch !== assignmentEpoch ||
    process.osBootIdentity !== scope.os_boot_identity ||
    process.pidNamespace !== scope.pid_namespace ||
    receipt?.phase !== "completed" ||
    receipt.kind !== "session.create" ||
    receipt.httpStatus !== 201 ||
    receipt.hostSessionId !== null ||
    receipt.completedAt === null ||
    receipt.eventId === null ||
    receipt.runId !== runId ||
    receipt.assignmentId !== assignmentId ||
    receipt.epoch !== assignmentEpoch ||
    receipt.hostKey !== state.hostKey ||
    receipt.requestDigest !== scope.request_digest
  )
    return unavailable();

  const result = ProtectedSessionCreateResultSchema.safeParse(receipt.body);
  const workspace = state.getWorkspace(record.executionWorkspaceId);
  const workspaceState = state.getWorkspaceExecutionState(
    record.executionWorkspaceId,
  );

  if (!result.success || !workspace || !workspaceState) return unavailable();

  const { isolationApplied } = result.data;
  const { owner, target } = isolationApplied;

  if (
    result.data.sessionId !== sessionId ||
    result.data.acpSessionId !== entry.acpSessionId ||
    result.data.acpSessionId !== record.acpSessionId ||
    isolationApplied.executionId !== effect.executionId ||
    isolationApplied.driver !== scope.driver ||
    isolationApplied.policyDigest !== scope.policy_digest ||
    isolationApplied.authorityDigest !== scope.authority_digest ||
    workspaceEvidenceDigest(isolationApplied) !== scope.applied_digest ||
    owner.kind !== "acp_session" ||
    owner.commandId !== createdByCommandId ||
    owner.runId !== runId ||
    owner.assignmentId !== assignmentId ||
    owner.assignmentEpoch !== assignmentEpoch ||
    owner.slot !== record.sessionName ||
    target.hostKey !== state.hostKey ||
    target.storeId !== state.storeId ||
    target.bootId !== state.bootId ||
    target.capabilityDigest !== scope.capability_digest ||
    !target.workspace ||
    target.workspace.id !== scope.workspace_handle ||
    target.workspace.generation !== scope.workspace_generation ||
    workspace.id !== target.workspace.id ||
    workspace.runId !== runId ||
    workspace.releasedAt !== null ||
    workspaceState.generation !== target.workspace.generation ||
    record.workspaceGeneration !== target.workspace.generation ||
    workspaceState.generation !== scope.physical_generation ||
    workspaceIsolationKey(workspace.realPath) !== scope.physical_key
  )
    return unavailable();
}
