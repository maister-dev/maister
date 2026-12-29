import { CAPABILITY_PROFILE_V2 } from "./execution-host-address.ts";
import catalog from "./execution-host-operations.json" with { type: "json" };

export const MAX_HOST_OPERATIONS = 128;
export const { workloadVariants, connectorCapabilities, operations: operationCatalog } = catalog;
export const EXECUTION_ISOLATION = catalog.additionalWorkloadVariants.isolationCapabilities.token;

export function negotiatedExecutionIsolation(effective: readonly string[]): boolean {
  return effective.includes("capabilities") && effective.includes(CAPABILITY_PROFILE_V2) &&
    effective.includes(EXECUTION_ISOLATION);
}
export const WORKSPACE_GIT_RECOVERY =
  catalog.additionalWorkloadVariants.gitRecovery.token;
export const WORKSPACE_ANSWER_FILES =
  catalog.additionalWorkloadVariants.answerFiles.token;
export const WORKSPACE_INTEGRITY =
  catalog.workloadVariants.sendWorkspaceIntegrityCommand.token;
export const WORKSPACE_RETAINED_DIAGNOSTIC =
  catalog.additionalWorkloadVariants.retainedDiagnostic.token;
export const WORKSPACE_RETAINED_BRANCH_UPDATE =
  catalog.additionalWorkloadVariants.retainedBranchUpdate.token;
export const WORKSPACE_PREPARE_BRANCH =
  catalog.additionalWorkloadVariants.prepareBranch.token;
export const WORKSPACE_PREPARE_COMPANY =
  catalog.additionalWorkloadVariants.prepareCompany.token;
export const COMPANY_EXECUTION =
  catalog.workloadVariants.applyCompanyBinding.token;
const variants = [
  ...Object.entries(workloadVariants),
  ["capabilities", { token: CAPABILITY_PROFILE_V2, required: false }] as const,
  ...Object.values(catalog.additionalWorkloadVariants).map((variant) => [variant.method, variant] as const),
];
export const workloadTokens = [...new Set(variants.map(([, variant]) => variant.token))];

export type OperationProfile = Readonly<{
  supportedWireVersions: readonly number[];
  operations: readonly string[];
}>;

type Negotiation = Readonly<{
  negotiatedWireVersion: number;
  effectiveOperations: readonly string[];
}>;

/** A variant never authorizes its method. A required variant also gates the method itself. */
export function intersectOperations(
  supported: readonly string[],
  advertised: readonly string[],
): string[] {
  const common = new Set(supported.filter((name) => advertised.includes(name)));
  for (const [method, { token, required }] of variants) {
    if (required && !common.has(token)) common.delete(method);
  }
  // Several independent methods can require the same capability.
  for (const token of workloadTokens) {
    if (!variants.some(([method, variant]) => variant.token === token && common.has(method)))
      common.delete(token);
  }
  return [...common];
}

export function intersectWorkloadProfile(
  artifact: OperationProfile,
  workload: OperationProfile,
): OperationProfile | null {
  const supportedWireVersions = artifact.supportedWireVersions.filter(
    (version) => workload.supportedWireVersions.includes(version),
  );
  if (!supportedWireVersions.length) return null;
  return {
    supportedWireVersions,
    operations: intersectOperations(artifact.operations, workload.operations),
  };
}

export function validNegotiation(offered: Negotiation, selected: Negotiation): boolean {
  const chosen = selected.effectiveOperations;
  return selected.negotiatedWireVersion === offered.negotiatedWireVersion &&
    chosen.length <= MAX_HOST_OPERATIONS &&
    intersectOperations(offered.effectiveOperations, chosen).length === chosen.length &&
    new Set(chosen).size === chosen.length;
}
