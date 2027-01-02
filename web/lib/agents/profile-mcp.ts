import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { CapabilityAgent } from "@/lib/config.schema";
import type { AgentCapabilityProfile } from "@/lib/agents/definition";
import type { EffectiveAgentDefinition } from "@/lib/agents/effective";
import type { AgentMcpServer } from "@/lib/capabilities/agent-map";
import type { AgentMcpTarget } from "@/lib/capabilities/mcp-targets";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import { stat } from "node:fs/promises";
import path from "node:path";

import { and, eq } from "drizzle-orm";
import pino from "pino";

import { assertSafeAgentMaterializationPath } from "@/lib/agents/materialization-manifest";
import { resolveRetainedAgentMcpCatalog } from "@/lib/agents/project-instance-profile";
import { mapProfileToAgentArtifacts } from "@/lib/capabilities/agent-map";
import { withBoundPlatformMcpRecords } from "@/lib/capabilities/bound-platform-mcps";
import {
  loadSelectableCapabilities,
  resolveCapabilityProfile,
} from "@/lib/capabilities/resolver";
import { capabilityImports } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  loadProjectMcpBindings,
  loadProjectMcpOverlays,
} from "@/lib/mcp/binding-service";
import {
  assertRequiredMcpServers,
  gateAndOverlayMcpServers,
} from "@/lib/mcp/materialization-gate";
import { eligibleProjectImport } from "@/lib/project-dependencies/eligible-imports";

const log = pino({
  name: "agents-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function packageSkillMaterializationRoots(
  effective: EffectiveAgentDefinition,
  dbHandle: ExecutionDb | NodePgDatabase,
  projectId: string | null,
): Promise<string[]> {
  const db = dbHandle as ExecutionDb;
  const capabilities = Array.isArray(effective.manifest?.spec?.capabilities)
    ? effective.manifest.spec.capabilities
    : [];
  const roots: string[] = [];

  if (!capabilities.length) return roots;

  const eligible = projectId
    ? new Set<string>(
        (
          await db
            .select({ ref: capabilityImports.capabilityRefId })
            .from(capabilityImports)
            .where(
              and(
                eq(
                  capabilityImports.packageInstallId,
                  effective.packageInstallId,
                ),
                eligibleProjectImport(projectId),
              ),
            )
        ).map((row) => row.ref),
      )
    : null;

  for (const capability of capabilities) {
    if (eligible && !eligible.has(capability.id)) continue;

    try {
      const packageRoot = await assertSafeAgentMaterializationPath(
        effective.installedPath,
        capability.path,
      );
      const root = path.join(packageRoot, capability.path);
      const rootStat = await stat(root);

      if (!rootStat.isDirectory()) {
        throw new MaisterError(
          "CONFIG",
          `agent "${effective.parsed.id}": package install ${effective.packageInstallId} capability ${capability.id} path ${capability.path} is not a directory`,
        );
      }

      roots.push(root);
    } catch (err) {
      if (err instanceof MaisterError) throw err;

      throw new MaisterError(
        "CONFIG",
        `agent "${effective.parsed.id}": package install ${effective.packageInstallId} capability ${capability.id} path ${capability.path} is missing`,
      );
    }
  }

  return roots;
}

// RD7 (ADR-089 rework): resolve the agent's declared capability_profile.mcps
// through the platform/project catalog — same precedence resolver and the
// same exec-trust stdio gate as flow sessions. An empty/absent declaration
// resolves to NO catalog MCPs (the facade is the only injected server) — an
// agent never inherits the project default MCP set implicitly.
export async function resolveAgentProfileMcpServers(args: {
  db: ExecutionDb | NodePgDatabase;
  projectId: string;
  capabilityProfile?: AgentCapabilityProfile;
  frozenTargets?: readonly AgentMcpTarget[];
  requiredMcpRefs?: readonly string[];
  capabilityAgent: string;
  execTrust: "untrusted" | "trusted";
  runId: string;
}): Promise<AgentMcpServer[]> {
  const db = args.db as ExecutionDb;
  const declared = args.capabilityProfile?.mcps ?? [];

  if (declared.length === 0) {
    assertRequiredMcpServers(args.requiredMcpRefs ?? [], [], []);

    return [];
  }

  // ADR-130 (D5): an agent's declared capability_profile.mcps resolve through the
  // SAME binding-aware resolver as flows/scratch — one resolution path.
  const mcpBindings = await loadProjectMcpBindings(args.projectId, db);
  const overlays = args.frozenTargets
    ? await loadProjectMcpOverlays(args.projectId, db)
    : undefined;
  const { catalog, selectedMcpIds } =
    args.frozenTargets && overlays
      ? await resolveRetainedAgentMcpCatalog({
          db,
          projectId: args.projectId,
          refs: declared,
          targets: args.frozenTargets,
          bindings: mcpBindings,
          overlays,
        })
      : {
          catalog: await withBoundPlatformMcpRecords(
            db,
            args.projectId,
            await loadSelectableCapabilities(args.projectId, db),
          ),
          selectedMcpIds: declared,
        };

  if (args.frozenTargets) {
    const withheld = declared.filter((ref) => !selectedMcpIds.includes(ref));
    const missingRequired = withheld.find((ref) =>
      args.requiredMcpRefs?.includes(ref),
    );

    if (missingRequired)
      throw new MaisterError(
        "PRECONDITION",
        `Required agent MCP "${missingRequired}" changed or is unavailable`,
        {
          details: {
            refId: missingRequired,
            reason: "agent_mcp_target_unavailable",
          },
        },
      );
    if (withheld.length)
      log.warn(
        { runId: args.runId, refs: withheld },
        "Captured agent MCP target changed or is unavailable",
      );
  }

  const capabilityAgent = args.capabilityAgent as CapabilityAgent;
  const profile = resolveCapabilityProfile({
    projectId: args.projectId,
    executorAgent: capabilityAgent,
    mcpBindings,
    selectedMcpIds,
    selectedSkillIds: [],
    selectedRuleIds: [],
    selectedRestrictionIds: [],
    planMode: "off",
    catalog,
  });
  const mapped = mapProfileToAgentArtifacts({
    profile,
    agent: capabilityAgent,
  });

  // ADR-130 (W-C/W-E) + ADR-179: the SAME shared gate+overlay pass as the flow
  // and scratch seams (spec §13). platform-trust, exec-trust and adapter
  // transport withholds are persisted to the run-level sink (agent runs carry no
  // node_attempts materialization_plan), then per-binding VALUE overlays apply
  // to the executable set.
  const { mcpServers, withheld } = await gateAndOverlayMcpServers({
    db,
    projectId: args.projectId,
    runId: args.runId,
    overlays,
    supported: profile.supported,
    mcpServers: mapped.mcpServers,
    execTrust: args.execTrust,
    adapter: capabilityAgent,
  });

  if (withheld.length > 0) {
    log.warn(
      {
        runId: args.runId,
        execTrust: args.execTrust,
        withheld: withheld.map((w) => `${w.refId}:${w.reason}`),
      },
      "agent MCP servers withheld (trust/exec-trust/transport) — persisted",
    );
  }

  assertRequiredMcpServers(args.requiredMcpRefs ?? [], mcpServers, withheld);

  return mcpServers;
}
