import "server-only";

import type { OperationalHostBaselineV3 } from "@/lib/run-results/operational-types";
import type { ExecutionAssignment, ExecutionCommand } from "@/lib/db/schema";
import type { StoredIsolationDecision } from "@/lib/db/isolation-storage-types";
import type {
  IsolationIntent,
  IsolationTarget,
} from "../../../runtime/execution-isolation";
import type { CreateSessionPayload } from "./contracts";
import type { SessionCreateOwner } from "./create-owner-contract";
import type { CommandEnvelope, CommandFence } from "./types";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { Db } from "./db";

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { and, desc, eq, gt, gte, inArray, isNull, ne, or } from "drizzle-orm";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import { canonicalCommandJson } from "../../../runtime/command-json";

import { createIntentError, readCreateIntent } from "./create-intent";
import {
  approvedEgressFromSettings,
  requiresIsolation,
} from "@/lib/execution-isolation/policy-helpers";
import { readRetainedIsolationDemand } from "./operation-demand";
import { readQualifiedIsolationCapability } from "./capability-evidence";
import { asAssignmentId } from "./types";

import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import { publishRunIsolationChanged } from "@/lib/execution-isolation/run-projection-events";
import {
  agentProjectLinks,
  agents,
  companySpecialistBindingRevisions,
  companySpecialistBindings,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  flowRevisions,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  platformAcpRunners,
  platformRuntimeSettings,
  runSessionIncarnations,
  runSessions,
  runs,
  workspaces,
} from "@/lib/db/schema";
import {
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { MaisterError } from "@/lib/errors";
import { agentDefinitionSha256 } from "@/lib/agents/activity-snapshot";
import { supportsCompanyAgentIsolationCapture } from "@/lib/execution-isolation/company-agent-admission";
import { companyExecutionSnapshotSchema } from "@/lib/agents/company-execution-types";
import { parseAgentDefinitionSource } from "@/lib/agents/definition";
import { resolveInstalledAgentDefinition } from "@/lib/agents/effective";
import { rereadOperationalIsolationAuthority } from "@/lib/agents/operational-isolation";
import { isOperationalHostBaselineV3 } from "@/lib/agents/operational-baseline";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  matchesCompanyFacade,
  matchesDeclaredHttpMcpServer,
  matchesFlowNodeAskFacade,
  matchesProjectRunFacade,
  ownsCompanyFacadeToken,
  ownsFlowNodeFacadeToken,
  ownsProjectFacadeToken,
  protectedFacadeOrigin,
  resolveProjectApprovedHttpMcps,
} from "@/lib/execution-isolation/project-facade";
import { isOfflineCodexRunner, rereadTaskAgentIsolationAuthority } from "@/lib/execution-isolation/agent-authority";
import {
  rereadTaskFlowIsolationAuthority,
  type OfflineFlowPlatformMcp,
} from "@/lib/execution-isolation/flow-authority";
import { offlineCommandPrefix } from "@/lib/execution-isolation/offline-commands";
import { classifyStoredFlowManifest } from "@/lib/flows/manifest-parser";
import { requireProtectedRunnerReadiness } from "@/lib/execution-isolation/preflight";
import { projectRunnerIsolation } from "@/lib/acp-runners/isolation-policy";

export function isolationCreateUnavailable(): never {
  throw new MaisterError(
    "PRECONDITION",
    "This session requires a verified isolation owner",
    { details: { reason: "isolation_unavailable" } },
  );
}

export type ProtectedSessionSlot = Readonly<{
  runId: string;
  sessionName: string;
  electedCommandId?: string;
}>;

type ProtectedSessionPredecessor = Readonly<{
  command: ExecutionCommand;
  hostKey: string;
  storeId: string;
  state: (typeof executionIsolationBindings.$inferSelect)["state"];
  claimToken: string | null;
  nextRetryAt: Date | null;
  retryDeadlineAt: Date;
}>;

/** A logical slot can be occupied across releases or manager restarts. */
export async function readProtectedSessionPredecessor(
  db: Db,
  slot: ProtectedSessionSlot,
): Promise<ProtectedSessionPredecessor | undefined> {
  const [binding] = await db
    .select({
      command: executionCommands,
      hostKey: executionIsolationBindings.hostKey,
      storeId: executionIsolationBindings.hostStoreId,
      state: executionIsolationBindings.state,
      claimToken: executionIsolationBindings.claimToken,
      nextRetryAt: executionIsolationBindings.nextRetryAt,
      retryDeadlineAt: executionIsolationBindings.retryDeadlineAt,
    })
    .from(executionIsolationBindings)
    .innerJoin(
      executionCommands,
      eq(executionCommands.id, executionIsolationBindings.commandId),
    )
    .where(
      and(
        eq(executionIsolationBindings.ownerKind, "acp_session"),
        eq(executionIsolationBindings.runId, slot.runId),
        eq(executionIsolationBindings.sessionName, slot.sessionName),
        ne(executionIsolationBindings.state, "retired"),
        slot.electedCommandId
          ? ne(executionCommands.id, slot.electedCommandId)
          : undefined,
      ),
    )
    .orderBy(executionCommands.createdAt, executionCommands.id)
    .limit(1);

  return binding;
}

/** The immediate (unowned) path cannot retain a protected request for recovery. */
export async function assertUnownedCreateAllowed(
  db: Db,
  runId: string,
  payload: object,
): Promise<void> {
  if ("isolationIntent" in payload || "isolationBinding" in payload)
    isolationCreateUnavailable();
  const { isolation } = await readRetainedIsolationDemand(db, runId);

  if (requiresIsolation(isolation)) isolationCreateUnavailable();
}

type OfflineAdmission = Readonly<{
  webOrigin?: string;
  agentId?: string;
  companyId?: string;
  allowedEgress?: Readonly<{
    serviceIds?: readonly string[];
    destinationIds?: readonly string[];
    httpMcpOrigins?: readonly string[];
  }>;
  source:
    | { kind: "agent"; operational?: "none" | "repo_read" | "worktree" }
    | { kind: "flow"; stepId: string };
  slot: StoredIsolationDecision;
  runner: RunnerSnapshot;
  target: IsolationTarget;
  authorityDigest: string;
  fence: CommandFence;
  operationalResume?: Readonly<{
    acpSessionId: string;
  }>;
}>;

export function assertOfflineCreateOwner(
  source: OfflineAdmission["source"],
  owner: SessionCreateOwner,
): void {
  if (owner.variant !== (source.kind === "agent" ? "agent" : "node"))
    isolationCreateUnavailable();
}

export function buildOfflineSessionIntent(
  input: OfflineAdmission &
    Readonly<{
      owner: SessionCreateOwner;
      commandId: string;
      issuedAt: Date;
      request: CreateSessionPayload;
    }>,
): IsolationIntent {
  const { request, slot, issuedAt, authorityDigest, target, fence } = input;
  const { policy, policyDigest } = slot;
  const operational =
    input.source.kind === "agent" ? input.source.operational : undefined;
  const requiresReadOnly =
    operational === "none" || operational === "repo_read";

  if (
    operational &&
    (request.agentKind !== "operational" ||
      request.stepId !== "agent" ||
      (request.resumeSessionId !== undefined &&
        (!input.operationalResume ||
          !request.resumeSessionId ||
          request.resumeSessionId !== input.operationalResume.acpSessionId)))
  )
    isolationCreateUnavailable();
  const { runner, executor, adapterLaunch } = request;
  const {
    capabilityProfileObjectId: profile,
    capabilityInstructionsObjectId: instructions,
  } = request;

  assertOfflineCreateOwner(input.source, input.owner);
  const servers = request.mcpServers ?? [];
  const facadeServers = servers.filter(
    (server) => server.platformOrigin === "maister_facade",
  );
  const otherServers = servers.filter(
    (server) => server.platformOrigin !== "maister_facade",
  );

  if (policy.network === "none") {
    if (
      otherServers.length > 0 ||
      policy.destinationIds.length > 0 ||
      policy.serviceIds.length > 0
    )
      isolationCreateUnavailable();
  } else if (policy.network === "allowlist") {
    const allowedServices = new Set(input.allowedEgress?.serviceIds ?? []);
    const allowedDestinations = new Set(
      input.allowedEgress?.destinationIds ?? [],
    );
    const allowedHttpOrigins = input.allowedEgress?.httpMcpOrigins ?? [];

    if (
      !input.allowedEgress ||
      (policy.serviceIds.length === 0 && policy.destinationIds.length === 0) ||
      policy.serviceIds.some((id) => !allowedServices.has(id)) ||
      policy.destinationIds.some((id) => !allowedDestinations.has(id)) ||
      (otherServers.length > 0 &&
        (!allowedHttpOrigins.length ||
          otherServers.some(
            (server) =>
              !matchesDeclaredHttpMcpServer(server, allowedHttpOrigins),
          )))
    )
      isolationCreateUnavailable();
  } else {
    isolationCreateUnavailable();
  }
  if (policy.mcpIds.length) {
    if (policy.mcpIds.length !== 1 || policy.mcpIds[0] !== "maister")
      isolationCreateUnavailable();
    if (input.source.kind === "agent" && !operational) {
      if (!matchesProjectRunFacade(facadeServers, input.webOrigin))
        isolationCreateUnavailable();
    } else if (
      input.source.kind === "agent" &&
      operational === "none" &&
      input.companyId
    ) {
      if (!matchesCompanyFacade(facadeServers, input.webOrigin))
        isolationCreateUnavailable();
    } else if (input.source.kind === "flow") {
      if (
        request.stepId === "agent" ||
        !matchesFlowNodeAskFacade(facadeServers, input.webOrigin)
      )
        isolationCreateUnavailable();
    } else {
      isolationCreateUnavailable();
    }
  } else if (facadeServers.length > 0) {
    isolationCreateUnavailable();
  }
  if (input.source.kind === "flow") {
    const supplied = profile !== undefined || instructions !== undefined;

    if (
      input.owner.variant !== "node" ||
      request.nodeAttemptId !== input.owner.nodeAttemptId ||
      request.stepId !== input.source.stepId ||
      (supplied && (!profile || !instructions || profile === instructions))
    )
      isolationCreateUnavailable();
  } else if (
    request.nodeAttemptId !== undefined ||
    profile !== undefined ||
    instructions !== undefined
  ) {
    isolationCreateUnavailable();
  }
  if (
    !slot.required ||
    slot.slot !== "default" ||
    slot.slot !== request.sessionName ||
    !runner ||
    runner.runnerId !== slot.runnerId ||
    runner.adapter !== "codex" ||
    canonicalCommandJson(runner) !==
      canonicalCommandJson(runnerSupervisorInput({ snapshot: input.runner })) ||
    canonicalCommandJson(executor) !==
      canonicalCommandJson(runnerExecutorInput(input.runner)) ||
    runner.capabilityAgent !== "codex" ||
    runner.provider.kind !== "openai" ||
    Object.keys(runner.provider).length !== 1 ||
    runner.permissionPolicy !== "default" ||
    executor.agent !== "codex" ||
    executor.model !== runner.model ||
    [runner.env, executor.env, adapterLaunch?.env].some(
      (env) => Object.keys(env ?? {}).length > 0,
    ) ||
    adapterLaunch?.preArgs?.length ||
    adapterLaunch?.postArgs?.length ||
    request.autoApprovePermissions ||
    Boolean(request.readOnlySession) !== requiresReadOnly ||
    request.hooksConfig ||
    request.enforcementProfile ||
    request.outputObjects?.length ||
    request.packageSkillView ||
    request.addressedPackageSkills?.length ||
    target.hostKey !== fence.hostKey ||
    target.workspace?.id !== request.executionWorkspaceId ||
    authorityDigest !== slot.sourceRevisions.authorityDigest ||
    policy.workspace !== (operational ?? "worktree") ||
    [
      policy.toolIds,
      policy.readOnlyRootIds,
      policy.writableRootIds,
      policy.hardLimits,
    ].some((items) => items.length)
  )
    isolationCreateUnavailable();

  return parseIsolationIntent({
    version: 1,
    policy,
    policyDigest,
    authorityDigest,
    target,
    owner: {
      kind: "acp_session",
      commandId: input.commandId,
      slot: slot.slot,
      runId: fence.runId,
      assignmentId: fence.assignmentId,
      assignmentEpoch: fence.assignmentEpoch,
    },
    expiresAt: new Date(
      issuedAt.getTime() + policy.limits.timeoutMs,
    ).toISOString(),
  });
}

export async function readOperationalResume(
  db: Db,
  input: Readonly<{
    runId: string;
    assignment: ExecutionAssignment;
    operational: "none" | "repo_read" | "worktree";
    baseline: OperationalHostBaselineV3;
    host: Readonly<{ id: string; hostKey: string }>;
    storeId: string;
    workspace: Readonly<{
      rowId: string;
      id: string;
      generation: number;
    }>;
    currentCommandId?: string;
  }>,
): Promise<OfflineAdmission["operationalResume"] | undefined> {
  const {
    runId,
    assignment,
    operational,
    baseline,
    host,
    storeId,
    workspace,
    currentCommandId,
  } = input;

  if (operational === "none") {
    const scopeKind = baseline.owner.scopeKind;
    const [resource] = await db
      .select({ id: operationalWorkspaceResources.id })
      .from(operationalWorkspaceResources)
      .where(
        and(
          eq(operationalWorkspaceResources.id, baseline.owner.resourceId),
          eq(operationalWorkspaceResources.runId, runId),
          eq(operationalWorkspaceResources.ownerKind, scopeKind),
          scopeKind === "company"
            ? eq(operationalWorkspaceResources.companyId, baseline.owner.scopeId)
            : eq(operationalWorkspaceResources.projectId, baseline.owner.scopeId),
          eq(operationalWorkspaceResources.role, "primary"),
          eq(operationalWorkspaceResources.workspaceId, workspace.rowId),
          eq(operationalWorkspaceResources.executionHostId, host.id),
          eq(operationalWorkspaceResources.hostStoreId, storeId),
          eq(operationalWorkspaceResources.executionWorkspaceId, workspace.id),
          eq(
            operationalWorkspaceResources.workspaceGeneration,
            workspace.generation,
          ),
          eq(operationalWorkspaceResources.resourceKind, "plain_directory"),
          isNull(operationalWorkspaceResources.ownedBranchRef),
          isNull(operationalWorkspaceResources.removedAt),
        ),
      );

    if (!resource) return undefined;
  }

  const [unretiredBindings, [runSession]] = await Promise.all([
    db
      .select({
        id: executionIsolationBindings.id,
        commandId: executionIsolationBindings.commandId,
      })
      .from(executionIsolationBindings)
      .where(
        and(
          eq(executionIsolationBindings.runId, runId),
          eq(executionIsolationBindings.ownerKind, "acp_session"),
          eq(executionIsolationBindings.sessionName, "default"),
          ne(executionIsolationBindings.state, "retired"),
        ),
      ),
    db
      .select({
        id: runSessions.id,
        acpSessionId: runSessions.acpSessionId,
      })
      .from(runSessions)
      .where(
        and(
          eq(runSessions.runId, runId),
          eq(runSessions.sessionName, "default"),
        ),
      ),
  ]);

  if (
    unretiredBindings.some((row) => row.commandId !== currentCommandId) ||
    !runSession?.acpSessionId
  )
    return undefined;

  const activeOrCheckpointed = await db
    .select({
      id: runSessionIncarnations.id,
      runId: runSessionIncarnations.runId,
      executionAssignmentId: runSessionIncarnations.executionAssignmentId,
      assignmentEpoch: runSessionIncarnations.assignmentEpoch,
      executionHostId: runSessionIncarnations.executionHostId,
      acpSessionId: runSessionIncarnations.acpSessionId,
      state: runSessionIncarnations.state,
    })
    .from(runSessionIncarnations)
    .where(
      and(
        eq(runSessionIncarnations.runSessionId, runSession.id),
        inArray(runSessionIncarnations.state, [
          "created",
          "active",
          "checkpointed",
        ]),
      ),
    );

  if (
    activeOrCheckpointed.some(
      (incarnation) =>
        incarnation.state === "created" || incarnation.state === "active",
    )
  )
    return undefined;

  const checkpointed = activeOrCheckpointed.find(
    (incarnation) => incarnation.state === "checkpointed",
  );

  if (
    !checkpointed ||
    checkpointed.runId !== runId ||
    checkpointed.executionAssignmentId !== assignment.id ||
    checkpointed.assignmentEpoch !== assignment.epoch ||
    checkpointed.executionHostId !== host.id ||
    !checkpointed.acpSessionId ||
    checkpointed.acpSessionId !== runSession.acpSessionId
  )
    return undefined;

  const [priorBinding] = await db
    .select({
      state: executionIsolationBindings.state,
      retirementKind: executionIsolationBindings.retirementKind,
      assignmentId: executionIsolationBindings.assignmentId,
      assignmentEpoch: executionIsolationBindings.assignmentEpoch,
      executionHostId: executionIsolationBindings.executionHostId,
      hostKey: executionIsolationBindings.hostKey,
      hostStoreId: executionIsolationBindings.hostStoreId,
      workspaceHandle: executionIsolationBindings.workspaceHandle,
      workspaceGeneration: executionIsolationBindings.workspaceGeneration,
      physicalRetiredAt: executionIsolationBindings.physicalRetiredAt,
      retirementDigest: executionIsolationBindings.retirementDigest,
    })
    .from(executionIsolationBindings)
    .where(
      and(
        eq(executionIsolationBindings.incarnationId, checkpointed.id),
        eq(executionIsolationBindings.runId, runId),
        eq(executionIsolationBindings.ownerKind, "acp_session"),
        eq(executionIsolationBindings.sessionName, "default"),
      ),
    );

  if (
    !priorBinding ||
    priorBinding.state !== "retired" ||
    priorBinding.retirementKind !== "scope_empty" ||
    priorBinding.assignmentId !== assignment.id ||
    priorBinding.assignmentEpoch !== assignment.epoch ||
    priorBinding.executionHostId !== host.id ||
    priorBinding.hostKey !== host.hostKey ||
    priorBinding.hostStoreId !== storeId ||
    priorBinding.workspaceHandle !== workspace.id ||
    priorBinding.workspaceGeneration !== workspace.generation ||
    !priorBinding.physicalRetiredAt ||
    !priorBinding.retirementDigest
  )
    return undefined;

  const [[captureObs], [preResumeObs], [latestHostVerify]] = await Promise.all([
    db
      .select({
        executionHostId: operationalIntegrityObservations.executionHostId,
        hostStoreId: operationalIntegrityObservations.hostStoreId,
        generation: operationalIntegrityObservations.generation,
        baselineDigest: operationalIntegrityObservations.baselineDigest,
      })
      .from(operationalIntegrityObservations)
      .where(
        and(
          eq(operationalIntegrityObservations.runId, runId),
          eq(
            operationalIntegrityObservations.resourceId,
            baseline.owner.resourceId,
          ),
          inArray(operationalIntegrityObservations.stage, [
            "capture",
            "advance",
          ]),
          eq(operationalIntegrityObservations.verdict, "clean"),
          eq(operationalIntegrityObservations.generation, baseline.generation),
        ),
      )
      .limit(1),
    db
      .select({
        id: operationalIntegrityObservations.id,
        verdict: operationalIntegrityObservations.verdict,
        executionHostId: operationalIntegrityObservations.executionHostId,
        hostStoreId: operationalIntegrityObservations.hostStoreId,
        generation: operationalIntegrityObservations.generation,
        baselineDigest: operationalIntegrityObservations.baselineDigest,
        outboxSequence: operationalIntegrityObservations.outboxSequence,
        observedAt: operationalIntegrityObservations.observedAt,
      })
      .from(operationalIntegrityObservations)
      .where(
        and(
          eq(operationalIntegrityObservations.runId, runId),
          eq(
            operationalIntegrityObservations.resourceId,
            baseline.owner.resourceId,
          ),
          eq(operationalIntegrityObservations.assignmentId, assignment.id),
          eq(
            operationalIntegrityObservations.assignmentEpoch,
            assignment.epoch,
          ),
          eq(operationalIntegrityObservations.stage, "verify"),
          eq(operationalIntegrityObservations.verifyPhase, "pre_resume"),
        ),
      )
      .orderBy(
        desc(operationalIntegrityObservations.outboxSequence),
        desc(operationalIntegrityObservations.attempt),
        desc(operationalIntegrityObservations.observedAt),
      )
      .limit(1),
    db
      .select({
        id: operationalIntegrityObservations.id,
        verdict: operationalIntegrityObservations.verdict,
      })
      .from(operationalIntegrityObservations)
      .where(
        and(
          eq(operationalIntegrityObservations.runId, runId),
          eq(operationalIntegrityObservations.executionHostId, host.id),
          eq(operationalIntegrityObservations.hostStoreId, storeId),
          eq(operationalIntegrityObservations.stage, "verify"),
        ),
      )
      .orderBy(
        desc(operationalIntegrityObservations.outboxSequence),
        desc(operationalIntegrityObservations.attempt),
        desc(operationalIntegrityObservations.observedAt),
      )
      .limit(1),
  ]);

  if (
    !captureObs ||
    captureObs.executionHostId !== host.id ||
    captureObs.hostStoreId !== storeId ||
    captureObs.generation !== baseline.generation ||
    captureObs.baselineDigest !== baseline.baselineDigest ||
    !preResumeObs ||
    preResumeObs.verdict !== "clean" ||
    preResumeObs.executionHostId !== host.id ||
    preResumeObs.hostStoreId !== storeId ||
    preResumeObs.generation !== baseline.generation ||
    preResumeObs.baselineDigest !== baseline.baselineDigest ||
    latestHostVerify?.id !== preResumeObs.id ||
    latestHostVerify.verdict !== "clean"
  )
    return undefined;

  const [laterVerify] = await db
    .select({ id: operationalIntegrityObservations.id })
    .from(operationalIntegrityObservations)
    .where(
      and(
        eq(operationalIntegrityObservations.runId, runId),
        eq(operationalIntegrityObservations.stage, "verify"),
        ne(operationalIntegrityObservations.id, preResumeObs.id),
        or(
          and(
            eq(operationalIntegrityObservations.executionHostId, host.id),
            eq(operationalIntegrityObservations.hostStoreId, storeId),
            gt(
              operationalIntegrityObservations.outboxSequence,
              preResumeObs.outboxSequence,
            ),
          ),
          and(
            or(
              ne(operationalIntegrityObservations.executionHostId, host.id),
              ne(operationalIntegrityObservations.hostStoreId, storeId),
            ),
            gte(
              operationalIntegrityObservations.observedAt,
              preResumeObs.observedAt,
            ),
          ),
        ),
      ),
    )
    .limit(1);

  if (laterVerify) return undefined;

  return { acpSessionId: checkpointed.acpSessionId };
}

/** Read package bytes outside SQL transactions, both before preparation and at the send boundary. */
export async function readOfflineAdmission(
  db: Db,
  assignment: ExecutionAssignment,
  options?: Readonly<{ currentCommandId?: string }>,
): Promise<OfflineAdmission | null> {
  const demand = await readRetainedIsolationDemand(db, assignment.runId);

  if (!requiresIsolation(demand.isolation)) return null;
  if (!demand.isolation || demand.isolation.slots.length !== 1)
    isolationCreateUnavailable();
  const [slot] = demand.isolation.slots;
  const [run] = await db
    .select({
      kind: runs.runKind,
      stepId: runs.currentStepId,
      projectId: runs.projectId,
      companyId: runs.companyId,
      companyExecutionSnapshot: runs.companyExecutionSnapshot,
      agentId: runs.agentId,
      agentKind: runs.agentKind,
      agentWorkspace: runs.agentWorkspace,
      baseline: runs.operationalIntegrityBaseline,
      flowRevisionId: runs.flowRevisionId,
      resolvedCapabilitySet: runs.resolvedCapabilitySet,
    })
    .from(runs)
    .where(
      and(
        eq(runs.id, assignment.runId),
        eq(runs.executionAssignmentId, assignment.id),
      ),
    );

  const isCompanyRun = Boolean(
    run && run.projectId === null && run.companyId != null,
  );

  if (
    !run ||
    (isCompanyRun
      ? slot.sourceRevisions.project !== null
      : !run.projectId || run.projectId !== slot.sourceRevisions.project?.id)
  )
    isolationCreateUnavailable();
  if (demand.isolation.workspace && run.kind !== "flow")
    isolationCreateUnavailable();
  const operational =
    run.kind === "agent" && run.agentKind === "operational"
      ? run.agentWorkspace
      : undefined;

  if (operational === null) isolationCreateUnavailable();
  if (
    isCompanyRun &&
    (run.kind !== "agent" ||
      operational !== "none" ||
      !run.agentId ||
      slot.policy.workspace !== "none")
  )
    isolationCreateUnavailable();
  const source =
    run.kind === "agent"
      ? ({ kind: "agent", ...(operational && { operational }) } as const)
      : run.kind === "flow" && run.stepId
        ? ({ kind: "flow", stepId: run.stepId } as const)
        : isolationCreateUnavailable();
  const owner = { kind: "run", id: assignment.runId } as const;
  let flowPlatformMcp: OfflineFlowPlatformMcp | undefined;
  let parsedFlowManifest:
    | ReturnType<typeof classifyStoredFlowManifest>
    | undefined;

  if (source.kind === "flow" && run.flowRevisionId && run.projectId) {
    const [[platformSettings], [revision]] = await Promise.all([
      db
        .select({ isolationPolicy: platformRuntimeSettings.isolationPolicy })
        .from(platformRuntimeSettings)
        .where(eq(platformRuntimeSettings.id, "singleton")),
      db
        .select({ manifest: flowRevisions.manifest })
        .from(flowRevisions)
        .where(eq(flowRevisions.id, run.flowRevisionId)),
    ]);
    const parsedManifest = revision
      ? classifyStoredFlowManifest(revision.manifest)
      : undefined;

    parsedFlowManifest = parsedManifest;
    const commands = parsedManifest?.compatible
      ? offlineCommandPrefix(parsedManifest.manifest)
      : undefined;
    const authorNode =
      parsedManifest?.compatible && commands
        ? parsedManifest.manifest.nodes[commands.length]
        : undefined;
    const nodeAgentId =
      authorNode?.id === source.stepId &&
      authorNode.type === "ai_coding" &&
      typeof authorNode.settings?.agent === "string"
        ? authorNode.settings.agent
        : undefined;

    if (
      platformSettings?.isolationPolicy?.mcpIds?.includes("maister") &&
      nodeAgentId
    ) {
      const [agentRow] = await db
        .select({ id: agents.id, sourcePath: agents.sourcePath })
        .from(agents)
        .innerJoin(agentProjectLinks, eq(agentProjectLinks.agentId, agents.id))
        .where(
          and(
            eq(agents.id, nodeAgentId),
            eq(agents.enabled, true),
            eq(agentProjectLinks.projectId, run.projectId),
            eq(agentProjectLinks.enabled, true),
          ),
        )
        .limit(1);

      if (agentRow) {
        const agentContent = await readFile(agentRow.sourcePath, "utf8").catch(
          () => null,
        );

        if (agentContent !== null) {
          let parsedAgent: ReturnType<typeof parseAgentDefinitionSource>;

          try {
            parsedAgent = parseAgentDefinitionSource(agentRow.id, agentContent);
          } catch {
            isolationCreateUnavailable();
          }

          if (
            parsedAgent.parsed.platformMcp &&
            parsedAgent.requestedPlatformMcp === true
          ) {
            flowPlatformMcp = {
              enabled: true,
              askVersion: "2",
              agentId: agentRow.id,
            };
          }
        }
      }
    }
  }

  let authority:
    | Awaited<ReturnType<typeof rereadOperationalIsolationAuthority>>
    | Awaited<ReturnType<typeof rereadTaskAgentIsolationAuthority>>
    | Awaited<ReturnType<typeof rereadTaskFlowIsolationAuthority>>;
  let preloadedSettings:
    | Awaited<ReturnType<typeof readRunnerIsolationSettings>>
    | undefined;

  if (isCompanyRun && run.companyId && run.agentId) {
    const parsedSnapshot = companyExecutionSnapshotSchema.safeParse(
      run.companyExecutionSnapshot,
    );

    if (
      !parsedSnapshot.success ||
      parsedSnapshot.data.owner.companyId !== run.companyId ||
      contentDigest(parsedSnapshot.data) !== slot.sourceRevisions.authorityDigest
    )
      isolationCreateUnavailable();

    const [[bindingRow], [agentRow], [runnerRow]] = await Promise.all([
      db
        .select({
          companyId: companySpecialistBindings.companyId,
          agentId: companySpecialistBindings.agentId,
          snapshot: companySpecialistBindingRevisions.snapshot,
          snapshotDigest: companySpecialistBindingRevisions.snapshotDigest,
        })
        .from(companySpecialistBindings)
        .innerJoin(
          companySpecialistBindingRevisions,
          and(
            eq(
              companySpecialistBindingRevisions.bindingId,
              companySpecialistBindings.id,
            ),
            eq(
              companySpecialistBindingRevisions.revision,
              parsedSnapshot.data.specialistBinding.revision,
            ),
          ),
        )
        .where(
          eq(
            companySpecialistBindings.id,
            parsedSnapshot.data.specialistBinding.id,
          ),
        )
        .limit(1),
      db
        .select({
          enabled: agents.enabled,
          quarantinedAt: agents.quarantinedAt,
        })
        .from(agents)
        .where(eq(agents.id, run.agentId))
        .limit(1),
      slot.runnerId
        ? db
            .select()
            .from(platformAcpRunners)
            .where(eq(platformAcpRunners.id, slot.runnerId))
            .limit(1)
        : Promise.resolve([]),
    ]);

    if (
      !bindingRow ||
      bindingRow.companyId !== run.companyId ||
      bindingRow.agentId !== run.agentId ||
      !bindingRow.snapshot.enabled ||
      bindingRow.snapshot.detachedAt !== null ||
      bindingRow.snapshot.coordinatorFlowRevisionId !== null ||
      bindingRow.snapshotDigest !==
        parsedSnapshot.data.specialistBinding.snapshotSha256 ||
      !agentRow?.enabled ||
      agentRow.quarantinedAt !== null ||
      !runnerRow?.enabled
    )
      isolationCreateUnavailable();

    let effective: Awaited<ReturnType<typeof resolveInstalledAgentDefinition>>;

    try {
      effective = await resolveInstalledAgentDefinition(db as never, {
        agentId: run.agentId,
        packageInstallId: bindingRow.snapshot.packageInstallId,
      });
    } catch {
      isolationCreateUnavailable();
    }

    if (
      !supportsCompanyAgentIsolationCapture(
        effective.parsed,
        Boolean(bindingRow.snapshot.installationGrant),
      ) ||
      agentDefinitionSha256(effective.parsed) !==
        bindingRow.snapshot.definitionSha256 ||
      effective.parsed.platformMcp !== (slot.policy.mcpIds.length > 0)
    )
      isolationCreateUnavailable();

    const runner = snapshotRunner(runnerCatalogEntry(runnerRow));

    if (!isOfflineCodexRunner(runner)) isolationCreateUnavailable();

    preloadedSettings = await readRunnerIsolationSettings(
      { projectId: null, runnerIds: [runner.id] },
      db,
    );
    if (preloadedSettings.admissionState !== "active")
      isolationCreateUnavailable();

    const useCompanyMcp = effective.parsed.platformMcp === true;
    const egress = approvedEgressFromSettings(preloadedSettings, runner.id);
    const companyAuthority = {
      kind: "company" as const,
      ownerId: run.companyId,
      authorityDigest: slot.sourceRevisions.authorityDigest,
      grants: {
        ...(useCompanyMcp ? { mcpIds: ["maister"] as const } : {}),
        ...(egress
          ? {
              serviceIds: egress.serviceIds,
              destinationIds: egress.destinationIds,
            }
          : {}),
      },
    };
    const { isolationDecision } = projectRunnerIsolation(
      runner,
      slot.slot,
      {
        settings: preloadedSettings,
        authority: companyAuthority,
        workload: {
          ...(useCompanyMcp && { approvedMcpIds: ["maister"] }),
          demand: {
            workspace: "none",
            ...(useCompanyMcp && { requiredGrants: { mcpIds: ["maister"] } }),
          },
        },
      },
      "none",
    );

    if (
      !isolationDecision ||
      !isolationDecision.required ||
      isolationDecision.policyDigest !== slot.policyDigest
    )
      isolationCreateUnavailable();

    authority = {
      runner,
      authority: companyAuthority,
      workload: {
        ...(useCompanyMcp && { approvedMcpIds: ["maister"] }),
        demand: { workspace: "none" },
      },
    };
  } else {
    authority =
      source.kind === "agent"
        ? operational
          ? await rereadOperationalIsolationAuthority(db, assignment.runId)
          : await rereadTaskAgentIsolationAuthority(db, owner)
        : await rereadTaskFlowIsolationAuthority(
            db,
            owner,
            flowPlatformMcp ? { platformMcp: flowPlatformMcp } : undefined,
          );
  }

  if (
    source.kind === "flow" &&
    (!authority ||
      !("authorId" in authority) ||
      authority.authorId !== source.stepId)
  )
    isolationCreateUnavailable();
  if (
    !authority ||
    authority.authority.authorityDigest !==
      slot.sourceRevisions.authorityDigest ||
    authority.authority.ownerId !==
      (isCompanyRun ? run.companyId : slot.sourceRevisions.project?.id) ||
    canonicalCommandJson(authority.authority.grants.mcpIds ?? []) !==
      canonicalCommandJson(slot.policy.mcpIds)
  )
    isolationCreateUnavailable();
  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, assignment.executionHostId));

  if (!host || host.kind !== "local_direct") isolationCreateUnavailable();
  await requireProtectedRunnerReadiness(db, host, demand);
  const evidence = readQualifiedIsolationCapability(host, null);

  if (!evidence || evidence.capability.driver !== "darwin_seatbelt")
    isolationCreateUnavailable();
  const [workspace] = await db
    .select({
      id: workspaces.executionWorkspaceId,
      generation: workspaces.workspaceGeneration,
      materializationGeneration: workspaces.workspaceMaterializationGeneration,
      rowId: workspaces.id,
      branch: workspaces.branch,
      baseCommit: workspaces.baseCommit,
    })
    .from(workspaces)
    .where(
      and(
        eq(workspaces.runId, assignment.runId),
        eq(workspaces.executionHostId, host.id),
        eq(workspaces.preparationAssignmentId, assignment.id),
        eq(workspaces.ownershipKind, "host_owned"),
        isNull(workspaces.removedAt),
      ),
    );

  if (
    !workspace?.id ||
    !workspace.generation ||
    workspace.id !== assignment.executionWorkspaceId
  )
    isolationCreateUnavailable();
  let operationalResume: OfflineAdmission["operationalResume"] | undefined;

  if (operational) {
    const { baseline } = run;
    const resourceKind =
      operational === "none"
        ? "plain_directory"
        : operational === "repo_read"
          ? "ephemeral_checkout"
          : "worktree";
    const expectedScopeKind = isCompanyRun ? "company" : "project";
    const expectedScopeId = isCompanyRun ? run.companyId : run.projectId;

    if (
      assignment.placementReason !== "launch" ||
      slot.policy.workspace !== operational ||
      workspace.materializationGeneration !== workspace.generation ||
      !isOperationalHostBaselineV3(baseline) ||
      baseline.generation !== 1 ||
      baseline.resourceKind !== resourceKind ||
      baseline.owner.scopeKind !== expectedScopeKind ||
      baseline.owner.scopeId !== expectedScopeId ||
      baseline.owner.executionHostId !== host.id ||
      baseline.owner.hostStoreId !== evidence.capability.storeId ||
      baseline.owner.workspaceId !== workspace.rowId ||
      baseline.owner.workspaceHandle !== workspace.id ||
      baseline.owner.workspaceGeneration !== workspace.generation
    )
      isolationCreateUnavailable();
    if (operational !== "none") {
      const branch =
        operational === "worktree" ? `maister-op/${assignment.runId}` : "HEAD";
      const ownedBranchRef =
        operational === "worktree" ? `refs/heads/${branch}` : null;
      const [resource] = await db
        .select({ pinnedCommit: operationalWorkspaceResources.pinnedCommit })
        .from(operationalWorkspaceResources)
        .where(
          and(
            eq(operationalWorkspaceResources.id, baseline.owner.resourceId),
            eq(operationalWorkspaceResources.runId, assignment.runId),
            eq(operationalWorkspaceResources.ownerKind, "project"),
            eq(operationalWorkspaceResources.projectId, run.projectId!),
            eq(operationalWorkspaceResources.role, "primary"),
            eq(operationalWorkspaceResources.workspaceId, workspace.rowId),
            eq(operationalWorkspaceResources.executionHostId, host.id),
            eq(
              operationalWorkspaceResources.hostStoreId,
              evidence.capability.storeId,
            ),
            eq(
              operationalWorkspaceResources.executionWorkspaceId,
              workspace.id,
            ),
            eq(
              operationalWorkspaceResources.workspaceGeneration,
              workspace.generation,
            ),
            eq(operationalWorkspaceResources.resourceKind, resourceKind),
            ownedBranchRef
              ? eq(operationalWorkspaceResources.ownedBranchRef, ownedBranchRef)
              : isNull(operationalWorkspaceResources.ownedBranchRef),
            isNull(operationalWorkspaceResources.removedAt),
          ),
        );

      if (
        !resource?.pinnedCommit ||
        workspace.baseCommit !== resource.pinnedCommit ||
        baseline.branch !== branch ||
        baseline.head !== resource.pinnedCommit ||
        (ownedBranchRef !== null &&
          (workspace.branch !== branch ||
            baseline.refs[ownedBranchRef] !== resource.pinnedCommit))
      )
        isolationCreateUnavailable();
    }
    operationalResume = await readOperationalResume(db, {
      runId: assignment.runId,
      assignment,
      operational,
      baseline,
      host: { id: host.id, hostKey: host.hostKey },
      storeId: evidence.capability.storeId,
      workspace: {
        rowId: workspace.rowId,
        id: workspace.id,
        generation: workspace.generation,
      },
      currentCommandId: options?.currentCommandId,
    });
  }

  let allowedEgress: OfflineAdmission["allowedEgress"];

  if (slot.policy.network === "allowlist") {
    const currentSettings =
      preloadedSettings ??
      (slot.runnerId
        ? await readRunnerIsolationSettings(
            { projectId: run.projectId, runnerIds: [slot.runnerId] },
            db,
          )
        : isolationCreateUnavailable());
    const currentEgress = slot.runnerId
      ? approvedEgressFromSettings(currentSettings, slot.runnerId)
      : undefined;

    if (!currentEgress) isolationCreateUnavailable();

    let httpMcpOrigins: readonly string[] = [];

    if (run.projectId !== null) {
      const httpMcpCheck = await resolveProjectApprovedHttpMcps(
        db,
        run.projectId,
        parsedFlowManifest?.compatible ? parsedFlowManifest.manifest : null,
        run.resolvedCapabilitySet ?? null,
      );

      if (!httpMcpCheck.ok) isolationCreateUnavailable();
      httpMcpOrigins = [
        ...new Set(httpMcpCheck.httpMcps.map((entry) => entry.origin)),
      ].sort();
    }

    allowedEgress = {
      serviceIds: currentEgress.serviceIds,
      destinationIds: currentEgress.destinationIds,
      ...(httpMcpOrigins.length > 0 ? { httpMcpOrigins } : {}),
    };
  }

  return {
    source,
    slot,
    runner: authority.runner,
    authorityDigest: authority.authority.authorityDigest,
    ...(operationalResume && { operationalResume }),
    ...(allowedEgress && { allowedEgress }),
    ...(isCompanyRun && run.companyId ? { companyId: run.companyId } : {}),
    ...(slot.policy.mcpIds.length && {
      webOrigin: protectedFacadeOrigin(),
      agentId: run.agentId ?? undefined,
    }),
    fence: {
      assignmentId: asAssignmentId(assignment.id),
      assignmentEpoch: assignment.epoch,
      runId: assignment.runId,
      hostKey: host.hostKey,
    },
    target: {
      hostKey: host.hostKey,
      storeId: evidence.capability.storeId,
      bootId: evidence.capability.bootId,
      capabilityDigest: evidence.digest,
      workspace: { id: workspace.id, generation: workspace.generation },
    },
  };
}

/** Two first admissions may independently mint command IDs. Only the elected
 * ID and issue time may vary. Never extend the winner's original deadline. */
export function assertSameProtectedCreate(
  winner: CommandEnvelope<CreateSessionPayload>,
  candidate: CreateSessionPayload,
  issuedAt: Date,
): void {
  const proposed = candidate.isolationIntent;

  if (
    !proposed ||
    !winner.payload.isolationIntent ||
    proposed.owner.kind !== "acp_session"
  )
    throw createIntentError("create_isolation_conflict");
  const normalized = {
    ...candidate,
    isolationIntent: {
      ...proposed,
      owner: { ...proposed.owner, commandId: winner.command.id },
      expiresAt: new Date(
        Date.parse(winner.command.issuedAt) +
          (Date.parse(proposed.expiresAt) - issuedAt.getTime()),
      ).toISOString(),
    },
  };

  if (
    canonicalCommandJson(JSON.parse(JSON.stringify(normalized))) !==
    canonicalCommandJson(winner.payload)
  )
    throw createIntentError("create_isolation_conflict");
}

export async function assertCurrentSessionIsolation(
  db: Db,
  assignment: ExecutionAssignment,
  command: ExecutionCommand,
  request: CreateSessionPayload,
): Promise<void> {
  const admission = await readOfflineAdmission(db, assignment, {
    currentCommandId: command.id,
  });
  const protection = request.isolationIntent;

  if (!admission && !protection) return;
  if (
    !admission ||
    !protection ||
    Date.parse(protection.expiresAt) <= Date.now()
  )
    isolationCreateUnavailable();
  const { intent } = readCreateIntent(command, admission.fence.hostKey);
  const expected = buildOfflineSessionIntent({
    ...admission,
    owner: intent.owner,
    commandId: command.id,
    issuedAt: command.createdAt,
    request,
  });

  if (expected.policy.mcpIds.length) {
    const projectId = admission.slot.sourceRevisions.project?.id;
    const facadeServer = request.mcpServers?.find(
      (server) => server.platformOrigin === "maister_facade",
    );
    const token = facadeServer?.env?.MAISTER_PROJECT_TOKEN;

    if (admission.source.kind === "flow") {
      if (
        !projectId ||
        !request.nodeAttemptId ||
        intent.owner.variant !== "node" ||
        !token ||
        !(await ownsFlowNodeFacadeToken(
          db,
          {
            runId: assignment.runId,
            projectId,
            nodeAttemptId: request.nodeAttemptId,
            assignmentId: assignment.id,
            promptOrdinal: intent.owner.promptOrdinal,
          },
          token,
        ))
      )
        isolationCreateUnavailable();
    } else if (admission.companyId) {
      if (
        !token ||
        !(await ownsCompanyFacadeToken(
          db,
          {
            runId: assignment.runId,
            companyId: admission.companyId,
            agentId: admission.agentId,
          },
          token,
        ))
      )
        isolationCreateUnavailable();
    } else if (
      !projectId ||
      !admission.agentId ||
      !token ||
      !(await ownsProjectFacadeToken(
        db,
        {
          runId: assignment.runId,
          agentId: admission.agentId,
          projectId,
        },
        token,
      ))
    )
      isolationCreateUnavailable();
  }
  const [binding] = await db
    .select({ requestDigest: executionIsolationBindings.requestDigest })
    .from(executionIsolationBindings)
    .where(
      and(
        eq(executionIsolationBindings.commandId, command.id),
        eq(executionIsolationBindings.state, "pending"),
        isNull(executionIsolationBindings.stopRequestedAt),
      ),
    );

  if (
    !binding ||
    binding.requestDigest !== command.createIntent?.requestSha256 ||
    canonicalCommandJson(expected) !== canonicalCommandJson(protection)
  )
    isolationCreateUnavailable();
}

/** Persist inside the issuing transaction. A binding is never inferred on replay. */
export async function persistSessionIsolation(
  tx: Db,
  command: ExecutionCommand,
): Promise<string | null> {
  const protection = command.createIntent?.isolationIntent;

  if (!protection) return null;
  const { target, owner } = protection;
  const { envelope, intent } = readCreateIntent(command, target.hostKey);
  const { workspace } = target;
  const sessionName = envelope.payload.sessionName;

  if (!workspace || !sessionName)
    throw createIntentError("create_isolation_binding");

  const id = randomUUID();

  await tx.insert(executionIsolationBindings).values({
    id,
    ownerKind: owner.kind,
    commandId: command.id,
    runId: command.runId,
    assignmentId: command.executionAssignmentId,
    assignmentEpoch: command.assignmentEpoch,
    executionHostId: command.executionHostId,
    hostKey: target.hostKey,
    hostStoreId: target.storeId,
    hostBootId: target.bootId,
    capabilityDigest: target.capabilityDigest,
    workspaceHandle: workspace.id,
    workspaceGeneration: workspace.generation,
    slotKey: owner.slot,
    sessionName,
    createGeneration: intent.generation,
    policyDigest: protection.policyDigest,
    authorityDigest: protection.authorityDigest,
    requestDigest: intent.requestSha256,
    isolationIntent: protection,
    state: "pending",
    retryDeadlineAt: new Date(protection.expiresAt),
  });
  await publishRunIsolationChanged(tx, command.runId, id, "pending");

  return id;
}
