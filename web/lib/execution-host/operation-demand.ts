import "server-only";

import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type { ExecutionHost } from "@/lib/db/schema";
import type { StoredIsolationCapture } from "@/lib/db/isolation-storage-types";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { declaredWorkloadArtifacts } from "@/lib/flows/addressed-workload-input";
import {
  EXECUTION_ISOLATION,
  WORKSPACE_ANSWER_FILES,
  WORKSPACE_INTEGRITY,
  WORKSPACE_PREPARE_BRANCH,
  workloadVariants,
} from "../../../runtime/execution-host-profile";
import { isProtectedAcpSlot } from "../../../runtime/execution-isolation";
import { isolationPolicyDigest } from "../../../runtime/isolation-access-policy";
import { PROTECTED_WORKSPACE_INPUTS } from "../../../runtime/execution-host-control";
import { OperationalWorkspaceCapabilitySchema } from "../../../runtime/operational-workspace";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  dependencySetupOperations,
  projectNeedsDependencySetup,
} from "./project-setup-demand";
import { evaluateHostCapability } from "./capability-decision";
import { readQualifiedIsolationCapability } from "./capability-evidence";
import { flowFormConsumerKinds } from "@/lib/flows/graph/form-consumers";
import { placementUploadCapabilityRefusal } from "./project-readiness-predicate";
import {
  isMaisterFacadePolicy,
  requiresIsolation,
} from "@/lib/execution-isolation/policy-helpers";

import { consensusAgentSlots } from "@/lib/flows/graph/consensus/agent-slots";
import { getAdapterSupportById } from "@/lib/acp-runners/adapter-support";
import { launchRequiresRepositorySource } from "@/lib/tasks/launch-source-authority";
import { compiledRunnerSlots } from "@/lib/acp-runners/runner-slots";
import { normalizeNodeMcps } from "@/lib/config.schema";
import {
  agentProjectLinks,
  agents,
  capabilityRecords,
  flowRevisions,
  platformAcpRunners,
  projectMcpBindings,
  projects,
  runs,
  runSessions,
  taskLaunchIntents,
} from "@/lib/db/schema";
import type { TaskLaunchSettingsSnapshot } from "@/lib/tasks/launch-types";
import { capabilityBearingSettings } from "@/lib/flows/enforcement";
import {
  compileManifest,
  isPlanReviewProducerNode,
  type CompiledNode,
  type FlowGraph,
} from "@/lib/flows/graph/compile";
import {
  isAiOutputNodeType,
  OUTPUT_REPAIR_HARD_MAX_TURNS,
  resolveEffectiveRepairPolicy,
  type OutputRepairPolicyLike,
} from "@/lib/flows/graph/output-repair";
import { flowTraversalRequirements, hasMutationGate, workspaceCheckpointTargets } from "@/lib/flows/graph/traversal-requirements";
import { parseExecutableStoredFlowManifest } from "@/lib/flows/manifest-parser";
import { contextMountEnabled } from "@/lib/instance-config";

const log = pino({ name: "execution-operation-demand" });
type Reader = Pick<Db, "select">;
export type PlacementDemand = Readonly<{
  projectId: string;
  runnerIds: readonly string[];
  intentId?: string;
  flowRevisionId?: string;
  agentId?: string;
  readOnlyCheckout?: boolean;
  requiresRepositorySource?: boolean;
  operationalIntegrity?: boolean;
  operationalWorktreeBranch?: boolean;
  requireSessionResume?: boolean;
  policyKind?: "anyEligible" | "pinned";
  maxUploadBytes?: number;
  requireWorkspaceFileRef?: boolean;
  runnerConfigs?: Readonly<Record<string, string>>;
  sessionRunners?: Readonly<Record<string, string>>;
  isolation?: StoredIsolationCapture | null;
}>;

const baseOwnerOperations = [
  "sendWorkspacePreparation", "sendWorkspaceMaterialization", "getWorkspaceCommandReceipt",
  "getCommandReceipt", "retireCommand", "streamRuntimeEvents", "acknowledgeRuntimeEvents",
  "reserveRuntimeObject", "uploadRuntimeObject", "deleteRuntimeObject", "openRuntimeObjectContent",
  "applyProjectBinding", "getWorkspaceStatus",
];
const sessionOperations = [
  "createSession", "startPrompt", "checkpointSession", "cancelPrompt", "deleteSession",
  "listSessionsForRun", "deliverInput", "probeProjectFacade",
];

export { requiresIsolation };

export function taskIsolationCapture(
  version: number | null | undefined,
  snapshot: TaskLaunchSettingsSnapshot,
): PlacementDemand["isolation"] {
  if (version == null) return undefined;
  if (version !== 1 || snapshot.version !== 2 || snapshot.isolationWorkspaceDecision === undefined)
    return null;
  const slots = snapshot.sessions.flatMap(({ sessionName, runnerId, isolationDecision }) =>
    isolationDecision?.slot === sessionName && isolationDecision.runnerId === runnerId ? [isolationDecision] : []);
  return slots.length === snapshot.sessions.length && slots.length > 0
    ? { slots, workspace: snapshot.isolationWorkspaceDecision }
    : null;
}

async function retainedIsolationCapture(
  db: Reader,
  run: Pick<typeof runs.$inferSelect, "taskLaunchIntentId" | "isolationCaptureVersion" | "isolationDecisions">,
): Promise<PlacementDemand["isolation"]> {
  if (run.isolationCaptureVersion === null) return undefined;
  if (!run.taskLaunchIntentId) return run.isolationDecisions;
  const [intent] = await db.select({
    version: taskLaunchIntents.isolationCaptureVersion,
    snapshot: taskLaunchIntents.settingsSnapshot,
  }).from(taskLaunchIntents).where(eq(taskLaunchIntents.id, run.taskLaunchIntentId));
  if (!intent || intent.version !== run.isolationCaptureVersion) return null;
  return taskIsolationCapture(intent.version, intent.snapshot);
}

export async function readRetainedIsolationDemand(
  db: Reader,
  runId: string,
): Promise<Pick<PlacementDemand, "isolation" | "runnerIds">> {
  const [run] = await db.select({
    taskLaunchIntentId: runs.taskLaunchIntentId,
    isolationCaptureVersion: runs.isolationCaptureVersion,
    isolationDecisions: runs.isolationDecisions,
  }).from(runs).where(eq(runs.id, runId));
  const isolation = run ? await retainedIsolationCapture(db, run) : undefined;
  return {
    isolation,
    runnerIds: isolation?.slots.flatMap(({ runnerId }) => runnerId ? [runnerId] : []) ?? [],
  };
}

export function evaluateIsolationDemand(
  host: ExecutionHost,
  lease: ActiveDeliveryLease | null,
  demand: Pick<PlacementDemand, "isolation" | "runnerIds" | "sessionRunners"> &
    Readonly<{ companyId?: string; projectId?: string }>,
  operations?: readonly string[],
): { reason: "isolation_unavailable" | null; digest?: string } {
  const { isolation } = demand;
  if (!requiresIsolation(isolation)) return { reason: null };
  const refuse = { reason: "isolation_unavailable" } as const;
  if (!isolation) return refuse;
  const evidence = readQualifiedIsolationCapability(host, lease);
  if (!evidence) return refuse;
  const protectedSlots = isolation.slots.filter(({ required }) => required);
  if (protectedSlots.some(({ runnerId, slot }) =>
    !runnerId || !demand.runnerIds.includes(runnerId) ||
    (demand.sessionRunners !== undefined && demand.sessionRunners[slot] !== runnerId)))
    return refuse;
  const protectedWorkspace = isolation.workspace?.required ? isolation.workspace : undefined;
  if (protectedWorkspace && lease && !["sendWorkspaceWorkload", "cancelWorkspaceWorkload", "getWorkspaceCommandReceipt"]
    .every((method) => lease.effectiveOperations.includes(method))) return refuse;
  if (operations?.includes("sendWorkspaceWorkload") && !protectedWorkspace) return refuse;
  const requirements = [
    ...protectedSlots.map((decision) => ({ decision, workloadClass: "acp_session" as const })),
    ...(protectedWorkspace ? [{ decision: protectedWorkspace, workloadClass: "workspace_command" as const }] : []),
  ];
  // Non-Run setup needs a separately admitted project operation and proof.
  if (operations?.includes("runProjectSetup")) return refuse;
  for (const { decision, workloadClass } of requirements) {
    const policy = decision.policy;
    const needsFacade = policy.mcpIds.length > 0;
    const hasProjectScope =
      Boolean(decision.sourceRevisions.project) && !demand.companyId;
    const hasCompanyScope =
      decision.sourceRevisions.project === null &&
      policy.workspace === "none" &&
      !demand.projectId;
    if (needsFacade && (host.kind !== "local_direct" || evidence.capability.driver !== "darwin_seatbelt" ||
        workloadClass !== "acp_session" || (!hasProjectScope && !hasCompanyScope) ||
        !isMaisterFacadePolicy(policy))) return refuse;
    if (policy.network === "allowlist" &&
        policy.serviceIds.length === 0 && policy.destinationIds.length === 0)
      return refuse;
    if (isolationPolicyDigest(policy) !== decision.policyDigest ||
      !evidence.capability.profiles.some((profile) =>
        profile.workloadClass === workloadClass &&
        (!needsFacade || profile.projectRunMcp === true) &&
        profile.workspace === policy.workspace &&
        profile.network === policy.network &&
        policy.hardLimits.every((limit) => profile.hardLimits.includes(limit))))
      return refuse;
  }
  return { reason: null, digest: evidence.digest };
}

async function needsDistribution(db: Reader, projectId: string, refs: readonly string[]): Promise<boolean> {
  if (!refs.length) return false;
  const bound = await db
    .select({
      refId: projectMcpBindings.refId,
      enabled: projectMcpBindings.enabled,
      targetKind: projectMcpBindings.targetKind,
      targetId: projectMcpBindings.targetId,
    })
    .from(projectMcpBindings)
    .where(
      and(
        eq(projectMcpBindings.projectId, projectId),
        inArray(projectMcpBindings.refId, [...refs]),
      ),
    );
  const boundByRef = new Map(bound.map((row) => [row.refId, row]));
  const boundTargetIds: string[] = [];
  const unboundRefs: string[] = [];
  for (const ref of refs) {
    const row = boundByRef.get(ref);
    if (!row) {
      unboundRefs.push(ref);
    } else if (row.enabled && row.targetKind === "package") {
      boundTargetIds.push(row.targetId);
    }
  }
  if (!boundTargetIds.length && !unboundRefs.length) return false;
  const targetMatch =
    boundTargetIds.length && unboundRefs.length
      ? sql`(${inArray(capabilityRecords.id, boundTargetIds)} OR ${inArray(capabilityRecords.capabilityRefId, unboundRefs)})`
      : boundTargetIds.length
        ? inArray(capabilityRecords.id, boundTargetIds)
        : inArray(capabilityRecords.capabilityRefId, unboundRefs);
  const [distribution] = await db
    .select({ id: capabilityRecords.id })
    .from(capabilityRecords)
    .where(
      and(
        eq(capabilityRecords.projectId, projectId),
        eq(capabilityRecords.kind, "mcp"),
        eq(capabilityRecords.source, "flow-package"),
        eq(capabilityRecords.selectable, true),
        isNull(capabilityRecords.disabledAt),
        sql`${capabilityRecords.material} ? 'distribution'`,
        targetMatch,
      ),
    )
    .limit(1);
  return Boolean(distribution);
}

/**
 * True when an AI node requires host-authoritative `verifyWorkspaceOutputs`
 * (either declaring a non-visual `output.produces[].path`, or feeding a
 * `plan_review` gate with output repair enabled).
 */
export function nodeNeedsOutputVerification(
  compiledNode: CompiledNode,
  graph: FlowGraph,
  defaultsOutputRepair: OutputRepairPolicyLike | undefined,
): boolean {
  const { node } = compiledNode.source;
  if (!isAiOutputNodeType(node.type)) return false;
  const hasDeclaredWorkspaceFile =
    node.output?.produces?.some(
      (item) =>
        item.visual_evidence === undefined &&
        typeof item.path === "string" &&
        item.path.trim().length > 0,
    ) ?? false;
  if (hasDeclaredWorkspaceFile) return true;

  const nodesById = new Map(
    [...graph.nodes.values()].map((entry) => [entry.id, entry.source.node]),
  );
  if (!isPlanReviewProducerNode(node, nodesById)) return false;
  return resolveEffectiveRepairPolicy({
    isAiNode: true,
    hasVerifiableOutput: true,
    nodePolicy: node.output?.repair,
    defaultsPolicy: defaultsOutputRepair,
    envCeiling: OUTPUT_REPAIR_HARD_MAX_TURNS,
  }).enabled;
}

export async function compileOperationDemand(db: Reader, input: PlacementDemand) {
  const [flow] = input.flowRevisionId ? await db.select({
    manifest: flowRevisions.manifest, digest: flowRevisions.manifestDigest,
  }).from(flowRevisions).where(eq(flowRevisions.id, input.flowRevisionId)) : [];
  if (input.flowRevisionId && !flow) return null;
  const manifest = flow && parseExecutableStoredFlowManifest(flow.manifest, {
    code: "CONFIG", surface: "project-host-placement", manifestLabel: "accepted Flow revision",
  });
  const graph = manifest && compileManifest(manifest);
  const nodes = graph ? [...graph.nodes.values()] : [];
  const consensus = nodes.some(({ nodeType }) => nodeType === "consensus");
  const setup = await projectNeedsDependencySetup(db, input.projectId);
  const traversal = graph && flowTraversalRequirements(graph);
  const forms = flowFormConsumerKinds(nodes);
  const operations = new Set(baseOwnerOperations);
  const requireAll = (names: readonly string[]) => {
    for (const name of names) operations.add(name);
  };
  if (input.requiresRepositorySource !== false) {
    operations.add("resolveWorkspaceRevision");
  }
  if (input.operationalIntegrity) {
    requireAll(["sendWorkspaceIntegrityCommand", WORKSPACE_INTEGRITY]);
  }
  if (input.operationalWorktreeBranch) {
    operations.add(WORKSPACE_PREPARE_BRANCH);
  }
  if (setup) requireAll(dependencySetupOperations);
  if (!graph || traversal?.ownedPrompts) requireAll(sessionOperations);
  if (traversal?.cliActions || manifest?.setup || manifest?.requirements?.length)
    requireAll(["sendWorkspaceWorkload", "cancelWorkspaceWorkload"]);
  if (nodes.some(({ source: { node } }) => (node.type === "cli" || node.type === "check") &&
      declaredWorkloadArtifacts(node.output?.produces).length))
    operations.add(workloadVariants.sendWorkspaceWorkload.token);
  if (graph && workspaceCheckpointTargets(graph).size)
    requireAll([
      "sendWorkspaceGitCommand",
      workloadVariants.sendWorkspaceGitCommand.token,
    ]);
  if (
    nodes.some(
      ({ source: { node } }) =>
        isAiOutputNodeType(node.type) && node.output?.produces?.length,
    )
  )
    requireAll([
      "getWorkspaceChangePreview",
      "getWorkspaceFileMedia",
      "getWorkspaceLog",
      "getWorkspaceDiff",
    ]);
  if (
    graph &&
    nodes.some((node) =>
      nodeNeedsOutputVerification(node, graph, manifest?.defaults?.output_repair),
    )
  )
    requireAll([
      "verifyWorkspaceOutputs",
      workloadVariants.verifyWorkspaceOutputs.token,
    ]);
  if (nodes.some(hasMutationGate)) operations.add("getWorkspaceDiff");
  if (nodes.some((node) => node.nodeType === "publish"))
    requireAll(["workspacePublication", "workspace.publication.v1"]);
  if (nodes.some((node) => node.nodeType === "wait"))
    requireAll([
      "sendWorkspaceWorkload",
      "cancelWorkspaceWorkload",
      "observeWaitWorkspaceHead",
      "workspace.wait-head.v1",
    ]);
  if (
    nodes.some(
      ({ source: { node } }) =>
        node.type === "wait" &&
        (node.on.kind === "ci" || node.on.kind === "pr"),
    )
  )
    operations.add("observeProjectChecks");
  const settings = nodes.map((node) => capabilityBearingSettings(node.nodeType, node.settings));
  const agentMcps: string[] = [];
  if (input.agentId) {
    const [agentRow] = await db
      .select({ capabilityProfile: agents.capabilityProfile })
      .from(agents)
      .where(eq(agents.id, input.agentId));
    const declared = agentRow?.capabilityProfile?.mcps;
    if (Array.isArray(declared)) {
      for (const ref of declared) {
        if (typeof ref === "string" && ref.length > 0) agentMcps.push(ref);
      }
    }
  }
  const requiredMcps = [
    ...new Set([
      ...(manifest?.mcps ?? []),
      ...settings.flatMap((entry) => {
        const normalized = normalizeNodeMcps(entry?.mcps);
        return [...normalized.required, ...normalized.additional];
      }),
      ...agentMcps,
    ]),
  ].sort();
  if (await needsDistribution(db, input.projectId, requiredMcps))
    requireAll(["prepareMcp", "mcp.prepare.v1"]);
  if (forms.hasCliCheckFormAnswers) operations.add(WORKSPACE_ANSWER_FILES);
  let protectedInputs = Boolean(
    consensus || input.readOnlyCheckout || forms.hasCliCheckFormAnswers,
  );
  let contextRepositoryIds: string[] = [];
  let contextRefusal: string | null = null;
  if (contextMountEnabled()) {
    protectedInputs ||= settings.some((entry) => entry?.context_repos?.length);
    if (input.agentId) {
      const [link] = await db
        .select({ contexts: agentProjectLinks.contextRepos })
        .from(agentProjectLinks)
        .where(
          and(
            eq(agentProjectLinks.projectId, input.projectId),
            eq(agentProjectLinks.agentId, input.agentId),
            eq(agentProjectLinks.enabled, true),
          ),
        );
      if (link?.contexts?.length) {
        protectedInputs = true;
        operations.add("resolveWorkspaceRevision");
        const seenSlugs = new Set<string>();
        const uniqueSlugs: string[] = [];
        for (const entry of link.contexts) {
          if (seenSlugs.has(entry.project)) {
            contextRefusal = "workspace_context_duplicate_alias";
            break;
          }
          seenSlugs.add(entry.project);
          uniqueSlugs.push(entry.project);
        }
        if (!contextRefusal) {
          const siblingRows = await db
            .select({ id: projects.id, slug: projects.slug })
            .from(projects)
            .where(
              and(
                inArray(projects.slug, uniqueSlugs),
                isNull(projects.archivedAt),
              ),
            );
          if (siblingRows.length !== uniqueSlugs.length) {
            contextRefusal = "workspace_context_unavailable";
          } else {
            contextRepositoryIds = [...new Set(siblingRows.map((row) => row.id))].sort();
          }
        }
      }
    }
  }
  if (protectedInputs) operations.add(PROTECTED_WORKSPACE_INPUTS);
  if (requiresIsolation(input.isolation)) operations.add(EXECUTION_ISOLATION);
  const runnerIds = [...new Set(input.runnerIds)];
  // Only the implicit default of a single-runner graph has an unambiguous unnamed binding.
  const roles =
    input.sessionRunners ??
    (runnerIds.length === 1 ? { default: runnerIds[0] } : {});
  const roleNames =
    graph && manifest
      ? [
          ...compiledRunnerSlots(graph).map((slot) =>
            slot.kind === "session" ? slot.label : slot.slotKey,
          ),
          ...consensusAgentSlots(manifest).map(({ slotKey }) => slotKey),
        ]
      : [];
  const boundDefaultSlot =
    roleNames.length === 1 &&
    roleNames[0] === "default" &&
    !Object.hasOwn(roles, "default") &&
    input.isolation?.slots.length === 1 &&
    isProtectedAcpSlot(input.isolation.slots[0].slot) &&
    input.isolation.slots[0].slot !== "default" &&
    Object.hasOwn(roles, input.isolation.slots[0].slot)
      ? input.isolation.slots[0].slot
      : null;
  const effectiveRoles = boundDefaultSlot
    ? { ...roles, default: roles[boundDefaultSlot] }
    : roles;
  const missingRole = roleNames.find(
    (name) =>
      !Object.hasOwn(effectiveRoles, name) ||
      !runnerIds.includes(effectiveRoles[name]),
  );
  const digest = workspaceEvidenceDigest({
    projectId: input.projectId, revision: input.flowRevisionId ?? null,
    manifest: flow?.digest ?? null, agent: input.agentId ?? null, policy: input.policyKind ?? null,
    operations: [...operations].sort(), roles, runnerIds, requiredMcps, runnerConfigs: input.runnerConfigs ?? {},
    maxUploadBytes: input.maxUploadBytes ?? 0, workspaceFileRef: input.requireWorkspaceFileRef ?? false,
    ...(input.requiresRepositorySource === false
      ? { requiresRepositorySource: false }
      : {}),
    ...(input.operationalIntegrity ? { operationalIntegrity: true } : {}),
    ...(input.operationalWorktreeBranch
      ? { operationalWorktreeBranch: true }
      : {}),
    ...(contextRepositoryIds.length > 0 ? { contextRepositoryIds } : {}),
    ...(input.requireSessionResume ? { requireSessionResume: true } : {}),
    ...(input.isolation === undefined ? {} : { isolation: input.isolation }),
  });
  return {
    operations: [...operations],
    digest,
    roles: effectiveRoles,
    missingRole,
    forms,
    contextRepositoryIds,
    contextRefusal,
  };
}

type CompiledDemand = NonNullable<Awaited<ReturnType<typeof compileOperationDemand>>>;

async function formRefusal(
  db: Reader, host: ExecutionHost, lease: ActiveDeliveryLease | null, compiled: CompiledDemand,
): Promise<string | null> {
  const { hasCliCheckFormAnswers, aiFormConsumerSessions } = compiled.forms;
  if (hasCliCheckFormAnswers && !evaluateHostCapability(host, lease, { kind: "data_plane_media" }).allowed)
    return "host_transport_operations_unavailable";
  if (!aiFormConsumerSessions.length) return null;
  if (compiled.missingRole) return "structured_ask_version_unavailable";
  const ids = [...new Set(aiFormConsumerSessions.map((name) => compiled.roles[name]))];
  if (ids.some((id) => !id)) return "structured_ask_version_unavailable";
  const runners = await db.select({
    id: platformAcpRunners.id, adapter: platformAcpRunners.adapter, model: platformAcpRunners.model,
  }).from(platformAcpRunners).where(and(
    inArray(platformAcpRunners.id, ids), eq(platformAcpRunners.enabled, true),
  ));
  if (runners.length !== ids.length || runners.some((runner) => !evaluateHostCapability(host, lease, {
    kind: "ai_file_question", runner, domain: "flow",
  }).allowed)) return "structured_ask_version_unavailable";
  return null;
}

export async function evaluateOperationDemand(
  db: Reader, host: ExecutionHost, lease: ActiveDeliveryLease | null, demand: PlacementDemand,
) {
  const compiled = await compileOperationDemand(db, demand);
  const contextRepositoryIds = compiled?.contextRepositoryIds ?? [];
  if (compiled?.contextRefusal) {
    log.warn(
      {
        hostId: host.id,
        digest: compiled.digest,
        reason: compiled.contextRefusal,
      },
      "operational context repository declaration refused during placement",
    );
    return {
      reason: compiled.contextRefusal,
      digest: compiled.digest,
      missing: undefined,
      contextRepositoryIds,
    };
  }
  const isolation = evaluateIsolationDemand(host, lease, demand, compiled?.operations);
  if (isolation.reason) {
    return { reason: isolation.reason, digest: compiled?.digest, missing: EXECUTION_ISOLATION, contextRepositoryIds };
  }
  const parsedOpCap = OperationalWorkspaceCapabilitySchema.safeParse(
    host.capabilities.operationalWorkspace,
  );
  const operationalIntegrityUnsupported =
    demand.operationalIntegrity === true &&
    (!parsedOpCap.success ||
      parsedOpCap.data.version !== 1 ||
      (lease !== null &&
        (!lease.effectiveOperations.includes("sendWorkspaceIntegrityCommand") ||
          !lease.effectiveOperations.includes(WORKSPACE_INTEGRITY))));
  if (operationalIntegrityUnsupported) {
    const digest = compiled?.digest;
    log.debug(
      {
        hostId: host.id,
        digest,
        missing: WORKSPACE_INTEGRITY,
        reason: "operational_integrity_unsupported",
      },
      "project operation demand evaluated",
    );
    return {
      reason: "operational_integrity_unsupported",
      digest,
      missing: WORKSPACE_INTEGRITY,
      contextRepositoryIds,
    };
  }
  const operationalWorktreeBranchUnsupported =
    demand.operationalWorktreeBranch === true &&
    (!parsedOpCap.success ||
      parsedOpCap.data.version !== 1 ||
      !parsedOpCap.data.worktreeBranch ||
      (lease !== null &&
        !lease.effectiveOperations.includes(WORKSPACE_PREPARE_BRANCH)));
  if (operationalWorktreeBranchUnsupported) {
    const digest = compiled?.digest;
    log.warn(
      {
        hostId: host.id,
        digest,
        missing: WORKSPACE_PREPARE_BRANCH,
        reason: "workspace_protocol_unsupported",
      },
      "operational worktree placement refused: supervisor lacks workspace.prepare.branch.v1",
    );
    return {
      reason: "workspace_protocol_unsupported",
      digest,
      missing: WORKSPACE_PREPARE_BRANCH,
      contextRepositoryIds,
    };
  }
  if (demand.requireSessionResume === true && demand.runnerIds.length > 0) {
    const runners = await db
      .select({
        id: platformAcpRunners.id,
        adapter: platformAcpRunners.adapter,
      })
      .from(platformAcpRunners)
      .where(inArray(platformAcpRunners.id, [...new Set(demand.runnerIds)]));
    const unsupported = runners.find(
      (runner) =>
        getAdapterSupportById(runner.adapter)?.resumeStrategy !==
        "session_resume",
    );
    if (unsupported) {
      const digest = compiled?.digest;
      log.warn(
        {
          hostId: host.id,
          runnerId: unsupported.id,
          adapter: unsupported.adapter,
          digest,
          reason: "adapter_resume_unsupported",
        },
        "interactive operational placement refused: adapter lacks verified session_resume support",
      );
      return {
        reason: "adapter_resume_unsupported",
        digest,
        missing: undefined,
        contextRepositoryIds,
      };
    }
  }
  const missing = lease
    ? compiled?.operations.find(
        (method) => !lease.effectiveOperations.includes(method),
      )
    : undefined;
  if (
    missing === PROTECTED_WORKSPACE_INPUTS &&
    demand.readOnlyCheckout === true &&
    demand.operationalIntegrity === true
  ) {
    const digest = compiled?.digest;
    log.warn(
      {
        hostId: host.id,
        digest,
        missing,
        reason: "read_only_process_unavailable",
      },
      "read-only operational placement refused: supervisor lacks protected workspace inputs driver",
    );
    return {
      reason: "read_only_process_unavailable",
      digest,
      missing,
      contextRepositoryIds,
    };
  }
  const unsupportedDirectSetup =
    host.kind === "local_direct" &&
    compiled?.operations.includes("runProjectSetup");
  const needsOutputVerification =
    compiled?.operations.includes("verifyWorkspaceOutputs") ?? false;
  const directOutputVerificationDecision =
    !lease && needsOutputVerification
      ? evaluateHostCapability(host, null, { kind: "output_verification" })
      : null;
  const missingDirectCapability =
    directOutputVerificationDecision && !directOutputVerificationDecision.allowed
      ? workloadVariants.verifyWorkspaceOutputs.token
      : undefined;
  const effectiveMissing = missing ?? missingDirectCapability;
  const reason =
    !compiled || effectiveMissing || unsupportedDirectSetup
      ? "host_transport_operations_unavailable"
      : (placementUploadCapabilityRefusal(host, lease, demand) ??
        (await formRefusal(db, host, lease, compiled)) ??
        (compiled.missingRole ? "host_transport_operations_unavailable" : null));
  const digest = compiled?.digest;
  if (effectiveMissing === workloadVariants.verifyWorkspaceOutputs.token || effectiveMissing === "verifyWorkspaceOutputs") {
    log.warn(
      {
        flowRefId: demand.flowRevisionId,
        executionHostId: host.id,
        hostKind: host.kind,
        missingCapability: effectiveMissing,
        directReason: directOutputVerificationDecision?.reason,
      },
      "project operation demand refused — output verification unsupported",
    );
  } else {
    log.debug(
      {
        flowRefId: demand.flowRevisionId,
        hostId: host.id,
        hostKind: host.kind,
        digest,
        missing: effectiveMissing,
        reason,
      },
      "project operation demand evaluated",
    );
  }
  return {
    reason, digest, missing: effectiveMissing, contextRepositoryIds,
    ...(isolation.digest ? { isolationCapabilityDigest: isolation.digest } : {}),
  };
}

/** Retained work uses the immutable Run sessions, independent of the current project defaults. */
export async function retainedOperationDemand(
  db: Reader,
  runId: string,
): Promise<PlacementDemand | null> {
  const [run] = await db
    .select({
      agentConversationId: runs.agentConversationId,
      projectId: runs.projectId,
      flowRevisionId: runs.flowRevisionId,
      agentId: runs.agentId,
      agentKind: runs.agentKind,
      workspace: runs.agentWorkspace,
      taskLaunchIntentId: runs.taskLaunchIntentId,
      admission: runs.taskAdmissionSnapshot,
      isolationCaptureVersion: runs.isolationCaptureVersion,
      isolationDecisions: runs.isolationDecisions,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!run?.projectId) return null;
  const isolation = await retainedIsolationCapture(db, run);
  const sessions = await db.select({ name: runSessions.sessionName, runner: runSessions.runnerId, snapshot: runSessions.runnerSnapshot })
    .from(runSessions).where(eq(runSessions.runId, runId)).orderBy(runSessions.sessionName);
  const entries = isolation
    ? isolation.slots.flatMap(({ slot, runnerId }) => runnerId ? [[slot, runnerId] as const] : [])
    : sessions.flatMap(({ name, runner }) => runner ? [[name, runner] as const] : []);
  const isOperational = run.agentKind === "operational";
  const taskNeedsSource = run.admission?.version === 2 && run.workspace
    ? launchRequiresRepositorySource(run.workspace, run.admission.basis)
    : true;
  return {
    projectId: run.projectId, flowRevisionId: run.flowRevisionId ?? undefined,
    agentId: run.agentId ?? undefined, readOnlyCheckout: run.workspace === "repo_read",
    ...(isOperational ? { operationalIntegrity: true } : {}),
    ...(isOperational && run.workspace === "worktree"
      ? { operationalWorktreeBranch: true }
      : {}),
    ...(((isOperational || run.agentConversationId != null) && run.workspace === "none") || !taskNeedsSource
      ? { requiresRepositorySource: false }
      : {}),
    runnerConfigs: Object.fromEntries(sessions.flatMap(({ runner, snapshot }) =>
      runner && snapshot ? [[runner, workspaceEvidenceDigest(snapshot)]] : [])),
    runnerIds: entries.map(([, id]) => id), sessionRunners: Object.fromEntries(entries),
    ...(isolation === undefined ? {} : { isolation }),
  };
}

export type RetainedCompanyDemand = Readonly<{
  companyId: string;
  runKind: "flow" | "agent";
  flowRevisionId?: string;
  agentId?: string;
  runnerIds: readonly string[];
  operationalIntegrity: true;
  isolation?: StoredIsolationCapture | null;
}>;

export async function retainedCompanyOperationDemand(
  db: Reader,
  runId: string,
): Promise<RetainedCompanyDemand | null> {
  const [run] = await db
    .select({
      projectId: runs.projectId,
      companyId: runs.companyId,
      runKind: runs.runKind,
      flowRevisionId: runs.flowRevisionId,
      agentId: runs.agentId,
      taskLaunchIntentId: runs.taskLaunchIntentId,
      isolationCaptureVersion: runs.isolationCaptureVersion,
      isolationDecisions: runs.isolationDecisions,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!run || run.projectId !== null || !run.companyId) return null;
  if (run.runKind !== "flow" && run.runKind !== "agent") return null;
  const isolation = await retainedIsolationCapture(db, run);
  const sessions = await db
    .select({ runner: runSessions.runnerId })
    .from(runSessions)
    .where(eq(runSessions.runId, runId))
    .orderBy(runSessions.sessionName);
  const runnerIds = [
    ...new Set((isolation ? isolation.slots.map(({ runnerId }) => runnerId) : sessions.map(({ runner }) => runner))
      .filter((runner): runner is string => runner !== null)),
  ];
  return {
    companyId: run.companyId,
    runKind: run.runKind,
    flowRevisionId: run.flowRevisionId ?? undefined,
    agentId: run.agentId ?? undefined,
    runnerIds,
    operationalIntegrity: true,
    ...(isolation === undefined ? {} : { isolation }),
  };
}
