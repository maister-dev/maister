import "server-only";

import type { ExecutionHost, Run } from "@/lib/db/schema";
import type { FlowYamlV1 } from "@/lib/config.schema";
import type { Db } from "@/lib/execution-host/db";
import type { PlacementDemand } from "@/lib/execution-host/operation-demand";
import type { WorkspacePrepareInput } from "../../../runtime/workspace-prepare";

import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { normalizeNodeMcps } from "@/lib/config.schema";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { capabilityRecords, flowRevisions } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  evaluateIsolationDemand,
  readRetainedIsolationDemand,
  requiresIsolation,
} from "@/lib/execution-host/operation-demand";
import { directRunnersAreReady } from "@/lib/execution-host/project-run-readiness";
import { projectNeedsDependencySetup } from "@/lib/execution-host/project-setup-demand";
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
  flow_setup: notRequired,
  requirement_probe: notRequired,
  flow_command: notRequired,
  platform_mcp: z.literal("disabled"),
  selected_mcp: notRequired,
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
  if (input.flowSetupRevisionId) refuseUnqualifiedCompanion("flow_setup");
  if ((input.requirementProbeCount ?? 0) > 0)
    refuseUnqualifiedCompanion("requirement_probe");
  if (input.mode === "sharedWorktree")
    refuseUnqualifiedCompanion("git_preparation");
  if (input.executableAssets) refuseUnqualifiedCompanion("package_code");

  if (run.runKind === "flow") {
    await assertOfflineFlowCompanions(db, run);
  } else {
    if (!input.agentCompanions || input.agentCompanions.platformMcp)
      refuseUnqualifiedCompanion("platform_mcp");
    if (input.agentCompanions.selectedMcp)
      refuseUnqualifiedCompanion("selected_mcp");
    if (input.agentCompanions.packageCode)
      refuseUnqualifiedCompanion("package_code");
  }
  if (run.projectId !== null) {
    const [defaultMcp] = await db
      .select({ id: capabilityRecords.id })
      .from(capabilityRecords)
      .where(
        and(
          eq(capabilityRecords.projectId, run.projectId),
          eq(capabilityRecords.kind, "mcp"),
          eq(capabilityRecords.selectedByDefault, true),
          eq(capabilityRecords.selectable, true),
          isNull(capabilityRecords.disabledAt),
        ),
      )
      .limit(1);

    if (defaultMcp) refuseUnqualifiedCompanion("selected_mcp");
  }

  await requireProtectedRunnerReadiness(db, host, demand);

  assertProtectedCompanionPreflight({
    dependency_setup: "not_required",
    runner_smoke: "current_trusted_evidence",
    git_preparation:
      input.mode === "emptyDirectory"
        ? "not_required"
        : "trusted_without_project_code",
    flow_setup: "not_required",
    requirement_probe: "not_required",
    flow_command: "not_required",
    platform_mcp: "disabled",
    selected_mcp: "not_required",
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
  }>,
): Promise<void> {
  const { projectId, runnerIds = [], capture } = input;
  const settings = await readRunnerIsolationSettings(
    { projectId, runnerIds },
    db,
  );

  if (capture) {
    if (!requiresIsolation(capture) || settings.admissionState === "active")
      return;
  } else if (
    capture === undefined &&
    settings.admissionState === "prepare" &&
    !settings.platform.policy?.required &&
    !settings.project?.policy?.required &&
    ![...settings.runners.values()].some(({ policy }) => policy?.required)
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
  run: Pick<Run, "flowRevisionId" | "resultContract" | "knowledgeAccess">,
): Promise<void> {
  if (!run.flowRevisionId) refuseUnqualifiedCompanion("inventory");
  const [flow] = await db
    .select({ manifest: flowRevisions.manifest })
    .from(flowRevisions)
    .where(eq(flowRevisions.id, run.flowRevisionId));

  if (!flow) refuseUnqualifiedCompanion("inventory");
  const manifest = parseExecutableStoredFlowManifest(flow.manifest, {
    code: "CONFIG",
    surface: "launch-service",
    manifestLabel: "protected Flow revision",
  });
  const companion = flowCompanionRefusal(
    manifest,
    usesStructuredKnowledgeContext(run),
  );

  if (companion) refuseUnqualifiedCompanion(companion);
}

/** Conservative classification from the exact compiled Flow that owns the workload. */
export function flowCompanionRefusal(
  manifest: FlowYamlV1,
  structuredKnowledge: boolean,
): keyof ProtectedCompanionInventory | null {
  if (manifest.setup) return "flow_setup";
  if (manifest.requirements?.length) return "requirement_probe";

  const graph = compileManifest(manifest);
  const nodes = [...graph.nodes.values()];

  if (
    flowTraversalRequirements(graph).cliActions ||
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
  if (
    manifest.mcps?.length ||
    Object.values(manifest.runner_profiles ?? {}).some(
      (profile) => profile.capabilities?.mcps?.length,
    )
  ) {
    return "selected_mcp";
  }
  for (const node of nodes) {
    const settings = capabilityBearingSettings(node.nodeType, node.settings);
    const selection = normalizeNodeMcps(settings?.mcps);

    if (selection.required.length || selection.additional.length)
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
