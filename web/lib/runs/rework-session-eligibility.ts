import "server-only";

import type {
  FlowYamlV1,
  NodeDef,
  SessionPolicy,
  WorkspacePolicy,
} from "@/lib/config.schema";
import type { RunnerSnapshot } from "@/lib/db/schema";

import { createHash } from "node:crypto";

import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import pino from "pino";

import { getAdapterSupportById } from "@/lib/acp-runners/adapter-support";
import { sessionNameForPackageNode } from "@/lib/capabilities/package-delivery";
import { workspacePolicySchema } from "@/lib/config.schema";
import * as schemaModule from "@/lib/db/schema";
import { verifiedAttemptCheckpoint } from "@/lib/execution-host/workspace-checkpoint";
import { resolveSessionPolicy } from "@/lib/flows/graph/session-policy";
import { parseExecutableStoredFlowManifest } from "@/lib/flows/manifest-parser";

import {
  isSessionPolicyLocked,
  resolveReworkSessionDefaults,
  type ReworkEligibilityReason,
  type ReworkSessionEligibility,
  type ReworkTargetPreview,
} from "./rework-session-types";

export {
  isSessionPolicyLocked,
  resolveReworkSessionDefaults,
  resolveRunnerReworkSessionPolicy,
  type EffectiveReworkSessionSource,
  type ReworkEligibilityReason,
  type ReworkSessionEligibility,
  type ReworkTargetPreview,
} from "./rework-session-types";

// FIXME(any): dual drizzle-orm peer-dep variants (matches feedback-packet.ts).
const {
  executionIsolationBindings,
  flowRevisions,
  flows,
  nodeAttempts,
  runs,
  runSessionIncarnations,
  runSessions,
  workspaces,
} = schemaModule as unknown as Record<string, any>;

// FIXME(any): accepts both Drizzle database and transaction handles.
type Db = any;

const log = pino({
  name: "rework-session-eligibility",
  level: process.env.LOG_LEVEL ?? "info",
});

type RunSessionRow = {
  id: string;
  sessionName: string;
  runnerId: string | null;
  capabilityAgent: string | null;
  runnerSnapshot: RunnerSnapshot | null;
  acpSessionId: string | null;
};

type DeliverySnapshot = Parameters<typeof sessionNameForPackageNode>[0];

type ReviewSchemaLike = {
  reworkTargets?: unknown;
  workspacePolicies?: unknown;
};

export function adapterSupportsSessionResume(adapter: string): boolean {
  const support = getAdapterSupportById(adapter);

  return (
    support !== undefined &&
    support.resumeStrategy !== "load_session_pending_smoke"
  );
}

function adapterIdFromRunner(
  runner: RunnerSnapshot | null | undefined,
  fallbackAgent?: string | null,
): string | null {
  if (runner && typeof runner.adapter === "string" && runner.adapter.length > 0) {
    return runner.adapter;
  }
  if (typeof fallbackAgent === "string" && fallbackAgent.length > 0) {
    return fallbackAgent;
  }

  return null;
}

function runnersCompatible(
  targetRunner: RunnerSnapshot | null | undefined,
  sourceRunner: RunnerSnapshot | null | undefined,
  sourceFallbackAgent?: string | null,
  targetFallbackAgent?: string | null,
): boolean {
  const targetAdapter = adapterIdFromRunner(targetRunner, targetFallbackAgent);
  const sourceAdapter = adapterIdFromRunner(sourceRunner, sourceFallbackAgent);

  if (!targetAdapter) return false;
  if (sourceAdapter && sourceAdapter !== targetAdapter) return false;
  if (
    targetRunner?.id &&
    sourceRunner?.id &&
    targetRunner.id !== sourceRunner.id &&
    sourceRunner.model &&
    targetRunner.model &&
    sourceRunner.model !== targetRunner.model
  ) {
    return false;
  }
  if (
    targetRunner?.providerKind &&
    sourceRunner?.providerKind &&
    targetRunner.providerKind !== sourceRunner.providerKind
  ) {
    return false;
  }

  return true;
}

async function loadPinnedManifestForRun(
  db: Db,
  run: { flowRevisionId?: string | null; flowId?: string | null },
): Promise<FlowYamlV1 | null> {
  if (run.flowRevisionId) {
    const [rev] = await db
      .select({ manifest: flowRevisions.manifest })
      .from(flowRevisions)
      .where(eq(flowRevisions.id, run.flowRevisionId))
      .limit(1);

    if (rev?.manifest) {
      return parseExecutableStoredFlowManifest(rev.manifest, {
        code: "CONFIG",
        surface: "rework-session-eligibility",
        manifestLabel: "pinned Flow revision",
      });
    }
  }
  if (run.flowId) {
    const [flow] = await db
      .select({ manifest: flows.manifest })
      .from(flows)
      .where(eq(flows.id, run.flowId))
      .limit(1);

    if (flow?.manifest) {
      return parseExecutableStoredFlowManifest(flow.manifest, {
        code: "CONFIG",
        surface: "rework-session-eligibility",
        manifestLabel: "Flow manifest",
      });
    }
  }

  return null;
}

export async function evaluateTargetSessionEligibility(
  db: Db,
  input: {
    runId: string;
    targetNodeId: string;
    targetNodeDef?: NodeDef | null;
    declaredSessionName?: string;
    delivery?: DeliverySnapshot;
    sessionRows?: readonly RunSessionRow[];
    targetRunner?: RunnerSnapshot | null;
    targetFallbackAgent?: string | null;
  },
): Promise<ReworkSessionEligibility> {
  const declaredSessionName =
    input.declaredSessionName ??
    (input.targetNodeDef as { session?: string } | undefined)?.session ??
    "default";
  const nodeSessionName = sessionNameForPackageNode(
    input.delivery,
    input.targetNodeId,
    declaredSessionName,
  );
  const isSharedNamedSession =
    declaredSessionName !== "default" &&
    nodeSessionName === declaredSessionName;

  const sessions: readonly RunSessionRow[] =
    input.sessionRows ??
    ((await db
      .select({
        id: runSessions.id,
        sessionName: runSessions.sessionName,
        runnerId: runSessions.runnerId,
        capabilityAgent: runSessions.capabilityAgent,
        runnerSnapshot: runSessions.runnerSnapshot,
        acpSessionId: runSessions.acpSessionId,
      })
      .from(runSessions)
      .where(eq(runSessions.runId, input.runId))) as RunSessionRow[]);

  const sessionByName = new Map<string, RunSessionRow>();
  const sessionById = new Map<string, RunSessionRow>();

  for (const row of sessions) {
    sessionByName.set(row.sessionName, row);
    sessionById.set(row.id, row);
  }

  // Strictly read the target node's own executable attempts (never takeover
  // claim rows, other nodes' default-session attempts, or Gate Chat turns).
  const [targetAttempt] = (await db
    .select({
      id: nodeAttempts.id,
      acpSessionId: nodeAttempts.acpSessionId,
      errorReason: nodeAttempts.errorReason,
      status: nodeAttempts.status,
    })
    .from(nodeAttempts)
    .where(
      and(
        eq(nodeAttempts.runId, input.runId),
        eq(nodeAttempts.nodeId, input.targetNodeId),
        isNull(nodeAttempts.ownerUserId),
      ),
    )
    .orderBy(desc(nodeAttempts.attempt))
    .limit(1)) as Array<{
    id: string;
    acpSessionId: string | null;
    errorReason: string | null;
    status: string;
  }>;

  let candidateSessionId: string | null = null;
  let sourceNodeId: string | undefined;
  let sourceSessionName: string | undefined;
  let lastErrorReason: string | null = null;

  if (targetAttempt?.acpSessionId) {
    candidateSessionId = targetAttempt.acpSessionId;
    sourceNodeId = input.targetNodeId;
    sourceSessionName = isSharedNamedSession ? declaredSessionName : undefined;
    lastErrorReason = targetAttempt.errorReason;
  } else if (isSharedNamedSession) {
    const namedSession = sessionByName.get(declaredSessionName);

    if (namedSession?.acpSessionId) {
      candidateSessionId = namedSession.acpSessionId;
      sourceSessionName = declaredSessionName;

      const [producerAttempt] = (await db
        .select({
          nodeId: nodeAttempts.nodeId,
          errorReason: nodeAttempts.errorReason,
        })
        .from(nodeAttempts)
        .where(
          and(
            eq(nodeAttempts.runId, input.runId),
            eq(nodeAttempts.acpSessionId, namedSession.acpSessionId),
            isNull(nodeAttempts.ownerUserId),
          ),
        )
        .orderBy(desc(nodeAttempts.startedAt), desc(nodeAttempts.attempt))
        .limit(1)) as Array<{ nodeId: string; errorReason: string | null }>;

      sourceNodeId = producerAttempt?.nodeId;
      lastErrorReason = producerAttempt?.errorReason ?? null;
    }
  }

  if (!candidateSessionId) {
    if (targetAttempt?.errorReason === "context_exhausted") {
      return {
        eligible: false,
        reason: "context_exhausted",
        sourceNodeId: input.targetNodeId,
        ...(isSharedNamedSession ? { sourceSessionName: declaredSessionName } : {}),
      };
    }
    if (targetAttempt) {
      const [priorIncarnation] = (await db
        .select({ id: runSessionIncarnations.id })
        .from(runSessionIncarnations)
        .where(
          and(
            eq(runSessionIncarnations.runId, input.runId),
            eq(runSessionIncarnations.contextNodeAttemptId, targetAttempt.id),
          ),
        )
        .limit(1)) as Array<{ id: string }>;

      if (priorIncarnation) {
        return {
          eligible: false,
          reason: "session_unavailable",
          sourceNodeId: input.targetNodeId,
          ...(isSharedNamedSession ? { sourceSessionName: declaredSessionName } : {}),
        };
      }
    }

    return { eligible: false, reason: "no_prior_session" };
  }

  const baseSource = {
    ...(sourceNodeId ? { sourceNodeId } : {}),
    ...(sourceSessionName ? { sourceSessionName } : {}),
  };

  // Context exhaustion anywhere along the same ACP conversation disables reuse.
  const [exhausted] = (await db
    .select({ id: nodeAttempts.id })
    .from(nodeAttempts)
    .where(
      and(
        eq(nodeAttempts.runId, input.runId),
        eq(nodeAttempts.acpSessionId, candidateSessionId),
        eq(nodeAttempts.errorReason, "context_exhausted"),
      ),
    )
    .limit(1)) as Array<{ id: string }>;

  if (exhausted) {
    return {
      eligible: false,
      reason: "context_exhausted",
      ...baseSource,
    };
  }

  const targetSessionRow =
    sessionByName.get(nodeSessionName) ??
    sessionByName.get(declaredSessionName) ??
    sessionByName.get("default");
  const targetRunner = input.targetRunner ?? targetSessionRow?.runnerSnapshot ?? null;
  const targetFallbackAgent =
    input.targetFallbackAgent ?? targetSessionRow?.capabilityAgent ?? null;
  const targetAdapter = adapterIdFromRunner(targetRunner, targetFallbackAgent);

  if (!targetAdapter) {
    log.warn(
      {
        runId: input.runId,
        targetNodeId: input.targetNodeId,
        sessionName: nodeSessionName,
      },
      "rework target session has no runner metadata; treating as runner_incompatible",
    );

    return {
      eligible: false,
      reason: "runner_incompatible",
      ...baseSource,
    };
  }

  if (!adapterSupportsSessionResume(targetAdapter)) {
    return {
      eligible: false,
      reason: "adapter_unsupported",
      ...baseSource,
    };
  }

  // Verify the producing incarnation's logical session runner matches the target.
  const [incarnation] = (await db
    .select({
      id: runSessionIncarnations.id,
      runSessionId: runSessionIncarnations.runSessionId,
      state: runSessionIncarnations.state,
    })
    .from(runSessionIncarnations)
    .where(
      and(
        eq(runSessionIncarnations.runId, input.runId),
        eq(runSessionIncarnations.acpSessionId, candidateSessionId),
      ),
    )
    .orderBy(desc(runSessionIncarnations.createdAt))
    .limit(1)) as Array<{ id: string; runSessionId: string; state: string }>;

  if (incarnation) {
    const sourceSessionRow = sessionById.get(incarnation.runSessionId);

    if (
      sourceSessionRow &&
      !runnersCompatible(
        targetRunner,
        sourceSessionRow.runnerSnapshot,
        sourceSessionRow.capabilityAgent,
        targetFallbackAgent,
      )
    ) {
      return {
        eligible: false,
        reason: "runner_incompatible",
        ...baseSource,
      };
    }

    if (incarnation.state !== "checkpointed") {
      const [isolatedBinding] = (await db
        .select({ id: executionIsolationBindings.id })
        .from(executionIsolationBindings)
        .where(
          and(
            eq(executionIsolationBindings.runId, input.runId),
            or(
              eq(executionIsolationBindings.incarnationId, incarnation.id),
              and(
                eq(executionIsolationBindings.ownerKind, "acp_session"),
                isNull(executionIsolationBindings.incarnationId),
              ),
            ),
          ),
        )
        .limit(1)) as Array<{ id: string }>;

      if (isolatedBinding) {
        return {
          eligible: false,
          reason: "session_unavailable",
          ...baseSource,
        };
      }
    }
  }

  return {
    eligible: true,
    reason: "ok",
    ...(lastErrorReason === "max_output_tokens"
      ? { hint: "previous_turn_hit_output_token_limit" as const }
      : {}),
    ...baseSource,
  };
}

export function computeConfirmationFingerprint(input: {
  reviewSourceFingerprint: string;
  verifiedCheckpointRef: string | null;
  targetNodeId: string;
  workspacePolicy: WorkspacePolicy;
  sessionPolicy: SessionPolicy;
  eligibilityReason: ReworkEligibilityReason;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        reviewSourceFingerprint: input.reviewSourceFingerprint,
        verifiedCheckpointRef: input.verifiedCheckpointRef,
        targetNodeId: input.targetNodeId,
        workspacePolicy: input.workspacePolicy,
        sessionPolicy: input.sessionPolicy,
        eligibilityReason: input.eligibilityReason,
      }),
    )
    .digest("hex");
}

function parseWorkspacePolicies(raw: unknown): WorkspacePolicy[] {
  if (!Array.isArray(raw)) return ["keep"];
  const valid: WorkspacePolicy[] = [];

  for (const item of raw) {
    const parsed = workspacePolicySchema.safeParse(item);

    if (parsed.success && !valid.includes(parsed.data)) {
      valid.push(parsed.data);
    }
  }

  return valid.length > 0 ? valid : ["keep"];
}

export type ResolvedReworkTargetsResult = {
  reworkTargets: ReworkTargetPreview[];
  checkpointsByTarget: Map<string, string | null>;
  engineMin: string | null;
  isHostOwned: boolean;
};

export async function resolveReworkTargetsForHitl(
  db: Db,
  input: {
    runId: string;
    hitlRequestId: string;
    gateStepId: string;
    gateSchema: unknown;
    selectedWorkspacePolicy?: WorkspacePolicy;
  },
): Promise<ResolvedReworkTargetsResult> {
  const [run] = (await db
    .select({
      flowRevisionId: runs.flowRevisionId,
      flowId: runs.flowId,
      resolvedCapabilitySet: runs.resolvedCapabilitySet,
    })
    .from(runs)
    .where(eq(runs.id, input.runId))
    .limit(1)) as Array<{
    flowRevisionId: string | null;
    flowId: string | null;
    resolvedCapabilitySet: { delivery?: DeliverySnapshot } | null;
  }>;

  const [workspace] = (await db
    .select({ ownershipKind: workspaces.ownershipKind })
    .from(workspaces)
    .where(eq(workspaces.runId, input.runId))
    .limit(1)) as Array<{ ownershipKind: string }>;

  const isHostOwned = workspace?.ownershipKind === "host_owned";
  const manifest = run ? await loadPinnedManifestForRun(db, run) : null;
  const engineMin = manifest?.compat?.engine_min ?? null;
  const delivery = run?.resolvedCapabilitySet?.delivery;

  const gateNode = manifest?.nodes.find((n) => n.id === input.gateStepId);
  const schemaLike = (
    input.gateSchema && typeof input.gateSchema === "object"
      ? input.gateSchema
      : {}
  ) as ReviewSchemaLike;

  const schemaTargets = Array.isArray(schemaLike.reworkTargets)
    ? schemaLike.reworkTargets.filter((t): t is string => typeof t === "string")
    : [];
  const targetIds =
    schemaTargets.length > 0
      ? schemaTargets
      : (gateNode?.rework?.allowedTargets ?? []);
  const allowedWorkspacePolicies = parseWorkspacePolicies(
    schemaLike.workspacePolicies ?? gateNode?.rework?.workspacePolicies,
  );
  const selectedWorkspacePolicy: WorkspacePolicy =
    input.selectedWorkspacePolicy &&
    allowedWorkspacePolicies.includes(input.selectedWorkspacePolicy)
      ? input.selectedWorkspacePolicy
      : (allowedWorkspacePolicies[0] ?? "keep");

  const allowSessionOverride = Boolean(gateNode?.rework?.allow_session_override);
  const flowDefault = manifest?.defaults?.session_policy;

  const sessionRows = (await db
    .select({
      id: runSessions.id,
      sessionName: runSessions.sessionName,
      runnerId: runSessions.runnerId,
      capabilityAgent: runSessions.capabilityAgent,
      runnerSnapshot: runSessions.runnerSnapshot,
      acpSessionId: runSessions.acpSessionId,
    })
    .from(runSessions)
    .where(eq(runSessions.runId, input.runId))) as RunSessionRow[];

  const reworkTargets: ReworkTargetPreview[] = [];
  const checkpointsByTarget = new Map<string, string | null>();

  for (const targetNodeId of targetIds) {
    const targetNodeDef = manifest?.nodes.find((n) => n.id === targetNodeId);
    const nodePolicy = (targetNodeDef as { session_policy?: SessionPolicy } | undefined)
      ?.session_policy;
    const resolved = resolveSessionPolicy({
      reworkPolicy: gateNode?.rework?.session_policy,
      nodePolicy,
      flowDefault,
    });
    const eligibility = await evaluateTargetSessionEligibility(db, {
      runId: input.runId,
      targetNodeId,
      targetNodeDef,
      delivery,
      sessionRows,
    });
    const defaultSessionPolicyByWorkspace = resolveReworkSessionDefaults({
      resolvedSessionPolicy: resolved.policy,
      eligible: eligibility.eligible,
    });
    const sessionLocked = isSessionPolicyLocked({
      workspacePolicy: selectedWorkspacePolicy,
      resolvedSessionPolicy: resolved.policy,
      allowSessionOverride,
      eligible: eligibility.eligible,
    });

    let checkpointRef: string | null = null;
    if (isHostOwned) {
      try {
        const verified = await verifiedAttemptCheckpoint(
          db,
          input.runId,
          targetNodeId,
        );

        checkpointRef = verified.ref;
      } catch {
        checkpointRef = null;
      }
    } else {
      const [latest] = (await db
        .select({ checkpointRef: nodeAttempts.checkpointRef })
        .from(nodeAttempts)
        .where(
          and(
            eq(nodeAttempts.runId, input.runId),
            eq(nodeAttempts.nodeId, targetNodeId),
            isNull(nodeAttempts.ownerUserId),
            sql`${nodeAttempts.actionCompletion}->>'source' IS DISTINCT FROM 'human_rework'`,
          ),
        )
        .orderBy(desc(nodeAttempts.attempt))
        .limit(1)) as Array<{ checkpointRef: string | null }>;

      checkpointRef = latest?.checkpointRef ?? null;
    }
    checkpointsByTarget.set(targetNodeId, checkpointRef);

    const preview: ReworkTargetPreview = {
      targetNodeId,
      allowedWorkspacePolicies,
      resolvedSessionPolicy: resolved.policy,
      policySource: resolved.source,
      sessionLocked,
      allowSessionOverride,
      defaultSessionPolicyByWorkspace,
      eligibility,
      hasVerifiedCheckpoint: checkpointRef !== null,
    };

    log.debug(
      {
        runId: input.runId,
        hitlRequestId: input.hitlRequestId,
        targetNodeId,
        eligible: eligibility.eligible,
        reason: eligibility.reason,
        resolvedPolicy: resolved.policy,
        source: resolved.source,
        locked: sessionLocked,
      },
      "hitl.rework_eligibility.resolved",
    );

    reworkTargets.push(preview);
  }

  return { reworkTargets, checkpointsByTarget, engineMin, isHostOwned };
}

export async function hasPendingHitlRecoveryClaim(
  db: Db,
  hitlRequestId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .innerJoin(
      schemaModule.hitlRequests,
      eq(schemaModule.hitlRequests.runId, workspaces.runId),
    )
    .where(
      and(
        eq(schemaModule.hitlRequests.id, hitlRequestId),
        sql`${workspaces.gitRecoveryClaim}->'recovery'->>'claimId'=${hitlRequestId}`,
      ),
    )
    .limit(1);

  return Boolean(row);
}
