import type { EvidenceSource } from "@/lib/agent-conversations/source";
import type { ConversationEnvelope } from "@/lib/agent-conversations/inputs";

import { randomUUID } from "node:crypto";

import {
  seedAcceptedReport,
  type seedCompletedAgentAttempt,
} from "../../test-support/agent-completion";

export async function comparisonEvidence(
  database: Parameters<typeof seedCompletedAgentAttempt>[0],
  anchor: Awaited<ReturnType<typeof seedCompletedAgentAttempt>>,
) {
  const { userId, projectId, runnerId, agentId, agentLinkId } = anchor;
  const assignment = {
    memberId: userId,
    projectId,
    runnerId,
    slug: anchor.primary.slug,
    reportAgentId: agentId,
    reportLinkId: agentLinkId,
  };
  const examples = [
    anchor,
    await seedAcceptedReport(database, assignment, 2),
    await seedAcceptedReport(
      database,
      assignment,
      3,
      "Added deployment verification.",
    ),
  ];
  const pairs = examples.map(({ taskId, runId }) => ({ taskId, runId }));
  const feedback = [
    "Deployment verification missing.",
    "Deployment verification missing.",
    "Deployment verification included in the revised report.",
  ];

  for (const [index, pair] of pairs.entries()) {
    await database.pool.query(
      `INSERT INTO run_messages(id,run_id,sequence,role,sender_user_id,content,delivery)
      VALUES($1,$2,1,'user',$3,$4,'prompted')`,
      [randomUUID(), pair.runId, userId, feedback[index]],
    );
  }
  const to = Math.floor(Date.now() / 60_000) * 60_000 + 60_000;
  const scope = {
    kind: "comparison" as const,
    pairs,
    from: new Date(to - 14 * 86400000).toISOString(),
    to: new Date(to).toISOString(),
  };
  const envelope: ConversationEnvelope = {
    version: 1,
    kind: "new",
    scope,
    question: "Was deployment verification consistently missing?",
    references: [],
  };
  const reason =
    "The revised report is a counterexample. The finding does not apply to every task.";

  function answer(sources: readonly EvidenceSource[]) {
    const facts = pairs.map(({ runId }, index) => {
      const source = sources.find(
        (item) =>
          item.kind === "review" &&
          item.runId === runId &&
          item.excerpt === feedback[index],
      );

      if (!source)
        throw new Error("Missing review for one of the selected attempts");

      return {
        text: feedback[index],
        citations: [{ handle: source.handle, span: null }],
      };
    });

    return {
      version: 1,
      facts,
      interpretations: [
        { text: reason, citations: facts.flatMap((f) => f.citations) },
      ],
      rationale: [],
      suggestions: [],
      missingEvidence: ["No independent deployment check was retained."],
      generalAdvice: null,
      clarification: null,
    };
  }

  return { feedback, reason, pairs, answerId: "", answer, envelope };
}
