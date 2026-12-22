import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ExecutionCommand } from "@/lib/db/schema";
import type { WorkspaceArtifact, WorkspaceGitCheckpointResult, WorkspaceInputObject } from "../../../runtime/workspace-prepare";
import type { FormAnswerBinding } from "@/lib/config.schema";
import type { AddressedGitOperation } from "@/lib/execution-host/workspace-checkpoint";
import type { FlowDriverClaim } from "./graph/driver-claim";
import type { StepResult } from "./types";

import pino from "pino";
import { ZodError } from "zod";

import {
  workspaceArtifactKey,
  workspaceArtifactName,
  WORKSPACE_TEMPLATE_CONTEXT_MAX_BYTES,
  WORKSPACE_TEMPLATE_CONTEXT_NAME,
  workspaceEvidenceDigest,
} from "../../../runtime/workspace-prepare";
import { MAX_LOGICAL_OBJECT_BYTES } from "../../../runtime/object-integrity";
import { retainedArtifactTextType } from "../../../runtime/workspace-change-preview";
import { canonicalCommandJson } from "../../../runtime/command-json";
import { parseIsolationRetirement } from "../../../runtime/execution-isolation";

import { readSealedCliOutput } from "./graph/node-output";
import {
  assertFlowDriverClaim,
  FlowDriverClaimLost,
} from "./graph/driver-claim";

import { isMaisterError, MaisterError } from "@/lib/errors";
import { getCommand } from "@/lib/execution-host/commands";
import { createExecutionHosts } from "@/lib/execution-host";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import {
  getRuntimeObjectForRun,
  deterministicRuntimeObjectId,
  publishRuntimeObject,
  readRuntimeObjectContent,
} from "@/lib/execution-host/runtime-objects";
import {
  WorkspaceWorkloadPayloadSchema,
  WorkspaceWorkloadResultSchema,
  WorkspaceGitCheckpointResultSchema,
} from "@/lib/execution-host/workspace-prepare-schema";
import { reserveWorkspaceGitOperation } from "@/lib/execution-host/workspace-checkpoint";
import { dispatchQueuedWorkspaceCommand } from "@/lib/execution-host/workspace-dispatch";
import {
  reserveWorkspaceWorkload,
  workspaceWorkloadCommandId,
} from "@/lib/execution-host/workspace-workloads";
import { assertWorkspaceRunAuthority } from "@/lib/execution-host/workspace-input-authority";
import { assertPackageAnswerMedia, preparePackageAnswerMedia } from "@/lib/services/flow-question-media-delivery";

const log = pino({
  name: "addressed-workload",
  level: process.env.LOG_LEVEL ?? "info",
});

export type AddressedCliWorkload = Readonly<{
  db: Db;
  assignmentId: string;
  operationKey: string;
  artifacts?: readonly WorkspaceArtifact[];
  declarationId: string;
  workload: "cli" | "check";
}>;

export function flowWorkloadTarget(
  db: Db | undefined,
  claim: FlowDriverClaim | undefined,
  assignmentId: string | null,
  input: Pick<
    AddressedCliWorkload,
    "declarationId" | "operationKey" | "workload" | "artifacts"
  >,
): AddressedCliWorkload {
  if (
    !db ||
    claim?.scope !== "assignment" ||
    claim.assignmentId !== assignmentId
  )
    throw new MaisterError(
      "PRECONDITION",
      "Addressed command requires its assigned Flow driver",
    );

  return { ...input, db, assignmentId: claim.assignmentId };
}

/** An unsettled command still owns its workspace. The traversal must yield. */
export class FlowWorkloadContinuationPending extends MaisterError {
  constructor(commandId: string) {
    super("PRECONDITION", "Flow workload awaits durable host evidence", {
      details: { reason: "flow_workload_continuation_pending", commandId },
    });
  }
}

/** A retired refusal cannot resume or retry the refused Flow action. */
export class ProtectedFlowWorkloadRefused extends MaisterError {
  constructor(commandId: string, reason: string) {
    super("PRECONDITION", "The protected Flow workload was refused", {
      details: { reason, commandId },
    });
  }
}

function readWorkloadRetirement(value: unknown): ReturnType<typeof parseIsolationRetirement> | null {
  try {
    return parseIsolationRetirement(value);
  } catch (error) {
    if (!(error instanceof ZodError)) throw error;
    return null;
  }
}

/** Run a driver-owned Git operation through the same retained host command and event plane. */
export async function runAddressedGitOperation(db: Db, operation: AddressedGitOperation, signal: AbortSignal): Promise<WorkspaceGitCheckpointResult> {
  const command = await reserveWorkspaceGitOperation(db, operation);
  return settleAddressedGitOperation(db, command, signal);
}

/** Delivery can yield to a later receipt without granting another effect. */
export async function settleAddressedGitOperation(
  db: Db,
  command: ExecutionCommand,
  signal: AbortSignal,
): Promise<WorkspaceGitCheckpointResult> {
  if (
    command.kind !== "workspace.restore" &&
    command.kind !== "workspace.checkpoint"
  )
    throw new MaisterError("PRECONDITION", "Expected an addressed Git command");
  if (command.state === "queued" && command.attempts === 0) {
    try {
      await dispatchQueuedWorkspaceCommand(db, {
        runId: command.runId,
        commandId: command.id,
      });
    } catch (error) {
      if (!isMaisterError(error) || (error.code !== "EXECUTOR_UNAVAILABLE" && error.code !== "ACP_PROTOCOL")) throw error;
      // The event can commit on another replica before the acknowledgement times out.
      log.warn(
        {
          runId: command.runId,
          commandId: command.id,
          reason: error.details?.reason,
        },
        "checking projected Git result after uncertain delivery",
      );
    }
  }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  while (!deadline.aborted) {
    const applied = await getCommand(db, command.id);
    if (applied?.state === "succeeded") {
      const result = WorkspaceGitCheckpointResultSchema.safeParse({
        generation: applied.result?.generation,
        checkpointId: applied.result?.checkpointId,
        tree: applied.result?.tree,
        baseTree: applied.result?.baseTree,
        resultingTree: applied.result?.resultingTree,
      });
      if (result.success) return result.data;
      throw new MaisterError("ACP_PROTOCOL", "The applied Git checkpoint receipt is inconsistent");
    }
    if (applied?.state === "failed")
      throw new MaisterError("CHECKPOINT", "The selected supervisor refused the workspace Git operation", {
        details: { reason: "workspace_checkpoint_unknown", commandId: command.id },
      });
    if (applied?.state === "fenced" || applied?.transportState === "reconciliation_required") break;
    await runEventWakeBus.wait(command.runId, 500, deadline);
  }
  throw new FlowWorkloadContinuationPending(command.id);
}

type CliOutput = Pick<StepResult, "stdout" | "stderr" | "originalOutput" | "sealedArtifacts">;

async function sealTemplateContext(
  work: AddressedCliWorkload,
  runId: string,
  values: Readonly<Record<string, unknown>>,
): Promise<WorkspaceInputObject> {
  let content: unknown;
  let bytes: Buffer;
  try {
    content = JSON.parse(
      JSON.stringify({ version: 1, declarationId: work.declarationId, values }),
    );
    bytes = Buffer.from(canonicalCommandJson(content));
  } catch {
    throw new MaisterError(
      "CONFIG",
      "The addressed workload template context must be JSON",
      {
        details: { reason: "workspace_template_context_invalid" },
      },
    );
  }
  if (bytes.byteLength > WORKSPACE_TEMPLATE_CONTEXT_MAX_BYTES)
    throw new MaisterError(
      "CONFIG",
      "The addressed workload template context exceeds 128 KiB",
      {
        details: { reason: "workspace_template_context_invalid" },
      },
    );
  await assertWorkspaceRunAuthority(work.db, runId);
  const client = await createExecutionHosts({ db: work.db }).forAssignment({
    id: work.assignmentId,
  });
  const sha256 = workspaceEvidenceDigest(content);
  const published = await publishRuntimeObject({
    client,
    objectId: deterministicRuntimeObjectId({
      runId,
      sourceKey: `workspace-template:${work.assignmentId}:${work.operationKey}`,
      sha256,
    }),
    kind: "capability_profile",
    logicalName: WORKSPACE_TEMPLATE_CONTEXT_NAME,
    mimeType: "application/json",
    retentionClass: "run",
    bytes,
  });

  return { objectId: published.objectId, sha256 };
}

async function readWorkloadOutputs(
  db: Db,
  command: ExecutionCommand,
  references: readonly WorkspaceInputObject[],
  artifacts: readonly WorkspaceArtifact[],
  signal: AbortSignal,
): Promise<(CliOutput & { hasSealedStreams: boolean }) | null> {
  const { runId } = command;
  const records = new Map<string, WorkspaceInputObject>();
  const declared = new Map(artifacts.map((artifact) =>
    [workspaceArtifactName(command.id, workspaceArtifactKey(artifact)), artifact]));
  const sealedArtifacts: NonNullable<StepResult["sealedArtifacts"]>[number][] = [];
  let textSize = 0n;
  for (const reference of references) {
    const metadata = await getRuntimeObjectForRun({
      db,
      runId,
      objectId: reference.objectId,
    });
    if (!metadata || metadata.object.state === "pending") return null;
    const { object } = metadata;
    const artifact = declared.get(object.logicalName);
    if (artifact) {
      if (object.executionAssignmentId !== command.executionAssignmentId ||
          object.assignmentEpoch !== command.assignmentEpoch || object.executionHostId !== command.executionHostId ||
          object.state !== "available" || !object.sourceEventId || object.generation !== 1 ||
          object.sha256 !== reference.sha256 || object.kind !== "diagnostic" || object.retentionClass !== "run" ||
          object.sizeBytes === null || object.sizeBytes > MAX_LOGICAL_OBJECT_BYTES ||
          object.mimeType !== (retainedArtifactTextType(artifact.path) ?? "application/octet-stream"))
        throw new MaisterError("PRECONDITION", "The declared file has no matching workload seal");
      sealedArtifacts.push({ ...reference, id: artifact.id, sizeBytes: Number(object.sizeBytes) });
      declared.delete(object.logicalName);
      continue;
    }
    const structured = object.logicalName === "workload-result.json";
    if (!structured) textSize += object.sizeBytes ?? 0n;
    if (
      object.executionAssignmentId !== command.executionAssignmentId ||
      object.executionHostId !== command.executionHostId ||
      object.sha256 !== reference.sha256 ||
      object.kind !== "diagnostic" ||
      object.sizeBytes === null ||
      textSize > 4 * 1024 * 1024 ||
      records.has(object.logicalName) ||
      (structured
        ? object.mimeType !== "application/json" || object.sizeBytes > 262_144
        : !["workload-stdout.txt", "workload-stderr.txt"].includes(
            object.logicalName,
          ) || object.mimeType !== "text/plain")
    )
      throw new MaisterError(
        "ACP_PROTOCOL",
        "Workspace workload output differs from its sealed receipt",
      );
    records.set(object.logicalName, reference);
  }

  const readText = async (logicalName: string): Promise<string> => {
    const reference = records.get(logicalName);
    if (!reference) return "";
    const { content } = await readRuntimeObjectContent({
      db,
      runId,
      objectId: reference.objectId,
      signal,
    });

    return new TextDecoder().decode(content.bytes);
  };
  const structured = records.get("workload-result.json");
  const stdout = await readText("workload-stdout.txt");
  const stderr = await readText("workload-stderr.txt");
  const originalOutput = structured
    ? await readSealedCliOutput({ db, runId, ...structured, signal })
    : undefined;

  return {
    stdout,
    stderr,
    originalOutput,
    hasSealedStreams: records.has("workload-stdout.txt") && records.has("workload-stderr.txt"),
    ...(artifacts.length ? { sealedArtifacts } : {}),
  };
}

/** Run a previously sealed declaration using only host ledger and object receipts. */
export async function runAddressedCliWorkload(
  work: AddressedCliWorkload,
  input: Readonly<{
    runId: string;
    timeoutMs: number;
    templateValues?: Readonly<Record<string, unknown>>;
    formAnswers?: Readonly<{ attemptId: string; bindings: readonly FormAnswerBinding[] }>;
    driver?: Readonly<{ claim: FlowDriverClaim; signal: AbortSignal }>;
  }>,
): Promise<StepResult> {
  const { db } = work;
  const { runId, driver } = input;
  const startedAt = Date.now();
  if (driver?.signal.aborted) throw new FlowDriverClaimLost(driver.claim);
  const existing = input.templateValues
    ? await getCommand(db, workspaceWorkloadCommandId({ ...work, runId }))
    : null;
  const templateContext = existing
    ? WorkspaceWorkloadPayloadSchema.parse(existing.payload).templateContext
    : input.templateValues
      ? await sealTemplateContext(work, runId, input.templateValues)
      : undefined;
  if (input.templateValues && !templateContext)
    throw new MaisterError(
      "CONFLICT",
      "The addressed workload has no retained template context",
    );
  const recipient = input.formAnswers && {
    ...input.formAnswers,
    runner: null,
    runId,
    client: await createExecutionHosts({ db }).forAssignment({ id: work.assignmentId }),
  };
  const answerFiles = recipient ? (await preparePackageAnswerMedia(db, recipient, driver?.signal))
    .map(({ alias, objectId, sha256 }) => ({ alias, objectId, sha256 })) : [];
  const admitted = await reserveWorkspaceWorkload(db, {
    ...work,
    runId,
    artifactKeys: work.artifacts?.map(workspaceArtifactKey),
    templateContext,
    answerFiles,
    ...(recipient ? {
      assertAnswerFiles: (tx: Db) => assertPackageAnswerMedia(tx, recipient, answerFiles.map(({ objectId }) => objectId)),
    } : {}),
    ...(driver
      ? { assertDriver: (tx: Db) => assertFlowDriverClaim(tx, driver.claim) }
      : {}),
  });
  const deadline = AbortSignal.timeout(input.timeoutMs + 30_000);
  const signal = driver ? AbortSignal.any([deadline, driver.signal]) : deadline;
  if (admitted.state === "queued") {
    try {
      await dispatchQueuedWorkspaceCommand(db, {
        runId,
        commandId: admitted.id,
      });
    } catch (error) {
      if (
        !isMaisterError(error) ||
        error.code !== "EXECUTOR_UNAVAILABLE"
      )
        throw error;
      log.warn(
        { runId, commandId: admitted.id, reason: error.details?.reason },
        "workspace workload delivery awaits recovery",
      );
    }
  }
  while (!signal.aborted) {
    const settled = await getCommand(db, admitted.id);
    if (signal.aborted) break;
    const refusal = settled?.lastError?.details;
    const reason = typeof refusal === "object" && refusal !== null &&
      "reason" in refusal && typeof refusal.reason === "string"
      ? refusal.reason
      : undefined;
    if (
      settled?.state === "failed" &&
      reason === "workspace_template_context_invalid"
    )
      throw new MaisterError(
        "CONFIG",
        "The selected supervisor could not render the declared workload",
        {
          details: { reason: "workspace_template_context_invalid" },
        },
      );
    if (
      settled?.state === "failed" &&
      settled.payload.isolationIntent !== undefined &&
      (settled.transportState === "not_sent" || settled.transportState === "acknowledged") &&
      reason !== "addressed_stop_before_workspace_delivery" &&
      reason !== "workspace_workload_cancelled"
    ) {
      const retirement = readWorkloadRetirement(settled.lastError?.isolationRetirement);
      if (retirement && (settled.transportState === "acknowledged" || retirement.reason === "no_start"))
        throw new ProtectedFlowWorkloadRefused(admitted.id, reason ?? "isolation_unavailable");
    }
    if (
      !settled ||
      settled.state === "failed" ||
      settled.transportState === "reconciliation_required"
    )
      throw new FlowWorkloadContinuationPending(admitted.id);
    if (settled.state === "succeeded") {
      const {
        eventId: _eventId,
        outcomeSha256: _outcomeSha256,
        isolationRetirement,
        ...stored
      } = settled.result ?? {};
      const result = WorkspaceWorkloadResultSchema.safeParse(stored);
      if (!result.success || result.data.quiescence !== "proved")
        throw new FlowWorkloadContinuationPending(admitted.id);
      const protectedWorkload =
        settled.payload?.isolationIntent !== undefined ||
        result.data.isolationApplied !== undefined ||
        isolationRetirement !== undefined;
      if (protectedWorkload && !readWorkloadRetirement(isolationRetirement))
        throw new FlowWorkloadContinuationPending(admitted.id);
      const output = await readWorkloadOutputs(
        db,
        settled,
        result.data.objects,
        work.artifacts ?? [],
        signal,
      ).catch((error: unknown) => {
        if (signal.aborted) return null;
        if (
          isMaisterError(error) &&
          (error.code === "EXECUTOR_UNAVAILABLE" ||
            error.details?.reason === "command_in_progress" ||
            (error.code === "ACP_PROTOCOL" &&
              (error.details?.httpStatus === 502 ||
                error.details?.httpStatus === 503 ||
                error.details?.httpStatus === 504)))
        ) {
          log.warn(
            {
              runId,
              commandId: admitted.id,
              code: error.code,
              reason: error.details?.reason,
            },
            "workload output verification awaits host availability",
          );

          return null;
        }
        throw error;
      });
      if (output && !signal.aborted) {
        const { hasSealedStreams, ...resultOutput } = output;
        const ok =
          result.data.processOutcome === "exited" && result.data.exitCode === 0 &&
          (!protectedWorkload || (
            result.data.isolationApplied !== undefined &&
            result.data.outputState === "sealed" && hasSealedStreams
          ));

        return {
          ...resultOutput,
          ok,
          exitCode: result.data.exitCode ?? undefined,
          ...(ok
            ? {}
            : {
                errorCode:
                  result.data.processOutcome === "interrupted"
                    ? "CRASH"
                    : "PRECONDITION",
              }),
          durationMs: Date.now() - startedAt,
          vars: {},
        };
      }
    }
    await runEventWakeBus.wait(runId, 2_000, signal);
  }
  if (driver?.signal.aborted) throw new FlowDriverClaimLost(driver.claim);

  throw new FlowWorkloadContinuationPending(admitted.id);
}
