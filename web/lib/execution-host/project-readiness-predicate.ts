import { missingProjectRunOperations } from "../../../runtime/execution-host-control";
import { PROJECT_RUNNER_CHECK_CAPABILITY } from "../../../runtime/execution-host-runner-check";

export function supportsRunnerCheck(operations: readonly string[]): boolean {
  return (
    operations.includes("checkProjectRunner") &&
    operations.includes(PROJECT_RUNNER_CHECK_CAPABILITY)
  );
}

export function runnerTransportRefusal(operations: readonly string[]) {
  if (!supportsRunnerCheck(operations))
    return "runner_check_unsupported" as const;
  if (missingProjectRunOperations(operations).length)
    return "host_transport_operations_unavailable" as const;

  return null;
}

type ProjectReadinessEvidence = Readonly<{
  runnerRevision: string;
  effectiveProfileDigest: string;
}>;

/** Callers scope these rows to the current grant, workload observation and unexpired witness. */
export function matchesProjectRunnerEvidence(
  evidence: ProjectReadinessEvidence | null,
  runnerRevision: string,
  effectiveProfileDigest: string,
): boolean {
  return (
    evidence !== null &&
    evidence.runnerRevision === runnerRevision &&
    evidence.effectiveProfileDigest === effectiveProfileDigest
  );
}
