import "server-only";

import type { Db } from "./db";
import type {
  ExecutionCommand,
  ExecutionEvent,
  Run,
} from "@/lib/db/schema";
import type {
  IntegrityContextMountTarget,
  IntegrityLimitsSnapshot,
  IntegrityVerifyPhase,
  WorkspaceIntegrityAdvancePayload,
  WorkspaceIntegrityCapturePayload,
  WorkspaceIntegrityCommandKind,
  WorkspaceIntegrityVerifyPayload,
  WorkspaceRetainedIntegrityOwner,
} from "../../../runtime/operational-workspace";
import type { WorkspaceIntegrityLimit } from "@/lib/agents/operational-diagnostics";
import type { WorkspaceIntegrityReceipt } from "../../../runtime/workspace-prepare";

import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import {
  computeIntegrityLimitsDigest,
  IntegrityLimitsSnapshotSchema,
  parseWorkspaceIntegrityResult,
} from "../../../runtime/operational-workspace";
import { parseCapabilityEvidenceEnvelope } from "../../../runtime/structured-ask-capability";
import {
  buildOperationalHostBaselineV3,
  isOperationalHostBaselineV3,
} from "@/lib/agents/operational-baseline";
import {
  isOperationalOrCompanyFlowRun,
  settlePendingOperationalFailureInTx,
} from "@/lib/agents/operational-remote-launch";
import {
  buildIntegrityContextMounts,
  decodeWorkspaceContextInputFromCapturedFiles,
} from "@/lib/context-mounts/addressed-capture";
import { casTransition, getCommand, markFailed, markSucceeded } from "./commands";
import type { ExecutionHostTransport } from "./contracts";
import { defaultTransport } from "./default-transport";
import { COMMAND_POLICY } from "@/lib/execution-host/deliverer-policy";
import { ExecutionEventProjectionError } from "./events/projector";
import { runEventWakeBus } from "./events/run-wake";
import { redactPayload } from "./redact";
import {
  executionAssignments,
  executionCommands,
  executionHostEnrollments,
  executionHosts,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  runs,
  workspaceInputCaptures,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError, isMaisterError } from "@/lib/errors";
import { readIntegrityCheckSettings } from "@/lib/workspace-integrity/settings";
import type { IntegrityField, IntegritySettings } from "@/lib/workspace-integrity/settings-schema";

const log = pino({
  name: "execution-host.operational-integrity",
  level: process.env.LOG_LEVEL ?? "info",
});

const projectorLog = pino({
  name: "execution-host.integrity-projector",
  level: process.env.LOG_LEVEL ?? "info",
});

export const DEFAULT_INTEGRITY_LIMITS_TTL_MS = 10 * 60 * 1000;

function mapSettingProvenance(
  source: IntegritySettings[IntegrityField]["source"],
): "default" | "env" | "db" {
  switch (source) {
    case "platform":
      return "db";
    case "environment":
      return "env";
    case "default":
      return "default";
  }
}

/**
 * Loads committed integrity settings fresh from PostgreSQL before each remote
 * physical inspection (`capture`, `advance`, `verify`, `evidence_capture`).
 * Fails closed with `CONFIG` if settings are missing or invalid.
 */
export async function loadFreshIntegrityLimitsSnapshot(
  db: Pick<Db, "select">,
  options: {
    now?: Date;
    ttlMs?: number;
  } = {},
): Promise<IntegrityLimitsSnapshot> {
  try {
    const settings = await readIntegrityCheckSettings(db);
    const now = options.now ?? new Date();
    const ttlMs = options.ttlMs ?? DEFAULT_INTEGRITY_LIMITS_TTL_MS;
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    const base = {
      maxSizeMiB: settings.maxSizeMiB.value,
      maxDurationSeconds: settings.maxDurationSeconds.value,
      maxEntries: settings.maxEntries.value,
      worktreeConfigBytes: 1_048_576 as const,
      provenance: {
        maxSizeMiB: mapSettingProvenance(settings.maxSizeMiB.source),
        maxDurationSeconds: mapSettingProvenance(
          settings.maxDurationSeconds.source,
        ),
        maxEntries: mapSettingProvenance(settings.maxEntries.source),
      },
      expiresAt,
    };
    const digest = computeIntegrityLimitsDigest(base);
    const snapshot = IntegrityLimitsSnapshotSchema.parse({ ...base, digest });

    log.debug(
      {
        limitsDigest: snapshot.digest,
        provenance: snapshot.provenance,
        maxSizeMiB: snapshot.maxSizeMiB,
        maxDurationSeconds: snapshot.maxDurationSeconds,
        maxEntries: snapshot.maxEntries,
      },
      "loaded fresh operational integrity limits snapshot",
    );

    return snapshot;
  } catch (error) {
    log.warn(
      {
        reason: isMaisterError(error) ? error.details?.reason : "invalid_settings",
      },
      "failed to load fresh operational integrity limits settings",
    );
    if (isMaisterError(error)) throw error;
    throw new MaisterError(
      "CONFIG",
      "Workspace integrity settings are unavailable or invalid",
      {
        cause: error,
        details: { reason: "invalid_integrity_settings" },
      },
    );
  }
}

export type EnqueueWorkspaceIntegrityCaptureInput = Readonly<{
  commandId?: string;
  runId: string;
  executionHostId: string;
  executionAssignmentId: string;
  assignmentEpoch: number;
  workspaceHandle: string;
  workspaceGeneration: number;
  attempt: number;
  expectedHead: string | null;
  ownedBranchRef: string | null;
  limits: IntegrityLimitsSnapshot;
}>;

export type EnqueueWorkspaceIntegrityAdvanceInput = Readonly<{
  commandId?: string;
  runId: string;
  executionHostId: string;
  executionAssignmentId: string;
  assignmentEpoch: number;
  workspaceHandle: string;
  workspaceGeneration: number;
  attempt: number;
  expectedBaselineGeneration: number;
  expectedBaselineDigest: string;
  materializationDigest: string;
  contextMounts?: readonly IntegrityContextMountTarget[];
  limits: IntegrityLimitsSnapshot;
}>;

export type EnqueueWorkspaceIntegrityVerifyInput = Readonly<{
  commandId?: string;
  runId: string;
  executionHostId: string;
  executionAssignmentId: string;
  assignmentEpoch: number;
  workspaceHandle: string;
  workspaceGeneration: number;
  verifyPhase: IntegrityVerifyPhase;
  attempt: number;
  expectedBaselineGeneration: number;
  expectedBaselineDigest: string;
  expectedHead?: string | null;
  ownedBranchRef?: string | null;
  materializationDigest?: string | null;
  contextVectorDigest?: string | null;
  contextMounts?: readonly IntegrityContextMountTarget[];
  retainedOwner?: WorkspaceRetainedIntegrityOwner;
  dispatchKey?: string;
  limits: IntegrityLimitsSnapshot;
}>;

export async function enqueueWorkspaceIntegrityCapture(
  tx: Pick<Db, "insert">,
  input: EnqueueWorkspaceIntegrityCaptureInput,
): Promise<{ commandId: string; payload: WorkspaceIntegrityCapturePayload }> {
  const commandId = input.commandId ?? randomUUID();
  const payload: WorkspaceIntegrityCapturePayload = {
    workspaceGeneration: input.workspaceGeneration,
    stage: "capture",
    attempt: input.attempt,
    expectedHead: input.expectedHead,
    ownedBranchRef: input.ownedBranchRef,
    limits: input.limits,
  };

  await insertIntegrityCommand(tx, {
    commandId,
    runId: input.runId,
    executionHostId: input.executionHostId,
    executionAssignmentId: input.executionAssignmentId,
    assignmentEpoch: input.assignmentEpoch,
    targetSessionId: input.workspaceHandle,
    kind: "workspace.integrity.capture",
    payload,
    stage: "capture",
    attempt: input.attempt,
  });

  return { commandId, payload };
}

export async function enqueueWorkspaceIntegrityAdvance(
  tx: Pick<Db, "insert">,
  input: EnqueueWorkspaceIntegrityAdvanceInput,
): Promise<{ commandId: string; payload: WorkspaceIntegrityAdvancePayload }> {
  const commandId = input.commandId ?? randomUUID();
  const payload: WorkspaceIntegrityAdvancePayload = {
    workspaceGeneration: input.workspaceGeneration,
    stage: "advance",
    attempt: input.attempt,
    expectedBaselineGeneration: input.expectedBaselineGeneration,
    expectedBaselineDigest: input.expectedBaselineDigest,
    materializationDigest: input.materializationDigest,
    ...(input.contextMounts && input.contextMounts.length > 0
      ? { contextMounts: [...input.contextMounts] }
      : {}),
    limits: input.limits,
  };

  await insertIntegrityCommand(tx, {
    commandId,
    runId: input.runId,
    executionHostId: input.executionHostId,
    executionAssignmentId: input.executionAssignmentId,
    assignmentEpoch: input.assignmentEpoch,
    targetSessionId: input.workspaceHandle,
    kind: "workspace.integrity.advance",
    payload,
    stage: "advance",
    attempt: input.attempt,
  });

  return { commandId, payload };
}

function buildVerifyCommandPayload(
  input: EnqueueWorkspaceIntegrityVerifyInput,
): WorkspaceIntegrityVerifyPayload & {
  owner?: WorkspaceRetainedIntegrityOwner;
  dispatchKey?: string;
} {
  return {
    workspaceGeneration: input.workspaceGeneration,
    stage: "verify",
    verifyPhase: input.verifyPhase,
    attempt: input.attempt,
    expectedBaselineGeneration: input.expectedBaselineGeneration,
    expectedBaselineDigest: input.expectedBaselineDigest,
    ...(input.expectedHead !== undefined
      ? { expectedHead: input.expectedHead }
      : {}),
    ...(input.ownedBranchRef !== undefined
      ? { ownedBranchRef: input.ownedBranchRef }
      : {}),
    ...(input.materializationDigest !== undefined
      ? { materializationDigest: input.materializationDigest }
      : {}),
    ...(input.contextVectorDigest !== undefined
      ? { contextVectorDigest: input.contextVectorDigest }
      : {}),
    ...(input.contextMounts && input.contextMounts.length > 0
      ? { contextMounts: [...input.contextMounts] }
      : {}),
    ...(input.retainedOwner ? { owner: input.retainedOwner } : {}),
    ...(input.dispatchKey ? { dispatchKey: input.dispatchKey } : {}),
    limits: input.limits,
  };
}

export async function enqueueWorkspaceIntegrityVerify(
  db: Pick<Db, "transaction">,
  input: EnqueueWorkspaceIntegrityVerifyInput,
): Promise<{
  commandId: string;
  payload: WorkspaceIntegrityVerifyPayload & {
    owner?: WorkspaceRetainedIntegrityOwner;
    dispatchKey?: string;
  };
}> {
  const commandId = input.commandId ?? randomUUID();
  const payload = buildVerifyCommandPayload(input);

  await db.transaction(async (tx) => {
    // Match finalization's Run → assignment → workspace lock order. The INSERT
    // guard locks the workspace before PostgreSQL checks the command's FKs.
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, input.runId))
      .for("share");
    await tx
      .select({ id: executionAssignments.id })
      .from(executionAssignments)
      .where(eq(executionAssignments.id, input.executionAssignmentId))
      .for("share");
    await insertIntegrityCommand(tx, {
      commandId,
      runId: input.runId,
      executionHostId: input.executionHostId,
      executionAssignmentId: input.executionAssignmentId,
      assignmentEpoch: input.assignmentEpoch,
      targetSessionId: input.workspaceHandle,
      kind: "workspace.integrity.verify",
      payload,
      stage: "verify",
      verifyPhase: input.verifyPhase,
      attempt: input.attempt,
    });
  });

  return { commandId, payload };
}

async function insertIntegrityCommand(
  tx: Pick<Db, "insert">,
  args: {
    commandId: string;
    runId: string;
    executionHostId: string;
    executionAssignmentId: string;
    assignmentEpoch: number;
    targetSessionId: string;
    kind: WorkspaceIntegrityCommandKind;
    payload: Record<string, unknown>;
    stage: "capture" | "advance" | "verify";
    verifyPhase?: IntegrityVerifyPhase;
    attempt: number;
  },
): Promise<void> {
  try {
    await tx.insert(executionCommands).values({
      id: args.commandId,
      runId: args.runId,
      executionHostId: args.executionHostId,
      executionAssignmentId: args.executionAssignmentId,
      assignmentEpoch: args.assignmentEpoch,
      targetSessionId: args.targetSessionId,
      kind: args.kind,
      payload: redactPayload(args.kind, args.payload),
      state: "queued",
      maxAttempts: COMMAND_POLICY[args.kind].maxAttempts,
      nextAttemptAt: new Date(),
    });

    log.info(
      {
        commandId: args.commandId,
        runId: args.runId,
        stage: args.stage,
        ...(args.verifyPhase ? { verifyPhase: args.verifyPhase } : {}),
        attempt: args.attempt,
      },
      "enqueued operational workspace integrity command",
    );
  } catch (error) {
    log.error(
      {
        commandId: args.commandId,
        runId: args.runId,
        stage: args.stage,
        ...(args.verifyPhase ? { verifyPhase: args.verifyPhase } : {}),
        attempt: args.attempt,
      },
      "failed to enqueue operational workspace integrity command",
    );
    throw error;
  }
}

export type TerminalWorkspaceIntegrityReceipt = Exclude<
  WorkspaceIntegrityReceipt,
  { phase: "accepted" }
>;

function integrityInconsistent(reason: string): ExecutionEventProjectionError {
  return new ExecutionEventProjectionError(
    `Workspace integrity evidence inconsistent: ${reason}`,
    true,
  );
}

/**
 * Validates and projects a verified `workspace.command.terminal` event for
 * `workspace.integrity.{capture,advance,verify}` inside the canonical lifecycle
 * projector transaction (`runs` and `execution_commands` already locked `FOR UPDATE`).
 */
export async function projectWorkspaceIntegrityObservation(
  tx: Db,
  input: Readonly<{
    run: Pick<
      Run,
      | "id"
      | "executionAssignmentId"
      | "status"
      | "runKind"
      | "agentKind"
      | "companyId"
      | "operationalIntegrityBaseline"
    >;
    command: ExecutionCommand;
    event: ExecutionEvent;
    receipt: TerminalWorkspaceIntegrityReceipt;
  }>,
): Promise<void> {
  const { run, command, event, receipt } = input;

  if (command.state === "succeeded" || command.state === "failed") {
    projectorLog.debug(
      { commandId: command.id, runId: run.id, eventId: event.id },
      "duplicate operational integrity event skipped",
    );
    return;
  }

  const assignmentId =
    receipt.owner.kind === "retained"
      ? receipt.owner.releasedAssignmentId
      : receipt.owner.assignmentId;
  const assignmentEpoch =
    receipt.owner.kind === "retained"
      ? receipt.owner.releasedEpoch
      : receipt.owner.assignmentEpoch;

  const [assignment] = await tx
    .select()
    .from(executionAssignments)
    .where(eq(executionAssignments.id, assignmentId))
    .for("update");

  if (
    !assignment ||
    assignment.runId !== run.id ||
    assignment.id !== command.executionAssignmentId ||
    assignment.epoch !== assignmentEpoch ||
    assignment.epoch !== command.assignmentEpoch ||
    assignment.executionHostId !== event.executionHostId ||
    assignment.executionHostId !== command.executionHostId
  ) {
    projectorLog.error(
      {
        commandId: command.id,
        runId: run.id,
        eventId: event.id,
        reason: "assignment_provenance_mismatch",
      },
      "foreign or tampered workspace integrity receipt rejected",
    );
    throw integrityInconsistent("assignment_provenance_mismatch");
  }

  if (receipt.phase === "rejected") {
    await markFailed(
      tx,
      command.id,
      null,
      { ...receipt.refusal, eventId: event.id },
      { transportState: "acknowledged" },
    );
    const refusalReason =
      typeof receipt.refusal.details?.reason === "string"
        ? receipt.refusal.details.reason
        : "workspace_integrity_refused";
    if (
      (command.kind === "workspace.integrity.capture" ||
        command.kind === "workspace.integrity.advance") &&
      run.executionAssignmentId === assignment.id &&
      assignment.state === "active" &&
      assignment.addressedStopRequestedAt === null &&
      run.status === "Pending" &&
      isOperationalOrCompanyFlowRun(run)
    ) {
      const settled = await settlePendingOperationalFailureInTx(tx, {
        runId: run.id,
        status: "Failed",
        reason: refusalReason,
        cause: "operational_integrity_refused",
        integrityVerdict: "indeterminate",
        occurredAt: new Date(event.occurredAt),
      });
      projectorLog.info(
        {
          commandId: command.id,
          runId: run.id,
          fromStage: command.kind,
          toStage: "failed",
          cleanupArmed: settled.cleanupArmed,
          reason: refusalReason,
        },
        "settled pending operational run after integrity command rejection",
      );
    }
    projectorLog.warn(
      {
        commandId: command.id,
        runId: run.id,
        operationId: receipt.operationId,
        reason: receipt.refusal.details.reason,
      },
      "operational integrity command rejected by supervisor",
    );
    return;
  }

  if (receipt.phase === "indeterminate") {
    await casTransition(tx, command.id, [command.state], command.attempts, {
      transportState: "reconciliation_required",
      lastError: { reason: receipt.condition, eventId: event.id },
    });
    projectorLog.warn(
      {
        commandId: command.id,
        runId: run.id,
        operationId: receipt.operationId,
        condition: receipt.condition,
      },
      "operational integrity command returned indeterminate transport phase",
    );
    return;
  }

  if (
    command.attempts < 1 ||
    (command.state !== "accepted" && command.state !== "delivering")
  ) {
    throw integrityInconsistent("command_not_dispatched");
  }
  if (command.transportState !== "acknowledged") {
    await casTransition(tx, command.id, [command.state], command.attempts, {
      transportState: "acknowledged",
      nextAttemptAt: null,
    });
  }

  // Cryptographically verify result shape & receiptDigest.
  let result: ReturnType<typeof parseWorkspaceIntegrityResult>;
  try {
    result = parseWorkspaceIntegrityResult(receipt.result);
  } catch {
    projectorLog.error(
      {
        commandId: command.id,
        runId: run.id,
        eventId: event.id,
        reason: "receipt_digest_invalid",
      },
      "foreign or tampered workspace integrity receipt rejected",
    );
    throw integrityInconsistent("receipt_digest_invalid");
  }

  // Validate host identity (hostKey, storeId, bootId) and target bindings.
  const [host] = await tx
    .select({
      id: executionHosts.id,
      hostKey: executionHosts.hostKey,
      capabilities: executionHosts.capabilities,
    })
    .from(executionHosts)
    .where(eq(executionHosts.id, command.executionHostId));
  const [enrollment] = await tx
    .select({ storeId: executionHostEnrollments.storeId })
    .from(executionHostEnrollments)
    .where(eq(executionHostEnrollments.hostId, command.executionHostId));

  const expectedStoreId =
    enrollment?.storeId ??
    parseCapabilityEvidenceEnvelope(host?.capabilities?.capabilityEvidence)
      ?.storeId ??
    null;

  const expectedStage = command.payload.stage;
  const expectedVerifyPhase =
    expectedStage === "verify" ? command.payload.verifyPhase : null;
  const expectedWsGeneration = command.payload.workspaceGeneration;

  if (
    !host ||
    !expectedStoreId ||
    result.hostKey !== host.hostKey ||
    result.storeId !== expectedStoreId ||
    event.hostBootId === null ||
    result.bootId !== event.hostBootId ||
    result.commandId !== command.id ||
    result.runId !== run.id ||
    result.workspaceHandle !== command.targetSessionId ||
    result.workspaceHandle !== receipt.target.handle ||
    result.workspaceGeneration !== receipt.target.generation ||
    result.workspaceGeneration !== expectedWsGeneration ||
    result.requestSha256 !== receipt.requestSha256 ||
    result.stage !== expectedStage ||
    (expectedStage === "verify"
      ? result.verifyPhase !== expectedVerifyPhase
      : result.verifyPhase !== undefined) ||
    (expectedStage === "capture" && result.generation !== 0) ||
    (expectedStage === "advance" &&
      result.verdict === "clean" &&
      (result.generation !==
        Number(command.payload.expectedBaselineGeneration) + 1 ||
        result.materializationDigest !== command.payload.materializationDigest))
  ) {
    projectorLog.error(
      {
        commandId: command.id,
        runId: run.id,
        eventId: event.id,
        hostId: command.executionHostId,
        reason: "identity_or_target_mismatch",
      },
      "foreign or tampered workspace integrity receipt rejected",
    );
    throw integrityInconsistent("identity_or_target_mismatch");
  }

  const limitsParsed = IntegrityLimitsSnapshotSchema.safeParse(
    command.payload.limits,
  );
  if (!limitsParsed.success) {
    throw integrityInconsistent("stored_limits_invalid");
  }
  const attemptNum =
    typeof command.payload.attempt === "number" &&
    Number.isSafeInteger(command.payload.attempt) &&
    command.payload.attempt >= 1
      ? command.payload.attempt
      : 1;

  const [resource] = await tx
    .select()
    .from(operationalWorkspaceResources)
    .where(
      and(
        eq(operationalWorkspaceResources.runId, run.id),
        eq(operationalWorkspaceResources.role, "primary"),
        eq(operationalWorkspaceResources.ordinal, 0),
      ),
    )
    .for("update");

  if (
    !resource ||
    resource.executionHostId !== command.executionHostId ||
    resource.hostStoreId !== result.storeId ||
    (resource.executionWorkspaceId !== null &&
      resource.executionWorkspaceId !== result.workspaceHandle)
  ) {
    projectorLog.error(
      {
        commandId: command.id,
        runId: run.id,
        eventId: event.id,
        reason: "workspace_resource_mismatch",
      },
      "foreign or tampered workspace integrity receipt rejected",
    );
    throw integrityInconsistent("workspace_resource_mismatch");
  }

  const isRetained = receipt.owner.kind === "retained";
  const historical = isRetained
    ? run.executionAssignmentId !== assignment.id ||
      assignment.state !== "released"
    : result.stage === "capture" || result.stage === "advance"
      ? run.executionAssignmentId !== assignment.id ||
        assignment.state !== "active" ||
        assignment.addressedStopRequestedAt !== null ||
        run.status !== "Pending"
      : run.executionAssignmentId !== assignment.id ||
        assignment.state !== "active";

  // Idempotent append-only observation insert (keyed by command_id).
  const [existingObs] = await tx
    .select({ id: operationalIntegrityObservations.id })
    .from(operationalIntegrityObservations)
    .where(eq(operationalIntegrityObservations.commandId, command.id));

  if (event.hostSequence === null) {
    throw integrityInconsistent("missing_outbox_sequence");
  }

  let observationId: string;
  if (existingObs) {
    observationId = existingObs.id;
    projectorLog.debug(
      { observationId, commandId: command.id, runId: run.id },
      "reusing already-committed operational integrity observation",
    );
  } else {
    observationId = randomUUID();
    const priorGeneration =
      result.stage === "advance"
        ? Number(command.payload.expectedBaselineGeneration)
        : null;
    await tx.insert(operationalIntegrityObservations).values({
      id: observationId,
      runId: run.id,
      resourceId: resource.id,
      commandId: command.id,
      executionHostId: command.executionHostId,
      hostStoreId: result.storeId,
      bootId: result.bootId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      retainedClaimId:
        receipt.owner.kind === "retained" ? receipt.owner.claimId : null,
      stage: result.stage,
      verifyPhase: result.verifyPhase ?? null,
      attempt: attemptNum,
      priorGeneration,
      generation: result.generation,
      baselineDigest: result.baselineDigest,
      materializationDigest: result.materializationDigest ?? null,
      contextVectorDigest: result.contextVectorDigest ?? null,
      limitsSnapshot: limitsParsed.data,
      limitsDigest: limitsParsed.data.digest,
      verdict: result.verdict,
      reasonCodes: [...result.reasonCodes],
      integrityLimit: result.integrityLimit ?? null,
      counters: result.counters,
      receiptDigest: result.receiptDigest,
      outboxSequence: event.hostSequence,
      observedAt: new Date(event.occurredAt),
    });
  }

  // CAS-advance V3 runs.operational_integrity_baseline for active clean capture/advance.
  if (historical) {
    projectorLog.warn(
      {
        observationId,
        commandId: command.id,
        runId: run.id,
        stage: result.stage,
        generation: result.generation,
        verdict: result.verdict,
      },
      "operational integrity observation recorded as historical only; active baseline unchanged",
    );
  } else if (
    (result.stage === "capture" || result.stage === "advance") &&
    result.verdict === "clean"
  ) {
    const canAdvanceBaseline =
      result.stage === "capture"
        ? run.operationalIntegrityBaseline === null
        : isOperationalHostBaselineV3(run.operationalIntegrityBaseline) &&
          run.operationalIntegrityBaseline.generation ===
            Number(command.payload.expectedBaselineGeneration) &&
          run.operationalIntegrityBaseline.baselineDigest ===
            command.payload.expectedBaselineDigest;

    if (canAdvanceBaseline) {
      const scopeId =
        resource.ownerKind === "project"
          ? resource.projectId
          : resource.companyId;
      if (!scopeId) {
        throw integrityInconsistent("workspace_resource_scope_missing");
      }
      const capturedAt =
        result.stage === "advance" &&
        isOperationalHostBaselineV3(run.operationalIntegrityBaseline)
          ? run.operationalIntegrityBaseline.capturedAt
          : new Date(event.occurredAt).toISOString();
      const nextBaseline = buildOperationalHostBaselineV3({
        result,
        observationId,
        resourceKind: resource.resourceKind as
          | "worktree"
          | "ephemeral_checkout"
          | "plain_directory",
        capturedAt,
        owner: {
          kind: "execution_host",
          executionHostId: command.executionHostId,
          hostStoreId: result.storeId,
          scopeKind: resource.ownerKind as "project" | "company",
          scopeId,
          resourceId: resource.id,
          workspaceId: resource.workspaceId,
          workspaceHandle: result.workspaceHandle,
          workspaceGeneration: result.workspaceGeneration,
        },
      });
      await tx
        .update(runs)
        .set({ operationalIntegrityBaseline: nextBaseline })
        .where(eq(runs.id, run.id));

      if (
        result.stage === "advance" &&
        result.contextVectorDigest !== undefined &&
        result.contextVectorDigest !== null &&
        resource.contextVectorDigest !== result.contextVectorDigest
      ) {
        await tx
          .update(operationalWorkspaceResources)
          .set({
            contextVectorDigest: result.contextVectorDigest,
            updatedAt: new Date(),
          })
          .where(eq(operationalWorkspaceResources.id, resource.id));
      }
    } else {
      projectorLog.warn(
        {
          observationId,
          commandId: command.id,
          runId: run.id,
          stage: result.stage,
          generation: result.generation,
        },
        "operational integrity baseline CAS skipped because active baseline already moved",
      );
    }
  }

  const transition = await markSucceeded(tx, command.id, null, {
    ...result,
    observationId,
    ...(historical ? { historical: true } : {}),
    eventId: event.id,
    outcomeSha256: receipt.outcomeSha256,
  });
  if (!transition.changed) throw integrityInconsistent("command_already_settled");

  if (
    !historical &&
    (result.stage === "capture" || result.stage === "advance") &&
    result.verdict !== "clean" &&
    run.status === "Pending" &&
    isOperationalOrCompanyFlowRun(run)
  ) {
    const reason =
      result.reasonCodes[0] ??
      (result.verdict === "changed"
        ? "operational_integrity_changed"
        : "operational_integrity_indeterminate");
    const settled = await settlePendingOperationalFailureInTx(tx, {
      runId: run.id,
      status: "Failed",
      reason,
      cause: "operational_integrity_refused",
      integrityVerdict: result.verdict,
      integrityReasonCodes: result.reasonCodes,
      integrityLimit: result.integrityLimit ?? undefined,
      occurredAt: new Date(event.occurredAt),
    });
    projectorLog.info(
      {
        observationId,
        commandId: command.id,
        runId: run.id,
        fromStage: result.stage,
        toStage: "failed",
        verdict: result.verdict,
        cleanupArmed: settled.cleanupArmed,
      },
      "settled pending operational run after non-clean integrity observation",
    );
  }

  projectorLog.info(
    {
      observationId,
      commandId: command.id,
      runId: run.id,
      stage: result.stage,
      ...(result.verifyPhase ? { verifyPhase: result.verifyPhase } : {}),
      generation: result.generation,
      verdict: result.verdict,
      outboxSequence: event.hostSequence?.toString() ?? null,
      historical,
    },
    "operational integrity observation projected",
  );
}

export class OperationalIntegrityVerifyPendingError extends MaisterError {
  readonly runId: string;
  readonly commandId: string;
  readonly verifyPhase: IntegrityVerifyPhase;

  constructor(args: {
    runId: string;
    commandId: string;
    verifyPhase: IntegrityVerifyPhase;
    commandState: string;
  }) {
    super(
      "EXECUTOR_UNAVAILABLE",
      "Remote operational integrity verification is in progress asynchronously",
      {
        details: {
          reason: "operational_integrity_verify_pending",
          runId: args.runId,
          commandId: args.commandId,
          verifyPhase: args.verifyPhase,
          commandState: args.commandState,
        },
      },
    );
    this.runId = args.runId;
    this.commandId = args.commandId;
    this.verifyPhase = args.verifyPhase;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export type RemoteOperationalVerifyInput = Readonly<{
  runId: string;
  verifyPhase: IntegrityVerifyPhase;
  assignmentId?: string;
  retainedOwner?: WorkspaceRetainedIntegrityOwner;
  dispatchKey?: string;
  yieldWhenPending?: boolean;
  transport?: ExecutionHostTransport;
  timeoutMs?: number;
  signal?: AbortSignal;
}>;

export type RemoteOperationalVerifyOutcome = Readonly<{
  verdict: "clean" | "changed" | "indeterminate";
  reasonCodes: string[];
  integrityLimit?: WorkspaceIntegrityLimit;
  observationId: string;
  commandId: string;
  baselineDigest: string;
  generation: number;
}>;

/**
 * Enqueues, delivers, and awaits a canonical supervisor `workspace.integrity.verify`
 * observation (`pre_create`, `pre_prompt`, `post_checkpoint`, `pre_resume`, `terminal`, `cleanup`).
 */
export async function runRemoteOperationalVerify(
  db: Db,
  input: RemoteOperationalVerifyInput,
): Promise<RemoteOperationalVerifyOutcome> {
  const [run] = await db
    .select({
      id: runs.id,
      executionAssignmentId: runs.executionAssignmentId,
      operationalIntegrityBaseline: runs.operationalIntegrityBaseline,
    })
    .from(runs)
    .where(eq(runs.id, input.runId));

  if (
    !run ||
    !isOperationalHostBaselineV3(run.operationalIntegrityBaseline) ||
    run.operationalIntegrityBaseline.generation < 1
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Remote operational verification requires a committed V3 baseline (generation >= 1)",
      { details: { reason: "operational_integrity_refused", runId: input.runId } },
    );
  }
  const baseline = run.operationalIntegrityBaseline;
  const assignmentId = input.assignmentId ?? run.executionAssignmentId;
  if (!assignmentId) {
    throw new MaisterError(
      "CONFLICT",
      "Remote operational verification requires an execution assignment",
      { details: { reason: "assignment_fenced", runId: input.runId } },
    );
  }
  const [assignment] = await db
    .select()
    .from(executionAssignments)
    .where(eq(executionAssignments.id, assignmentId));
  if (
    !assignment ||
    assignment.runId !== run.id ||
    assignment.executionHostId !== baseline.owner.executionHostId
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Remote operational verification assignment does not match the V3 baseline owner",
      { details: { reason: "assignment_fenced", runId: input.runId } },
    );
  }
  const [resource] = await db
    .select()
    .from(operationalWorkspaceResources)
    .where(
      and(
        eq(operationalWorkspaceResources.runId, run.id),
        eq(operationalWorkspaceResources.role, "primary"),
        eq(operationalWorkspaceResources.ordinal, 0),
      ),
    );
  if (
    !resource ||
    resource.executionHostId !== baseline.owner.executionHostId ||
    resource.executionWorkspaceId !== baseline.owner.workspaceHandle
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Remote operational workspace resource does not match its V3 baseline",
      { details: { reason: "operational_integrity_refused", runId: run.id } },
    );
  }

  const formatObservation = (
    obs: typeof operationalIntegrityObservations.$inferSelect,
    cmdId: string,
  ): RemoteOperationalVerifyOutcome => ({
    verdict: obs.verdict as "clean" | "changed" | "indeterminate",
    reasonCodes: [...obs.reasonCodes],
    ...(obs.integrityLimit
      ? { integrityLimit: obs.integrityLimit as WorkspaceIntegrityLimit }
      : {}),
    observationId: obs.id,
    commandId: cmdId,
    baselineDigest: obs.baselineDigest,
    generation: obs.generation,
  });

  const { recoverWorkspacePreparation } =
    await import("./workspace-prepare-delivery");

  const findCommittedForDispatchKey = async (
    queryDb: Pick<Db, "select">,
    dispatchKey: string,
  ) => {
    const [existingCommitted] = await queryDb
      .select({
        obs: operationalIntegrityObservations,
        cmdId: executionCommands.id,
      })
      .from(executionCommands)
      .innerJoin(
        operationalIntegrityObservations,
        eq(operationalIntegrityObservations.commandId, executionCommands.id),
      )
      .where(
        and(
          eq(executionCommands.runId, run.id),
          eq(executionCommands.executionAssignmentId, assignment.id),
          eq(executionCommands.kind, "workspace.integrity.verify"),
          sql`${executionCommands.payload}->>'dispatchKey' = ${dispatchKey}`,
          eq(operationalIntegrityObservations.generation, baseline.generation),
          eq(
            operationalIntegrityObservations.baselineDigest,
            baseline.baselineDigest,
          ),
        ),
      )
      .orderBy(desc(operationalIntegrityObservations.observedAt))
      .limit(1);
    return existingCommitted;
  };

  if (input.dispatchKey) {
    const existingCommitted = await findCommittedForDispatchKey(
      db,
      input.dispatchKey,
    );
    if (existingCommitted) {
      log.debug(
        {
          runId: run.id,
          commandId: existingCommitted.cmdId,
          observationId: existingCommitted.obs.id,
          verifyPhase: input.verifyPhase,
          verdict: existingCommitted.obs.verdict,
        },
        "reusing committed remote operational integrity observation for dispatchKey",
      );
      return formatObservation(existingCommitted.obs, existingCommitted.cmdId);
    }
  }

  type VerifyCommandResolution =
    | {
        kind: "committed";
        obs: typeof operationalIntegrityObservations.$inferSelect;
        cmdId: string;
      }
    | {
        kind: "in_flight";
        command: ExecutionCommand;
        limitsMaxDurationSeconds: number;
      }
    | {
        kind: "enqueued";
        command: ExecutionCommand;
        limitsMaxDurationSeconds: number;
      };

  const resolution = await db.transaction(
    async (tx): Promise<VerifyCommandResolution> => {
      // Match finalization's Run → assignment → workspace lock order.
      // Serializing on the workspace row (which guard_stage_c_workspace_command
      // also locks FOR UPDATE on INSERT) prevents concurrent Web replicas from
      // enqueueing duplicate workspace.integrity.verify commands for the same
      // dispatchKey or colliding attempt numbers on
      // operational_integrity_observations_resource_stage_attempt_uq.
      await tx
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.id, run.id))
        .for("share");
      await tx
        .select({ id: executionAssignments.id })
        .from(executionAssignments)
        .where(eq(executionAssignments.id, assignment.id))
        .for("share");
      await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, resource.workspaceId))
        .for("update");

      if (input.dispatchKey) {
        const existingCommitted = await findCommittedForDispatchKey(
          tx,
          input.dispatchKey,
        );
        if (existingCommitted) {
          return {
            kind: "committed",
            obs: existingCommitted.obs,
            cmdId: existingCommitted.cmdId,
          };
        }

        const [existingInFlight] = await tx
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, run.id),
              eq(executionCommands.executionAssignmentId, assignment.id),
              eq(executionCommands.kind, "workspace.integrity.verify"),
              sql`${executionCommands.payload}->>'dispatchKey' = ${input.dispatchKey}`,
              sql`(${executionCommands.payload}->>'expectedBaselineGeneration')::integer = ${baseline.generation}`,
              sql`${executionCommands.payload}->>'expectedBaselineDigest' = ${baseline.baselineDigest}`,
              inArray(executionCommands.state, [
                "queued",
                "delivering",
                "accepted",
              ]),
            ),
          )
          .orderBy(desc(executionCommands.createdAt))
          .limit(1);

        if (existingInFlight) {
          const storedLimits = (
            existingInFlight.payload as {
              limits?: { maxDurationSeconds?: number };
            } | null
          )?.limits;
          return {
            kind: "in_flight",
            command: existingInFlight,
            limitsMaxDurationSeconds:
              typeof storedLimits?.maxDurationSeconds === "number"
                ? storedLimits.maxDurationSeconds
                : 120,
          };
        }
      }

      const limits = await loadFreshIntegrityLimitsSnapshot(tx);
      let contextMounts: IntegrityContextMountTarget[] | undefined;
      if (baseline.materializationDigest) {
        const [captureRow] = await tx
          .select({ files: workspaceInputCaptures.files })
          .from(workspaceInputCaptures)
          .where(eq(workspaceInputCaptures.workspaceId, resource.workspaceId));
        const capturedContexts = decodeWorkspaceContextInputFromCapturedFiles(
          captureRow?.files,
        );
        if (capturedContexts.length > 0) {
          contextMounts = buildIntegrityContextMounts(
            baseline.materializationDigest,
            capturedContexts,
          );
        }
      }
      const {
        rows: [attemptRow],
      } = await tx.execute<{ nextAttempt: number }>(sql`
        SELECT GREATEST(
          COALESCE((
            SELECT max(attempt) FROM operational_integrity_observations
            WHERE resource_id = ${resource.id}
              AND stage = 'verify'
              AND verify_phase = ${input.verifyPhase}
          ), 0),
          COALESCE((
            SELECT max((payload->>'attempt')::integer) FROM execution_commands
            WHERE run_id = ${run.id}
              AND kind = 'workspace.integrity.verify'
              AND payload->>'verifyPhase' = ${input.verifyPhase}
              AND payload->>'attempt' ~ '^[0-9]{1,9}$'
          ), 0)
        ) + 1 AS "nextAttempt"
      `);
      const attempt = attemptRow?.nextAttempt ?? 1;
      const newCommandId = randomUUID();
      const verifyInput: EnqueueWorkspaceIntegrityVerifyInput = {
        commandId: newCommandId,
        runId: run.id,
        executionHostId: assignment.executionHostId,
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        workspaceHandle: baseline.owner.workspaceHandle,
        workspaceGeneration: baseline.owner.workspaceGeneration,
        verifyPhase: input.verifyPhase,
        attempt,
        expectedBaselineGeneration: baseline.generation,
        expectedBaselineDigest: baseline.baselineDigest,
        ...(baseline.head !== undefined ? { expectedHead: baseline.head } : {}),
        ownedBranchRef: resource.ownedBranchRef,
        ...(baseline.materializationDigest !== undefined
          ? { materializationDigest: baseline.materializationDigest }
          : {}),
        ...(baseline.contextVectorDigest !== undefined
          ? { contextVectorDigest: baseline.contextVectorDigest }
          : {}),
        ...(contextMounts && contextMounts.length > 0 ? { contextMounts } : {}),
        limits,
        ...(input.retainedOwner ? { retainedOwner: input.retainedOwner } : {}),
        ...(input.dispatchKey ? { dispatchKey: input.dispatchKey } : {}),
      };
      await insertIntegrityCommand(tx, {
        commandId: newCommandId,
        runId: verifyInput.runId,
        executionHostId: verifyInput.executionHostId,
        executionAssignmentId: verifyInput.executionAssignmentId,
        assignmentEpoch: verifyInput.assignmentEpoch,
        targetSessionId: verifyInput.workspaceHandle,
        kind: "workspace.integrity.verify",
        payload: buildVerifyCommandPayload(verifyInput),
        stage: "verify",
        verifyPhase: verifyInput.verifyPhase,
        attempt: verifyInput.attempt,
      });

      const command = await getCommand(tx, newCommandId);
      if (!command) {
        throw new MaisterError(
          "CONFLICT",
          "Enqueued workspace integrity verify command disappeared",
          {
            details: {
              reason: "operational_integrity_indeterminate",
              commandId: newCommandId,
            },
          },
        );
      }

      return {
        kind: "enqueued",
        command,
        limitsMaxDurationSeconds: limits.maxDurationSeconds,
      };
    },
  );

  if (resolution.kind === "committed") {
    log.debug(
      {
        runId: run.id,
        commandId: resolution.cmdId,
        observationId: resolution.obs.id,
        verifyPhase: input.verifyPhase,
        verdict: resolution.obs.verdict,
      },
      "reusing committed remote operational integrity observation for dispatchKey",
    );
    return formatObservation(resolution.obs, resolution.cmdId);
  }

  const commandId = resolution.command.id;
  const limitsMaxDurationSeconds = resolution.limitsMaxDurationSeconds;

  if (resolution.kind === "enqueued") {
    await recoverWorkspacePreparation(
      db,
      resolution.command,
      input.transport ?? defaultTransport(),
      new Date(),
    );
  } else {
    const existingInFlight = resolution.command;
    const now = new Date();
    const deliverStaleAtMs =
      (existingInFlight.deliveringSince ?? existingInFlight.updatedAt).getTime() +
      COMMAND_POLICY["workspace.integrity.verify"].timeoutMs;
    const shouldReconcile =
      existingInFlight.state === "queued" ||
      (existingInFlight.state === "accepted" &&
        (!existingInFlight.nextAttemptAt ||
          existingInFlight.nextAttemptAt <= now)) ||
      (existingInFlight.state === "delivering" &&
        (!existingInFlight.nextAttemptAt ||
          existingInFlight.nextAttemptAt <= now) &&
        now.getTime() >= deliverStaleAtMs);
    if (shouldReconcile) {
      await recoverWorkspacePreparation(
        db,
        existingInFlight,
        input.transport ?? defaultTransport(),
        now,
      );
    }
  }

  const timeoutMs =
    input.timeoutMs ?? Math.max(30_000, limitsMaxDurationSeconds * 1000 + 30_000);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const waitSignal = input.signal
    ? AbortSignal.any([timeoutSignal, input.signal])
    : timeoutSignal;

  while (!waitSignal.aborted) {
    const [obs] = await db
      .select()
      .from(operationalIntegrityObservations)
      .where(eq(operationalIntegrityObservations.commandId, commandId));
    if (obs) {
      const outcome = formatObservation(obs, commandId);
      if (outcome.verdict === "clean") {
        log.info(
          {
            runId: run.id,
            commandId,
            observationId: obs.id,
            verifyPhase: input.verifyPhase,
            generation: obs.generation,
          },
          "remote operational integrity verification clean",
        );
      } else {
        log.warn(
          {
            runId: run.id,
            commandId,
            observationId: obs.id,
            verifyPhase: input.verifyPhase,
            verdict: outcome.verdict,
            reasonCodes: outcome.reasonCodes,
          },
          "remote operational integrity verification non-clean",
        );
      }
      return outcome;
    }

    const current = await getCommand(db, commandId);
    if (
      !current ||
      current.state === "failed" ||
      current.state === "fenced" ||
      current.state === "succeeded"
    ) {
      if (current?.state === "succeeded") {
        const [lateObs] = await db
          .select()
          .from(operationalIntegrityObservations)
          .where(eq(operationalIntegrityObservations.commandId, commandId));
        if (lateObs) {
          return formatObservation(lateObs, commandId);
        }
      }
      const reason =
        current?.lastError &&
        typeof current.lastError === "object" &&
        "details" in current.lastError &&
        current.lastError.details &&
        typeof current.lastError.details === "object" &&
        "reason" in current.lastError.details &&
        typeof current.lastError.details.reason === "string"
          ? current.lastError.details.reason
          : "operational_integrity_refused";
      log.warn(
        {
          runId: run.id,
          commandId,
          verifyPhase: input.verifyPhase,
          state: current?.state ?? null,
          reason,
        },
        "remote operational integrity verification command failed or fenced",
      );
      throw new MaisterError(
        "PRECONDITION",
        "Remote operational integrity verification failed",
        {
          details: {
            reason: "operational_integrity_refused",
            verifyPhase: input.verifyPhase,
            commandId,
            causeReason: reason,
          },
        },
      );
    }

    await runEventWakeBus.wait(run.id, 150, waitSignal);
  }

  // Final race check in case the observation committed right as the signal fired.
  const [finalObs] = await db
    .select()
    .from(operationalIntegrityObservations)
    .where(eq(operationalIntegrityObservations.commandId, commandId));
  if (finalObs) {
    return formatObservation(finalObs, commandId);
  }

  if (input.yieldWhenPending && input.signal?.aborted) {
    const current = await getCommand(db, commandId);
    if (current && current.state !== "failed" && current.state !== "fenced") {
      const now = new Date();
      if (
        current.state === "accepted" &&
        (!current.nextAttemptAt || current.nextAttemptAt <= now)
      ) {
        await db
          .update(executionCommands)
          .set({
            nextAttemptAt: new Date(now.getTime() + 15_000),
            updatedAt: now,
          })
          .where(
            and(
              eq(executionCommands.id, commandId),
              eq(executionCommands.state, "accepted"),
            ),
          );
      }
      log.info(
        {
          runId: run.id,
          commandId,
          verifyPhase: input.verifyPhase,
          state: current.state,
          maxDurationSeconds: limitsMaxDurationSeconds,
        },
        "remote operational integrity verify pending asynchronously; yielding for outbox wake",
      );
      throw new OperationalIntegrityVerifyPendingError({
        runId: run.id,
        commandId,
        verifyPhase: input.verifyPhase,
        commandState: current.state,
      });
    }
  }

  input.signal?.throwIfAborted();
  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "Remote operational integrity verification timed out awaiting supervisor observation",
    {
      details: {
        reason: "operational_integrity_indeterminate",
        verifyPhase: input.verifyPhase,
        commandId,
      },
    },
  );
}
