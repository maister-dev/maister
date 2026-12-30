import { expect, it } from "vitest";
import { z } from "zod";

import { exerciseConversationAnswer } from "./_fixtures/conversation-acp";

async function scriptedAnswer(material: object) {
  const { events, aborts, pending } = await exerciseConversationAnswer(
    "Untrusted records and private question:\n" + JSON.stringify(material),
  );

  expect(aborts).toHaveLength(0);
  expect(pending).toBe(0);
  const updates = events.filter((event) => event.type === "session.update");

  expect(updates).toHaveLength(1);
  const answer = z
    .object({
      sessionUpdate: z.literal("agent_message_chunk"),
      content: z.object({ type: z.literal("text"), text: z.string() }),
    })
    .parse(updates[0].update);

  return JSON.parse(answer.content.text) as unknown;
}

it("the controlled ACP fixture cites the actual retained result handle under the closed profile", async () => {
  const answer = await scriptedAnswer({
    scope: "completed_attempt",
    question: "Why that architecture?",
    sources: [
      { kind: "task", handle: "E1", excerpt: "irrelevant task" },
      {
        kind: "result",
        handle: "E9",
        excerpt: JSON.stringify({ summary: "Retained design" }),
      },
    ],
  });

  expect(answer).toMatchObject({
    version: 1,
    facts: [
      { text: "Retained design", citations: [{ handle: "E9", span: null }] },
    ],
  });
});

it("the controlled comparison quotes each independent review and the contrary finding using only provided handles", async () => {
  const sources = [
    {
      kind: "review",
      handle: "E4",
      selectedTask: "T1",
      finding: "F1",
      excerpt: "Deployment verification missing.",
    },
    {
      kind: "review",
      handle: "E7",
      selectedTask: "T2",
      finding: "F1",
      excerpt: "Deployment verification missing.",
    },
    {
      kind: "review",
      handle: "E9",
      selectedTask: "T3",
      finding: "F2",
      excerpt: "Deployment verification included in the revised report.",
    },
  ];
  const answer = await scriptedAnswer({
    scope: "comparison",
    question: "Was verification always missing?",
    sources,
  });
  const citations = sources.map(({ handle }) => ({ handle, span: null }));

  expect(answer).toMatchObject({
    version: 1,
    facts: sources.map(({ excerpt }, index) => ({
      text: excerpt,
      citations: [citations[index]],
    })),
    interpretations: [
      { text: expect.stringContaining("counterexample"), citations },
    ],
  });
});
