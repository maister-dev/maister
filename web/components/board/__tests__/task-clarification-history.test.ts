import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { TaskClarificationHistory } from "@/components/board/task-clarification-history";

const agentFields = {
  originKind: "agent_run" as const,
  requesterUserId: null,
  recipientUserId: null,
  reason: null,
  answerFormat: null,
  blocking: false,
  cancelReason: null,
};

describe("TaskClarificationHistory", () => {
  it("links the active question to its run and orders retained answers", () => {
    const html = renderToStaticMarkup(
      createElement(TaskClarificationHistory, {
        awaitingClarification: true,
        history: [
          {
            ...agentFields,
            id: "open",
            seq: 4,
            activeQuestion: true,
            question: "Which environment?",
            answer: null,
            answeredAt: null,
            supersededAt: null,
            sourceHitlRequestId: "hitl-4",
            originRunId: "run-4",
            originAgentId: "agent-4",
            reTriggerMode: "agent",
            status: "open",
          },
          {
            ...agentFields,
            id: "later",
            seq: 2,
            question: "Second?",
            answer: { target: "production" },
            answeredAt: new Date("2026-07-13T12:00:00.000Z"),
            supersededAt: null,
            sourceHitlRequestId: "hitl-2",
            originRunId: "run-2",
            originAgentId: "agent-2",
            reTriggerMode: "agent",
            status: "answered",
          },
          {
            ...agentFields,
            id: "first",
            seq: 1,
            question: "First?",
            answer: { target: "staging" },
            answeredAt: new Date("2026-07-13T11:00:00.000Z"),
            supersededAt: null,
            sourceHitlRequestId: "hitl-1",
            originRunId: "run-1",
            originAgentId: "agent-1",
            reTriggerMode: "agent",
            status: "answered",
          },
          {
            ...agentFields,
            id: "superseded",
            seq: 3,
            question: "Do not render?",
            answer: { target: "obsolete" },
            answeredAt: new Date("2026-07-13T13:00:00.000Z"),
            supersededAt: new Date("2026-07-13T14:00:00.000Z"),
            sourceHitlRequestId: "hitl-3",
            originRunId: "run-3",
            originAgentId: "agent-3",
            reTriggerMode: "agent",
            status: "superseded",
          },
        ],
        labels: {
          answer: "Answer",
          openRun: "Open run",
          awaiting: "Awaiting clarification",
          question: "Question",
          title: "Clarifications",
        },
      }),
    );

    expect(html).toContain('data-testid="task-awaiting-clarification"');
    expect(html).toContain("Which environment?");
    expect(html).toContain('href="/runs/run-4"');
    expect(html).toContain("First?");
    expect(html).toContain("Second?");
    expect(html.indexOf("First?")).toBeLessThan(html.indexOf("Second?"));
    expect(html).not.toContain("Do not render?");
  });
});
