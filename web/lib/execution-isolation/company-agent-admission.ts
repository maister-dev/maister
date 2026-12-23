import "server-only";

import type { LoadedRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { CompanyAgentExecutionSnapshot } from "@/lib/agents/company-agent-execution-types";
import type { ParsedAgentDefinition } from "@/lib/agents/definition";
import type { StoredIsolationCapture } from "@/lib/db/isolation-storage-types";
import type { Db } from "@/lib/execution-host/db";

import { projectRunnerIsolation } from "@/lib/acp-runners/isolation-policy";
import {
  loadRunnerIsolationSettings,
  readRunnerIsolationSettings,
} from "@/lib/acp-runners/isolation-settings";
import { assertStandaloneCompanyAgentDefinition } from "@/lib/agents/company-agent-definition";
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

function assertOptionalCompanyIsolation(
  settings: LoadedRunnerIsolationSettings,
  runnerId: string,
): void {
  const runner = settings.runners.get(runnerId);

  if (
    settings.platform.policy?.required ||
    runner?.policy?.required ||
    (settings.admissionState !== "prepare" &&
      (!runner ||
        Boolean(settings.platform.policy?.hardLimits?.length) ||
        Boolean(runner.policy?.hardLimits?.length)))
  )
    companyAgentIsolationUnavailable();
}

/** Block unsupported protection before placement refreshes supervisor readiness. */
export async function preflightCompanyAgentIsolation(
  db: Db,
  runnerId: string,
): Promise<void> {
  const settings = await readRunnerIsolationSettings(
    { projectId: null, runnerIds: [runnerId] },
    db,
  );

  assertOptionalCompanyIsolation(settings, runnerId);
}

/** Freeze the optional decision with the reviewed company assignment and exact runner. */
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

  assertOptionalCompanyIsolation(settings, runner.id);
  if (settings.admissionState === "prepare") return null;
  if (!supportsCompanyAgentIsolationCapture(definition, installationGrant))
    companyAgentIsolationUnavailable();

  const { isolationDecision } = projectRunnerIsolation(
    runner,
    "default",
    {
      settings,
      authority: {
        kind: "company",
        ownerId: snapshot.owner.companyId,
        authorityDigest: contentDigest(snapshot),
        grants: {},
      },
      workload: { demand: { workspace: "none", network: "none" } },
    },
    "none",
  );

  if (
    !isolationDecision ||
    isolationDecision.required ||
    isolationDecision.policy.network !== "none" ||
    isolationDecision.policy.hardLimits.length > 0
  )
    companyAgentIsolationUnavailable();

  return { slots: [isolationDecision], workspace: null };
}
