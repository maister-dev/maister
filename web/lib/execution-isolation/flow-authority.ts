import "server-only";

import type { LoadedRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import type { StoredIsolationDecision } from "@/lib/db/isolation-storage-types";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { FlowYamlV1 } from "@/lib/config.schema";
import type { FlowRevision, ResolvedCapabilitySet } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { TaskLaunchFlowAssetsSnapshot } from "@/lib/tasks/launch-flow-assets";
import type { OfflineCommand } from "./offline-commands";
import type { OfflineAgentAuthority } from "./agent-authority";

import { and, eq, isNull } from "drizzle-orm";

import { isOfflineWorktreeCommandPolicy } from "../../../runtime/execution-isolation";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  resolveIsolationPolicy,
  type IsolationPolicyRestriction,
} from "../../../runtime/isolation-access-policy";

import { hasWorkspaceCommands, offlineCommandPrefix } from "./offline-commands";
import {
  isOfflineCodexRunner,
  offlineAgentIsolationDecision,
} from "./agent-authority";
import {
  approvedEgressFromSettings,
  isApprovedOfflineNetworkPolicy,
} from "./policy-helpers";
import {
  approvedHttpMcpOrigin,
  resolveProjectApprovedHttpMcps,
  type OfflineFlowHttpMcp,
} from "./project-facade";

import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import { agentDefinitionSha256 } from "@/lib/agents/activity-snapshot";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { retryDigest } from "@/lib/agents/retry-guards";
import { sessionNameForPackageNode } from "@/lib/capabilities/package-delivery";
import { normalizeNodeMcps } from "@/lib/config.schema";
import {
  agentProjectLinks,
  agents,
  executionHosts,
  flows,
  flowRevisions,
  platformAcpRunners,
  projects,
  runs,
  taskLaunchIntents,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { effectiveTaskLaunchHostId } from "@/lib/execution-host/project-placement";
import { projectNeedsDependencySetup } from "@/lib/execution-host/project-setup-demand";
import { manifestDigest } from "@/lib/flows/digest";
import { evaluateFlowLaunchability } from "@/lib/flows/launchability-gate";
import { classifyStoredFlowManifest } from "@/lib/flows/manifest-parser";
import { usesStructuredKnowledgeContext } from "@/lib/run-results/contract";
import {
  executionPolicySchema,
  permissionsFromSnapshot,
} from "@/lib/runs/execution-policy";
import {
  captureTaskLaunchFlowAssetsFromRevision,
  taskLaunchFlowAssetsPathForRun,
} from "@/lib/tasks/launch-flow-assets";

import {
  BOUND_PACKAGE_SLOT_PATTERN,
  isProtectedAcpSlot,
} from "../../../runtime/execution-isolation";

export type OfflineFlowAuthority = OfflineAgentAuthority;

export { BOUND_PACKAGE_SLOT_PATTERN };

export function isOfflineFlowSlotName(slot: string): boolean {
  return isProtectedAcpSlot(slot);
}

/**
 * Derive the effective ACP session slot for an offline/protected single-author Flow.
 * When the sole `ai_coding` author node is bound to a session-mode package agent,
 * runtime execution uses `bound-<sha256([nodeId, agentId]).slice(0, 32)>`.
 */
export function effectiveOfflineFlowSessionName(
  manifest: FlowYamlV1,
  resolvedCapabilitySet: ResolvedCapabilitySet | null | undefined,
): string {
  const commands = offlineCommandPrefix(manifest);
  const authorNode = commands ? manifest.nodes[commands.length] : undefined;

  if (!authorNode) return "default";

  return sessionNameForPackageNode(
    resolvedCapabilitySet?.delivery,
    authorNode.id,
    authorNode.session ?? "default",
  );
}

export type OfflineFlowPlatformMcp = Readonly<{
  enabled: boolean;
  askVersion: "2";
  agentId?: string;
  packageInstallId?: string | null;
  definitionDigest?: string;
  linkDigest?: string;
}>;

/**
 * Resolve project-pinned author-agent `platform_mcp` authority using a single
 * canonical owner (`resolveEffectiveAgentDefinition`) shared by preview,
 * capture, session dispatch, and workspace command revalidation.
 */
export async function resolveFlowNodePlatformMcp(
  db: Db,
  input: Readonly<{
    projectId: string;
    manifest: FlowYamlV1;
    platformPolicy: IsolationPolicyRestriction | null | undefined;
    expectedStepId?: string;
  }>,
): Promise<OfflineFlowPlatformMcp | undefined> {
  if (!input.platformPolicy?.mcpIds?.includes("maister")) return undefined;
  const commands = offlineCommandPrefix(input.manifest);
  const authorNode = commands ? input.manifest.nodes[commands.length] : undefined;

  if (!authorNode) return undefined;
  if (
    input.expectedStepId !== undefined &&
    authorNode.id !== input.expectedStepId
  )
    return undefined;
  const nodeAgentId =
    authorNode.type === "ai_coding" &&
    typeof authorNode.settings?.agent === "string"
      ? authorNode.settings.agent
      : undefined;

  if (!nodeAgentId) return undefined;

  const [agentLink] = await db
    .select({
      id: agents.id,
      linkRevision: agentProjectLinks.linkRevision,
      runnerOverrideId: agentProjectLinks.runnerOverrideId,
      promptOverride: agentProjectLinks.promptOverride,
      config: agentProjectLinks.config,
      executionPolicyOverride: agentProjectLinks.executionPolicyOverride,
      canReadBrain: agentProjectLinks.canReadBrain,
      canWriteBrain: agentProjectLinks.canWriteBrain,
      memoryEnabled: agentProjectLinks.memoryEnabled,
      crossProjectReach: agentProjectLinks.crossProjectReach,
      contextRepos: agentProjectLinks.contextRepos,
      updatedAt: agentProjectLinks.updatedAt,
    })
    .from(agents)
    .innerJoin(agentProjectLinks, eq(agentProjectLinks.agentId, agents.id))
    .where(
      and(
        eq(agents.id, nodeAgentId),
        eq(agents.enabled, true),
        isNull(agents.quarantinedAt),
        eq(agentProjectLinks.projectId, input.projectId),
        eq(agentProjectLinks.enabled, true),
      ),
    )
    .limit(1);

  if (!agentLink) return undefined;

  try {
    const effective = await resolveEffectiveAgentDefinition(
      { agentId: nodeAgentId, projectId: input.projectId },
      db,
    );

    if (
      effective.parsed.platformMcp &&
      effective.requestedPlatformMcp === true
    ) {
      return {
        enabled: true,
        askVersion: "2",
        agentId: nodeAgentId,
        packageInstallId: effective.packageInstallId ?? null,
        definitionDigest: agentDefinitionSha256(effective.parsed),
        linkDigest: workspaceEvidenceDigest([
          "flow-agent-link.v1",
          agentLink.linkRevision ?? null,
          agentLink.runnerOverrideId ?? null,
          agentLink.promptOverride ?? null,
          agentLink.config ?? null,
          agentLink.executionPolicyOverride ?? null,
          agentLink.canReadBrain ?? null,
          agentLink.canWriteBrain ?? null,
          agentLink.memoryEnabled ?? null,
          agentLink.crossProjectReach ?? null,
          agentLink.contextRepos ?? null,
          agentLink.updatedAt?.toISOString() ?? null,
        ]),
      };
    }
  } catch (error) {
    if (!isMaisterError(error)) throw error;
  }

  return undefined;
}

export { resolveProjectApprovedHttpMcps, type OfflineFlowHttpMcp };

export type OfflineFlowEgress = Readonly<{
  serviceIds?: readonly string[];
  destinationIds?: readonly string[];
}>;

type OfflineFlowInputs = Readonly<{
  projectId: string;
  flowId: string;
  revision: Pick<
    FlowRevision,
    | "id"
    | "flowRefId"
    | "resolvedRevision"
    | "manifestDigest"
    | "setupStatus"
    | "packageStatus"
    | "execTrust"
  >;
  manifest: FlowYamlV1;
  flowAssets: TaskLaunchFlowAssetsSnapshot;
  runner: RunnerSnapshot;
  sessionName: string;
  resolvedCapabilitySet: ResolvedCapabilitySet | null;
  executionPolicy: ExecutionPolicy;
  platformMcp?: OfflineFlowPlatformMcp;
  httpMcps?: readonly OfflineFlowHttpMcp[];
  egress?: OfflineFlowEgress;
}>;

const manifestKeys = [
  "schemaVersion",
  "name",
  "metadata",
  "presentation",
  "ambient_memory_enabled",
  "compat",
  "sessions",
  "runner_profiles",
  "nodes",
  "defaults",
  "capabilities",
  "gates",
  "artifacts",
  "external_ops",
  "mcps",
  "requirements",
  "setup",
] as const;
const nodeKeys = [
  "id",
  "type",
  "session",
  "action",
  "settings",
  "output",
  "transitions",
  "session_policy",
] as const;
const humanNodeKeys = [
  "id",
  "type",
  "action",
  "finish",
  "rework",
  "transitions",
  "settings",
] as const;
const humanSettingsKeys = [
  "roles",
  "assignees",
  "decisions",
  "allowFurtherTracks",
  "allowTakeover",
  "slaHours",
  "stalenessHint",
  "returnRequires",
  "criticality",
] as const;
const humanReworkKeys = [
  "allowedTargets",
  "workspacePolicies",
  "maxLoops",
  "commentsVar",
  "session_policy",
  "allow_session_override",
  "onExhaustion",
  "resetTargets",
] as const;
const artifactKeys = [
  "id",
  "kind",
  "path",
  "visibility",
  "retention",
  "requiredFor",
  "current",
  "allow_empty",
  "required_sections",
  "root",
] as const;
const digest = /^[a-f0-9]{64}$/u;

function onlyKeys(value: object, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function relativeAssetPath(value: string): boolean {
  return value
    .replace(/^\.\//u, "")
    .split("/")
    .every((segment) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/u.test(segment));
}

function hasOfflineHumanReviewNode(
  node: FlowYamlV1["nodes"][number],
  authorId: string,
): boolean {
  if (
    node.type !== "human" ||
    !onlyKeys(node, humanNodeKeys) ||
    (node.action && !onlyKeys(node.action, []))
  )
    return false;
  if (
    node.settings &&
    (!onlyKeys(node.settings, humanSettingsKeys) ||
      node.settings.plan_review !== undefined)
  )
    return false;
  if (
    node.finish &&
    (!onlyKeys(node.finish, ["human"]) ||
      (node.finish.human &&
        !onlyKeys(node.finish.human, ["role", "decisions", "commentsVar"])))
  )
    return false;
  if (
    node.rework &&
    (!onlyKeys(node.rework, humanReworkKeys) ||
      node.rework.allowedTargets.some((target) => target !== authorId) ||
      node.rework.resetTargets?.some((target) => target !== authorId))
  )
    return false;

  const targets = Object.values(node.transitions ?? {});

  return (
    targets.length > 0 &&
    targets.every((target) => target === "done" || target === authorId)
  );
}

function hasOfflineManifest(
  manifest: FlowYamlV1,
  runner: RunnerSnapshot,
  platformMcp?: OfflineFlowInputs["platformMcp"],
  httpMcps?: readonly OfflineFlowHttpMcp[],
): boolean {
  const httpRefs = new Set((httpMcps ?? []).map((entry) => entry.refId));
  const manifestMcps = manifest.mcps ?? [];

  if (
    !onlyKeys(manifest, manifestKeys) ||
    manifest.ambient_memory_enabled === true ||
    manifest.capabilities?.length ||
    manifestMcps.some((ref) => !httpRefs.has(ref)) ||
    manifest.external_ops?.length ||
    manifest.artifacts?.length ||
    manifest.gates?.length ||
    !manifest.sessions ||
    Object.keys(manifest.sessions).length !== 1 ||
    !Object.hasOwn(manifest.sessions, "default")
  )
    return false;

  const commands = offlineCommandPrefix(manifest);

  if (!commands) return false;

  const declared = manifest.sessions.default.runner;
  const profiles = manifest.runner_profiles ?? {};
  const intent =
    typeof declared === "string" && Object.hasOwn(profiles, declared)
      ? profiles[declared]
      : declared;

  if (
    typeof intent === "string" ||
    Object.keys(profiles).length !== (typeof declared === "string" ? 1 : 0) ||
    !onlyKeys(intent, [
      "runner_type",
      "capability_agent",
      "adapter",
      "model",
      "permission_policy",
    ]) ||
    intent.capability_agent !== "codex" ||
    (intent.adapter !== undefined && intent.adapter !== "codex") ||
    (intent.model !== undefined && intent.model !== runner.model) ||
    intent.permission_policy !== "default"
  )
    return false;

  const authorIndex = commands.length;
  const node = manifest.nodes[authorIndex];
  const trailingHuman =
    manifest.nodes.length === authorIndex + 2
      ? manifest.nodes[authorIndex + 1]
      : undefined;

  if (trailingHuman && !hasOfflineHumanReviewNode(trailingHuman, node.id))
    return false;

  const allowedSettingsKeys =
    platformMcp?.enabled && platformMcp.agentId !== undefined
      ? ["runner_type", "workspaceAccess", "mcps", "agent"]
      : ["runner_type", "workspaceAccess", "mcps"];
  const authorTargets = Object.values(node.transitions ?? {});

  if (
    node.type !== "ai_coding" ||
    node.session !== "default" ||
    !onlyKeys(node, nodeKeys) ||
    !onlyKeys(node.action, ["prompt"]) ||
    (node.settings && !onlyKeys(node.settings, allowedSettingsKeys)) ||
    (platformMcp?.enabled &&
      platformMcp.agentId !== undefined &&
      node.settings?.agent !== platformMcp.agentId) ||
    (node.settings?.workspaceAccess !== undefined &&
      node.settings.workspaceAccess !== "write") ||
    authorTargets.some(
      (target) => target !== "done" && target !== trailingHuman?.id,
    ) ||
    (trailingHuman && !authorTargets.includes(trailingHuman.id))
  )
    return false;

  const mcps = normalizeNodeMcps(node.settings?.mcps);
  const allNodeMcps = [...mcps.required, ...mcps.additional];
  const output = node.output;

  return (
    allNodeMcps.every((ref) => httpRefs.has(ref)) &&
    (!output ||
      (onlyKeys(output, ["result", "repair", "changes", "produces"]) &&
        (!output.result ||
          (relativeAssetPath(output.result.schema) &&
            output.result.schema.endsWith(".json") &&
            output.result.on_mismatch === undefined)) &&
        (output.produces ?? []).every(
          (entry) =>
            entry.kind === "generic_file" &&
            onlyKeys(entry, artifactKeys) &&
            typeof entry.path === "string" &&
            relativeAssetPath(entry.path),
        )))
  );
}

type VerifiedBoundAuthor = Readonly<{
  nodeId: string;
  agentId: string;
  installId: string;
  definitionDigest: string;
  linkRevision: number | null;
}>;

function readApprovedOfflineCapabilitySet(
  snapshot: ResolvedCapabilitySet | null,
  revisionId: string,
  manifest: FlowYamlV1,
  platformMcp?: OfflineFlowPlatformMcp,
  httpMcps?: readonly OfflineFlowHttpMcp[],
): Readonly<{ ok: true; boundAuthor?: VerifiedBoundAuthor }> | Readonly<{ ok: false }> {
  const httpRefs = new Set((httpMcps ?? []).map((entry) => entry.refId));

  if (
    !snapshot ||
    snapshot.flowRevisionId !== revisionId ||
    snapshot.capabilities.length ||
    snapshot.mcps.some((entry) => !httpRefs.has(entry.refId)) ||
    snapshot.withheldMcps?.length
  )
    return { ok: false };
  const delivery = snapshot.delivery;

  if (!delivery) return { ok: true };
  if (
    delivery.flowPackageName !== null ||
    delivery.nonPackageMcpRefs.some((ref) => !httpRefs.has(ref)) ||
    (delivery.targets ?? []).some((target) => !httpRefs.has(target.refId)) ||
    delivery.packages.some(
      (pkg) =>
        pkg.skills.length > 0 ||
        pkg.bundleIds.length > 0 ||
        Object.keys(pkg.skillDigests ?? {}).length > 0 ||
        pkg.mcps.some((mcp) => !httpRefs.has(mcp.refId)),
    )
  )
    return { ok: false };

  const bindingKeys = Object.keys(delivery.bindings);

  if (bindingKeys.length === 0) return { ok: true };

  const commands = offlineCommandPrefix(manifest);
  const authorNode = commands ? manifest.nodes[commands.length] : undefined;

  if (
    !authorNode ||
    !platformMcp?.enabled ||
    !platformMcp.agentId ||
    bindingKeys.length !== 1 ||
    bindingKeys[0] !== authorNode.id
  )
    return { ok: false };

  const bound = delivery.bindings[authorNode.id];

  if (
    !bound ||
    bound.agentId !== platformMcp.agentId ||
    bound.mode !== "session" ||
    (bound.skills?.length ?? 0) > 0 ||
    bound.promptOverride !== null ||
    bound.mcpRefs.some((ref) => !httpRefs.has(ref)) ||
    !delivery.packages.some((pkg) => pkg.installId === bound.installId) ||
    (platformMcp.packageInstallId !== undefined &&
      bound.installId !== platformMcp.packageInstallId) ||
    (platformMcp.definitionDigest !== undefined &&
      bound.definitionDigest !== platformMcp.definitionDigest)
  )
    return { ok: false };

  return {
    ok: true,
    boundAuthor: {
      nodeId: authorNode.id,
      agentId: bound.agentId,
      installId: bound.installId,
      definitionDigest: bound.definitionDigest,
      linkRevision: bound.linkRevision,
    },
  };
}

/** Resolve the only Flow workload qualified for offline ACP correction. */
export function resolveOfflineFlowAuthority(
  input: OfflineFlowInputs,
): OfflineFlowAuthority | null {
  const {
    projectId,
    flowId,
    manifest,
    revision,
    flowAssets,
    runner,
    executionPolicy,
    platformMcp,
  } = input;
  const pairedMcp = platformMcp?.enabled === true;
  const httpMcps = [...(input.httpMcps ?? [])].sort((a, b) =>
    a.refId.localeCompare(b.refId),
  );
  const serviceIds = [...new Set(input.egress?.serviceIds ?? [])].sort();
  const destinationIds = [
    ...new Set(input.egress?.destinationIds ?? []),
  ].sort();
  const hasEgress = serviceIds.length > 0 || destinationIds.length > 0;
  const expectedSessionName = effectiveOfflineFlowSessionName(
    manifest,
    input.resolvedCapabilitySet,
  );
  const capabilityCheck = readApprovedOfflineCapabilitySet(
    input.resolvedCapabilitySet,
    revision.id,
    manifest,
    platformMcp,
    httpMcps,
  );

  if (
    !projectId ||
    !flowId ||
    !revision.flowRefId ||
    !revision.resolvedRevision ||
    revision.packageStatus !== "Installed" ||
    (manifest.setup === undefined
      ? revision.setupStatus !== "not_required"
      : manifest.setup !== "setup.sh" || revision.setupStatus !== "done") ||
    revision.execTrust !== "trusted" ||
    !isOfflineFlowSlotName(expectedSessionName) ||
    input.sessionName !== expectedSessionName ||
    !isOfflineCodexRunner(runner) ||
    !executionPolicySchema.safeParse(executionPolicy).success ||
    permissionsFromSnapshot(executionPolicy) === "auto_approve" ||
    flowAssets.version !== 1 ||
    flowAssets.flowRevisionId !== revision.id ||
    flowAssets.manifestDigest !== revision.manifestDigest ||
    !digest.test(flowAssets.contentDigest) ||
    manifestDigest(manifest) !== revision.manifestDigest ||
    (httpMcps.length > 0 && !hasEgress) ||
    !capabilityCheck.ok ||
    (pairedMcp && platformMcp.askVersion !== "2") ||
    !hasOfflineManifest(manifest, runner, platformMcp, httpMcps)
  )
    return null;

  return {
    authority: {
      kind: "project",
      ownerId: projectId,
      authorityDigest: retryDigest({
        kind: "offline_flow",
        projectId,
        flowId,
        flowRefId: revision.flowRefId,
        resolvedRevision: revision.resolvedRevision,
        flowAssets,
        runner,
        executionPolicy,
        ...(pairedMcp
          ? {
              platformMcp: {
                enabled: true as const,
                askVersion: platformMcp.askVersion,
                ...(platformMcp.agentId !== undefined
                  ? { agentId: platformMcp.agentId }
                  : {}),
              },
            }
          : {}),
        ...(capabilityCheck.boundAuthor
          ? {
              boundAuthor: {
                ...capabilityCheck.boundAuthor,
                sessionName: expectedSessionName,
              },
            }
          : {}),
        ...(httpMcps.length > 0 ? { httpMcps } : {}),
        ...(hasEgress ? { egress: { serviceIds, destinationIds } } : {}),
      }),
      grants: {
        ...(pairedMcp && { mcpIds: ["maister"] }),
        ...(serviceIds.length > 0 && { serviceIds }),
        ...(destinationIds.length > 0 && { destinationIds }),
      },
    },
    workload: {
      ...(pairedMcp && { approvedMcpIds: ["maister"] }),
      demand: {
        workspace: "worktree",
        ...(hasEgress
          ? httpMcps.length > 0
            ? { network: "allowlist" as const }
            : {}
          : { network: "none" as const }),
        ...(pairedMcp && { requiredGrants: { mcpIds: ["maister"] } }),
      },
    },
  };
}

/** A project-owned command has no runner or grants. Never inherit the ACP runner's tools. */
export function offlineWorkspaceDecision(
  settings: LoadedRunnerIsolationSettings,
  session: StoredIsolationDecision,
  manifest: FlowYamlV1,
): StoredIsolationDecision | null {
  if (!hasWorkspaceCommands(manifest) || !settings.project || !session.required)
    return null;
  const commands = offlineCommandPrefix(manifest);

  if (!commands) return null;
  const project = settings.project;
  const decision = resolveIsolationPolicy({
    platform: settings.platform.policy,
    restrictions: [{ layer: "project", restriction: project.policy }],
    assignedGrants: {},
    demand: { required: true, workspace: "worktree", network: "none" },
  });

  if (!decision.allowed || !isOfflineWorktreeCommandPolicy(decision.policy))
    return null;

  return {
    version: 1,
    slot: "workspace_command",
    runnerId: null,
    required: true,
    policy: decision.policy,
    policyDigest: decision.policyDigest,
    sourceRevisions: {
      platform: settings.platform.revision,
      project: { id: project.id, revision: project.revision },
      runner: null,
      authorityDigest: retryDigest({
        kind: "offline_flow_commands",
        flowAuthority: session.sourceRevisions.authorityDigest,
        requirements: manifest.requirements ?? [],
        commands,
      }),
    },
  };
}

/** Reopen the durable launch and its exact selected revision before an effect. */
export async function rereadTaskFlowIsolationAuthority(
  db: Db,
  owner: Readonly<{ kind: "task_intent" | "run"; id: string }>,
  options?: Readonly<{ platformMcp?: OfflineFlowPlatformMcp }>,
): Promise<
  | (OfflineFlowAuthority &
      Readonly<{
        runner: RunnerSnapshot;
        probeCount: number;
        setupRevisionId?: string;
        commands: readonly OfflineCommand[];
        authorId: string;
        workspace: StoredIsolationDecision | null;
      }>)
  | null
> {
  const [run] =
    owner.kind === "run"
      ? await db
          .select({
            id: runs.id,
            taskLaunchIntentId: runs.taskLaunchIntentId,
            runKind: runs.runKind,
            projectId: runs.projectId,
            taskId: runs.taskId,
            flowId: runs.flowId,
            flowRevisionId: runs.flowRevisionId,
            workspaceMode: runs.workspaceMode,
            parentRunId: runs.parentRunId,
            companyId: runs.companyId,
            resultContract: runs.resultContract,
            knowledgeAccess: runs.knowledgeAccess,
            executionPolicy: runs.executionPolicy,
            resolvedCapabilitySet: runs.resolvedCapabilitySet,
          })
          .from(runs)
          .where(eq(runs.id, owner.id))
      : [];

  if (
    owner.kind === "run" &&
    (!run?.taskLaunchIntentId || run.runKind !== "flow")
  )
    return null;
  const intentId = run?.taskLaunchIntentId ?? owner.id;
  const [intent] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, intentId));
  const settings = intent?.settingsSnapshot;

  if (
    !intent ||
    intent.principalKind !== "session_user" ||
    !["api", "web"].includes(intent.launchSource) ||
    intent.basis.kind !== "manual" ||
    settings?.kind !== "flow" ||
    settings.version !== 2 ||
    settings.workspace !== "worktree" ||
    !settings.flowAssets ||
    settings.isolationWorkspaceDecision === undefined ||
    settings.serverExecution ||
    settings.packageInstallId !== null ||
    Object.keys(settings.packageVersions ?? {}).length ||
    settings.capabilityBundles?.length ||
    settings.brainContext === true ||
    settings.flowPublicationRequired ||
    settings.flowPublicationGrant ||
    settings.autonomousCompletionGrant ||
    settings.sessions.length !== 1 ||
    (run &&
      (run.id !== intent.originalRunId ||
        run.projectId !== intent.projectId ||
        run.taskId !== intent.taskId ||
        run.flowId !== settings.flowId ||
        run.flowRevisionId !== settings.flowRevisionId ||
        run.workspaceMode === "shared" ||
        Boolean(run.parentRunId || run.companyId) ||
        usesStructuredKnowledgeContext(run) ||
        retryDigest(run.executionPolicy) !==
          retryDigest(settings.executionPolicy) ||
        retryDigest(run.resolvedCapabilitySet) !==
          retryDigest(settings.resolvedCapabilitySet)))
  )
    return null;

  const [slot] = settings.sessions;

  if (
    !isOfflineFlowSlotName(slot.sessionName) ||
    slot.isolationDecision?.required !== true
  )
    return null;
  const hostId = effectiveTaskLaunchHostId(intent);

  if (!hostId) return null;
  const [host] = await db
    .select({ kind: executionHosts.kind, retiredAt: executionHosts.retiredAt })
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId));

  if (!host || host.kind !== "local_direct" || host.retiredAt) return null;

  const [[flow], [revision], [runnerRow], needsSetup] = await Promise.all([
    db
      .select({
        flowRefId: flows.flowRefId,
        packageInstallId: flows.packageInstallId,
        enabledRevisionId: flows.enabledRevisionId,
        enablementState: flows.enablementState,
        trustStatus: flows.trustStatus,
      })
      .from(flows)
      .innerJoin(projects, eq(projects.id, flows.projectId))
      .where(
        and(
          eq(flows.id, settings.flowId),
          eq(flows.projectId, intent.projectId),
          isNull(projects.archivedAt),
        ),
      ),
    db
      .select()
      .from(flowRevisions)
      .where(eq(flowRevisions.id, settings.flowRevisionId)),
    db
      .select()
      .from(platformAcpRunners)
      .where(eq(platformAcpRunners.id, slot.runnerId)),
    projectNeedsDependencySetup(db, intent.projectId),
  ]);

  if (
    !flow ||
    !revision ||
    !runnerRow?.enabled ||
    needsSetup ||
    flow.flowRefId !== settings.flowRefId ||
    flow.packageInstallId !== null ||
    revision.flowRefId !== settings.flowRefId ||
    !evaluateFlowLaunchability(flow, revision).ok
  )
    return null;
  const runner = snapshotRunner(runnerCatalogEntry(runnerRow));
  const manifest = classifyStoredFlowManifest(revision.manifest);

  if (!manifest.compatible || retryDigest(runner) !== slot.runnerConfigDigest)
    return null;

  const current = await readRunnerIsolationSettings(
    { projectId: intent.projectId, runnerIds: [runner.id] },
    db,
  );
  const resolvedPlatformMcp = await resolveFlowNodePlatformMcp(db, {
    projectId: intent.projectId,
    manifest: manifest.manifest,
    platformPolicy: current.platform.policy,
  });
  const requestedPlatformMcp = options?.platformMcp;

  if (requestedPlatformMcp?.enabled) {
    if (
      requestedPlatformMcp.askVersion !== "2" ||
      !resolvedPlatformMcp ||
      (requestedPlatformMcp.agentId !== undefined &&
        requestedPlatformMcp.agentId !== resolvedPlatformMcp.agentId)
    )
      return null;
  }
  const verifiedPlatformMcp = resolvedPlatformMcp;
  const httpMcpCheck = await resolveProjectApprovedHttpMcps(
    db,
    intent.projectId,
    manifest.manifest,
    settings.resolvedCapabilitySet,
  );

  if (!httpMcpCheck.ok) return null;
  const egress = approvedEgressFromSettings(current, runner.id);

  const authority = resolveOfflineFlowAuthority({
    projectId: intent.projectId,
    flowId: settings.flowId,
    revision,
    manifest: manifest.manifest,
    flowAssets: settings.flowAssets,
    runner,
    sessionName: slot.sessionName,
    resolvedCapabilitySet: settings.resolvedCapabilitySet,
    executionPolicy: settings.executionPolicy,
    ...(verifiedPlatformMcp ? { platformMcp: verifiedPlatformMcp } : {}),
    ...(httpMcpCheck.httpMcps.length > 0
      ? { httpMcps: httpMcpCheck.httpMcps }
      : {}),
    ...(egress ? { egress } : {}),
  });

  if (!authority) return null;

  try {
    const decision = offlineAgentIsolationDecision(
      current,
      {
        slotKey: slot.sessionName,
        runner,
        workspace: "worktree",
        authorization: authority,
        executionPolicy: settings.executionPolicy,
      },
      { allowDrain: owner.kind === "run" },
    );

    if (
      !decision ||
      !isApprovedOfflineNetworkPolicy(decision.policy) ||
      retryDigest(decision) !== retryDigest(slot.isolationDecision)
    )
      return null;
    const workspace = offlineWorkspaceDecision(
      current,
      decision,
      manifest.manifest,
    );

    if (
      hasWorkspaceCommands(manifest.manifest) !== Boolean(workspace) ||
      retryDigest(workspace) !==
        retryDigest(settings.isolationWorkspaceDecision)
    )
      return null;
    if (run) {
      if (!(await taskLaunchFlowAssetsPathForRun(db, run))) return null;
    } else {
      const installed = await captureTaskLaunchFlowAssetsFromRevision(revision);

      if (retryDigest(installed) !== retryDigest(settings.flowAssets))
        return null;
    }
  } catch (error) {
    if (
      isMaisterError(error) &&
      [
        "launch_flow_assets_changed",
        "launch_isolation_access_exceeds_ceiling",
        "launch_isolation_unavailable",
      ].includes(String(error.details?.reason))
    )
      return null;
    throw error;
  }

  const commands = offlineCommandPrefix(manifest.manifest);

  if (!commands) return null;

  return {
    ...authority,
    runner,
    commands,
    authorId: manifest.manifest.nodes[commands.length].id,
    workspace: settings.isolationWorkspaceDecision,
    probeCount: manifest.manifest.requirements?.length ?? 0,
    ...(manifest.manifest.setup ? { setupRevisionId: revision.id } : {}),
  };
}
