import "server-only";

import type { NodeAttemptOutputContract } from "@/lib/db/schema";
import type { BoundClient } from "@/lib/execution-host";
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
import { redactUntrustedRepairText } from "./repair-feedback";
import type { StructuredOutputOutcome } from "./node-output";

import { and, desc, eq, inArray } from "drizzle-orm";
import pino from "pino";

import {
  executionCommands,
  executionHosts,
  executionRuntimeObjects,
  nodeAttempts,
  runSessionIncarnations,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isFencedError } from "@/lib/execution-host";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { verifyAddressedWorkspaceOutputs } from "@/lib/execution-host/workspace-preparation";
import {
  buildVerificationFileRequests,
  outputVerificationCommandId,
  reconcileArtifactCandidates,
  resolveHostStoreId,
  type DeclaredAiWorkspaceFile,
  type ReconciledArtifactCandidates,
} from "@/lib/execution-host/workspace-output-verification-control";
import { workspaceOutputVerificationRequestDigest } from "../../../../runtime/workspace-output-verification";
import type {
  WorkspaceOutputVerificationMode,
  WorkspaceOutputVerificationRequest,
  WorkspaceOutputVerificationResponse,
} from "../../../../runtime/workspace-output-verification";
import { isUnknownOutcome } from "@/lib/execution-host/deliverer";
import { ADMISSIBLE_PROMPT_INCARNATION_STATES } from "@/lib/execution-host/session-binding";
import { nodeOutputMaxBytes } from "@/lib/instance-config";
import { appendManagerRunStreamEvent } from "@/lib/runs/run-stream-event";

import { computeDecideOutcome } from "./decide-eval";
import { assertFlowDriverCommit, isFlowDriverClaimLost } from "./driver-claim";
import { readNodeChangedPaths } from "./gates-exec";
import { matchesChangePaths } from "./mutation-check";
import {
  extractSentinelBlock,
  NODE_OUTPUT_TRANSPORT,
  validateNodeStructuredOutput,
} from "./node-output";
import {
  classifyOutputDeficiencies,
  classifyRoutingOutcome,
} from "./output-repair";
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
 * ADR-247 (T14/T15): runs all deterministic post-action output checks before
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
    expectedContract: buildRepairExpectedContract(node),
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

    return {
      schemaVersion: 1,
      status: input.status,
      maxTurns: Math.max(0, Math.min(5, input.maxTurns)),
      usedTurns: 0,
      originalFailure: input.originalFailure,
      rounds: [],
      ...(input.disposition ? { disposition: input.disposition } : {}),
    };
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

  return {
    ...input.existing,
    status: input.status,
    rounds,
    ...(input.disposition ? { disposition: input.disposition } : {}),
  };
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

  if (!cmd || cmd.state !== "failed" || cmd.acceptedAt !== null) return false;
  const errObj =
    cmd.lastError && typeof cmd.lastError === "object"
      ? (cmd.lastError as {
          message?: unknown;
          details?: { reason?: unknown; transport?: unknown; httpStatus?: unknown };
        })
      : null;

  if (
    cmd.transportState !== "acknowledged" &&
    errObj?.details?.transport !== "not_sent"
  ) {
    return false;
  }
  const reason = String(errObj?.details?.reason ?? "");
  const message = String(errObj?.message ?? "");

  return (
    errObj?.details?.httpStatus === 404 ||
    /session_not_found|session_exited|session not found/i.test(
      `${reason} ${message}`,
    )
  );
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
 * ADR-247 (T20/T21): persist `pendingVerification`, invoke host-authoritative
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
  const pendingVerification = {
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

  await persistOutputRepairState(input.db, {
    runId: input.runId,
    nodeAttemptId: input.nodeAttemptId,
    outputRepairSnapshot: baseSnapshot,
    driverClaim: input.driverClaim,
  });

  const startedAt = Date.now();
  const response = await verifyAddressedWorkspaceOutputs(
    input.rootDb,
    input.workspace,
    request,
    input.defaultHostTransport,
  );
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
