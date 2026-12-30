// @vitest-environment jsdom

import type { Root } from "react-dom/client";
import type { ConversationScope } from "@/lib/agent-conversations/inputs";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { AgentConversation } from "../agent-conversation";
import { ConversationComposer } from "../conversation-composer";

vi.mock("@/components/attention/attention-stream-provider", () => ({
  useSharedAttentionStream: () => ({ pageTick: 0 }),
}));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () =>
    Object.assign((key: string) => key, { has: () => true }),
}));

const base = "/projects/one/agents/fixture%3Aauthor";
const endpoint = "/api" + base + "/conversations";
const scope = {
  kind: "completed_attempt",
  taskId: "task",
  runId: "original",
} as const;
const profile = {
  agentId: "fixture:author",
  runnerId: "runner",
  model: "model",
  personaOrigin: "package",
  definitionRevision: "r17",
  restrictions: ["no_tools"],
};
const source = {
  handle: "E1",
  kind: "result",
  label: "Task report",
  revision: "7",
  taskId: "task",
  runId: "original",
  truncated: false,
};
const preview = {
  profile,
  proof: "proof",
  digest: "digest",
  expiresAt: "2099-01-01T00:00:00Z",
  sources: [source],
  limitations: ["Review unavailable"],
};

function detail(version: string, disposition: string) {
  return {
    conversation: {
      conversationId: "private",
      label: "Private",
      version,
      agentId: profile.agentId,
      attachmentState: "attached",
      readOnly: false,
    },
    actions: disposition === "answered" ? ["append", "archive"] : [],
    turns: {
      items: [
        {
          question: "What happened?",
          profile,
          scope,
          sources: [source],
          limitations: [],
          actions: [],
          ordinal: 1,
          createdAt: "2026-04-23T00:00:00Z",
          receipt: {
            turnId: "turn",
            runStatus: "Done",
            disposition,
            released: true,
            stopRequested: false,
          },
          answer: {
            version: 1,
            facts: [
              {
                text: "Retained report",
                citations: [{ handle: "E1", span: null }],
              },
            ],
            rationale: [],
            interpretations: [],
            suggestions: [],
            missingEvidence: [],
          },
        },
      ],
      nextCursor: null,
    },
  };
}

let stream: Events;

class Events extends EventTarget {
  close = vi.fn();
  constructor(readonly url: string) {
    super();
    stream = this;
  }
}
let root: Root;
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchMock.mockReset());
  vi.stubGlobal("EventSource", Events);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

async function click(testId: string) {
  const button = document.querySelector<HTMLButtonElement>(
    `[data-testid="${testId}"]`,
  );

  expect(button).toBeTruthy();
  await act(async () => button!.click());
}

it("keeps a follow-up bound to one thread and wipes the draft and sources immediately on revocation", async () => {
  const next = detail("3", "answered");

  next.conversation.conversationId = "other";
  fetchMock
    .mockResolvedValueOnce(Response.json(detail("2", "answered")))
    .mockResolvedValueOnce(Response.json(preview))
    .mockResolvedValueOnce(Response.json(next))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "private" }),
    ),
  );
  await type("Follow up one");
  await click("conversation-preview");
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
    conversationId: "private",
    kind: "append",
    expectedVersion: "2",
    question: "Follow up one",
    scope,
    references: [],
  });
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "other" }),
    ),
  );
  expect(document.querySelector("textarea")?.value).toBe("");
  expect(document.body.textContent).not.toContain("Review unavailable");
  await type("Confidential draft");
  await act(async () => {
    stream.dispatchEvent(
      new MessageEvent("conversation.reset", {
        data: JSON.stringify({ version: "3", reason: "authority_resync" }),
      }),
    );
  });
  expect(document.querySelector("textarea")).toBeNull();
  expect(document.body.textContent).not.toContain("Retained report");
});

it("keeps a task exception private, offers the authorized task link and starts clean follow-ups", async () => {
  const thread = detail("4", "answered");
  const [item] = thread.turns.items;
  const protectedTurn = {
    ...item,
    scope: { ...scope, taskException: true },
    actions: ["preview_change"],
    answer: {
      ...item.answer,
      suggestions: [{ text: "Treat it as permanent", citations: [] }],
    },
  };
  const marked = {
    ...thread,
    turns: {
      ...thread.turns,
      items: [
        { ...protectedTurn, taskHref: "/projects/one/tasks/42" },
        {
          ...protectedTurn,
          ordinal: 2,
          receipt: { ...item.receipt, turnId: "second" },
          taskHref: "/projects/other/tasks/42",
        },
      ],
    },
  };

  fetchMock
    .mockResolvedValueOnce(Response.json(marked))
    .mockResolvedValueOnce(Response.json(preview));
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "private" }),
    ),
  );
  const [visible, anotherProject] = document.querySelectorAll(
    '[data-testid="conversation-turn"]',
  );

  expect(visible.textContent).toContain("taskException");
  expect(visible.textContent).toContain("Retained report");
  expect(visible.textContent).not.toContain("Treat it as permanent");
  expect(visible.querySelector("a")?.getAttribute("href")).toBe(
    "/projects/one/tasks/42",
  );
  expect(anotherProject.querySelector("a")).toBeNull();
  expect(
    visible.querySelector('[data-testid="conversation-change-open"]'),
  ).toBeNull();
  await type("What about the next task?");
  await click("conversation-preview");
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
    conversationId: "private",
    kind: "append",
    expectedVersion: "4",
    question: "What about the next task?",
    scope,
    references: [],
  });
});

it("archives only an authorized idle version and offers a separate reopen without sending", async () => {
  const archived = detail("5", "answered");

  archived.actions = ["reopen"];
  archived.conversation.readOnly = true;
  fetchMock
    .mockResolvedValueOnce(Response.json(detail("4", "answered")))
    .mockResolvedValueOnce(Response.json(archived.conversation))
    .mockResolvedValueOnce(Response.json(archived));
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "private" }),
    ),
  );
  await click("conversation-archive");
  expect(fetchMock.mock.calls[1][0]).toBe(endpoint + "/private");
  expect(fetchMock.mock.calls[1][1]?.method).toBe("PATCH");
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
    action: "archive",
    expectedVersion: "4",
  });
  expect(
    document.querySelector('[data-testid="conversation-reopen"]'),
  ).not.toBeNull();
  expect(document.querySelector("textarea")).toBeNull();
});

async function type(value: string) {
  const field = document.querySelector("textarea")!;

  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("opens the authorized source for the cited turn and never substitutes a newer revision", async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(detail("2", "answered")))
    .mockResolvedValueOnce(
      Response.json({
        ...source,
        excerpt: "Retained report",
        memoryEvidence: [],
        href: null,
        provenance: "accepted_revision",
        sha256: "e".repeat(64),
        author: null,
        recordedAt: null,
        limitation: null,
        range: null,
      }),
    );
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "private" }),
    ),
  );
  await click("conversation-citation");
  expect(fetchMock.mock.calls[1][0]).toBe(
    endpoint + "/private/turns/turn/sources/E1",
  );
  const view = document.querySelector('[data-testid="conversation-source"]');

  expect(view?.textContent).toContain("Retained report");
  expect(view?.textContent).toContain("accepted_revision");
  expect(view?.querySelector("code")?.textContent).toBe("7");
  expect(view?.querySelector("a")).toBeNull();
});

it("offers the exact configuration even when no claim cites it and compares only recorded model values", async () => {
  const thread = detail("2", "answered");

  thread.turns.items[0].sources.push({
    ...source,
    handle: "E2",
    kind: "configuration",
  });
  fetchMock.mockResolvedValueOnce(Response.json(thread)).mockResolvedValueOnce(
    Response.json({
      ...source,
      handle: "E2",
      kind: "configuration",
      provenance: "launch_configuration",
      memoryEvidence: [],
      excerpt: JSON.stringify({ configuredModel: "older" }),
    }),
  );
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "private" }),
    ),
  );
  await click("conversation-source-E2");
  expect(fetchMock.mock.calls[1][0]).toBe(
    endpoint + "/private/turns/turn/sources/E2",
  );
  expect(document.body.textContent).toContain("modelChange");
});

it.each([
  ["available", "injected"],
  ["available", "consulted", "applied"],
])(
  "labels only witnessed memory states and avoids causal claims (%s)",
  async (...states: string[]) => {
    const thread = detail("2", "answered");

    thread.turns.items[0].sources[0].kind = "memory";
    fetchMock
      .mockResolvedValueOnce(Response.json(thread))
      .mockResolvedValueOnce(
        Response.json({
          ...source,
          kind: "memory",
          provenance: "vault_manifest",
          memoryEvidence: states,
          excerpt: "Verified memory revision",
        }),
      );
    await act(async () =>
      root.render(
        createElement(AgentConversation, { base, conversationId: "private" }),
      ),
    );
    await click("conversation-citation");
    const labels = [
      ...document.querySelectorAll(
        '[data-testid="conversation-memory-evidence"] li',
      ),
    ].map((item) => item.textContent);

    expect(labels).toEqual(states.map((s) => "memory." + s));
    expect(document.body.textContent).toContain("memoryCausality");
  },
);

it("binds a one-time exception to its preview and never offers it on unrelated scopes", async () => {
  const sent = vi.fn();
  const control = () =>
    document.querySelector<HTMLInputElement>(
      '[data-testid="conversation-task-exception"] input',
    );

  for (const selection of [
    { kind: "general" },
    { kind: "memory", noteId: "note", revisionId: "rev" },
    {
      kind: "comparison",
      pairs: [{ taskId: "task", runId: "original" }],
      from: "2026-04-01T00:00:00Z",
      to: "2026-04-15T00:00:00Z",
    },
  ] satisfies ConversationScope[]) {
    await act(async () =>
      root.render(
        createElement(ConversationComposer, {
          base,
          scope: selection,
          onSent: sent,
        }),
      ),
    );
    expect(control()).toBeNull();
  }
  await act(async () =>
    root.render(
      createElement(ConversationComposer, { base, scope, onSent: sent }),
    ),
  );
  fetchMock
    .mockResolvedValueOnce(Response.json(preview))
    .mockResolvedValueOnce(Response.json(preview))
    .mockResolvedValueOnce(
      Response.json({
        ...preview,
        taskException: true,
        proof: "private-proof",
      }),
    )
    .mockResolvedValueOnce(Response.json({ conversationId: "private" }));
  await type("This deviation is for this task only.");
  await click("conversation-preview");
  expect(control()?.checked).toBe(false);
  await act(async () => control()!.click());
  expect(
    document.querySelector('[data-testid="conversation-send"]'),
  ).toBeNull();
  await click("conversation-preview");
  expect(
    document.querySelector('[data-testid="conversation-send"]'),
  ).toBeNull();
  await click("conversation-preview");
  const intent = {
    kind: "new",
    scope: { ...scope, taskException: true },
    question: "This deviation is for this task only.",
    references: [],
  };

  expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toEqual(intent);
  expect(
    document.querySelector('[data-testid="conversation-review"]')?.textContent,
  ).toContain("taskException");
  await click("conversation-send");
  expect(JSON.parse(String(fetchMock.mock.calls[3][1]?.body))).toEqual({
    intent,
    proof: "private-proof",
  });
  expect(control()?.checked).toBe(false);
});

it("previews the exact selection, invalidates edits and retries an uncertain send with the same proof and key", async () => {
  const sent = vi.fn();

  await act(async () =>
    root.render(
      createElement(ConversationComposer, { base, scope, onSent: sent }),
    ),
  );
  fetchMock
    .mockResolvedValueOnce(Response.json(preview))
    .mockResolvedValueOnce(Response.json(preview))
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(
      Response.json({ conversationId: "private", turnId: "turn" }),
    );
  await type("Why?");
  await click("conversation-preview");
  expect(fetchMock.mock.calls[0][0]).toBe(endpoint + "/preview");
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
    kind: "new",
    question: "Why?",
    scope,
    references: [],
  });
  expect(document.body.textContent).toContain("Review unavailable");
  await type("Which decision?");
  expect(document.body.textContent).not.toContain("Review unavailable");
  await click("conversation-preview");
  await click("conversation-send");
  expect(sent).not.toHaveBeenCalled();
  await click("conversation-send");
  const [first, replay] = fetchMock.mock.calls.slice(2);

  expect(first[0]).toBe(endpoint);
  expect(first[1]?.body).toBe(replay[1]?.body);
  expect(JSON.parse(String(first[1]?.body))).toEqual({
    intent: { kind: "new", question: "Which decision?", scope, references: [] },
    proof: "proof",
  });
  const key = new Headers(first[1]?.headers).get("Idempotency-Key");

  expect(key).toBeTruthy();
  expect(new Headers(replay[1]?.headers).get("Idempotency-Key")).toBe(key);
  expect(sent).toHaveBeenCalledWith("private");
});

it("uses the private stream only as a wake, withholds invalid output and clears all messages on loss of authority", async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(detail("1", "invalid_answer")))
    .mockResolvedValueOnce(Response.json(detail("2", "answered")));
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "private" }),
    ),
  );
  expect(document.body.textContent).toContain("What happened?");
  expect(document.body.textContent).not.toContain("Retained report");
  expect(stream.url).toContain(endpoint + "/private/stream?lastEventId=1");
  await act(async () => {
    stream.dispatchEvent(
      new MessageEvent("conversation.changed", {
        data: JSON.stringify({
          type: "conversation.changed",
          version: "2",
          raw: "secret",
        }),
      }),
    );
  });
  expect(document.body.textContent).toContain("Retained report");
  expect(document.body.textContent).not.toContain("secret");
  const revoked = Promise.withResolvers<Response>();

  fetchMock.mockReturnValueOnce(revoked.promise);
  const old = stream;

  await act(async () => {
    stream.dispatchEvent(new Event("error"));
  });
  expect(document.body.textContent).not.toContain("Retained report");
  await act(async () => revoked.resolve(new Response(null, { status: 404 })));
  expect(document.body.textContent).not.toContain("What happened?");
  expect(old.close).toHaveBeenCalled();
});

it("keeps reviewed text out of the task and retries only the exact confirmed bytes after a lost change receipt", async () => {
  const initial = detail("2", "answered");
  const thread = {
    ...initial,
    turns: {
      ...initial.turns,
      items: [{ ...initial.turns.items[0], actions: ["preview_change"] }],
    },
  };
  const intent = {
    action: "vault_create",
    path: "release.md",
    base: null,
    body: "Verify releases.",
    rationale: "Avoid drift.",
    sourceHandles: ["E1"],
  };
  const proposed = {
    ...preview,
    intent,
    transferableSources: [source],
    before: null,
    after: intent.body,
    destination: "vault",
    audience: "project_agent_memory",
    limitations: [],
  };

  fetchMock
    .mockResolvedValueOnce(Response.json(thread))
    .mockResolvedValueOnce(Response.json(proposed))
    .mockResolvedValueOnce(
      Response.json(
        { details: { reason: "preview_mismatch" } },
        { status: 409 },
      ),
    )
    .mockResolvedValueOnce(Response.json({ ...proposed, proof: "new-proof" }))
    .mockRejectedValueOnce(new TypeError("lost response"))
    .mockResolvedValueOnce(
      Response.json({
        id: "proposal-id",
        destination: "vault",
        state: "pending",
        revision: null,
      }),
    );
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "private" }),
    ),
  );
  await click("conversation-change-open");
  const field = async (id: string, value: string) => {
    const control = document.querySelector<
      HTMLInputElement | HTMLTextAreaElement
    >(`[data-testid="conversation-change-${id}"] :is(textarea,input)`)!;

    await act(async () => {
      Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(control),
        "value",
      )!.set!.call(control, value);
      control.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  await field("path", intent.path);
  await field("body", intent.body);
  await field("rationale", intent.rationale);
  await click("conversation-change-preview");
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual(intent);
  expect(
    document.querySelector('[data-testid="conversation-change-diff"]')
      ?.textContent,
  ).toContain("+ Verify releases.");
  await click("conversation-change-confirm");
  expect(
    document.querySelector('[data-testid="conversation-change-error"]')
      ?.textContent,
  ).toContain("stale");
  expect(
    document.querySelector('[data-testid="conversation-change-confirm"]'),
  ).toBeNull();
  await click("conversation-change-preview");
  await click("conversation-change-confirm");
  await click("conversation-change-confirm");
  const submits = fetchMock.mock.calls.filter(([url]) =>
    String(url).endsWith("changes/confirm"),
  );

  expect(submits).toHaveLength(3);
  const key = (i: number) =>
    new Headers(submits[i][1]?.headers).get("Idempotency-Key");

  expect(key(0)).not.toEqual(key(1));
  expect(key(1)).toBeTruthy();
  expect(key(2)).toEqual(key(1));
  expect(submits[2][1]?.body).toEqual(submits[1][1]?.body);
  expect(JSON.parse(String(submits[2][1]?.body))).toEqual({
    intent,
    proof: "new-proof",
  });
  expect(
    document
      .querySelector('[data-testid="conversation-change-receipt"] a')
      ?.getAttribute("href"),
  ).toContain("proposalId=proposal-id");
  expect(
    document.querySelector('[data-testid="conversation-change-receipt"]')
      ?.textContent,
  ).toContain("state.pending");
});
