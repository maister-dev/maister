import type { AnswerV1 } from "./answer";
import type { ConversationScope } from "./inputs";
import type { EvidenceSource } from "./source";

export type Comparison = Extract<ConversationScope, { kind: "comparison" }>;

const decisions = new Set(["review", "decision", "correction", "human_answer"]);

/** An execution status, missing check or current configuration alone cannot prove a recurring finding. */
function isFinding(source: EvidenceSource): boolean {
  if (!source.excerpt?.trim()) return false;
  if (decisions.has(source.kind)) return !source.limitation;
  if (source.kind === "memory")
    return source.memoryEvidence.includes("applied");

  return (
    !source.limitation &&
    ["result", "check", "diff", "commit"].includes(source.kind)
  );
}

function selectedSources(
  scope: Comparison,
  sources: readonly EvidenceSource[],
) {
  const tasks = new Map(
    scope.pairs.map(({ runId, taskId }) => [runId, taskId]),
  );

  return sources.filter(
    (source) =>
      source.runId &&
      tasks.get(source.runId) === source.taskId &&
      isFinding(source),
  );
}

function taskCount(sources: readonly EvidenceSource[]): number {
  return new Set(sources.map((source) => source.taskId)).size;
}

export function hasIndependentFindings(
  scope: Comparison,
  sources: readonly EvidenceSource[],
): boolean {
  return taskCount(selectedSources(scope, sources)) >= 2;
}

/** Comparison-wide gaps must not replace an individual Run's attachment warning. */
export function sourceLimitations(
  scope: ConversationScope,
  sources: readonly EvidenceSource[],
): string[] {
  const limitations = new Set(
    sources.flatMap((s) => (s.limitation ? [s.limitation] : [])),
  );
  if (sources.some((source) => source.evidenceSubset))
    limitations.add("evidence_subset");
  if (scope.kind === "comparison" && !hasIndependentFindings(scope, sources))
    limitations.add("no_demonstrated_recurrence");
  return [...limitations];
}

/** Validate references structurally. The human can challenge the meaning of a supported interpretation. */
export function supportsComparison(
  scope: Comparison,
  answer: AnswerV1,
  sources: readonly EvidenceSource[],
): boolean {
  const claims = [...answer.interpretations, ...answer.suggestions];

  // A gap by itself makes no claim. Even a facts-only comparison must include
  // the contrary review, though individual quotes can refer to one task.
  if (!claims.length && !answer.facts.length && !answer.rationale.length)
    return true;
  const findings = selectedSources(scope, sources);

  for (const claim of claims) {
    const support = new Set(claim.citations.map((ref) => ref.handle));

    if (taskCount(findings.filter((source) => support.has(source.handle))) < 2)
      return false;
  }
  // Require even conflicting feedback to be represented, without trying to infer sentiment.
  const references = new Set(
    [...claims, ...answer.facts, ...answer.rationale].flatMap((claim) =>
      claim.citations.map((ref) => ref.handle),
    ),
  );

  return findings.every(
    (source) => !decisions.has(source.kind) || references.has(source.handle),
  );
}
