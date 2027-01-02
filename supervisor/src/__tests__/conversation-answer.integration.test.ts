import { expect, it, vi } from "vitest";
import { z } from "zod";

import { modelCatalogCache } from "../model-catalog/cache";

import {
  exerciseConversationAcp,
  exerciseConversationAnswer,
} from "./_fixtures/conversation-acp";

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

const reviews = [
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
    selectedRun: "R3",
    finding: "F2",
    recordedAt: "2026-06-01T14:00:00Z",
    excerpt: "Include deployment verification in the next report revision.",
  },
];
const revision = {
  kind: "result",
  handle: "E17",
  selectedTask: "T3",
  selectedRun: "R3",
  provenance: "accepted_revision",
  recordedAt: "2026-06-01T14:01:00Z",
  excerpt: JSON.stringify({ work: "Added deployment verification." }),
};

it.each([
  ["Was verification always missing?", "counterexample"],
  ["Всегда ли проверка отсутствовала?", "контрпример"],
])(
  "the controlled comparison cites the matching later result for %s",
  async (question, conclusion) => {
    const sources = [
      ...reviews,
      { ...revision, selectedRun: "R2", handle: "E11" },
      revision,
    ];
    const answer = await scriptedAnswer({
      scope: "comparison",
      question,
      sources,
    });
    const citations = [...reviews, revision].map(({ handle }) => ({
      handle,
      span: null,
    }));

    expect(answer).toMatchObject({
      version: 1,
      facts: [
        ...reviews.map(({ excerpt }) => excerpt),
        "Added deployment verification.",
      ].map((text, index) => ({
        text,
        citations: [citations[index]],
      })),
      interpretations: [
        { text: expect.stringContaining(conclusion), citations },
      ],
    });
  },
);

it("does not use an earlier or unaccepted report as evidence of a later revision", async () => {
  expect(
    await scriptedAnswer({
      scope: "comparison",
      question: "Was verification always missing?",
      sources: [
        ...reviews,
        { ...revision, recordedAt: "2026-06-01T13:59:00Z" },
        { ...revision, handle: "E18", provenance: "retained_by_closure" },
      ],
    }),
  ).toMatchObject({
    interpretations: [],
    missingEvidence: [expect.any(String)],
  });
});

it("answers only after the real zero-tool ACP gate and never publishes private session metadata", async () => {
  const harvest = vi.spyOn(modelCatalogCache, "setMerged");

  try {
    const { events, aborts, pending, logs, sessionId, acpSessionId, root } =
      await exerciseConversationAcp("conversation_answer");

    expect(aborts).toEqual([]);
    expect(pending).toBe(0);
    expect(
      events.filter((event) => event.type === "session.update"),
    ).toMatchObject([
      {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { text: expect.stringContaining("Report") },
        },
      },
    ]);
    expect(harvest).not.toHaveBeenCalled();
    expect(logs).toContain("acp prompt-sent");
    for (const value of [
      sessionId,
      acpSessionId,
      root,
      "PRIVATE_MODEL_SENTINEL",
      '"len":',
      '"blocks":',
    ])
      expect(logs).not.toContain(value);
  } finally {
    harvest.mockRestore();
  }
});
