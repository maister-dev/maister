import "server-only";

import type { LoadedRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { CompanyAgentExecutionSnapshot } from "@/lib/agents/company-agent-execution-types";
import type { ParsedAgentDefinition } from "@/lib/agents/definition";
import type { StoredIsolationCapture } from "@/lib/db/isolation-storage-types";
import type { Db } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";

import {
  approvedEgressFromSettings,
  hasOnlyOfflineAllowedGrants,
  isApprovedOfflineNetworkPolicy,
  settingsRequireIsolation,
} from "./policy-helpers";
import { projectRunnerIsolation } from "@/lib/acp-runners/isolation-policy";
import {
  loadRunnerIsolationSettings,
  readRunnerIsolationSettings,
} from "@/lib/acp-runners/isolation-settings";
import { assertStandaloneCompanyAgentDefinition } from "@/lib/agents/company-agent-definition";
import { platformAcpRunners } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";

export function companyAgentIsolationUnavailable(): never {
  throw new MaisterError(
    "PRECONDITION",
    "Execution isolation is unavailable for this company launch",
    { details: { reason: "launch_isolation_unavailable" } },
  );
}

export function supportsCompanyAgentIsolationCapture(
  definition: ParsedAgentDefinition | null | undefined,
  installationGrant: boolean,
): boolean {
  if (!definition || definition.kind !== "operational" || installationGrant)
    return false;

  try {
    assertStandaloneCompanyAgentDefinition(definition);

    return true;
  } catch (error) {
    if (error instanceof MaisterError && error.code === "CONFIG") return false;
    throw error;
  }
}

function assertCompanyIsolationSettings(
  settings: LoadedRunnerIsolationSettings,
  runnerId: string,
  capabilityAgent?: string,
): boolean {
  const runner = settings.runners.get(runnerId);
  const required = settingsRequireIsolation(settings, [runnerId]);

  if (settings.admissionState === "prepare") {
    if (required) companyAgentIsolationUnavailable();

    return false;
  }

  if (
    (required && settings.admissionState !== "active") ||
    (required && capabilityAgent !== "codex") ||
    !runner ||
    (required &&
      (Boolean(settings.platform.policy?.hardLimits?.length) ||
        Boolean(runner.policy?.hardLimits?.length)))
  )
    companyAgentIsolationUnavailable();

  return required;
}

/** Build the company isolation placement demand when required; returns null when optional/prepare. */
export async function previewCompanyAgentIsolationDemand(
  db: Db,
  runnerId: string,
  options?: Readonly<{ platformMcp?: boolean }>,
): Promise<StoredIsolationCapture | null> {
  const [settings, runnerRows] = await Promise.all([
    readRunnerIsolationSettings(
      { projectId: null, runnerIds: [runnerId] },
      db,
    ),
    db
      .select({ capabilityAgent: platformAcpRunners.capabilityAgent })
      .from(platformAcpRunners)
      .where(eq(platformAcpRunners.id, runnerId))
      .limit(1),
  ]);
  const capabilityAgent = runnerRows[0]?.capabilityAgent;
  const required = assertCompanyIsolationSettings(
    settings,
    runnerId,
    capabilityAgent,
  );
  if (!required || !capabilityAgent) return null;

  const useCompanyMcp = options?.platformMcp === true;
  const egress = approvedEgressFromSettings(settings, runnerId);
  const { isolationDecision } = projectRunnerIsolation(
    { id: runnerId, capabilityAgent },
    "default",
    {
      settings,
      authority: {
        kind: "company",
        ownerId: "preflight",
        authorityDigest: contentDigest({
          kind: "company-preflight.v1",
          runnerId,
          platformMcp: useCompanyMcp,
        }),
        grants: {
          ...(useCompanyMcp ? { mcpIds: ["maister"] } : {}),
          ...(egress
            ? {
                serviceIds: egress.serviceIds,
                destinationIds: egress.destinationIds,
              }
            : {}),
        },
      },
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
  );

  if (
    !isolationDecision ||
    !isolationDecision.required ||
    !hasOnlyOfflineAllowedGrants(isolationDecision.policy) ||
    !isApprovedOfflineNetworkPolicy(isolationDecision.policy)
  )
    companyAgentIsolationUnavailable();

  return { slots: [isolationDecision], workspace: null };
}

/** Block unsupported protection before placement refreshes supervisor readiness. */
export async function preflightCompanyAgentIsolation(
  db: Db,
  runnerId: string,
): Promise<void> {
  await previewCompanyAgentIsolationDemand(db, runnerId);
}

/** Freeze the slot decision with the reviewed company assignment and exact runner. */
export async function captureCompanyAgentIsolation(
  tx: Db,
  input: Readonly<{
    runner: Pick<RunnerSnapshot, "id" | "capabilityAgent">;
    snapshot: CompanyAgentExecutionSnapshot;
    definition: ParsedAgentDefinition;
    installationGrant: boolean;
  }>,
): Promise<StoredIsolationCapture | null> {
  const { runner, snapshot, definition, installationGrant } = input;
  const settings = await loadRunnerIsolationSettings(
    { projectId: null, runnerIds: [runner.id] },
    tx,
  );

  const required = assertCompanyIsolationSettings(
    settings,
    runner.id,
    runner.capabilityAgent,
  );

  if (settings.admissionState === "prepare") return null;
  if (
    required &&
    !supportsCompanyAgentIsolationCapture(definition, installationGrant)
  )
    companyAgentIsolationUnavailable();

  const useCompanyMcp = required && definition.platformMcp === true;
  const egress = required
    ? approvedEgressFromSettings(settings, runner.id)
    : undefined;

  const { isolationDecision } = projectRunnerIsolation(
    runner,
    "default",
    {
      settings,
      authority: {
        kind: "company",
        ownerId: snapshot.owner.companyId,
        authorityDigest: contentDigest(snapshot),
        grants: {
          ...(useCompanyMcp ? { mcpIds: ["maister"] } : {}),
          ...(egress
            ? {
                serviceIds: egress.serviceIds,
                destinationIds: egress.destinationIds,
              }
            : {}),
        },
      },
      workload: {
        ...(useCompanyMcp && { approvedMcpIds: ["maister"] }),
        demand: {
          workspace: "none",
          ...(required && egress ? {} : { network: "none" }),
          ...(useCompanyMcp && { requiredGrants: { mcpIds: ["maister"] } }),
        },
      },
    },
    "none",
  );

  if (
    !isolationDecision ||
    isolationDecision.required !== required ||
    !hasOnlyOfflineAllowedGrants(isolationDecision.policy) ||
    !isApprovedOfflineNetworkPolicy(isolationDecision.policy) ||
    (!required && isolationDecision.policy.network !== "none")
  )
    companyAgentIsolationUnavailable();

  return { slots: [isolationDecision], workspace: null };
}
