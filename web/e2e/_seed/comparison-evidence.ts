import type { EvidenceSource } from "@/lib/agent-conversations/source";
import type { ConversationEnvelope } from "@/lib/agent-conversations/inputs";

import { randomUUID } from "node:crypto";

import { computeRetainedResultDigest } from "@/lib/run-results/retained-result-digest";
import { completeTask } from "@/lib/services/task-completion";

import {
  agentCompletionFixture,
  seedAcceptedReport,
  type seedCompletedAgentAttempt,
} from "../../test-support/agent-completion";
import { insertAssignedTask } from "../../test-support/assigned-task";

type Database = Parameters<typeof seedCompletedAgentAttempt>[0];
type Anchor = Awaited<ReturnType<typeof seedCompletedAgentAttempt>>;
const corrected = "Added deployment verification.";

async function feedbackMessage(
  database: Database,
  runId: string,
  userId: string,
  content: string,
) {
  await database.pool.query(
    `INSERT INTO run_messages(id,run_id,sequence,role,sender_user_id,content,delivery)
      VALUES($1,$2,1,'user',$3,$4,'prompted')`,
    [randomUUID(), runId, userId, content],
  );
}

/** Use the same primary for both revisions. Only the result after the review is accepted. */
async function reviewedReport(
  database: Database,
  anchor: Anchor,
  feedback: string,
) {
  const { projectId, userId, agentLinkId, agentId } = anchor;
  const taskId = randomUUID();
  const primary = { ...anchor.primary, taskId, taskNumber: 3 };
  const { insertDirectPrimaryAgentRun, insertAgentRunResultRow } =
    agentCompletionFixture(database);

  await insertAssignedTask(database.db, {
    id: taskId,
    projectId,
    number: primary.taskNumber,
    title: "Review deployment readiness",
    prompt: "Document verification of deployment.",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: agentLinkId,
    targetRevision: 1,
    targetSource: "explicit",
  });
  const runId = await insertDirectPrimaryAgentRun(primary);
  const report = {
    runId,
    contract: primary.contract,
    schemaSha256: primary.contractSha256,
    producerRef: agentId,
  };
  const original = {
    schemaVersion: 1,
    outcome: "complete",
    summary: "Deployment report",
    work: { summary: "Described the deployment process.", changedPaths: [] },
    verification: { reportedChecks: [] },
    limitations: [],
  };

  await insertAgentRunResultRow({ ...report, revision: 1, value: original });
  await feedbackMessage(database, runId, userId, feedback);
  const revision = {
    ...report,
    revision: 2,
    value: { ...original, work: { ...original.work, summary: corrected } },
  };

  await insertAgentRunResultRow(revision);
  await completeTask(
    taskId,
    projectId,
    {
      expectedRevision: 1,
      actor: { type: "user", id: userId },
      nonCodeAcceptance: {
        runId,
        targetRevision: 1,
        resultRevision: revision.revision,
        resultSha256: computeRetainedResultDigest(revision),
      },
    },
    database.db,
  );

  return { runId, taskId };
}

export async function comparisonEvidence(database: Database, anchor: Anchor) {
  const { userId, projectId, runnerId, agentId, agentLinkId } = anchor;
  const assignment = {
    memberId: userId,
    projectId,
    runnerId,
    slug: anchor.primary.slug,
    reportAgentId: agentId,
    reportLinkId: agentLinkId,
  };
  const feedback = [
    "Deployment verification missing.",
    "Deployment verification missing.",
    "Include deployment verification in the next report revision.",
  ];
  const second = await seedAcceptedReport(database, assignment, 2);

  await feedbackMessage(database, anchor.runId, userId, feedback[0]);
  await feedbackMessage(database, second.runId, userId, feedback[1]);
  const third = await reviewedReport(database, anchor, feedback[2]);
  const pairs = [anchor, second, third].map(({ taskId, runId }) => ({
    taskId,
    runId,
  }));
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
    "The accepted report included deployment verification after review. It is a counterexample to the claim that verification was always missing.";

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
    const result = sources.find(
      (s) =>
        s.taskId === third.taskId &&
        s.runId === third.runId &&
        s.kind === "result" &&
        s.revision === "2" &&
        s.provenance === "accepted_revision" &&
        s.excerpt?.includes(corrected),
    );

    if (!result)
      throw new Error("Missing authorized revision 2 for the reviewed Run");
    facts.push({
      text: corrected,
      citations: [{ handle: result.handle, span: null }],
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
