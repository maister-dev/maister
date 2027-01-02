import "server-only";

import type { ExecutionAssignment, ExecutionCommand } from "@/lib/db/schema";
import type { CreateSessionPayload } from "./contracts";
import type { SessionCreateOwner } from "./create-owner-contract";
import type { Db } from "./db";
import type { OfflineAdmission } from "./session-isolation-intent";

import { randomUUID } from "node:crypto";

import { and, eq, isNull } from "drizzle-orm";

import { canonicalCommandJson } from "../../../runtime/command-json";

import { readQualifiedIsolationCapability } from "./capability-evidence";
import { readConversationAdmission } from "./conversation-isolation";
import { createIntentError, readCreateIntent } from "./create-intent-contract";
import { readRetainedIsolationDemand } from "./operation-demand";
import {
  assertOfflineCreateOwner,
  buildOfflineSessionIntent,
} from "./session-isolation-intent";
import { readOperationalResume } from "./session-isolation-operational-resume";
import {
  isolationCreateUnavailable,
  readTaskSessionSuccessor,
} from "./session-isolation-predecessor";
import { asAssignmentId } from "./types";

import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { projectRunnerIsolation } from "@/lib/acp-runners/isolation-policy";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import { agentDefinitionSha256 } from "@/lib/agents/activity-snapshot";
import { companyExecutionSnapshotSchema } from "@/lib/agents/company-execution-types";
import { resolveInstalledAgentDefinition } from "@/lib/agents/effective";
import { isOperationalHostBaselineV3 } from "@/lib/agents/operational-baseline";
import { rereadOperationalIsolationAuthority } from "@/lib/agents/operational-isolation";
import {
  agents,
  companySpecialistBindingRevisions,
  companySpecialistBindings,
  executionAssignments,
  executionHosts,
  executionIsolationBindings,
  flowRevisions,
  operationalWorkspaceResources,
  platformAcpRunners,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  isOfflineCodexRunner,
  rereadTaskAgentIsolationAuthority,
} from "@/lib/execution-isolation/agent-authority";
import { supportsCompanyAgentIsolationCapture } from "@/lib/execution-isolation/company-agent-admission";
import { rereadTaskFlowIsolationAuthority } from "@/lib/execution-isolation/flow-authority";
import {
  approvedEgressFromSettings,
  requiresIsolation,
} from "@/lib/execution-isolation/policy-helpers";
import { requireProtectedRunnerReadiness } from "@/lib/execution-isolation/preflight";
import {
  ownsCompanyFacadeToken,
  ownsFlowNodeFacadeToken,
  ownsProjectFacadeToken,
  protectedFacadeOrigin,
  resolveProjectApprovedHttpMcps,
} from "@/lib/execution-isolation/project-facade";
import { publishRunIsolationChanged } from "@/lib/execution-isolation/run-projection-events";
import { classifyStoredFlowManifest } from "@/lib/flows/manifest-parser";

/** Read package bytes outside SQL transactions, both before preparation and at the send boundary. */
export async function readOfflineAdmission(
  db: Db,
  assignment: ExecutionAssignment,
  options?: Readonly<{
    currentCommandId?: string;
    mode?: "create" | "follow_up";
    owner?: SessionCreateOwner;
    recoverPredecessor?: (slotName: string) => Promise<void>;
  }>,
): Promise<OfflineAdmission | null> {
  const demand = await readRetainedIsolationDemand(db, assignment.runId);

  if (!requiresIsolation(demand.isolation)) {
    if (options?.owner?.variant === "project_agent_conversation")
      isolationCreateUnavailable();
    return null;
  }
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
      agentConversationId: runs.agentConversationId,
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
  if (run.agentConversationId != null) {
    if (
      run.kind !== "agent" ||
      run.agentKind !== "code_delivery" ||
      run.agentWorkspace !== "none" ||
      !run.projectId ||
      !run.agentId ||
      run.companyId !== null
    )
      isolationCreateUnavailable();
    return readConversationAdmission(
      db,
      assignment,
      run.agentConversationId,
      slot,
      options,
    );
  }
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

  if (options?.owner) assertOfflineCreateOwner(source, options.owner);
  // Both task and operational successors need the previous scope settled.
  // Read package, host and workspace evidence after any retirement I/O.
  await options?.recoverPredecessor?.(slot.slot);
  const owner = { kind: "run", id: assignment.runId } as const;
  let parsedFlowManifest:
    ReturnType<typeof classifyStoredFlowManifest> | undefined;

  if (source.kind === "flow" && run.flowRevisionId && run.projectId) {
    const [revision] = await db
      .select({ manifest: flowRevisions.manifest })
      .from(flowRevisions)
      .where(eq(flowRevisions.id, run.flowRevisionId));

    parsedFlowManifest = revision
      ? classifyStoredFlowManifest(revision.manifest)
      : undefined;
  }

  let authority:
    | Awaited<ReturnType<typeof rereadOperationalIsolationAuthority>>
    | Awaited<ReturnType<typeof rereadTaskAgentIsolationAuthority>>
    | Awaited<ReturnType<typeof rereadTaskFlowIsolationAuthority>>;
  let preloadedSettings:
    Awaited<ReturnType<typeof readRunnerIsolationSettings>> | undefined;

  if (isCompanyRun && run.companyId && run.agentId) {
    const parsedSnapshot = companyExecutionSnapshotSchema.safeParse(
      run.companyExecutionSnapshot,
    );

    if (
      !parsedSnapshot.success ||
      parsedSnapshot.data.owner.companyId !== run.companyId ||
      contentDigest(parsedSnapshot.data) !==
        slot.sourceRevisions.authorityDigest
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
      effective.parsed.platformMcp !== slot.policy.mcpIds.length > 0
    )
      isolationCreateUnavailable();

    const runner = snapshotRunner(runnerCatalogEntry(runnerRow));

    if (!isOfflineCodexRunner(runner)) isolationCreateUnavailable();

    preloadedSettings = await readRunnerIsolationSettings(
      { projectId: null, runnerIds: [runner.id] },
      db,
    );
    if (
      preloadedSettings.admissionState !== "active" &&
      preloadedSettings.admissionState !== "drain"
    )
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
            ...(egress ? {} : { network: "none" }),
            ...(useCompanyMcp && { requiredGrants: { mcpIds: ["maister"] } }),
          },
        },
      },
      "none",
      { allowDrain: true },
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
        : await rereadTaskFlowIsolationAuthority(db, owner);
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
      preparationAssignmentId: workspaces.preparationAssignmentId,
      rowId: workspaces.id,
      branch: workspaces.branch,
      baseCommit: workspaces.baseCommit,
    })
    .from(workspaces)
    .where(
      and(
        eq(workspaces.runId, assignment.runId),
        eq(workspaces.executionHostId, host.id),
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
  let taskResumeSessionId: string | undefined;

  if (workspace.preparationAssignmentId !== assignment.id) {
    if (assignment.placementReason !== "resume") isolationCreateUnavailable();
    const [prepAssignment] = workspace.preparationAssignmentId
      ? await db
          .select({
            runId: executionAssignments.runId,
            executionHostId: executionAssignments.executionHostId,
            executionWorkspaceId: executionAssignments.executionWorkspaceId,
            epoch: executionAssignments.epoch,
            state: executionAssignments.state,
            releasedReason: executionAssignments.releasedReason,
          })
          .from(executionAssignments)
          .where(eq(executionAssignments.id, workspace.preparationAssignmentId))
          .limit(1)
      : [];

    if (
      !prepAssignment ||
      prepAssignment.runId !== assignment.runId ||
      prepAssignment.executionHostId !== host.id ||
      prepAssignment.executionWorkspaceId !== workspace.id ||
      prepAssignment.epoch >= assignment.epoch ||
      prepAssignment.state !== "released" ||
      (prepAssignment.releasedReason !== "checkpointed" &&
        prepAssignment.releasedReason !== "parked")
    )
      isolationCreateUnavailable();
    if (!operational) {
      taskResumeSessionId = await readTaskSessionSuccessor(db, assignment, {
        sessionName: slot.slot,
        hostKey: host.hostKey,
        storeId: evidence.capability.storeId,
        workspaceGeneration: workspace.generation,
        policyDigest: slot.policyDigest,
        owner: options?.owner,
      });
    }
  } else if (assignment.placementReason === "resume") {
    isolationCreateUnavailable();
  }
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
      (assignment.placementReason !== "launch" &&
        assignment.placementReason !== "resume") ||
      slot.policy.workspace !== operational ||
      workspace.materializationGeneration !== workspace.generation ||
      !isOperationalHostBaselineV3(baseline) ||
      baseline.generation < 1 ||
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
          eq(operationalWorkspaceResources.ownerKind, expectedScopeKind),
          eq(
            isCompanyRun
              ? operationalWorkspaceResources.companyId
              : operationalWorkspaceResources.projectId,
            baseline.owner.scopeId,
          ),
          eq(operationalWorkspaceResources.role, "primary"),
          eq(operationalWorkspaceResources.workspaceId, workspace.rowId),
          eq(operationalWorkspaceResources.executionHostId, host.id),
          eq(
            operationalWorkspaceResources.hostStoreId,
            evidence.capability.storeId,
          ),
          eq(operationalWorkspaceResources.executionWorkspaceId, workspace.id),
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

    if (!resource) isolationCreateUnavailable();
    if (operational !== "none") {
      if (
        !resource.pinnedCommit ||
        workspace.baseCommit !== resource.pinnedCommit ||
        baseline.branch !== branch ||
        baseline.head !== resource.pinnedCommit ||
        (ownedBranchRef !== null &&
          (workspace.branch !== branch ||
            baseline.refs[ownedBranchRef] !== resource.pinnedCommit))
      )
        isolationCreateUnavailable();
    }
    if (options?.mode !== "follow_up") {
      operationalResume = await readOperationalResume(db, {
        runId: assignment.runId,
        assignment,
        baseline,
        host: { id: host.id, hostKey: host.hostKey },
        storeId: evidence.capability.storeId,
        workspace: {
          rowId: workspace.rowId,
          id: workspace.id,
          generation: workspace.generation,
        },
        currentCommandId: options?.currentCommandId,
        ownerTurnId:
          options?.owner?.variant === "agent"
            ? options.owner.turnId
            : undefined,
      });
      if (assignment.placementReason === "resume" && !operationalResume)
        isolationCreateUnavailable();
    }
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
    ...(taskResumeSessionId && { taskResumeSessionId }),
    ...(operational && assignment.placementReason === "resume"
      ? { requireResumeSessionId: true }
      : {}),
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

export async function assertCurrentSessionIsolation(
  db: Db,
  assignment: ExecutionAssignment,
  command: ExecutionCommand,
  request: CreateSessionPayload,
): Promise<void> {
  const admission = await readOfflineAdmission(db, assignment, {
    currentCommandId: command.id,
    owner: command.createIntent?.owner,
  });
  const protection = request.isolationIntent;

  if (!admission && !protection && request.purpose === undefined) return;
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
