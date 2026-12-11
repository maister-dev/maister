// @vitest-environment jsdom

import type { DirectKnowledgeOwnerChoice } from "@/lib/brain/knowledge-owner-selection";
import type { KnowledgeRecordDto } from "@/lib/brain/knowledge-read-types";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { directKnowledgeOwnerChoices } from "@/lib/brain/knowledge-owner-selection";
import { DirectKnowledgeEditor } from "@/components/brain/direct-knowledge-editor";
import { KnowledgeRecordActions } from "@/components/brain/knowledge-decision-controls";
import { ModalSurface } from "@/components/ui/modal";

const mockPush = vi.fn();
const mockRefresh = vi.fn();
const mockFeedbackSuccess = vi.fn();
const mockFeedbackError = vi.fn();

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: mockRefresh }),
}));
vi.mock("@/components/feedback/feedback-provider", () => ({
  useFeedback: () => ({
    success: mockFeedbackSuccess,
    error: mockFeedbackError,
  }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
  Response.json({ code: "CONFLICT" }, { status: 409 }),
);

beforeEach(() => {
  mockPush.mockClear();
  mockRefresh.mockClear();
  mockFeedbackSuccess.mockClear();
  mockFeedbackError.mockClear();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function change(
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const prototype =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;

  act(() => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit(host: HTMLElement): Promise<void> {
  await act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function choose(field: HTMLButtonElement, value: string): Promise<void> {
  await act(async () => field.click());
  const item = document.querySelector<HTMLElement>(
    `[role="option"][data-key="v:${value}"]`,
  )!;

  await act(async () => item.click());
}

const ownerChoice: DirectKnowledgeOwnerChoice = {
  value: "p:proj-1",
  owner: { kind: "project", projectId: "proj-1" },
  projectName: "Project Alpha",
  kinds: ["lesson"],
};

const existingRecord: KnowledgeRecordDto = {
  id: "rec-99",
  owner: { kind: "project", projectId: "proj-1" },
  revision: 3,
  title: "Initial title",
  tags: ["postgres", "pooling"],
  assertion: "Initial content",
  assertionTruncated: false,
  kind: "lesson",
  basis: "observed",
  lifecycle: "active",
  visibility: "owner_grants",
  evidence: [],
  missingEvidence: [],
  confirmation: {
    state: "unconfirmed",
    decisionId: null,
    policyVersion: null,
    confirmer: null,
    witnessIds: [],
  },
  attribution: {
    kind: "user",
    id: "u-1",
    runId: null,
    attemptId: null,
  },
  freshness: {
    state: "current",
    applicability: "known",
    observedAt: "2026-12-01T10:00:00.000Z",
    sourceAt: null,
    capturedAt: "2026-12-01T10:00:00.000Z",
  },
  limitations: [],
  diagnostics: [],
  conflict: {
    state: "none_known",
    accessibleRecordIds: [],
    incomplete: false,
  },
  updatedAt: "2026-12-01T10:00:00.000Z",
};

it("offers direct authoring only for owner and kind combinations allowed by current grants", () => {
  const company = {
    value: "c:company-1",
    projectName: null,
    owner: { kind: "company" as const, companyId: "company-1" },
  };
  const readable = [ownerChoice, company];
  const proposable = [ownerChoice, company];
  const member = directKnowledgeOwnerChoices(readable, proposable, []);

  expect(member.map(({ value }) => value)).toEqual([ownerChoice.value]);
  expect(member[0]?.kinds).toContain("lesson");
  expect(member[0]?.kinds).not.toContain("procedure");
  expect(
    directKnowledgeOwnerChoices(readable, proposable, readable).every(
      ({ kinds }) => kinds.includes("procedure"),
    ),
  ).toBe(true);
  expect(directKnowledgeOwnerChoices([], proposable, readable)).toEqual([]);
});

it("validates visible-label fields and submits POST /api/knowledge/records on create", async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json(existingRecord, { status: 201 }),
  );
  const onSuccess = vi.fn();
  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  try {
    await act(async () =>
      root.render(
        createElement(DirectKnowledgeEditor, {
          owners: [ownerChoice],
          onSuccess,
        }),
      ),
    );

    // Visible <Label> elements exist for all fields
    const labels = [...host.querySelectorAll("label, span.label")].map((l) =>
      l.textContent?.trim(),
    );

    expect(labels).toContain("directEditor.ownerLabel");
    expect(labels).toContain("directEditor.kindLabel");
    expect(labels).toContain("directEditor.basisLabel");
    expect(labels).toContain("directEditor.titleLabel");
    expect(labels).toContain("directEditor.contentLabel");
    expect(labels).toContain("directEditor.tagsLabel");

    // Empty submit fails validation without calling fetch
    await submit(host);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(host.textContent).toContain("directEditor.validationOwner");

    const ownerBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    )!;

    await choose(ownerBtn, "p:proj-1");
    change(
      host.querySelector<HTMLInputElement>('input[name="title"]')!,
      "Connection pool limit",
    );
    change(
      host.querySelector<HTMLTextAreaElement>('textarea[name="content"]')!,
      "Always set max_connections > pool size.  \n",
    );
    change(
      host.querySelector<HTMLInputElement>('input[name="tags"]')!,
      "postgres, pooling",
    );

    await submit(host);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;

    expect(url).toBe("/api/knowledge/records");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      owner: { kind: "project", projectId: "proj-1" },
      kind: "lesson",
      basis: "observed",
      title: "Connection pool limit",
      content: "Always set max_connections > pool size.  \n",
      tags: ["postgres", "pooling"],
    });
    expect(onSuccess).toHaveBeenCalledWith(existingRecord);
    expect(mockFeedbackSuccess).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("submits PATCH /api/knowledge/[recordId] in edit mode and branches errors on MaisterError.code and details.reason", async () => {
  fetchMock
    .mockResolvedValueOnce(
      Response.json(
        {
          code: "CONFLICT",
          message: "raw server message ignored",
          details: { reason: "stale_record_revision", currentRevision: 4 },
        },
        { status: 409 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json(
        {
          code: "UNAUTHORIZED",
          message: "raw server message ignored",
          details: { reason: "human_only_direct_authoring" },
        },
        { status: 403 },
      ),
    );

  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  try {
    await act(async () =>
      root.render(
        createElement(DirectKnowledgeEditor, {
          record: existingRecord,
        }),
      ),
    );

    // Edit mode requires a change reason
    const tags = host.querySelector<HTMLInputElement>('input[name="tags"]')!;

    expect(tags.value).toBe("postgres, pooling");
    change(tags, "");
    await submit(host);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(host.textContent).toContain("directEditor.validationReason");

    change(
      host.querySelector<HTMLInputElement>('input[name="reason"]')!,
      "Clarify PgBouncer defaults",
    );

    await submit(host);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;

    expect(url).toBe("/api/knowledge/rec-99");
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      expectedRevision: 3,
      title: "Initial title",
      tags: [],
      reason: "Clarify PgBouncer defaults",
    });
    expect(JSON.parse(String(init?.body))).not.toHaveProperty("content");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "directEditor.errorStaleRevision",
    );

    // Second error: human_only_direct_authoring
    await submit(host);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "directEditor.errorHumanOnly",
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("keeps a pending edit open and retries the same delivery after losing the response", async () => {
  const delivery = Promise.withResolvers<Response>();

  fetchMock
    .mockReturnValueOnce(delivery.promise)
    .mockResolvedValueOnce(Response.json(existingRecord));
  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  try {
    await act(async () =>
      root.render(
        createElement(KnowledgeRecordActions, {
          record: existingRecord,
          canEdit: true,
          canToggleFreshness: false,
        }),
      ),
    );
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>('[data-testid="record-edit-btn"]')!
        .click(),
    );
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const reason = dialog.querySelector<HTMLInputElement>(
      'input[name="reason"]',
    )!;

    change(reason, "Clarify the observed limits");
    await submit(dialog);
    expect(dialog.getAttribute("aria-busy")).toBe("true");
    const close = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="cancel"]',
    )!;

    expect(close.disabled).toBe(true);
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      close.click();
    });
    expect(dialog.isConnected).toBe(true);
    await act(async () => delivery.reject(new TypeError("Connection lost")));
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
      "errorUnknown",
    );
    expect(reason.value).toBe("Clarify the observed limits");
    expect(close.disabled).toBe(false);
    await submit(dialog);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]).toEqual(fetchMock.mock.calls[0]);
    expect(mockRefresh).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("completes a wikilink with the authorized page path without replacing surrounding Markdown", async () => {
  vi.useFakeTimers();
  fetchMock.mockResolvedValueOnce(
    Response.json({
      items: [
        { id: "rule", title: "Task status", path: "Engineering/Task status" },
      ],
    }),
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  const onClose = vi.fn();

  document.body.append(host);
  try {
    await act(async () =>
      root.render(
        createElement(
          ModalSurface,
          { isOpen: true, onClose, title: "Edit note" },
          createElement(DirectKnowledgeEditor, { record: existingRecord }),
        ),
      ),
    );

    const dialog = document.querySelector('[role="dialog"]')!;
    const textarea = dialog.querySelector<HTMLTextAreaElement>(
      'textarea[name="content"]',
    )!;

    change(textarea, "See [[Task]] for details.");
    act(() => {
      textarea.focus();
      textarea.setSelectionRange(10, 10);
      textarea.dispatchEvent(new Event("keyup", { bubbles: true }));
    });
    const loadingEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });

    act(() => textarea.dispatchEvent(loadingEscape));
    expect(loadingEscape.defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    act(() => textarea.dispatchEvent(new Event("keyup", { bubbles: true })));
    await act(() => vi.advanceTimersByTimeAsync(150));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/knowledge?ownerKind=project&ownerId=proj-1&q=Task&limit=8",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    const findSuggestion = () =>
      [...dialog.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (option) => option.textContent?.includes("Task status"),
      );
    const placeCaret = () =>
      act(() => {
        textarea.setSelectionRange(10, 10);
        textarea.dispatchEvent(new Event("keyup", { bubbles: true }));
      });

    expect(findSuggestion()).toBeDefined();
    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });

    act(() => textarea.dispatchEvent(escape));
    expect(escape.defaultPrevented).toBe(true);
    expect(findSuggestion()).toBeUndefined();
    expect(onClose).not.toHaveBeenCalled();

    placeCaret();
    act(() =>
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      ),
    );
    expect(document.activeElement).toBe(textarea);
    expect(textarea.getAttribute("aria-activedescendant")).toBe(
      findSuggestion()?.id,
    );

    textarea.focus();
    change(textarea, "See [[Task|the team rule]] for details.");
    placeCaret();
    expect(findSuggestion()).toBeUndefined();

    change(textarea, "See [[Task]] for details.");
    placeCaret();
    const suggestion = findSuggestion();

    expect(suggestion).toBeDefined();
    const activate = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    });

    act(() => suggestion!.dispatchEvent(activate));
    expect(activate.defaultPrevented).toBe(true);
    await act(async () => suggestion!.click());
    expect(textarea.value).toBe(
      "See [[Engineering/Task status|Task status]] for details.",
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});
