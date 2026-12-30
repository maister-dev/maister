import { expect, it } from "vitest";
import { z } from "zod";

import { exerciseConversationAnswer } from "./_fixtures/conversation-acp";

it("the controlled ACP fixture cites the actual retained result handle under the closed profile", async () => {
  const material = {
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
  };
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

  expect(JSON.parse(answer.content.text)).toMatchObject({
    version: 1,
    facts: [
      { text: "Retained design", citations: [{ handle: "E9", span: null }] },
    ],
  });
});
