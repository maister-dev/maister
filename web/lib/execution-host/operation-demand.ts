import "server-only";

import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type { ExecutionHost } from "@/lib/db/schema";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { declaredWorkloadArtifacts } from "@/lib/flows/addressed-workload-input";
import { WORKSPACE_ANSWER_FILES, workloadVariants } from "../../../runtime/execution-host-profile";
import { PROTECTED_WORKSPACE_INPUTS } from "../../../runtime/execution-host-control";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  dependencySetupOperations,
  projectNeedsDependencySetup,
} from "./project-setup-demand";
import { evaluateHostCapability } from "./capability-decision";
import { flowFormConsumerKinds } from "@/lib/flows/graph/form-consumers";
import { placementUploadCapabilityRefusal } from "./project-readiness-predicate";

import { consensusAgentSlots } from "@/lib/flows/graph/consensus/agent-slots";
import { compiledRunnerSlots } from "@/lib/acp-runners/runner-slots";
import { normalizeNodeMcps } from "@/lib/config.schema";
import {
  agentProjectLinks,
  agents,
  capabilityRecords,
  flowRevisions,
  platformAcpRunners,
  projectMcpBindings,
  runs,
  runSessions,
} from "@/lib/db/schema";
import { capabilityBearingSettings } from "@/lib/flows/enforcement";
import { compileManifest } from "@/lib/flows/graph/compile";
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
  policyKind?: "anyEligible" | "pinned";
  maxUploadBytes?: number;
  requireWorkspaceFileRef?: boolean;
  runnerConfigs?: Readonly<Record<string, string>>;
  sessionRunners?: Readonly<Record<string, string>>;
}>;

const ownerOperations = [
  "sendWorkspacePreparation", "sendWorkspaceMaterialization", "getWorkspaceCommandReceipt",
  "getCommandReceipt", "retireCommand", "streamRuntimeEvents", "acknowledgeRuntimeEvents",
  "reserveRuntimeObject", "uploadRuntimeObject", "deleteRuntimeObject", "openRuntimeObjectContent",
  "applyProjectBinding", "resolveWorkspaceRevision", "getWorkspaceStatus",
];
const sessionOperations = [
  "createSession", "startPrompt", "checkpointSession", "cancelPrompt", "deleteSession",
  "listSessionsForRun", "deliverInput", "probeProjectFacade",
];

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
  const operations = new Set(ownerOperations);
  const requireAll = (names: readonly string[]) => {
    for (const name of names) operations.add(name);
  };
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
        node.type === "ai_coding" && node.output?.produces?.length,
    )
  )
    requireAll([
      "getWorkspaceChangePreview",
      "getWorkspaceFileMedia",
      "getWorkspaceLog",
      "getWorkspaceDiff",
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
  if (contextMountEnabled()) {
    protectedInputs ||= settings.some((entry) => entry?.context_repos?.length);
    if (input.agentId) {
      const [link] = await db.select({ contexts: agentProjectLinks.contextRepos }).from(agentProjectLinks)
        .where(and(eq(agentProjectLinks.projectId, input.projectId), eq(agentProjectLinks.agentId, input.agentId)));
      protectedInputs ||= Boolean(link?.contexts?.length);
    }
  }
  if (protectedInputs) operations.add(PROTECTED_WORKSPACE_INPUTS);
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
  const missingRole = roleNames.find(
    (name) => !Object.hasOwn(roles, name) || !runnerIds.includes(roles[name]),
  );
  const digest = workspaceEvidenceDigest({
    projectId: input.projectId, revision: input.flowRevisionId ?? null,
    manifest: flow?.digest ?? null, agent: input.agentId ?? null, policy: input.policyKind ?? null,
    operations: [...operations].sort(), roles, runnerIds, requiredMcps, runnerConfigs: input.runnerConfigs ?? {},
    maxUploadBytes: input.maxUploadBytes ?? 0, workspaceFileRef: input.requireWorkspaceFileRef ?? false,
  });
  return { operations: [...operations], digest, roles, missingRole, forms };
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
  const missing = lease
    ? compiled?.operations.find(
        (method) => !lease.effectiveOperations.includes(method),
      )
    : undefined;
  const unsupportedDirectSetup =
    host.kind === "local_direct" &&
    compiled?.operations.includes("runProjectSetup");
  const reason =
    !compiled || missing || unsupportedDirectSetup
      ? "host_transport_operations_unavailable"
      : (placementUploadCapabilityRefusal(host, lease, demand) ??
        (await formRefusal(db, host, lease, compiled)) ??
        (compiled.missingRole ? "host_transport_operations_unavailable" : null));
  const digest = compiled?.digest;
  log.debug({ hostId: host.id, digest, missing, reason }, "project operation demand evaluated");
  return { reason, digest, missing };
}

/** Retained work uses the immutable Run sessions, independent of the current project defaults. */
export async function retainedOperationDemand(
  db: Reader,
  runId: string,
): Promise<PlacementDemand | null> {
  const [run] = await db
    .select({
      projectId: runs.projectId,
      flowRevisionId: runs.flowRevisionId,
      agentId: runs.agentId,
      workspace: runs.agentWorkspace,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!run?.projectId) return null;
  const sessions = await db.select({ name: runSessions.sessionName, runner: runSessions.runnerId, snapshot: runSessions.runnerSnapshot })
    .from(runSessions).where(eq(runSessions.runId, runId)).orderBy(runSessions.sessionName);
  const entries = sessions.flatMap(({ name, runner }) => runner ? [[name, runner] as const] : []);
  return {
    projectId: run.projectId, flowRevisionId: run.flowRevisionId ?? undefined,
    agentId: run.agentId ?? undefined, readOnlyCheckout: run.workspace === "repo_read",
    runnerConfigs: Object.fromEntries(sessions.flatMap(({ runner, snapshot }) =>
      runner && snapshot ? [[runner, workspaceEvidenceDigest(snapshot)]] : [])),
    runnerIds: entries.map(([, id]) => id), sessionRunners: Object.fromEntries(entries),
  };
}
