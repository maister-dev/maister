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
  return evidence !== null && evidence.runnerRevision === runnerRevision &&
    evidence.effectiveProfileDigest === effectiveProfileDigest;
}
