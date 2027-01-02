import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskDecisionSource } from "@/lib/knowledge-learning/decision-history";
import type { EvidenceWitness } from "./inputs";
import type { EvidenceAnchor, EvidenceItem } from "./source";

import { contentDigest } from "@/lib/evaluations/digest";
import { readAuthorizedTaskDecisions } from "@/lib/knowledge-learning/task-decision-read";
import {
  publicStructuredAskAnswers,
  structuredAskDeclaration,
  versionedStructuredAskSchema,
} from "@/lib/structured-ask";

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** Do not pass internal resume metadata, undeclared fields or attachment IDs to the runner. */
function answer(details: TaskDecisionSource["details"]): string | null {
  const response = details.acceptedResponse;
  const declaration = structuredAskDeclaration(details.optionsRecorded);

  if (declaration !== undefined) {
    const form = versionedStructuredAskSchema.safeParse(declaration);
    const visible =
      form.success && publicStructuredAskAnswers(form.data, response);

    if (!visible || visible.hasHiddenValues) return null;

    return JSON.stringify(visible.response.answers);
  }
  if (typeof response === "boolean" || typeof response === "number")
    return String(response);

  return text(response);
}

function decisionItem(source: TaskDecisionSource): EvidenceItem | null {
  const {
    kind,
    source_id: id,
    occurred_at: recordedAt,
    details,
    href,
  } = source;
  const sourceId = kind + ":" + id;

  if (sourceId.length > 256) return null;
  const common = {
    sourceId,
    recordedAt,
    href,
    revision: contentDigest(source),
    recordedRationale: false,
  };

  if (kind === "choice") {
    const author = text(details.answeredBy);
    const response = answer(details);
    const reason = text(details.rationale);

    return {
      ...common,
      kind: "human_answer",
      author,
      label: "human_answer",
      provenance: "recorded_answer",
      excerpt: [text(details.question), response, reason]
        .filter(Boolean)
        .join("\n"),
      recordedRationale: !!author && !!reason,
      rationaleText: reason ?? undefined,
      limitation: response === null ? "response_unavailable" : null,
    };
  }
  if (kind === "comment" || kind === "message") {
    return {
      ...common,
      kind: "review",
      author: text(details.actorId),
      label: "review_feedback",
      provenance: kind === "comment" ? "review_comment" : "user_message",
      excerpt: text(details.body),
    };
  }
  if (kind !== "attempt") return null;
  const author = text(details.requester) ?? text(details.actorId);
  const reason = text(details.reason);

  // A rework receipt may include only a summary. Only a manual review's
  // explicit additional note can support a rationale citation.
  return {
    ...common,
    kind: "correction",
    author,
    label: "rework",
    provenance: "rework_evidence",
    excerpt: reason ?? text(details.status),
    recordedRationale: !!author && !!reason && details.kind === undefined,
    limitation: reason === null ? "rationale_unavailable" : null,
  };
}

export async function decisionEvidence(
  db: Db,
  anchor: EvidenceAnchor,
  selected?: readonly EvidenceWitness[],
): Promise<EvidenceItem[]> {
  const witnesses = selected?.filter(
    (item) =>
      item.runId === anchor.runId &&
      item.taskId === anchor.taskId &&
      /^(?:choice|comment|message|attempt):/.test(item.sourceId) &&
      ["human_answer", "review", "correction"].includes(item.kind),
  );

  if (witnesses?.length === 0) return [];
  const authorized = await readAuthorizedTaskDecisions(
    db,
    anchor,
    witnesses?.map((item) => item.sourceId),
  );

  if (!authorized) return [];
  const { sources, restrictions } = authorized;
  const entries = sources.map(decisionItem).filter((entry) => entry !== null);

  return entries
    .filter(
      (item) =>
        entries.filter((other) => other.sourceId === item.sourceId).length ===
          1 &&
        (!witnesses ||
          witnesses.some(
            (witness) =>
              witness.sourceId === item.sourceId &&
              witness.kind === item.kind &&
              witness.revision === item.revision,
          )),
    )
    .map((item) => ({ ...item, restrictions }));
}
