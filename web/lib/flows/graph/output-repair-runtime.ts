import "server-only";

import type { NodeAttemptOutputContract } from "@/lib/db/schema";
import type { BoundClient } from "@/lib/execution-host";
import type { RuntimeObjectTransportResolver } from "@/lib/execution-host/runtime-objects";
import type { Db } from "@/lib/execution-host/db";
import type { StepResult } from "../types";
import type { AgentExecution, KeptAgentSession } from "../runner-agent";
import type { CompiledNode } from "./compile";
import type { FlowDriverClaim } from "./driver-claim";
import type { LoadedRun } from "./runner-core";
import type {
  ClassifiedOutputDeficiencies,
  NodeAttemptOutputRepair,
  NodeAttemptOutputRepairSnapshot,
  OutputDeficiencyCode,
  OutputRepairDeficiencyInput,
  OutputRepairFailureSummary,
  OutputRepairRetainedStructuredOutput,
  OutputRepairRound,
  OutputRepairStatus,
} from "./output-repair";
import type {
  RepairExpectedContract,
  RepairPreservedOutput,
} from "./repair-feedback";
import type { StructuredOutputOutcome } from "./node-output";

import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  assertFlowDriverClaim,
  assertFlowDriverCommit,
  isFlowDriverClaimLost,
} from "./driver-claim";
import { redactUntrustedRepairText } from "./repair-feedback";

import {
  executionCommands,
  executionEvents,
  executionHosts,
  executionRuntimeObjects,
  nodeAttempts,
  runSessionIncarnations,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isFencedError, readRuntimeObjectContent } from "@/lib/execution-host";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { verifyAddressedWorkspaceOutputs } from "@/lib/execution-host/workspace-preparation";
import {
  buildVerificationFileRequests,
  outputVerificationCommandId,
  reconcileArtifactCandidates,
  resolveHostStoreId,
  workspaceOutputVerificationControl,
  type DeclaredAiWorkspaceFile,
  type ReconciledArtifactCandidates,
} from "@/lib/execution-host/workspace-output-verification-control";
import {
  deterministicRevisionObjectId,
  workspaceOutputVerificationRequestDigest,
} from "../../../../runtime/workspace-output-verification";
import type {
  WorkspaceOutputVerificationMode,
  WorkspaceOutputVerificationRequest,
  WorkspaceOutputVerificationResponse,
} from "../../../../runtime/workspace-output-verification";
import { isUnknownOutcome } from "@/lib/execution-host/deliverer-policy";
import { isProjectionTransactionUnavailable } from "@/lib/execution-host/events/projection-transaction";
import { ADMISSIBLE_PROMPT_INCARNATION_STATES } from "@/lib/execution-host/session-binding";
import { nodeOutputMaxBytes } from "@/lib/instance-config";
import { notifyOutputRepairChanged } from "@/lib/runs/peek-wake";
import { appendManagerRunStreamEvent } from "@/lib/runs/run-stream-event";

import { isProvedPreAcceptSessionLoss } from "./action-resume";
import { computeDecideOutcome } from "./decide-eval";
import { readNodeChangedPaths } from "./gates-exec";
import { matchesChangePaths } from "./mutation-check";
import {
  extractSentinelBlock,
  NODE_OUTPUT_TRANSPORT,
  validateNodeStructuredOutput,
} from "./node-output";
import {
  boundOutputRepairRecord,
  classifyOutputDeficiencies,
  classifyRoutingOutcome,
} from "./output-repair";
import {
  parsePlanReviewBytes,
  planReviewOutputBindings,
  type PlanReviewOutputBindings,
  type ResolvedPlanReviewObjectIds,
} from "./plan-review-artifact";
import { FlowPromptContinuationPending } from "./prompt-owner";
import { isCompanyFlowRun, requireRepositoryFlowRun } from "./runner-core";

const log = pino({
  name: "flow-output-repair",
  level: process.env.LOG_LEVEL ?? "info",
});

const STRUCTURED_DEFICIENCY_CODES: ReadonlySet<OutputDeficiencyCode> = new Set([
  "structured_missing",
  "structured_malformed",
  "structured_too_large",
  "structured_field_missing",
  "structured_schema_violation",
  "schema_unresolvable",
  "manifest_config_invalid",
]);

export interface EvaluateAiAttemptOutputsInput {
  node: CompiledNode;
  result: Pick<StepResult, "stdout" | "vars" | "originalOutput" | "acpSessionId">;
  attempt: number;
  nodeAttemptId: string;
  promptOrdinal: number;
  runId: string;
  loaded: LoadedRun;
  runtimeRoot: string;
  worktreePath: string | undefined;
  attemptCheckpointRef: string | null;
  execution?: AgentExecution;
  bindExecution?: () => Promise<AgentExecution>;
  driverClaim?: FlowDriverClaim;
  signal?: AbortSignal;
  rootDb: Db;
  db: Db;
  priorRepair: NodeAttemptOutputRepair | null;
  priorSnapshot: NodeAttemptOutputRepairSnapshot | null;
  /** Phase 4 (T21) extension hook for declared file & plan_review verification. */
  extraDeficiencies?: readonly OutputRepairDeficiencyInput[];
  extraPreservedOutputs?: readonly RepairPreservedOutput[];
  planReviewExpected?: { documentArtifactId: string; reviewArtifactId: string };
}

export interface EvaluatedAiAttemptOutputs {
  classified: ClassifiedOutputDeficiencies;
  structuredOutput: StructuredOutputOutcome;
  retainedStructuredOutput: OutputRepairRetainedStructuredOutput | null;
  preservedOutputs: RepairPreservedOutput[];
  expectedContract: RepairExpectedContract;
  truncated: boolean;
}

function priorRoundRequestedStructuredFix(
  priorRepair: NodeAttemptOutputRepair | null,
): boolean {
  if (!priorRepair || priorRepair.rounds.length === 0) return true;
  const last = priorRepair.rounds[priorRepair.rounds.length - 1];

  return last.deficiencies.some((d) => STRUCTURED_DEFICIENCY_CODES.has(d.code));
}

function structuredFailureToDeficiencies(
  outcome: Extract<StructuredOutputOutcome, { ok: false }>,
): OutputRepairDeficiencyInput[] {
  switch (outcome.deficiencyKind) {
    case "schema_unresolvable":
      return [
        {
          code: "schema_unresolvable",
          summary: outcome.reason,
          errorCode: "CONFIG",
        },
      ];
    case "cli_output_path_escape":
      return [
        {
          code: "manifest_config_invalid",
          summary: outcome.reason,
          errorCode: "CONFIG",
        },
      ];
    case "absent":
      return [
        {
          code: "structured_missing",
          summary: outcome.reason,
          errorCode: "CONFIG",
        },
      ];
    case "too_large":
      return [
        {
          code: "structured_too_large",
          summary: outcome.reason,
          errorCode: "CONFIG",
        },
      ];
    case "malformed":
      return [
        {
          code: "structured_malformed",
          summary: outcome.reason,
          errorCode: "CONFIG",
        },
      ];
    case "schema":
      if (outcome.issues && outcome.issues.length > 0) {
        return outcome.issues.map((issue) => ({
          code:
            issue.code === "required"
              ? "structured_field_missing"
              : "structured_schema_violation",
          fieldPath: issue.path,
          summary: issue.message,
          errorCode: "CONFIG",
        }));
      }

      return [
        {
          code: "structured_schema_violation",
          summary: outcome.reason,
          errorCode: "CONFIG",
        },
      ];
    default:
      return [
        {
          code: outcome.nonCorrectable
            ? "schema_unresolvable"
            : "structured_schema_violation",
          summary: outcome.reason,
          errorCode: "CONFIG",
        },
      ];
  }
}

export function buildRepairExpectedContract(
  node: CompiledNode,
  planReview?: { documentArtifactId: string; reviewArtifactId: string },
): RepairExpectedContract {
  const resultDecl = node.output?.result;
  const declaredFiles = (node.output?.produces ?? [])
    .filter((item) => item.path !== undefined && !item.visual_evidence)
    .map((item) => ({
      id: item.id,
      path: item.path!,
      allowEmpty: item.allow_empty ?? true,
      ...(item.required_sections?.length
        ? { requiredSections: item.required_sections }
        : {}),
    }));

  return {
    ...(resultDecl
      ? {
          structuredSchemaRef: resultDecl.schema,
          structuredRequired: resultDecl.required ?? false,
        }
      : {}),
    ...(declaredFiles.length > 0 ? { declaredFiles } : {}),
    ...(node.output?.changes?.required
      ? {
          requiredChanges: {
            ...(node.output.changes.paths?.length
              ? { paths: node.output.changes.paths }
              : {}),
          },
        }
      : {}),
    ...(node.decide?.from.startsWith("output.")
      ? { allowedOutcomes: Object.keys(node.transitions).sort() }
      : {}),
    ...(planReview ? { planReview } : {}),
  };
}

/**
 * ADR-252 (T14/T15): runs all deterministic post-action output checks before
 * `pre_finish.gates`, artifact promotion, and result publication.
 */
export async function evaluateAiAttemptOutputs(
  input: EvaluateAiAttemptOutputsInput,
): Promise<EvaluatedAiAttemptOutputs> {
  const { node, result, loaded } = input;
  const rawDeficiencies: OutputRepairDeficiencyInput[] = [];
  const preservedOutputs: RepairPreservedOutput[] = [
    ...(input.extraPreservedOutputs ?? []),
  ];
  let retainedStructuredOutput: OutputRepairRetainedStructuredOutput | null =
    input.priorSnapshot?.validStructuredOutput ?? null;
  let structuredOutput: StructuredOutputOutcome = { ok: true };
  let structuredTruncated = false;

  const resultDecl = node.output?.result;

  if (resultDecl) {
    const transport = NODE_OUTPUT_TRANSPORT[node.nodeType];
    const canReuseRetained =
      input.promptOrdinal > 0 &&
      retainedStructuredOutput !== null &&
      !priorRoundRequestedStructuredFix(input.priorRepair) &&
      transport === "sentinel";
    const sentinelAbsent = canReuseRetained
      ? (result.originalOutput ??
          extractSentinelBlock(result.stdout, nodeOutputMaxBytes())).kind ===
        "absent"
      : false;

    if (canReuseRetained && sentinelAbsent && retainedStructuredOutput) {
      const retainedVal = retainedStructuredOutput.value;

      if (
        retainedVal !== null &&
        typeof retainedVal === "object" &&
        !Array.isArray(retainedVal)
      ) {
        result.vars = {
          ...result.vars,
          ...(retainedVal as Record<string, unknown>),
        };
      }
      const retainedContract = retainedStructuredOutput.contract as
        | NodeAttemptOutputContract
        | undefined;
      const valueBytes = Buffer.byteLength(
        JSON.stringify(retainedVal) ?? "",
        "utf8",
      );

      structuredOutput = {
        ok: true,
        ...(retainedContract ? { contract: retainedContract } : {}),
        ...(retainedVal !== null &&
        typeof retainedVal === "object" &&
        !Array.isArray(retainedVal)
          ? { value: retainedVal as Record<string, unknown>, valueBytes }
          : {}),
      };
      preservedOutputs.push({ kind: "structured" });
      log.debug(
        {
          runId: input.runId,
          nodeId: node.id,
          nodeAttemptId: input.nodeAttemptId,
          promptOrdinal: input.promptOrdinal,
          capturedAtOrdinal: retainedStructuredOutput.capturedAtOrdinal,
        },
        "reused retained valid structured output from output_repair_snapshot",
      );
    } else {
      structuredOutput = await validateNodeStructuredOutput({
        node,
        result,
        attempt: input.attempt,
        nodeAttemptId: input.nodeAttemptId,
        runId: input.runId,
        projectSlug: loaded.projectSlug,
        runtimeRoot: input.runtimeRoot,
        flowInstallPath: loaded.flowInstallPath,
        resultContract: loaded.run.resultContract ?? null,
        knowledgeAccess: loaded.run.knowledgeAccess,
        deferFailure: true,
        collectAll: true,
        db: input.db,
      });
      if (structuredOutput.ok) {
        if (structuredOutput.value !== undefined) {
          retainedStructuredOutput = {
            value: structuredOutput.value,
            capturedAtOrdinal: input.promptOrdinal,
            ...(structuredOutput.contract
              ? { contract: structuredOutput.contract }
              : {}),
          };
          preservedOutputs.push({ kind: "structured" });
        }
      } else {
        structuredTruncated = Boolean(structuredOutput.truncated);
        rawDeficiencies.push(
          ...structuredFailureToDeficiencies(structuredOutput),
        );
      }
    }
  }

  // Routing check runs only when structured output succeeded (or is absent),
  // avoiding a spurious routing deficiency when the JSON block itself failed.
  if (structuredOutput.ok && node.decide?.from.startsWith("output.")) {
    const computed = computeDecideOutcome({
      decide: node.decide,
      vars: (result.vars ?? {}) as Record<string, unknown>,
      legacy: "success",
    });
    const routingDeficiency = classifyRoutingOutcome({
      decideFrom: node.decide.from,
      outcome: computed,
      transitionKeys: Object.keys(node.transitions),
    });

    if (routingDeficiency) {
      rawDeficiencies.push(routingDeficiency);
    }
  }

  if (input.extraDeficiencies && input.extraDeficiencies.length > 0) {
    rawDeficiencies.push(...input.extraDeficiencies);
  }

  // Explicit repository change check (`output.changes.required: true`).
  // Nodes without `output.changes.required: true` emit 0 deficiencies with 0 edits.
  if (node.output?.changes?.required === true) {
    if (isCompanyFlowRun(loaded)) {
      rawDeficiencies.push({
        code: "workspace_root_unverified",
        summary: "output.changes.required is unavailable on company-scoped runs without a repository workspace",
        errorCode: "PRECONDITION",
      });
    } else {
      const repoLoaded = requireRepositoryFlowRun(loaded);
      const evidence = await readNodeChangedPaths({
        node,
        loaded: repoLoaded,
        ctx: {
          runtimeRoot: input.runtimeRoot,
          worktreePath: input.worktreePath,
          execution: input.execution,
          bindExecution: input.bindExecution,
          flowDriverClaim: input.driverClaim,
          signal: input.signal,
          rootDb: input.rootDb,
          workspaceCheckpointRef: input.attemptCheckpointRef,
          db: input.db,
        },
      });
      const patterns = node.output.changes.paths;
      const matched = evidence.evaluated
        ? matchesChangePaths(evidence.nodeTouched, patterns)
        : [];

      log.debug(
        {
          runId: input.runId,
          nodeId: node.id,
          nodeAttemptId: input.nodeAttemptId,
          evaluated: evidence.evaluated,
          touchedCount: evidence.nodeTouched.length,
          matchedCount: matched.length,
          hasPatterns: Boolean(patterns && patterns.length > 0),
        },
        "output.changes evaluated",
      );
      if (!evidence.evaluated) {
        rawDeficiencies.push({
          code: "workspace_root_unverified",
          summary: "repository diff could not be evaluated to verify output.changes",
          errorCode: "PRECONDITION",
        });
      } else if (matched.length === 0) {
        const scope =
          patterns && patterns.length > 0
            ? ` matching [${patterns.join(", ")}]`
            : "";

        rawDeficiencies.push({
          code: "changes_missing",
          summary: `no repository changes were detected${scope}`,
          errorCode: "PRECONDITION",
        });
      }
    }
  }

  const hostPaths = input.worktreePath ? [input.worktreePath] : undefined;
  const sanitized = rawDeficiencies.map((d) => ({
    ...d,
    summary: redactUntrustedRepairText(d.summary, hostPaths),
  }));
  const classified = classifyOutputDeficiencies(sanitized);
  const truncated = classified.truncated || structuredTruncated;

  log.debug(
    {
      runId: input.runId,
      nodeId: node.id,
      nodeAttemptId: input.nodeAttemptId,
      promptOrdinal: input.promptOrdinal,
      deficiencyCount: classified.deficiencies.length,
      truncated,
      deficiencyCodes: classified.deficiencyCodes,
      recoverable: classified.recoverable,
    },
    "output repair evaluation finished",
  );

  return {
    classified,
    structuredOutput,
    retainedStructuredOutput,
    preservedOutputs,
    expectedContract: buildRepairExpectedContract(node, input.planReviewExpected),
    truncated,
  };
}

export function diffRoundDeficiencyCodes(
  previousRound: OutputRepairRound | undefined,
  currentCodes: readonly OutputDeficiencyCode[],
): {
  resolvedCodes: OutputDeficiencyCode[];
  remainingCodes: OutputDeficiencyCode[];
} {
  const prevCodes = new Set(
    (previousRound?.deficiencies ?? []).map((d) => d.code),
  );
  const nextSet = new Set(currentCodes);
  const resolvedCodes = [...prevCodes]
    .filter((code) => !nextSet.has(code))
    .sort();
  const remainingCodes = [...nextSet].sort();

  return { resolvedCodes, remainingCodes };
}

export function buildClosedRepairRecord(input: {
  existing: NodeAttemptOutputRepair | null;
  status: OutputRepairStatus;
  disposition?: string;
  roundOutcome?: OutputRepairRound["outcome"];
  completedAt: Date;
  commandId?: string | null;
  resolvedCodes?: OutputDeficiencyCode[];
  remainingCodes?: OutputDeficiencyCode[];
  originalFailure?: OutputRepairFailureSummary;
  maxTurns: number;
}): NodeAttemptOutputRepair | null {
  const completedIso = input.completedAt.toISOString();

  if (!input.existing) {
    if (!input.originalFailure) return null;

    return boundOutputRepairRecord({
      schemaVersion: 1,
      status: input.status,
      maxTurns: Math.max(0, Math.min(5, input.maxTurns)),
      usedTurns: 0,
      originalFailure: input.originalFailure,
      rounds: [],
      ...(input.disposition ? { disposition: input.disposition } : {}),
    });
  }
  const rounds = input.existing.rounds.map((round, idx) => {
    if (idx !== input.existing!.rounds.length - 1 || !input.roundOutcome) {
      return round;
    }
    const startMs = Date.parse(round.dispatchedAt ?? round.authorizedAt);
    const durationMs = Number.isFinite(startMs)
      ? Math.max(0, input.completedAt.getTime() - startMs)
      : undefined;

    return {
      ...round,
      completedAt: completedIso,
      ...(input.commandId && !round.commandId
        ? { commandId: input.commandId }
        : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      outcome: input.roundOutcome,
      ...(input.resolvedCodes ? { resolvedCodes: input.resolvedCodes } : {}),
      ...(input.remainingCodes ? { remainingCodes: input.remainingCodes } : {}),
    };
  });

  return boundOutputRepairRecord({
    ...input.existing,
    status: input.status,
    rounds,
    ...(input.disposition ? { disposition: input.disposition } : {}),
  });
}

export function totalRepairDurationMs(
  repair: NodeAttemptOutputRepair | null,
): number {
  if (!repair) return 0;

  return repair.rounds.reduce((sum, r) => sum + (r.durationMs ?? 0), 0);
}

export async function persistOutputRepairState(
  db: Db,
  input: {
    runId: string;
    nodeAttemptId: string;
    outputRepair?: NodeAttemptOutputRepair | null;
    outputRepairSnapshot?: NodeAttemptOutputRepairSnapshot | null;
    clearActionResume?: boolean;
    driverClaim?: FlowDriverClaim;
  },
): Promise<void> {
  const patch: Record<string, unknown> = {};

  if (input.outputRepair !== undefined) patch.outputRepair = input.outputRepair;
  if (input.outputRepairSnapshot !== undefined) {
    patch.outputRepairSnapshot = input.outputRepairSnapshot;
  }
  if (input.clearActionResume) patch.actionResume = null;
  if (Object.keys(patch).length === 0) return;

  await db.transaction(async (tx: Db) => {
    if (input.driverClaim) {
      await assertFlowDriverCommit(tx, input.driverClaim);
    }
    await tx
      .update(nodeAttempts)
      .set(patch)
      .where(
        and(
          eq(nodeAttempts.id, input.nodeAttemptId),
          eq(nodeAttempts.runId, input.runId),
        ),
      );
    if (input.outputRepair !== undefined) {
      await notifyOutputRepairChanged(tx, input.runId);
    }
  });
}

export async function emitOutputRepairStreamEvent(
  db: Db,
  runId: string,
  sourceKey: string,
  type:
    | "node.output_repair.started"
    | "node.output_repair.round_completed"
    | "node.output_repair.resolved"
    | "node.output_repair.stopped",
  data: Record<string, unknown>,
): Promise<void> {
  try {
    await appendManagerRunStreamEvent(db, {
      runId,
      sourceKey,
      event: { type, data },
    });
  } catch (err) {
    if (
      isFlowDriverClaimLost(err) ||
      isFencedError(err) ||
      isProjectionTransactionUnavailable(err)
    )
      throw err;
    log.warn(
      {
        runId,
        type,
        sourceKey,
        err: err instanceof Error ? err.message : String(err),
      },
      "output repair stream-event append failed",
    );
  }
}

export async function lookupSourceTurnBinding(
  db: Db,
  input: {
    runId: string;
    nodeAttemptId: string;
    assignmentId: string;
    promptOrdinal: number;
    fallbackCommandId?: string | null;
    fallbackIncarnationId?: string | null;
  },
): Promise<{
  commandId: string | null;
  incarnationId: string | null;
  acpSessionId: string | null;
}> {
  const [cmd] = await db
    .select({
      id: executionCommands.id,
      ownerRef: executionCommands.ownerRef,
    })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, input.runId),
        eq(
          executionCommands.logicalOperationKey,
          `flow_node_attempt:node:${input.nodeAttemptId}:${input.promptOrdinal}`,
        ),
      ),
    )
    .limit(1);
  const refIncarnation = (cmd?.ownerRef as { incarnationId?: unknown } | null)
    ?.incarnationId;
  let incarnationId =
    typeof refIncarnation === "string"
      ? refIncarnation
      : (input.fallbackIncarnationId ?? null);
  let acpSessionId: string | null = null;

  if (incarnationId) {
    const [inc] = await db
      .select({ acpSessionId: runSessionIncarnations.acpSessionId })
      .from(runSessionIncarnations)
      .where(eq(runSessionIncarnations.id, incarnationId))
      .limit(1);

    acpSessionId = inc?.acpSessionId ?? null;
  } else {
    const [inc] = await db
      .select({
        id: runSessionIncarnations.id,
        acpSessionId: runSessionIncarnations.acpSessionId,
      })
      .from(runSessionIncarnations)
      .where(
        and(
          eq(runSessionIncarnations.runId, input.runId),
          eq(runSessionIncarnations.executionAssignmentId, input.assignmentId),
        ),
      )
      .orderBy(desc(runSessionIncarnations.createdAt))
      .limit(1);

    incarnationId = inc?.id ?? null;
    acpSessionId = inc?.acpSessionId ?? null;
  }

  return {
    commandId: cmd?.id ?? input.fallbackCommandId ?? null,
    incarnationId,
    acpSessionId,
  };
}

/**
 * After a Web crash between `authorizeOutputRepair(live_reuse)` and prompt
 * dispatch, reconstruct a `KeptAgentSession` handle if the source incarnation
 * is still `created | active` on the same assignment.
 */
export async function recoverKeptSessionForIncarnation(
  db: Db,
  input: {
    runId: string;
    assignmentId: string;
    sourceIncarnationId: string;
    sourceCommandId: string;
    requireConfirmedTeardown: boolean;
    execution: AgentExecution;
  },
): Promise<KeptAgentSession | null> {
  const [inc] = await db
    .select()
    .from(runSessionIncarnations)
    .where(
      and(
        eq(runSessionIncarnations.id, input.sourceIncarnationId),
        eq(runSessionIncarnations.runId, input.runId),
        eq(runSessionIncarnations.executionAssignmentId, input.assignmentId),
      ),
    )
    .limit(1);

  if (
    !inc ||
    !(ADMISSIBLE_PROMPT_INCARNATION_STATES as readonly string[]).includes(
      inc.state,
    ) ||
    !inc.hostSessionId
  ) {
    return null;
  }

  return {
    hostSessionId: inc.hostSessionId as BoundClient["assignment"] extends never
      ? never
      : KeptAgentSession["hostSessionId"],
    sessionId: inc.hostSessionId,
    incarnationId: inc.id,
    acpSessionId: inc.acpSessionId ?? "",
    appliedCommandId: input.sourceCommandId,
    requireConfirmedTeardown: input.requireConfirmedTeardown,
    execution: input.execution,
  };
}

/** Read the exact prior prompt owner before retaining a completed turn for verification. */
export async function recoverOutputVerificationSession(
  db: Db,
  input: {
    nodeAttemptId: string;
    promptOrdinal: number;
    commandId: string;
    execution: AgentExecution;
  },
): Promise<{ session: KeptAgentSession | null } | null> {
  const { assignment, host } = input.execution.client;
  const [source] = await db
    .select({
      owner: executionCommands.ownerRef,
      target: executionCommands.targetSessionId,
      incarnationId: runSessionIncarnations.id,
    })
    .from(executionCommands)
    .innerJoin(
      runSessionIncarnations,
      and(
        eq(
          runSessionIncarnations.hostSessionId,
          executionCommands.targetSessionId,
        ),
        eq(runSessionIncarnations.runId, executionCommands.runId),
        eq(
          runSessionIncarnations.executionAssignmentId,
          executionCommands.executionAssignmentId,
        ),
        eq(
          runSessionIncarnations.executionHostId,
          executionCommands.executionHostId,
        ),
        eq(
          runSessionIncarnations.assignmentEpoch,
          executionCommands.assignmentEpoch,
        ),
      ),
    )
    .where(
      and(
        eq(executionCommands.id, input.commandId),
        eq(executionCommands.runId, assignment.runId),
        eq(executionCommands.executionAssignmentId, assignment.id),
        eq(executionCommands.assignmentEpoch, assignment.epoch),
        eq(executionCommands.executionHostId, host.id),
        eq(executionCommands.kind, "session.prompt"),
        eq(executionCommands.ownerKind, "flow_node_attempt"),
        eq(executionCommands.state, "succeeded"),
        eq(executionCommands.applicationState, "applied"),
        isNotNull(executionCommands.completionAppliedAt),
      ),
    );
  const owner = source?.owner;

  if (
    (owner?.variant !== "node" && owner?.variant !== "permission_resume") ||
    !source.target ||
    source.incarnationId !== owner.incarnationId ||
    owner.runId !== assignment.runId ||
    owner.assignmentId !== assignment.id ||
    owner.assignmentEpoch !== assignment.epoch ||
    owner.nodeAttemptId !== input.nodeAttemptId ||
    owner.promptOrdinal !== input.promptOrdinal
  )
    return null;

  const session = await recoverKeptSessionForIncarnation(db, {
    runId: assignment.runId,
    assignmentId: assignment.id,
    sourceIncarnationId: owner.incarnationId,
    sourceCommandId: input.commandId,
    requireConfirmedTeardown: true,
    execution: input.execution,
  });

  if (session && session.hostSessionId !== source.target) return null;

  return { session };
}

/**
 * True when an `execution_commands` row already exists for this repair ordinal
 * and was NOT proved pre-accept failed (so crash recovery must reattach via
 * `reattachNodePrompt` instead of promoting or failing `session_unavailable`).
 */
export async function promptCommandRequiresReattach(
  db: Db,
  runId: string,
  nodeAttemptId: string,
  promptOrdinal: number,
): Promise<boolean> {
  const [cmd] = await db
    .select({
      state: executionCommands.state,
      acceptedAt: executionCommands.acceptedAt,
      transportState: executionCommands.transportState,
      lastError: executionCommands.lastError,
    })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        eq(
          executionCommands.logicalOperationKey,
          `flow_node_attempt:node:${nodeAttemptId}:${promptOrdinal}`,
        ),
      ),
    )
    .limit(1);

  if (!cmd) return false;

  return !isProvedPreAcceptSessionLoss(cmd);
}

export async function commandFailedPreAcceptSessionLoss(
  db: Db,
  runId: string,
  nodeAttemptId: string,
  promptOrdinal: number,
): Promise<boolean> {
  const [cmd] = await db
    .select({
      state: executionCommands.state,
      acceptedAt: executionCommands.acceptedAt,
      transportState: executionCommands.transportState,
      lastError: executionCommands.lastError,
    })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        eq(
          executionCommands.logicalOperationKey,
          `flow_node_attempt:node:${nodeAttemptId}:${promptOrdinal}`,
        ),
      ),
    )
    .limit(1);

  if (!cmd) return false;

  return isProvedPreAcceptSessionLoss(cmd);
}

/**
 * ADR-252 (AOR-08 / AOV-07): evaluate host-sealed `plan_review` runtime objects
 * (including immutable `revisionObjectId` revisions sealed under `report_all`
 * live reuse and ordinal bindings on Tier 2/3) before closing the ACP session.
 */
export async function evaluatePlanReviewOutputs(input: {
  db: Db;
  runId: string;
  nodeId: string;
  nodeAttemptId: string;
  assignmentId?: string;
  bindings: PlanReviewOutputBindings;
  baseBindings: PlanReviewOutputBindings;
  commandId: string | null;
  priorResolved?: ResolvedPlanReviewObjectIds;
  priorRounds?: readonly OutputRepairRound[];
  documentArtifactId: string;
  reviewArtifactId: string;
  maxBytes?: number;
  signal?: AbortSignal;
  transportForHost?: RuntimeObjectTransportResolver;
}): Promise<{
  deficiencies: OutputRepairDeficiencyInput[];
  preservedOutputs: RepairPreservedOutput[];
  resolvedObjectIds: ResolvedPlanReviewObjectIds;
}> {
  const maxBytes = input.maxBytes ?? nodeOutputMaxBytes();

  // Inspect authoritative supervisor `report_all` sealing outcomes recorded on
  // the turn's `execution_commands.result` so a file deleted, corrupted, or
  // blocked by runtime storage during a `live_reuse` repair round cannot fall
  // back to an earlier turn's still-available base object (AOV-07 / EDGE-AOV-01).
  type SealRevisionOutcome = {
    objectId: string;
    status: string;
    reason?: string;
    revisionObjectId?: string;
  };
  const outcomesByObjectId = new Map<string, SealRevisionOutcome>();

  if (input.commandId) {
    const [cmdRow] = await input.db
      .select({ result: executionCommands.result })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.id, input.commandId),
          eq(executionCommands.runId, input.runId),
        ),
      )
      .limit(1);
    const rawOutcomes = (
      cmdRow?.result as { runtimeObjectOutcomes?: unknown } | null | undefined
    )?.runtimeObjectOutcomes;

    if (Array.isArray(rawOutcomes)) {
      for (const item of rawOutcomes) {
        if (
          item &&
          typeof item === "object" &&
          typeof (item as { objectId?: unknown }).objectId === "string" &&
          typeof (item as { status?: unknown }).status === "string"
        ) {
          const rec = item as {
            objectId: string;
            status: string;
            reason?: unknown;
            revisionObjectId?: unknown;
          };

          outcomesByObjectId.set(rec.objectId, {
            objectId: rec.objectId,
            status: rec.status,
            ...(typeof rec.reason === "string" ? { reason: rec.reason } : {}),
            ...(typeof rec.revisionObjectId === "string"
              ? { revisionObjectId: rec.revisionObjectId }
              : {}),
          });
        }
      }
    }
  }

  const buildCandidates = (
    slot: "planDocument" | "planReview",
  ): string[] => {
    const out: string[] = [];
    const baseId = input.baseBindings[slot].objectId;
    const turnId = input.bindings[slot].objectId;
    const priorId = input.priorResolved?.[slot];
    const outcome = outcomesByObjectId.get(turnId);

    // Newest-first precedence:
    // 0) explicit revisionObjectId reported by supervisor for this turn
    // 1) live_reuse per-command revision of baseId for the current turn
    // 2) ordinal-bound object for current session_resume / fresh_fallback turn
    // 3) in-memory previously resolved valid object from an earlier round
    // 4) durably reconstructed prior-round revisions/ordinal objects (survives Web restart)
    // 5) turn-0 baseId
    if (outcome?.revisionObjectId) {
      out.push(outcome.revisionObjectId);
    }
    if (input.commandId && turnId === baseId) {
      out.push(deterministicRevisionObjectId(baseId, input.commandId));
    }
    if (turnId !== baseId) out.push(turnId);
    if (priorId) out.push(priorId);
    if (input.priorRounds && input.priorRounds.length > 0) {
      for (let i = input.priorRounds.length - 1; i >= 0; i -= 1) {
        const round = input.priorRounds[i];

        if (round.sessionMode === "live_reuse" && round.commandId) {
          out.push(deterministicRevisionObjectId(baseId, round.commandId));
        } else if (
          round.sessionMode !== "live_reuse" &&
          round.promptOrdinal > 0 &&
          input.assignmentId
        ) {
          out.push(
            planReviewOutputBindings({
              runId: input.runId,
              nodeAttemptId: input.nodeAttemptId,
              assignmentId: input.assignmentId,
              promptOrdinal: round.promptOrdinal,
            })[slot].objectId,
          );
        }
      }
    }
    out.push(baseId);

    return [...new Set(out)];
  };

  const docCandidates = buildCandidates("planDocument");
  const reviewCandidates = buildCandidates("planReview");
  const allCandidates = [...new Set([...docCandidates, ...reviewCandidates])];

  // Wait only for candidate runtime objects that actually emitted a
  // `runtime_object.available` event (never stall on genuinely missing outputs).
  const emittedRows = await input.db
    .select({
      objectId: sql<string>`${executionEvents.payload}->>'objectId'`,
    })
    .from(executionEvents)
    .where(
      and(
        eq(executionEvents.runId, input.runId),
        eq(executionEvents.eventType, "runtime_object.available"),
        inArray(sql`${executionEvents.payload}->>'objectId'`, allCandidates),
      ),
    );
  const emittedIds = emittedRows
    .map((r) => r.objectId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);

  if (emittedIds.length > 0) {
    await waitForProjectedRuntimeObjects({
      db: input.db,
      runId: input.runId,
      objectIds: emittedIds,
      signal: input.signal,
    });
  }

  const availableRows = await input.db
    .select({ id: executionRuntimeObjects.id })
    .from(executionRuntimeObjects)
    .where(
      and(
        eq(executionRuntimeObjects.runId, input.runId),
        eq(executionRuntimeObjects.state, "available"),
        inArray(executionRuntimeObjects.id, allCandidates),
      ),
    );
  const availableSet = new Set(availableRows.map((r) => r.id));

  const deficiencies: OutputRepairDeficiencyInput[] = [];
  const preservedOutputs: RepairPreservedOutput[] = [];
  const resolvedObjectIds: ResolvedPlanReviewObjectIds = {
    ...(input.priorResolved ?? {}),
  };

  const authoritativeOutcomeDeficiency = (
    slot: "planDocument" | "planReview",
    artifactId: string,
    logicalName: string,
    envVar: string,
  ): OutputRepairDeficiencyInput | null => {
    const turnId = input.bindings[slot].objectId;
    const baseId = input.baseBindings[slot].objectId;
    const sameLivePath = turnId === baseId;
    const outcome = outcomesByObjectId.get(turnId);

    if (!outcome) return null;
    if (outcome.status === "storage_unavailable") {
      delete resolvedObjectIds[slot];
      log.warn(
        {
          runId: input.runId,
          nodeId: input.nodeId,
          nodeAttemptId: input.nodeAttemptId,
          commandId: input.commandId,
          artifactId,
          status: outcome.status,
          reason: outcome.reason ?? "runtime_storage_unavailable",
        },
        "plan_review authoritative seal outcome reported storage unavailable",
      );

      return {
        code: "evidence_storage_unavailable",
        artifactId,
        logicalPath: logicalName,
        summary: `${logicalName} could not be sealed because runtime storage is unavailable (${outcome.reason ?? "runtime_storage_unavailable"})`,
        errorCode: "EXECUTOR_UNAVAILABLE",
      };
    }
    if (outcome.status === "invalid") {
      delete resolvedObjectIds[slot];
      log.warn(
        {
          runId: input.runId,
          nodeId: input.nodeId,
          nodeAttemptId: input.nodeAttemptId,
          commandId: input.commandId,
          artifactId,
          status: outcome.status,
          reason: outcome.reason ?? "runtime_object_invalid",
        },
        "plan_review authoritative seal outcome rejected invalid file",
      );

      return {
        code: "plan_review_invalid",
        artifactId,
        logicalPath: logicalName,
        summary: `${logicalName} failed host sealing (${outcome.reason ?? "runtime_object_invalid"})`,
        errorCode: "CONFIG",
      };
    }
    if (outcome.status === "missing" && sameLivePath) {
      delete resolvedObjectIds[slot];
      log.warn(
        {
          runId: input.runId,
          nodeId: input.nodeId,
          nodeAttemptId: input.nodeAttemptId,
          commandId: input.commandId,
          artifactId,
          status: outcome.status,
        },
        "plan_review authoritative live_reuse seal outcome reported missing file",
      );

      return {
        code: "plan_review_missing",
        artifactId,
        logicalPath: logicalName,
        summary: `Plan review output ${logicalName} is missing from the session output path (write ${envVar})`,
        errorCode: "PRECONDITION",
      };
    }

    return null;
  };

  const docOutcomeDeficiency = authoritativeOutcomeDeficiency(
    "planDocument",
    input.documentArtifactId,
    input.bindings.planDocument.logicalName,
    "MAISTER_PLAN_DOCUMENT_FILE",
  );
  const docId = docOutcomeDeficiency
    ? undefined
    : docCandidates.find((id) => availableSet.has(id));

  if (docOutcomeDeficiency) {
    deficiencies.push(docOutcomeDeficiency);
  } else if (!docId) {
    delete resolvedObjectIds.planDocument;
    deficiencies.push({
      code: "plan_review_missing",
      artifactId: input.documentArtifactId,
      logicalPath: input.bindings.planDocument.logicalName,
      summary: `Plan review document ${input.bindings.planDocument.logicalName} was not produced (write MAISTER_PLAN_DOCUMENT_FILE)`,
      errorCode: "PRECONDITION",
    });
  } else {
    try {
      const read = await readRuntimeObjectContent({
        db: input.db,
        runId: input.runId,
        objectId: docId,
        signal: input.signal,
        transportForHost: input.transportForHost,
      });
      const sizeBytes = Number(read.object.sizeBytes ?? read.content.bytes.byteLength);

      if (sizeBytes > maxBytes) {
        delete resolvedObjectIds.planDocument;
        deficiencies.push({
          code: "plan_review_invalid",
          artifactId: input.documentArtifactId,
          logicalPath: input.bindings.planDocument.logicalName,
          summary: `${input.bindings.planDocument.logicalName} exceeds the ${maxBytes}-byte limit`,
          errorCode: "CONFIG",
        });
      } else {
        let text = "";

        try {
          text = new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: true,
          }).decode(read.content.bytes);
        } catch {
          delete resolvedObjectIds.planDocument;
          deficiencies.push({
            code: "plan_review_invalid",
            artifactId: input.documentArtifactId,
            logicalPath: input.bindings.planDocument.logicalName,
            summary: `${input.bindings.planDocument.logicalName} is not valid UTF-8 Markdown`,
            errorCode: "CONFIG",
          });
        }
        if (deficiencies.every((d) => d.artifactId !== input.documentArtifactId)) {
          if (text.trim().length === 0) {
            delete resolvedObjectIds.planDocument;
            deficiencies.push({
              code: "plan_review_invalid",
              artifactId: input.documentArtifactId,
              logicalPath: input.bindings.planDocument.logicalName,
              summary: `${input.bindings.planDocument.logicalName} is empty`,
              errorCode: "CONFIG",
            });
          } else {
            resolvedObjectIds.planDocument = docId;
            preservedOutputs.push({
              kind: "plan_review",
              id: input.documentArtifactId,
              path: input.bindings.planDocument.logicalName,
            });
          }
        }
      }
    } catch (error) {
      delete resolvedObjectIds.planDocument;
      if (isMaisterError(error) && error.code === "EXECUTOR_UNAVAILABLE") {
        deficiencies.push({
          code: "evidence_storage_unavailable",
          artifactId: input.documentArtifactId,
          logicalPath: input.bindings.planDocument.logicalName,
          summary: error.message,
          errorCode: "EXECUTOR_UNAVAILABLE",
        });
      } else {
        deficiencies.push({
          code: "plan_review_invalid",
          artifactId: input.documentArtifactId,
          logicalPath: input.bindings.planDocument.logicalName,
          summary: isMaisterError(error)
            ? error.message
            : `Failed to read ${input.bindings.planDocument.logicalName}`,
          errorCode: "CONFIG",
        });
      }
    }
  }

  const reviewOutcomeDeficiency = authoritativeOutcomeDeficiency(
    "planReview",
    input.reviewArtifactId,
    input.bindings.planReview.logicalName,
    "MAISTER_PLAN_REVIEW_FILE",
  );
  const reviewId = reviewOutcomeDeficiency
    ? undefined
    : reviewCandidates.find((id) => availableSet.has(id));

  if (reviewOutcomeDeficiency) {
    deficiencies.push(reviewOutcomeDeficiency);
  } else if (!reviewId) {
    delete resolvedObjectIds.planReview;
    deficiencies.push({
      code: "plan_review_missing",
      artifactId: input.reviewArtifactId,
      logicalPath: input.bindings.planReview.logicalName,
      summary: `Plan review contract ${input.bindings.planReview.logicalName} was not produced (write MAISTER_PLAN_REVIEW_FILE)`,
      errorCode: "PRECONDITION",
    });
  } else {
    try {
      const read = await readRuntimeObjectContent({
        db: input.db,
        runId: input.runId,
        objectId: reviewId,
        signal: input.signal,
        transportForHost: input.transportForHost,
      });
      const sizeBytes = Number(read.object.sizeBytes ?? read.content.bytes.byteLength);

      if (sizeBytes > maxBytes) {
        delete resolvedObjectIds.planReview;
        deficiencies.push({
          code: "plan_review_invalid",
          artifactId: input.reviewArtifactId,
          logicalPath: input.bindings.planReview.logicalName,
          summary: `${input.bindings.planReview.logicalName} exceeds the ${maxBytes}-byte limit`,
          errorCode: "CONFIG",
        });
      } else {
        const parsed = parsePlanReviewBytes(read.content.bytes);

        if (parsed.plan.documentArtifact !== input.documentArtifactId) {
          delete resolvedObjectIds.planReview;
          deficiencies.push({
            code: "plan_review_invalid",
            artifactId: input.reviewArtifactId,
            logicalPath: input.bindings.planReview.logicalName,
            summary: `${input.bindings.planReview.logicalName} plan.documentArtifact must be "${input.documentArtifactId}"`,
            errorCode: "CONFIG",
          });
        } else {
          resolvedObjectIds.planReview = reviewId;
          preservedOutputs.push({
            kind: "plan_review",
            id: input.reviewArtifactId,
            path: input.bindings.planReview.logicalName,
          });
        }
      }
    } catch (error) {
      delete resolvedObjectIds.planReview;
      if (isMaisterError(error) && error.code === "EXECUTOR_UNAVAILABLE") {
        deficiencies.push({
          code: "evidence_storage_unavailable",
          artifactId: input.reviewArtifactId,
          logicalPath: input.bindings.planReview.logicalName,
          summary: error.message,
          errorCode: "EXECUTOR_UNAVAILABLE",
        });
      } else {
        deficiencies.push({
          code: "plan_review_invalid",
          artifactId: input.reviewArtifactId,
          logicalPath: input.bindings.planReview.logicalName,
          summary: isMaisterError(error)
            ? error.message
            : `${input.bindings.planReview.logicalName} does not satisfy the V1 plan-review contract`,
          errorCode: "CONFIG",
        });
      }
    }
  }

  log.debug(
    {
      runId: input.runId,
      nodeId: input.nodeId,
      nodeAttemptId: input.nodeAttemptId,
      commandId: input.commandId,
      resolvedDocumentObjectId: resolvedObjectIds.planDocument ?? null,
      resolvedReviewObjectId: resolvedObjectIds.planReview ?? null,
      deficiencyCount: deficiencies.length,
    },
    "plan_review outputs evaluated for output repair",
  );

  return { deficiencies, preservedOutputs, resolvedObjectIds };
}

export function isPreAcceptSessionLossError(err: unknown): boolean {
  if (
    !err ||
    isUnknownOutcome(err) ||
    isFencedError(err) ||
    isFlowDriverClaimLost(err) ||
    err instanceof FlowPromptContinuationPending
  ) {
    return false;
  }
  if (!isMaisterError(err)) return false;
  if (err.details?.transport === "unknown") return false;
  const reason = String(err.details?.reason ?? "");

  return (
    err.details?.httpStatus === 404 ||
    /session_not_found|session_exited|session not found/i.test(
      `${reason} ${err.message}`,
    )
  );
}

/**
 * ADR-252 (T20/T21): persist `pendingVerification`, invoke host-authoritative
 * `verifyWorkspaceOutputs` across L/D/W/H, and clear `pendingVerification` once
 * settled (leaving it intact on crash/transport error for deterministic replay).
 */
export async function dispatchAiWorkspaceVerification(input: {
  db: Db;
  rootDb: Db;
  runId: string;
  nodeId: string;
  nodeAttemptId: string;
  assignmentId: string;
  assignmentEpoch: number;
  mode: WorkspaceOutputVerificationMode;
  promptOrdinal: number;
  declared: readonly DeclaredAiWorkspaceFile[];
  workspace: Parameters<typeof verifyAddressedWorkspaceOutputs>[1] & {
    executionHostId: string;
    executionWorkspaceId: string;
    workspaceGeneration: number;
  };
  snapshot: NodeAttemptOutputRepairSnapshot | null;
  priorCandidates: ReadonlyMap<
    string,
    import("./output-repair").OutputRepairVerifiedArtifact
  >;
  driverClaim?: FlowDriverClaim;
  defaultHostTransport?: Parameters<typeof verifyAddressedWorkspaceOutputs>[3];
}): Promise<{
  response: WorkspaceOutputVerificationResponse;
  snapshot: NodeAttemptOutputRepairSnapshot;
  transportKind: string;
}> {
  const [host] = await input.db
    .select({
      id: executionHosts.id,
      kind: executionHosts.kind,
      capabilities: executionHosts.capabilities,
    })
    .from(executionHosts)
    .where(eq(executionHosts.id, input.workspace.executionHostId))
    .limit(1);
  if (!host) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Assigned execution host is unavailable for output verification",
      { details: { reason: "host_unavailable" } },
    );
  }
  const storeId = await resolveHostStoreId(input.db, host);
  if (!storeId) {
    throw new MaisterError(
      "CONFLICT",
      "Execution host store identity is unavailable for output verification",
      { details: { reason: "stale_workspace_claim" } },
    );
  }

  const commandId = outputVerificationCommandId({
    nodeAttemptId: input.nodeAttemptId,
    mode: input.mode,
    promptOrdinal: input.promptOrdinal,
  });
  const files = buildVerificationFileRequests({
    declared: input.declared,
    mode: input.mode,
    baseline: input.snapshot?.workspaceFileBaseline,
    priorCandidates: input.priorCandidates,
  });
  const request: WorkspaceOutputVerificationRequest = {
    commandId,
    runId: input.runId,
    assignmentId: input.assignmentId,
    assignmentEpoch: input.assignmentEpoch,
    storeId,
    payload: {
      mode: input.mode,
      workspaceGeneration: input.workspace.workspaceGeneration,
      nodeAttemptId: input.nodeAttemptId,
      promptOrdinal: input.promptOrdinal,
      files,
    },
  };
  const requestDigest = workspaceOutputVerificationRequestDigest(
    input.workspace.executionWorkspaceId,
    request,
  );
  const previousVerification = input.snapshot?.pendingVerification;

  if (
    previousVerification &&
    (previousVerification.commandId !== commandId ||
      previousVerification.mode !== input.mode ||
      previousVerification.promptOrdinal !== input.promptOrdinal ||
      previousVerification.requestDigest !== requestDigest)
  )
    throw new MaisterError(
      "CONFLICT",
      "Pending output verification no longer matches this request",
      { details: { reason: "stale_workspace_claim" } },
    );
  const pendingVerification = previousVerification ?? {
    commandId,
    mode: input.mode,
    promptOrdinal: input.promptOrdinal,
    requestDigest,
    startedAt: new Date().toISOString(),
  };
  const baseSnapshot: NodeAttemptOutputRepairSnapshot = {
    schemaVersion: 1,
    validStructuredOutput: input.snapshot?.validStructuredOutput ?? null,
    workspaceFileBaseline: input.snapshot?.workspaceFileBaseline ?? null,
    pendingPrompt: input.snapshot?.pendingPrompt ?? null,
    pendingVerification,
  };

  const assertReplayAuthority = async (): Promise<void> => {
    const claim = input.driverClaim;

    if (!claim)
      throw new MaisterError(
        "CONFLICT",
        "Output verification recovery requires its Flow driver",
        { details: { reason: "stale_workspace_claim" } },
      );
    const [handle, retained] = await input.db
      .transaction(async (tx) => {
        await assertFlowDriverClaim(tx, claim);
        const control = await workspaceOutputVerificationControl(tx, host.id, {
          operation: "verifyWorkspaceOutputs",
          arguments: [commandId],
        });

        return control.arguments;
      })
      .catch((cause: unknown) => {
        if (
          isFlowDriverClaimLost(cause) ||
          !isMaisterError(cause) ||
          cause.code !== "CONFLICT"
        )
          throw cause;
        throw new MaisterError(
          "CONFLICT",
          "Output verification lost its pending authority",
          { cause, details: { reason: "stale_workspace_claim" } },
        );
      });

    if (
      workspaceOutputVerificationRequestDigest(handle, retained) !==
      requestDigest
    )
      throw new MaisterError(
        "CONFLICT",
        "Output verification no longer matches its retained request",
        { details: { reason: "stale_workspace_claim" } },
      );
  };

  if (previousVerification) await assertReplayAuthority();
  else
    await persistOutputRepairState(input.db, {
      runId: input.runId,
      nodeAttemptId: input.nodeAttemptId,
      outputRepairSnapshot: baseSnapshot,
      driverClaim: input.driverClaim,
    });

  const startedAt = Date.now();
  const dispatch = () =>
    verifyAddressedWorkspaceOutputs(
      input.rootDb,
      input.workspace,
      request,
      input.defaultHostTransport,
    );
  const response = await dispatch().catch(async (error: unknown) => {
    if (!isUnknownOutcome(error) || !input.driverClaim) throw error;
    await assertReplayAuthority();
    log.warn(
      {
        runId: input.runId,
        nodeAttemptId: input.nodeAttemptId,
        commandId,
        assignmentId: input.assignmentId,
        assignmentEpoch: input.assignmentEpoch,
        transport: host.kind,
      },
      "output_repair.verification_reply_unknown_replaying",
    );

    return dispatch();
  });
  log.debug(
    {
      runId: input.runId,
      nodeId: input.nodeId,
      nodeAttemptId: input.nodeAttemptId,
      mode: input.mode,
      promptOrdinal: input.promptOrdinal,
      commandId,
      replayed: response.replayed,
      durationMs: Date.now() - startedAt,
      transport: host.kind,
    },
    "output_repair.verification_rpc_completed",
  );

  let nextBaseline = baseSnapshot.workspaceFileBaseline;
  if (input.mode === "baseline") {
    const map: Record<
      string,
      import("./output-repair").OutputRepairWorkspaceBaselineEntry
    > = {};
    for (const entry of response.entries) {
      if (entry.status === "baseline" && entry.sha256) {
        map[entry.id] = {
          present: true,
          sha256: entry.sha256,
          ...(entry.sizeBytes !== undefined ? { sizeBytes: entry.sizeBytes } : {}),
        };
      } else if (entry.status === "missing") {
        map[entry.id] = { present: false, sha256: null };
      } else {
        throw new MaisterError(
          entry.status === "storage_unavailable"
            ? "EXECUTOR_UNAVAILABLE"
            : "PRECONDITION",
          `Baseline verification failed for ${entry.path}: ${entry.status}`,
          { details: { reason: entry.status, artifactId: entry.id } },
        );
      }
    }
    const missingBaselineIds = input.declared
      .map((d) => d.id)
      .filter((id) => !(id in map));

    if (missingBaselineIds.length > 0) {
      throw new MaisterError(
        "ACP_PROTOCOL",
        "Selected host omitted declared files from baseline verification",
        {
          details: {
            reason: "incomplete_verification_response",
            missingIds: missingBaselineIds,
          },
        },
      );
    }
    nextBaseline = map;
  }

  const nextSnapshot: NodeAttemptOutputRepairSnapshot = {
    ...baseSnapshot,
    workspaceFileBaseline: nextBaseline,
    pendingVerification: null,
  };
  await persistOutputRepairState(input.db, {
    runId: input.runId,
    nodeAttemptId: input.nodeAttemptId,
    outputRepairSnapshot: nextSnapshot,
    driverClaim: input.driverClaim,
  });

  if (input.mode === "baseline") {
    log.info(
      {
        runId: input.runId,
        nodeId: input.nodeId,
        nodeAttemptId: input.nodeAttemptId,
        fileCount: input.declared.length,
        workspaceGeneration: input.workspace.workspaceGeneration,
        assignmentId: input.assignmentId,
        transport: host.kind,
      },
      "output_repair.baseline_captured",
    );
  }

  return { response, snapshot: nextSnapshot, transportKind: host.kind };
}

export async function waitForProjectedRuntimeObjects(input: {
  db: Db;
  runId: string;
  objectIds: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<void> {
  const unique = [...new Set(input.objectIds)];
  if (unique.length === 0) return;
  const deadline = AbortSignal.timeout(input.timeoutMs ?? 10_000);
  const signal = input.signal
    ? AbortSignal.any([input.signal, deadline])
    : deadline;

  for (;;) {
    const rows = await input.db
      .select({
        id: executionRuntimeObjects.id,
        state: executionRuntimeObjects.state,
      })
      .from(executionRuntimeObjects)
      .where(
        and(
          eq(executionRuntimeObjects.runId, input.runId),
          inArray(executionRuntimeObjects.id, unique),
        ),
      );
    const available = new Set(
      rows.filter((r) => r.state === "available").map((r) => r.id),
    );
    if (unique.every((id) => available.has(id))) return;
    if (input.signal?.aborted) input.signal.throwIfAborted();
    if (deadline.aborted) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Sealed workspace output runtime object has not been projected",
        {
          details: {
            reason: "runtime_object_projection_pending",
            missingObjectIds: unique.filter((id) => !available.has(id)),
          },
        },
      );
    }
    await runEventWakeBus.wait(input.runId, 1_000, signal);
  }
}

export { reconcileArtifactCandidates, type ReconciledArtifactCandidates };
