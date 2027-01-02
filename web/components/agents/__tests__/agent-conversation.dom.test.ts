// @vitest-environment jsdom

import type { Root } from "react-dom/client";
import type { ConversationScope } from "@/lib/agent-conversations/inputs";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { AgentConversations } from "../agent-conversations";
import { AgentConversation } from "../agent-conversation";
import { ConversationComposer } from "../conversation-composer";
import { ConversationEntry } from "../conversation-entry";

const attention = vi.hoisted(() => ({ pageTick: 0 }));

vi.mock("@/components/attention/attention-stream-provider", () => ({
  useSharedAttentionStream: () => attention,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () =>
    Object.assign((key: string) => key === "task_launch_input_v2" ? "Recorded task input" : key, { has: () => true }),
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
  transferable: true,
};
const preview = {
  profileComparisons: [],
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
  attention.pageTick = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchMock.mockReset());
  vi.stubGlobal("EventSource", Events);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
  history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

async function click(testId: string) {
  const button = document.querySelector<HTMLButtonElement>(
    `[data-testid="${testId}"]`,
  );

  expect(button).toBeTruthy();
  await act(async () => button!.click());
}

async function selectChangeAction(key: "vault_create" | "vault_edit" | "prompt_replace"): Promise<void> {
  const trigger = document.querySelector<HTMLButtonElement>(
    '[data-testid="conversation-change-action"] [aria-haspopup="listbox"]',
  )!;

  await act(async () => trigger.click());
  await act(async () =>
    document.querySelector<HTMLElement>(`[role="option"][data-key="v:${key}"]`)!.click(),
  );
}

type ChangeField = "path" | "body" | "rationale";

function changeField(name: ChangeField): HTMLInputElement | HTMLTextAreaElement {
  return document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    `[data-testid="conversation-change-${name}"] :is(textarea,input)`,
  )!;
}

function setChangeField(name: ChangeField, value: string): void {
  const input = changeField(name);

  act(() => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(input),
      "value",
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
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

it("retries the cited revision after a transient error without refreshing it on page ticks", async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(detail("2", "answered")))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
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
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(
    "error.failed",
  );
  await act(async () =>
    document
      .querySelector<HTMLButtonElement>('[role="alert"] + button')!
      .click(),
  );
  attention.pageTick++;
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "private" }),
    ),
  );
  expect(
    fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/sources/E1")),
  ).toHaveLength(2);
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
  expect(document.body.textContent).toContain("Retained report");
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
  expect(
    document.querySelector<HTMLButtonElement>(
      '[data-testid="conversation-change-preview"]',
    )?.disabled,
  ).toBe(true);
  await selectChangeAction("vault_create");
  setChangeField("path", intent.path);
  setChangeField("body", intent.body);
  setChangeField("rationale", intent.rationale);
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
  expect(
    document.querySelector('[data-testid="conversation-change-receipt"]')
      ?.textContent,
  ).toContain("proposal-id");
  expect(
    document.querySelector(
      '[data-testid="conversation-change-receipt"] [role="status"] a',
    ),
  ).toBeNull();
});

it("preserves the thread on quiet close, reopens with the latest version and wipes drafts on revocation", async () => {
  const initial = detail("2", "answered");
  const thread = {
    ...initial,
    turns: {
      ...initial.turns,
      items: [{ ...initial.turns.items[0], actions: ["preview_change"] }],
    },
  };

  fetchMock.mockResolvedValueOnce(Response.json(thread));
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "private" }),
    ),
  );
  await type("Keep my follow-up draft");
  expect(fetchMock).toHaveBeenCalledTimes(1);

  // Global pageTick bumps do not reset or refetch a private conversation thread.
  attention.pageTick += 1;
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "private" }),
    ),
  );
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(document.querySelector("textarea")?.value).toBe(
    "Keep my follow-up draft",
  );

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const current = stream;
  const quietClose = Promise.withResolvers<Response>();

  fetchMock.mockReturnValueOnce(quietClose.promise);
  await act(async () => {
    stream.dispatchEvent(new Event("error"));
  });
  expect(document.body.textContent).toContain("Retained report");
  expect(document.body.textContent).toContain("What happened?");
  await act(async () =>
    quietClose.resolve(Response.json(detail("3", "answered"))),
  );
  expect(document.querySelector("textarea")?.value).toBe(
    "Keep my follow-up draft",
  );
  await act(async () => {
    vi.advanceTimersByTime(500);
  });
  expect(stream).not.toBe(current);
  expect(stream.url).toContain("lastEventId=3");
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await act(async () => {
    stream.dispatchEvent(new Event("error"));
  });
  expect(document.querySelector("textarea")).toBeNull();
  expect(document.body.textContent).not.toContain("Retained report");
});

it("shows 64-turn cap notice with new conversation CTA, lets uncertain drafts reset, preserves vault body across create/edit, and keeps buttons outside live regions", async () => {
  const baseThread = detail("64", "answered");
  const fullThread = {
    ...baseThread,
    actions: ["archive"],
    turns: {
      nextCursor: null,
      items: Array.from({ length: 64 }, (_, index) => ({
        ...baseThread.turns.items[0],
        ordinal: index + 1,
        actions: index === 0 ? ["preview_change"] : [],
        sources: index === 0 ? [
          { ...source, kind: "transcript", transferable: false },
          { ...source, handle: "E2", kind: "review", transferable: false },
        ] : [source],
        receipt: {
          ...baseThread.turns.items[0].receipt,
          turnId: `turn-${index + 1}`,
        },
      })),
    },
  };

  fetchMock.mockResolvedValueOnce(Response.json(fullThread));
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "private" }),
    ),
  );
  expect(
    document.querySelector('[data-testid="conversation-turn-limit"]'),
  ).not.toBeNull();
  expect(
    document.querySelector('[role="status"] button, [role="alert"] button'),
  ).toBeNull();

  // A private transcript and an unavailable review both remain inspectable only.
  await click("conversation-change-open");
  expect(
    document.querySelector('[data-testid="conversation-change-source-E2"]'),
  ).toBeNull();
  expect(
    document.querySelector('[data-testid="conversation-change-no-sources"]'),
  ).not.toBeNull();

  // Switching vault_create -> vault_edit preserves the drafted note body.
  await selectChangeAction("vault_create");
  setChangeField("body", "Keep this note body.");
  await selectChangeAction("vault_edit");
  expect(
    document.querySelector<HTMLTextAreaElement>(
      '[data-testid="conversation-change-body"] textarea',
    )?.value,
  ).toBe("Keep this note body.");

  // Uncertain composer send provides a cancel/edit escape hatch.
  fetchMock
    .mockResolvedValueOnce(Response.json(preview))
    .mockRejectedValueOnce(new TypeError("offline"));
  await act(async () =>
    root.render(
      createElement(ConversationComposer, { base, scope, onSent: vi.fn() }),
    ),
  );
  await type("Retryable question");
  await click("conversation-preview");
  await click("conversation-send");
  expect(
    document.querySelector('[data-testid="conversation-cancel-uncertain"]'),
  ).not.toBeNull();
  await click("conversation-cancel-uncertain");
  expect(
    document.querySelector<HTMLTextAreaElement>("textarea")?.disabled,
  ).toBe(false);
});

it("keeps a private draft on a transient refresh failure, retries and resumes from the latest version after hiding", async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(detail("1", "answered")))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json(detail("2", "answered")))
    .mockResolvedValueOnce(Response.json(detail("3", "answered")));
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "private" }),
    ),
  );
  await type("Keep this draft");
  const field = document.querySelector("textarea");
  const initial = stream;
  await act(async () => {
    stream.dispatchEvent(new Event("open"));
    stream.dispatchEvent(new Event("conversation.changed"));
  });
  expect(
    document.querySelector(
      '[data-testid="conversation-refresh-error"] [role="alert"]',
    )?.textContent,
  ).toBe("error.failed");
  expect(document.body.textContent).toContain("Retained report");
  await act(async () =>
    document
      .querySelector<HTMLButtonElement>(
        '[data-testid="conversation-refresh-error"] button',
      )!
      .click(),
  );
  expect(
    document.querySelector('[data-testid="conversation-refresh-error"]'),
  ).toBeNull();
  expect(stream).toBe(initial);
  expect(document.querySelector("textarea")).toBe(field);
  expect(field?.value).toBe("Keep this draft");
  const visibility = vi.spyOn(document, "visibilityState", "get");
  visibility.mockReturnValue("hidden");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(initial.close).toHaveBeenCalledTimes(1);
  visibility.mockReturnValue("visible");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(stream.url).toContain("lastEventId=2");
  expect(fetchMock).toHaveBeenCalledTimes(4);
});

it.each(["stop", "archive"])(
  "reenables %s after a stale response and submits only the refreshed version",
  async (action) => {
    function thread(version: string) {
      const result = detail(
        version,
        action === "stop" ? "running" : "answered",
      );
      return action !== "stop"
        ? result
        : {
            ...result,
            turns: {
              ...result.turns,
              items: [{ ...result.turns.items[0], actions: ["cancel"] }],
            },
          };
    }
    fetchMock
      .mockResolvedValueOnce(Response.json(thread("1")))
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(Response.json(thread("2")))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    await act(async () =>
      root.render(
        createElement(AgentConversation, { base, conversationId: "private" }),
      ),
    );
    await click("conversation-" + action);
    await click("conversation-" + action);
    expect(
      JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body)).expectedVersion,
    ).toBe("2");
    expect(document.body.textContent).not.toContain("What happened?");
  },
);

it("keeps the prompt draft beside refreshed instructions after a stale review, then restores focus on Escape", async () => {
  const first = detail("7", "answered");
  const thread = {
    ...first,
    turns: {
      ...first.turns,
      items: [{ ...first.turns.items[0], actions: ["preview_change"] }],
    },
  };
  const revision = Promise.withResolvers<Response>();
  fetchMock
    .mockResolvedValueOnce(Response.json(thread))
    .mockResolvedValueOnce(Response.json({ prompt: "Prefilled prompt" }))
    .mockReturnValueOnce(revision.promise)
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ prompt: "Current effective value" }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "private" }),
    ),
  );
  async function edit(expectPrefill?: string) {
    await click("conversation-change-open");
    await selectChangeAction("prompt_replace");
    const fields = document.querySelectorAll<HTMLTextAreaElement>(
      '[data-testid^="conversation-change-"] textarea',
    );
    if (expectPrefill !== undefined) {
      expect(fields[0]?.value).toBe(expectPrefill);
    }
    if (fields.length === 0) return fields;
    await act(async () => {
      for (const field of fields) {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          "value",
        )!.set!.call(field, "Reviewable draft");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await click("conversation-change-preview");
    return fields;
  }
  const draft = await edit("Prefilled prompt");
  expect(draft[0].disabled).toBe(true);
  expect(draft[1].disabled).toBe(true);
  expect(
    document.querySelector<HTMLInputElement>(
      '[data-testid="conversation-change-source-E1"] input',
    )?.disabled,
  ).toBe(true);
  await act(async () =>
    revision.resolve(
      Response.json({
        instance: {
          review: {
            installRevision: "r1",
            linkId: "link",
            expectedRevision: "r2",
            schedulesRevision: 3,
          },
        },
        prompt: "Earlier",
      }),
    ),
  );
  expect(document.body.textContent).toContain("Current effective value");
  expect(draft[0].value).toBe("Reviewable draft");
  expect(draft[0].disabled).toBe(false);

  await act(async () => {
    draft[0].dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
    );
  });
  expect(document.activeElement?.getAttribute("data-testid")).toBe(
    "conversation-change-open",
  );
  await edit();
  expect(document.body.textContent).toContain("error.unavailable");
  expect(document.body.textContent).not.toContain("Retained report");
});

it("preserves the reviewed draft and compares the current prompt after a dismissed uncertain confirmation becomes stale", async () => {
  const first = detail("7", "answered");
  const item = first.turns.items[0];
  const thread = {
    ...first,
    turns: {
      ...first.turns,
      items: [{ ...item, actions: ["preview_change"] }],
    },
  };
  const definition = {
    instance: {
      review: {
        installRevision: "r1",
        linkId: "link",
        expectedRevision: "r2",
        schedulesRevision: 3,
      },
    },
    prompt: "Earlier",
  };
  const intent = {
    action: "prompt_replace",
    sourceHandles: ["E1"],
    prompt: "My override",
    base: { ...definition.instance.review, priorPromptSha256: null },
    rationale: "Address the review",
  };
  fetchMock
    .mockResolvedValueOnce(Response.json(thread))
    .mockResolvedValueOnce(Response.json(definition))
    .mockResolvedValueOnce(Response.json(definition))
    .mockResolvedValueOnce(Response.json({
      ...preview,
      intent,
      before: definition.prompt,
      after: intent.prompt,
      destination: "prompt",
      transferableSources: [source],
    }))
    .mockRejectedValueOnce(new TypeError("network drop"))
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ prompt: "New effective instructions" }));
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "private" }),
    ),
  );
  await click("conversation-change-open");
  await selectChangeAction("prompt_replace");
  setChangeField("body", intent.prompt);
  setChangeField("rationale", intent.rationale);
  await click("conversation-change-preview");
  await click("conversation-change-confirm");
  await click("conversation-change-dismiss");
  await click("conversation-change-open");
  await click("conversation-change-confirm");
  expect(document.body.textContent).toContain("New effective instructions");
  expect(changeField("body").value).toBe(intent.prompt);
  expect(changeField("rationale").value).toBe(intent.rationale);
  expect(
    document.querySelector<HTMLButtonElement>('[data-testid="conversation-change-preview"]')?.disabled,
  ).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(7);

  // A source withdrawn while the recovered draft is open must not stay selected invisibly.
  fetchMock.mockResolvedValueOnce(Response.json({
    ...thread,
    turns: {
      ...thread.turns,
      items: [{ ...thread.turns.items[0], sources: [{ ...source, transferable: false }] }],
    },
  }));
  await act(async () => {
    stream.dispatchEvent(new Event("conversation.changed"));
  });
  expect(changeField("body").value).toBe(intent.prompt);
  expect(document.querySelector('[data-testid="conversation-change-no-sources"]')).not.toBeNull();
  expect(
    document.querySelector<HTMLButtonElement>('[data-testid="conversation-change-preview"]')?.disabled,
  ).toBe(true);
});

it("shows historical profile differences and replays the original send after reopening and an untyped 503", async () => {
  await act(async () =>
    root.render(createElement(ConversationEntry, { base, scope })),
  );
  fetchMock
    .mockResolvedValueOnce(Response.json({
      ...preview,
      sources: [{ ...source, label: "task_launch_input_v2" }],
      profileComparisons: [{
        taskId: scope.taskId, runId: scope.runId, definition: "changed",
        persona: "same", runner: "unknown", model: "changed",
      }],
    }))
    .mockRejectedValueOnce(new TypeError("lost response"))
    .mockResolvedValueOnce(new Response("upstream unavailable", { status: 503 }))
    .mockResolvedValueOnce(Response.json({ conversationId: "private", turnId: "turn" }));
  await click("conversation-entry-completed_attempt");
  await type("Why was the old definition different?");
  await click("conversation-preview");
  const review = document.querySelector('[data-testid="conversation-review"]')!;

  expect.soft(review.textContent).toContain("Recorded task input");
  expect.soft(review.textContent).toContain("profileComparison.changed");
  expect.soft(review.textContent).toContain("profileComparison.unknown");
  await click("conversation-send");
  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="close"]')!.click();
  });
  await click("conversation-entry-completed_attempt");
  expect(document.querySelector("textarea")?.disabled).toBe(true);
  expect(document.body.textContent).not.toContain("Recorded task input");
  await click("conversation-send");
  expect(document.body.textContent).toContain("error.uncertain");
  await click("conversation-send");
  const requests = fetchMock.mock.calls.slice(1).map(([url, init]) => ({
    url, body: init?.body, key: new Headers(init?.headers).get("Idempotency-Key"),
  }));

  expect(requests[0].key).toBeTruthy();
  expect(requests).toEqual(Array(3).fill(requests[0]));
  expect(document.querySelector("textarea")).toBeNull();
});

it("preserves ConversationEntry draft across close/reopen, wipes it on 404 revocation, renders LocalTime for comparison scope, and differentiates memory evidence badges", async () => {
  const onUnavailable = vi.fn();

  await act(async () =>
    root.render(
      createElement(ConversationEntry, {
        base,
        scope: {
          kind: "comparison",
          from: "2026-04-01T00:00:00.000Z",
          to: "2026-04-15T00:00:00.000Z",
          pairs: [{ taskId: "task-1", runId: "run-1" }],
        },
        onUnavailable,
      }),
    ),
  );
  await click("conversation-entry-comparison");
  // Comparison period uses <LocalTime> (<time dateTime=...>) instead of raw ISO text.
  const times = document.querySelectorAll<HTMLTimeElement>(
    '[data-testid="conversation-composer"] time',
  );

  expect(times).toHaveLength(2);
  expect(times[0].getAttribute("datetime")).toBe("2026-04-01T00:00:00.000Z");
  expect(times[1].getAttribute("datetime")).toBe("2026-04-15T00:00:00.000Z");
  expect(
    document.querySelector('[data-testid="conversation-composer"]')?.textContent,
  ).not.toContain("2026-04-01T00:00:00.000Z");

  // Draft persists across collapse and reopen.
  await type("Keep across close");
  await act(async () => {
    document
      .querySelector<HTMLButtonElement>('button[aria-label="close"]')!
      .click();
  });
  expect(document.querySelector('[data-testid="conversation-composer"]')).toBeNull();
  await click("conversation-entry-comparison");
  expect(document.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe(
    "Keep across close",
  );

  // 404 revocation immediately clears the draft and closes the panel.
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await click("conversation-preview");
  expect(onUnavailable).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[data-testid="conversation-composer"]')).toBeNull();
  await click("conversation-entry-comparison");
  expect(document.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("");

  // MemoryBadges visually differentiate all 5 graduated evidence states with icons and distinct classes.
  const thread = detail("2", "answered");

  thread.turns.items[0].sources[0].kind = "memory";
  fetchMock
    .mockResolvedValueOnce(Response.json(thread))
    .mockResolvedValueOnce(
      Response.json({
        ...source,
        kind: "memory",
        provenance: "vault_manifest",
        memoryEvidence: [
          "available",
          "injected",
          "consulted",
          "applied",
          "unknown",
        ],
        excerpt: "Verified memory revision",
      }),
    );
  await act(async () =>
    root.render(
      createElement(AgentConversation, { base, conversationId: "private" }),
    ),
  );
  await click("conversation-citation");
  const badgeItems = [
    ...document.querySelectorAll<HTMLLIElement>(
      '[data-testid="conversation-memory-evidence"] li',
    ),
  ];

  expect(badgeItems).toHaveLength(5);
  expect(new Set(badgeItems.map((el) => el.className)).size).toBe(5);
  expect(badgeItems.every((el) => el.querySelector("svg[aria-hidden='true']") !== null)).toBe(true);
});

it("resets expired conversation pages and submits a cleared search without the old private query", async () => {
  history.replaceState(
    { __NA: true, viewerState: "retained" },
    "",
    base + "?tab=conversations&conversationCursor=expired",
  );
  const replace = vi.spyOn(history, "replaceState");
  const page = { items: [], nextCursor: null };
  fetchMock
    .mockResolvedValueOnce(
      Response.json({ details: { reason: "invalid_cursor" } }, { status: 400 }),
    )
    .mockResolvedValueOnce(Response.json(page))
    .mockResolvedValueOnce(Response.json({ ...page, nextCursor: "private-page" }))
    .mockResolvedValueOnce(Response.json(page))
    .mockResolvedValueOnce(Response.json(page));
  await act(async () =>
    root.render(
      createElement(AgentConversations, {
        base,
        canStart: false,
        initialCursor: "expired",
        visitScope: "one",
      }),
    ),
  );
  await act(async () =>
    [...document.querySelectorAll("button")]
      .find((node) => node.textContent === "firstPage")!
      .click(),
  );
  const field = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  async function enter(text: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(field, text);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  await enter("a".repeat(257));
  await act(async () => field.closest("form")!.requestSubmit());
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).toContain("searchTooLong");
  await enter("my secret");
  await act(async () => field.closest("form")!.requestSubmit());
  expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toEqual({
    archive: "open",
    query: "my secret",
  });
  expect(location.search).toBe("?tab=conversations");
  expect(replace.mock.lastCall?.[0]).toMatchObject({ viewerState: "retained" });
  expect(replace.mock.lastCall?.[0]).not.toHaveProperty("__NA");
  await act(async () =>
    [...document.querySelectorAll("button")].find((node) => node.textContent === "nextPage")!.click(),
  );
  expect(JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body))).toEqual({
    archive: "open", query: "my secret", cursor: "private-page",
  });
  expect(location.search).toBe("?tab=conversations");
  expect(location.href).not.toContain("secret");
  await act(async () =>
    document
      .querySelector<HTMLButtonElement>('[aria-label="clearSearch"]')!
      .click(),
  );
  expect(JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body))).toEqual({
    archive: "open",
  });
  expect(field.value).toBe("");
});

it("restores a private search page for the same viewer only and discards it on revocation", async () => {
  const select = async (visitScope: string) => {
    await act(async () => root.render(null));
    await act(async () => root.render(createElement(AgentConversations, {
      base, visitScope, canStart: false,
    })));
    return JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body));
  };
  const selection = { archive: "open", query: "private", cursor: "next" };
  const saved = { maisterAgentConversations: { scope: "one", selection } };

  history.replaceState(saved, "", base + "?tab=conversations");
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
  expect(await select("one")).toEqual(selection);
  expect(history.state).not.toHaveProperty("maisterAgentConversations");
  history.replaceState(saved, "", base + "?tab=conversations");
  expect(await select("two")).toEqual({ archive: "open" });
  expect(document.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe("");
  expect(history.state).not.toHaveProperty("maisterAgentConversations");
});

it("invalidates a stale follow-up preview immediately when position.expectedVersion advances", async () => {
  const positionV1 = { conversationId: "private", expectedVersion: "2" };
  const positionV2 = { conversationId: "private", expectedVersion: "3" };

  fetchMock.mockResolvedValueOnce(Response.json(preview));
  await act(async () =>
    root.render(
      createElement(ConversationComposer, {
        base,
        scope,
        position: positionV1,
        onSent: vi.fn(),
      }),
    ),
  );
  await type("Follow up question");
  await click("conversation-preview");
  expect(
    document.querySelector('[data-testid="conversation-review"]'),
  ).not.toBeNull();
  expect(
    document.querySelector('[data-testid="conversation-send"]'),
  ).not.toBeNull();

  // Advancing expectedVersion invalidates the preview without clearing the typed draft.
  await act(async () =>
    root.render(
      createElement(ConversationComposer, {
        base,
        scope,
        position: positionV2,
        onSent: vi.fn(),
      }),
    ),
  );
  expect(
    document.querySelector('[data-testid="conversation-review"]'),
  ).toBeNull();
  expect(
    document.querySelector('[data-testid="conversation-send"]'),
  ).toBeNull();
  expect(
    document.querySelector('[data-testid="conversation-preview"]'),
  ).not.toBeNull();
  expect(document.querySelector("textarea")?.value).toBe("Follow up question");
});

it("retains an uncertain change confirmation across dismiss and reopen and replays the exact idempotency key", async () => {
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
    .mockResolvedValueOnce(Response.json({
      ...source,
      excerpt: "Retained report",
      memoryEvidence: [],
      provenance: "accepted_revision",
      href: "/knowledge/results/original/7",
    }))
    .mockRejectedValueOnce(new TypeError("network drop"))
    .mockResolvedValueOnce(
      Response.json({
        id: "proposal-replayed",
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
  await selectChangeAction("vault_create");
  setChangeField("path", intent.path);
  setChangeField("body", intent.body);
  setChangeField("rationale", intent.rationale);
  await click("conversation-change-preview");
  await act(async () => {
    document.querySelector<HTMLButtonElement>(
      '[data-testid="conversation-change-review"] [data-testid="conversation-citation"]',
    )!.click();
  });
  const link = document.querySelector<HTMLAnchorElement>('[data-testid="conversation-source"] a')!;

  expect(link.getAttribute("href")).toBe("/knowledge/results/original/7");
  expect(link.target).toBe("_blank");
  expect(link.rel).toContain("noopener");
  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="close"]')!.click();
  });
  await click("conversation-change-confirm");

  // Dismiss while uncertain -> opener switches to "retry", reopen retains the exact confirm key and body.
  await click("conversation-change-dismiss");
  expect(
    document.querySelector('[data-testid="conversation-change-open"]')
      ?.textContent,
  ).toBe("retry");
  await click("conversation-change-open");
  expect(
    document.querySelector('[data-testid="conversation-change-confirm"]')
      ?.textContent,
  ).toBe("retry");
  await click("conversation-change-confirm");

  const confirms = fetchMock.mock.calls.filter(([url]) =>
    String(url).endsWith("changes/confirm"),
  );

  expect(confirms).toHaveLength(2);
  expect(new Headers(confirms[1][1]?.headers).get("Idempotency-Key")).toBe(
    new Headers(confirms[0][1]?.headers).get("Idempotency-Key"),
  );
  expect(confirms[1][1]?.body).toBe(confirms[0][1]?.body);
});
