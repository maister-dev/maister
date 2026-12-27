import "server-only";

import type { StoredIsolationDecision } from "@/lib/db/isolation-storage-types";
import type { ExecutionHost, Run } from "@/lib/db/schema";
import type { FlowYamlV1 } from "@/lib/config.schema";
import type { Db } from "@/lib/execution-host/db";
import type { PlacementDemand } from "@/lib/execution-host/operation-demand";
import type { WorkspacePrepareInput } from "../../../runtime/workspace-prepare";

import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { offlineCommandPrefix } from "./offline-commands";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { normalizeNodeMcps } from "@/lib/config.schema";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import {
  agentProjectLinks,
  agents,
  flowRevisions,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  evaluateIsolationDemand,
  readRetainedIsolationDemand,
} from "@/lib/execution-host/operation-demand";
import { directRunnersAreReady } from "@/lib/execution-host/direct-runner-readiness";
import { projectNeedsDependencySetup } from "@/lib/execution-host/project-setup-demand";
import {
  isMaisterFacadePolicy,
  requiresIsolation,
  settingsRequireIsolation,
} from "./policy-helpers";
import {
  protectedFacadeOrigin,
  resolveProjectApprovedHttpMcps,
} from "./project-facade";
import { capabilityBearingSettings } from "@/lib/flows/enforcement";
import { compileManifest } from "@/lib/flows/graph/compile";
import { flowTraversalRequirements } from "@/lib/flows/graph/traversal-requirements";
import { parseExecutableStoredFlowManifest } from "@/lib/flows/manifest-parser";
import { usesStructuredKnowledgeContext } from "@/lib/run-results/contract";

const notRequired = z.literal("not_required");

const offlineCompanions = z.strictObject({
  dependency_setup: z.enum(["not_required", "reviewed_preprovisioned"]),
  runner_smoke: z.literal("current_trusted_evidence"),
  git_preparation: z.enum(["not_required", "trusted_without_project_code"]),
  flow_setup: z.enum(["not_required", "protected_workspace"]),
  requirement_probe: z.enum(["not_required", "protected_workspace"]),
  flow_command: z.enum(["not_required", "protected_workspace"]),
  platform_mcp: z.enum([
    "disabled",
    "protected_project_run",
    "protected_flow_node",
    "protected_company",
  ]),
  selected_mcp: z.enum(["not_required", "protected_http"]),
  package_code: notRequired,
});

export type ProtectedCompanionInventory = Readonly<
  z.infer<typeof offlineCompanions>
>;

export type ProtectedAgentCompanions = Readonly<{
  platformMcp: boolean;
  selectedMcp: boolean;
  packageCode: boolean;
}>;

export function refuseUnqualifiedCompanion(
  companion: keyof ProtectedCompanionInventory | "inventory",
): never {
  throw new MaisterError(
    "PRECONDITION",
    "The selected isolation profile does not support all workload requirements",
    { details: { reason: "isolation_unavailable", companion } },
  );
}

/**
 * Validate the complete server-resolved companion inventory before any
 * protected workload effect. Each fact describes the frozen workload on the
 * selected host. In particular, existing readiness must have been verified
 * by its owner and preprovisioned dependencies must need no setup dispatch.
 */
export function assertProtectedCompanionPreflight(
  inventory: unknown,
): asserts inventory is ProtectedCompanionInventory {
  const decision = offlineCompanions.safeParse(inventory);

  if (decision.success) return;

  const field = decision.error.issues[0]?.path[0];
  const companion =
    typeof field === "string" && Object.hasOwn(offlineCompanions.shape, field)
      ? field
      : "inventory";

  refuseUnqualifiedCompanion(
    companion as keyof ProtectedCompanionInventory | "inventory",
  );
}

/** Check the complete offline preparation inventory before reserving a host effect. */
export async function assertProtectedWorkspacePreflight(
  db: Pick<Db, "select">,
  input: Readonly<{
    run: Pick<
      Run,
      | "id"
      | "runKind"
      | "projectId"
      | "flowRevisionId"
      | "resultContract"
      | "knowledgeAccess"
    >;
    host: ExecutionHost;
    mode: WorkspacePrepareInput["mode"];
    flowSetupRevisionId?: string;
    requirementProbeCount?: number;
    executableAssets: boolean;
    agentCompanions?: ProtectedAgentCompanions;
  }>,
): Promise<void> {
  const { run, host } = input;
  const demand = await readRetainedIsolationDemand(db, run.id);

  if (!requiresIsolation(demand.isolation)) return;
  if (!demand.isolation) refuseUnqualifiedCompanion("inventory");
  if (
    run.projectId !== null &&
    (await projectNeedsDependencySetup(db, run.projectId))
  ) {
    // A local completed setup or an unrelated store's receipt is insufficient.
    // This offline slice admits only projects whose dependencies need no script.
    refuseUnqualifiedCompanion("dependency_setup");
  }
  if (input.flowSetupRevisionId && (
    input.mode !== "ownWorktree" || !demand.isolation.workspace?.required ||
    run.runKind !== "flow" || input.flowSetupRevisionId !== run.flowRevisionId
  ))
    refuseUnqualifiedCompanion("flow_setup");
  const probeCount = input.requirementProbeCount ?? 0;
  if (probeCount && (run.runKind !== "flow" || input.mode !== "ownWorktree" || !demand.isolation.workspace?.required))
    refuseUnqualifiedCompanion("requirement_probe");
  if (input.mode === "sharedWorktree")
    refuseUnqualifiedCompanion("git_preparation");
  if (input.executableAssets) refuseUnqualifiedCompanion("package_code");

  const workspace = demand.isolation.workspace;
  if (workspace && (run.runKind !== "flow" || input.mode !== "ownWorktree"))
    refuseUnqualifiedCompanion("flow_command");
  let commandCount = 0;
  let hasApprovedHttpMcp = false;
  const [slot] = demand.isolation.slots;
  const paired =
    demand.isolation.slots.length === 1 &&
    slot.required &&
    isMaisterFacadePolicy(slot.policy);

  if (run.runKind === "flow") {
    if (
      paired &&
      (input.mode !== "ownWorktree" ||
        !protectedFacadeOrigin() ||
        !run.projectId ||
        slot.sourceRevisions.project?.id !== run.projectId)
    )
      refuseUnqualifiedCompanion("platform_mcp");
    const flowCompanions = await assertOfflineFlowCompanions(
      db,
      run,
      probeCount,
      workspace,
      input.flowSetupRevisionId,
      slot,
      paired,
    );

    commandCount = flowCompanions.commandCount;
    hasApprovedHttpMcp = flowCompanions.hasHttpMcp;
  } else {
    const validProjectPaired =
      run.projectId !== null &&
      input.mode === "ownWorktree" &&
      Boolean(protectedFacadeOrigin()) &&
      slot.sourceRevisions.project?.id === run.projectId;
    const validCompanyPaired =
      run.projectId === null &&
      input.mode === "emptyDirectory" &&
      slot.policy.workspace === "none" &&
      Boolean(protectedFacadeOrigin()) &&
      slot.sourceRevisions.project === null;

    if (
      !input.agentCompanions ||
      input.agentCompanions.platformMcp !== paired ||
      (paired && !validProjectPaired && !validCompanyPaired)
    )
      refuseUnqualifiedCompanion("platform_mcp");
    if (input.agentCompanions.selectedMcp)
      refuseUnqualifiedCompanion("selected_mcp");
    if (input.agentCompanions.packageCode)
      refuseUnqualifiedCompanion("package_code");
    if (run.projectId !== null) {
      const httpMcpCheck = await resolveProjectApprovedHttpMcps(
        db,
        run.projectId,
        null,
        null,
      );

      if (!httpMcpCheck.ok) refuseUnqualifiedCompanion("selected_mcp");
      if (httpMcpCheck.httpMcps.length > 0) {
        if (
          slot.policy.network !== "allowlist" ||
          (slot.policy.serviceIds.length === 0 &&
            slot.policy.destinationIds.length === 0)
        )
          refuseUnqualifiedCompanion("selected_mcp");
        hasApprovedHttpMcp = true;
      }
    }
  }

  await requireProtectedRunnerReadiness(db, host, demand);

  assertProtectedCompanionPreflight({
    dependency_setup: "not_required",
    runner_smoke: "current_trusted_evidence",
    git_preparation:
      input.mode === "emptyDirectory"
        ? "not_required"
        : "trusted_without_project_code",
    flow_setup: input.flowSetupRevisionId ? "protected_workspace" : "not_required",
    requirement_probe: probeCount ? "protected_workspace" : "not_required",
    flow_command: commandCount ? "protected_workspace" : "not_required",
    platform_mcp: paired
      ? run.runKind === "flow"
        ? "protected_flow_node"
        : run.projectId === null
          ? "protected_company"
          : "protected_project_run"
      : "disabled",
    selected_mcp: hasApprovedHttpMcp ? "protected_http" : "not_required",
    package_code: "not_required",
  });
}

/** Consume a current owner-verified readiness record without refreshing probes. */
export async function requireProtectedRunnerReadiness(
  db: Pick<Db, "select">,
  host: ExecutionHost,
  demand: Pick<PlacementDemand, "isolation" | "runnerIds">,
): Promise<void> {
  if (
    !demand.isolation ||
    host.kind !== "local_direct" ||
    demand.runnerIds.length === 0 ||
    evaluateIsolationDemand(host, null, demand).reason ||
    !(await directRunnersAreReady(db, host, demand.runnerIds, {
      requireEvidence: true,
    }))
  ) {
    refuseUnqualifiedCompanion("runner_smoke");
  }
}

/** Gate new allocation before host diagnostics, Git preparation or package effects. */
export async function assertLaunchIsolationBeforePreparation(
  db: Pick<Db, "select">,
  input: Readonly<{
    projectId: string | null;
    runnerIds?: readonly string[];
    capture?: PlacementDemand["isolation"];
    allowOptionalCapture?: boolean;
  }>,
): Promise<void> {
  const {
    projectId,
    runnerIds = [],
    capture,
    allowOptionalCapture = false,
  } = input;
  const settings = await readRunnerIsolationSettings(
    { projectId, runnerIds },
    db,
  );

  if (capture) {
    if (!requiresIsolation(capture) || settings.admissionState === "active")
      return;
  } else if (
    capture === undefined &&
    !settingsRequireIsolation(settings) &&
    (settings.admissionState === "prepare" || allowOptionalCapture)
  ) {
    return;
  }

  throw new MaisterError(
    "PRECONDITION",
    "Execution isolation is unavailable for this launch",
    { details: { reason: "launch_isolation_unavailable" } },
  );
}

async function assertOfflineFlowCompanions(
  db: Pick<Db, "select">,
  run: Pick<Run, "projectId" | "flowRevisionId" | "resultContract" | "knowledgeAccess">,
  probeCount: number,
  workspace: StoredIsolationDecision | null,
  setupRevisionId: string | undefined,
  slot: StoredIsolationDecision,
  paired: boolean,
): Promise<Readonly<{ commandCount: number; hasHttpMcp: boolean }>> {
  if (!run.flowRevisionId || !run.projectId) refuseUnqualifiedCompanion("inventory");
  const [flow] = await db
    .select({ manifest: flowRevisions.manifest, setupStatus: flowRevisions.setupStatus, execTrust: flowRevisions.execTrust })
    .from(flowRevisions)
    .where(eq(flowRevisions.id, run.flowRevisionId));

  if (!flow) refuseUnqualifiedCompanion("inventory");
  const manifest = parseExecutableStoredFlowManifest(flow.manifest, {
    code: "CONFIG",
    surface: "launch-service",
    manifestLabel: "protected Flow revision",
  });
  if (Boolean(manifest.setup) !== Boolean(setupRevisionId) ||
      (setupRevisionId && (flow.setupStatus !== "done" || flow.execTrust !== "trusted")))
    refuseUnqualifiedCompanion("flow_setup");
  if ((manifest.requirements?.length ?? 0) !== probeCount) refuseUnqualifiedCompanion("requirement_probe");

  const httpMcpCheck = await resolveProjectApprovedHttpMcps(
    db,
    run.projectId,
    manifest,
    null,
  );

  if (!httpMcpCheck.ok) refuseUnqualifiedCompanion("selected_mcp");
  const hasHttpMcp = httpMcpCheck.httpMcps.length > 0;

  if (
    hasHttpMcp &&
    (slot.policy.network !== "allowlist" ||
      (slot.policy.serviceIds.length === 0 &&
        slot.policy.destinationIds.length === 0))
  )
    refuseUnqualifiedCompanion("selected_mcp");

  if (paired) {
    const commands = offlineCommandPrefix(manifest);
    const authorNode = commands ? manifest.nodes[commands.length] : undefined;
    const nodeAgentId =
      authorNode?.type === "ai_coding" &&
      typeof authorNode.settings?.agent === "string"
        ? authorNode.settings.agent
        : undefined;

    if (!nodeAgentId) refuseUnqualifiedCompanion("platform_mcp");
    const [agentLink] = await db
      .select({ id: agents.id })
      .from(agents)
      .innerJoin(agentProjectLinks, eq(agentProjectLinks.agentId, agents.id))
      .where(
        and(
          eq(agents.id, nodeAgentId),
          eq(agents.enabled, true),
          isNull(agents.quarantinedAt),
          eq(agentProjectLinks.projectId, run.projectId),
          eq(agentProjectLinks.enabled, true),
        ),
      )
      .limit(1);

    if (!agentLink) refuseUnqualifiedCompanion("platform_mcp");
    try {
      const effective = await resolveEffectiveAgentDefinition(
        { agentId: nodeAgentId, projectId: run.projectId },
        db,
      );

      if (!effective.parsed.platformMcp || effective.requestedPlatformMcp !== true)
        refuseUnqualifiedCompanion("platform_mcp");
    } catch {
      refuseUnqualifiedCompanion("platform_mcp");
    }
  }

  const companion = flowCompanionRefusal(
    manifest,
    usesStructuredKnowledgeContext(run),
    workspace,
    hasHttpMcp
      ? { approvedHttpMcpRefs: new Set(httpMcpCheck.httpMcps.map((entry) => entry.refId)) }
      : undefined,
  );

  if (companion) refuseUnqualifiedCompanion(companion);

  return {
    commandCount: workspace ? (offlineCommandPrefix(manifest)?.length ?? 0) : 0,
    hasHttpMcp,
  };
}

/** Conservative classification from the exact compiled Flow that owns the workload. */
export function flowCompanionRefusal(
  manifest: FlowYamlV1,
  structuredKnowledge: boolean,
  workspace?: StoredIsolationDecision | null,
  options?: Readonly<{ approvedHttpMcpRefs?: ReadonlySet<string> }>,
): keyof ProtectedCompanionInventory | null {
  const commands = workspace?.required && workspace.slot === "workspace_command"
    ? offlineCommandPrefix(manifest)
    : null;
  if (manifest.setup && (manifest.setup !== "setup.sh" || !commands)) return "flow_setup";
  if (manifest.requirements?.length && !commands) return "requirement_probe";

  const graph = compileManifest(manifest);
  const nodes = [...graph.nodes.values()];

  if (
    (flowTraversalRequirements(graph).cliActions && !commands?.length) ||
    nodes.some(({ nodeType }) => nodeType === "wait")
  ) {
    return "flow_command";
  }
  if (
    structuredKnowledge ||
    nodes.some(
      ({ nodeType, settings }) =>
        nodeType === "orchestrator" ||
        (settings &&
          typeof settings === "object" &&
          "productArtifacts" in settings &&
          settings.productArtifacts === true),
    )
  )
    return "platform_mcp";
  const approvedHttpMcpRefs = options?.approvedHttpMcpRefs;
  const manifestMcps = manifest.mcps ?? [];

  if (
    manifestMcps.some((ref) => !approvedHttpMcpRefs?.has(ref)) ||
    Object.values(manifest.runner_profiles ?? {}).some(
      (profile) => profile.capabilities?.mcps?.length,
    )
  ) {
    return "selected_mcp";
  }
  for (const node of nodes) {
    const settings = capabilityBearingSettings(node.nodeType, node.settings);
    const selection = normalizeNodeMcps(settings?.mcps);

    if (
      [...selection.required, ...selection.additional].some(
        (ref) => !approvedHttpMcpRefs?.has(ref),
      )
    )
      return "selected_mcp";
    if (
      node.settings &&
      typeof node.settings === "object" &&
      "hooks" in node.settings &&
      node.settings.hooks
    ) {
      return "package_code";
    }
  }

  return null;
}

/** A protected companion cannot use a legacy effect path, even after an earlier preflight. */
export async function assertNoUnqualifiedCompanionEffect(
  db: Pick<Db, "select">,
  runId: string,
  companion: "dependency_setup" | "flow_command",
): Promise<void> {
  const { isolation } = await readRetainedIsolationDemand(db, runId);

  if (requiresIsolation(isolation)) refuseUnqualifiedCompanion(companion);
}
