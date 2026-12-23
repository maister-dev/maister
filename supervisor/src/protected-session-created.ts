import type { IsolationApplied } from "../../runtime/execution-isolation";
import type { ReceiptTransition } from "./command-receipts";
import type { HostRuntimeEventRow, HostState } from "./host-state";
import type { RegistryEntry, SessionRegistry } from "./registry";
import type { CommandEnvelope } from "./types";

import { ZodError } from "zod";

import { canonicalCommandJson } from "../../runtime/command-json";
import { parseIsolationIntent } from "../../runtime/execution-isolation";
import { IsolationPolicyError } from "../../runtime/isolation-access-policy";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { commandRequestDigest } from "./command-receipts";
import { HostRuntimeEventError } from "./host-runtime-errors";
import {
  ProtectedSessionCreatedPayloadSchema,
  ProtectedSessionCreateResultSchema,
  type ProtectedSessionCreateResult,
  type RuntimeEventDraft,
} from "./runtime-events";
import { matchesNativeOwner } from "./session-process-ownership";
import { sessionSteeringSupported, StartSessionRequestSchema } from "./types";

export type PreparedProtectedSessionCreated = Readonly<{
  result: Readonly<ProtectedSessionCreateResult>;
  draft: Readonly<RuntimeEventDraft & { eventType: "session.created" }>;
  requestDigest: string;
  assertLive(checkedAt: string): void;
}>;

function invalidProtectedCreate(message: string, cause?: unknown): never {
  throw new HostRuntimeEventError("command_invariant_conflict", message, {
    cause,
  });
}

function readOriginalIntent(value: unknown) {
  try {
    return parseIsolationIntent(value);
  } catch (error) {
    if (!(error instanceof ZodError || error instanceof IsolationPolicyError))
      throw error;
    invalidProtectedCreate(
      "Protected creation requires the original isolation intent",
      error,
    );
  }
}

function liveInitializedEntry(
  entry: RegistryEntry | undefined,
): entry is RegistryEntry {
  return Boolean(
    entry &&
    entry.connection &&
    entry.acpSessionId &&
    entry.record.acpSessionId === entry.acpSessionId &&
    entry.record.capabilities &&
    entry.record.status === "live" &&
    !entry.intentionalShutdown &&
    !entry.record.exitedAt &&
    !entry.record.terminalPublished &&
    !entry.record.outputTerminal &&
    !entry.record.outputTeardownStarted,
  );
}

export function prepareProtectedSessionCreated(
  state: HostState,
  registry: SessionRegistry,
  envelope: CommandEnvelope,
  evidence: IsolationApplied,
  occurredAt: string,
): PreparedProtectedSessionCreated {
  const entry = evidence.hostSessionId
    ? registry.get(evidence.hostSessionId)
    : undefined;

  if (!liveInitializedEntry(entry))
    invalidProtectedCreate(
      "Protected create evidence does not identify a live initialized ACP session",
    );
  const { child, record } = entry;
  const { isolationIntent: originalIntent, ...createPayload } =
    envelope.payload;
  const intent = readOriginalIntent(originalIntent);
  const request = StartSessionRequestSchema.safeParse(createPayload);
  const expiresAt = Date.parse(intent.expiresAt);
  const requestDigest = commandRequestDigest(envelope, null);
  const steeringSupported = sessionSteeringSupported(record);
  const workspace = evidence.target.workspace;
  const result = ProtectedSessionCreateResultSchema.safeParse({
    sessionId: record.sessionId,
    acpSessionId: record.acpSessionId,
    steeringSupported,
    isolationApplied: evidence,
  });
  const payload = ProtectedSessionCreatedPayloadSchema.safeParse({
    createdByCommandId: record.createdByCommandId,
    adapter: record.adapter,
    sessionName: record.sessionName,
    acpSessionId: record.acpSessionId,
    steeringSupported,
    isolationApplied: evidence,
    ...(record.contextWindowAdvisory
      ? { windowAdvisory: record.contextWindowAdvisory }
      : {}),
  });

  if (
    !request.success ||
    !result.success ||
    !payload.success ||
    envelope.command.kind !== "session.create" ||
    envelope.target !== undefined ||
    envelope.requestVersion !== undefined ||
    evidence.owner.kind !== "acp_session" ||
    envelope.command.id !== record.createdByCommandId ||
    envelope.fence.runId !== record.runId ||
    envelope.fence.assignmentId !== record.assignmentId ||
    envelope.fence.assignmentEpoch !== record.assignmentEpoch ||
    envelope.fence.hostKey !== evidence.target.hostKey ||
    (request.data.runner?.adapter ?? request.data.executor.agent) !==
      record.adapter ||
    (request.data.sessionName ?? "default") !== record.sessionName ||
    request.data.executionWorkspaceId !== record.executionWorkspaceId ||
    evidence.owner.runId !== record.runId ||
    evidence.owner.assignmentId !== record.assignmentId ||
    evidence.owner.assignmentEpoch !== record.assignmentEpoch ||
    canonicalCommandJson(evidence.owner) !==
      canonicalCommandJson(intent.owner) ||
    canonicalCommandJson(evidence.target) !==
      canonicalCommandJson(intent.target) ||
    evidence.policyDigest !== intent.policyDigest ||
    evidence.authorityDigest !== intent.authorityDigest ||
    !workspace ||
    workspace.id !== record.executionWorkspaceId ||
    workspace.generation !== record.workspaceGeneration
  )
    invalidProtectedCreate(
      "Protected create evidence does not identify the initialized ACP session and original intent",
    );

  const response = Object.freeze(result.data);
  const draft = Object.freeze({
    runId: record.runId,
    assignmentId: record.assignmentId,
    assignmentEpoch: record.assignmentEpoch,
    hostSessionId: record.sessionId,
    eventType: "session.created" as const,
    occurredAt,
    payload: Object.freeze(payload.data),
  });
  const assertLive = (checkedAt: string): void => {
    const checked = Date.parse(checkedAt);

    if (entry.record.isolationExpiresAt !== intent.expiresAt)
      invalidProtectedCreate(
        "Protected ACP session does not retain the original isolation deadline",
      );
    if (
      !Number.isFinite(checked) ||
      checked >= expiresAt ||
      Date.parse(evidence.appliedAt) >= expiresAt
    )
      invalidProtectedCreate("The original isolation intent has expired");
    if (
      registry.get(response.sessionId) !== entry ||
      entry.child !== child ||
      !liveInitializedEntry(entry) ||
      entry.record.runId !== draft.runId ||
      entry.record.assignmentId !== draft.assignmentId ||
      entry.record.assignmentEpoch !== draft.assignmentEpoch ||
      entry.record.sessionId !== draft.hostSessionId ||
      entry.record.createdByCommandId !== draft.payload.createdByCommandId ||
      entry.record.adapter !== draft.payload.adapter ||
      entry.record.sessionName !== draft.payload.sessionName ||
      entry.record.executionWorkspaceId !== workspace.id ||
      entry.record.workspaceGeneration !== workspace.generation ||
      entry.acpSessionId !== response.acpSessionId ||
      sessionSteeringSupported(entry.record) !== response.steeringSupported
    )
      invalidProtectedCreate(
        "Protected create evidence does not identify a live initialized ACP session",
      );

    const scope = state.isolation.getCommand(envelope.command.id);
    const process = state
      .sessionProcessesForRun(record.runId)
      .find(({ commandId }) => commandId === envelope.command.id);
    const fence = state.getFence(record.runId);

    if (
      !scope ||
      scope.phase !== "registered" ||
      process?.phase !== "registered" ||
      !matchesNativeOwner(state, scope, process, entry) ||
      entry.child.killed ||
      entry.child.exitCode !== null ||
      entry.child.signalCode !== null ||
      fence?.assignmentId !== record.assignmentId ||
      fence.epoch !== record.assignmentEpoch ||
      scope.execution_id !== evidence.executionId ||
      scope.request_digest !== requestDigest ||
      scope.driver !== evidence.driver ||
      scope.policy_digest !== evidence.policyDigest ||
      scope.authority_digest !== evidence.authorityDigest ||
      scope.capability_digest !== evidence.target.capabilityDigest ||
      scope.host_key !== evidence.target.hostKey ||
      scope.store_id !== evidence.target.storeId ||
      scope.supervisor_boot_id !== evidence.target.bootId
    )
      invalidProtectedCreate(
        "Protected ACP creation requires its matching live native isolation scope",
      );
  };

  assertLive(occurredAt);

  return Object.freeze({ result: response, draft, requestDigest, assertLive });
}

/** The command receipt's target remains empty for a create. The response
 * and the event both identify the newly registered host session. */
export function persistProtectedSessionCreated(
  state: HostState,
  transition: ReceiptTransition,
  prepared: PreparedProtectedSessionCreated,
): HostRuntimeEventRow {
  const { row, outcome } = transition;
  const { result, draft } = prepared;
  const proof = result.isolationApplied;

  if (
    transition.phase !== "completed" ||
    row.phase !== "completed" ||
    outcome.status !== 201 ||
    row.httpStatus !== 201 ||
    row.requestDigest !== prepared.requestDigest ||
    !row.completedAt ||
    row.hostSessionId !== null ||
    workspaceEvidenceDigest(row.body) !== workspaceEvidenceDigest(result) ||
    workspaceEvidenceDigest(outcome.body) !== workspaceEvidenceDigest(result)
  )
    invalidProtectedCreate(
      "Protected create completion differs from its prepared response",
    );
  prepared.assertLive(row.completedAt);

  return state.putReceiptWithRuntimeEvent(
    { ...row, phase: "completed" },
    { draft },
    undefined,
    {
      executionId: proof.executionId,
      capabilityDigest: proof.target.capabilityDigest,
      policyDigest: proof.policyDigest,
      requestDigest: row.requestDigest,
      appliedDigest: workspaceEvidenceDigest(proof),
    },
  );
}
