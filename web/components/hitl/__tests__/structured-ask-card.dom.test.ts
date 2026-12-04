// @vitest-environment jsdom

import { webcrypto } from "node:crypto";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { structuredAskSchema, versionedStructuredAskPublicationSchema } from "@/lib/structured-ask";

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("R1-10 keeps intentional edits across mounts, fills untouched recommendations, and freezes a token answer", async () => {
  const { StructuredAskCard } = await import("../structured-ask-card");
  const schema = structuredAskSchema.parse({
    kind: "structured_ask",
    version: 1,
    contextRefs: [
      { kind: "hunk", path: "src/deploy.ts", startLine: 4, endLine: 5 },
    ],
    sections: [
      {
        title: "Rollout",
        questions: [
          {
            id: "notify",
            type: "boolean",
            label: "Notify?",
            required: true,
            recommended: true,
          },
          {
            id: "capacity",
            type: "number",
            label: "Capacity",
            required: true,
            defaultValue: 0,
          },
        ],
      },
    ],
  });
  const submit = vi.fn(async () => undefined);
  const props = {
    schema,
    title: "Release decision",
    requestKey: "fixture",
    runId: "fixture-run",
    userId: "owner",
    submit,
  };
  const host = document.createElement("div");

  document.body.append(host);
  let root = createRoot(host);
  const toggle = (value: string) => {
    const button = host.querySelector<HTMLElement>(
      '[data-testid="structured-ask-' + value + '"]',
    );

    if (!button) throw new Error("Missing control " + value);
    button.click();
  };

  try {
    await act(async () => root.render(createElement(StructuredAskCard, props)));
    const diff = host.querySelector<HTMLAnchorElement>("a[href*='context']");

    expect(diff?.pathname).toBe("/work/runs/fixture-run/asks/fixture/context");
    expect(Object.fromEntries(new URL(diff!.href).searchParams)).toEqual({
      path: "src/deploy.ts",
      startLine: "4",
      endLine: "5",
    });
    await act(async () => toggle("notify-no"));
    await act(async () => root.unmount());
    root = createRoot(host);
    const { contextRefs: _stale, ...refreshedSchema } = schema;

    await act(async () =>
      root.render(
        createElement(StructuredAskCard, { ...props, schema: refreshedSchema }),
      ),
    );
    expect(
      host
        .querySelector('[data-testid="structured-ask-notify-no"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
    await act(async () => toggle("recommendations"));
    await act(async () =>
      host
        .querySelector("form")
        ?.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        ),
    );
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      answers: { notify: false, capacity: 0 },
    });

    await act(async () =>
      root.render(
        createElement(StructuredAskCard, {
          ...props,
          answer: {
            response: { answers: { notify: false, capacity: 0 } },
            note: "A real note",
            attribution: {
              version: 1,
              answeredVia: "personal_token",
              ownerUserId: "owner",
              tokenId: "token",
              tokenLabel: "Terminal",
            },
          },
        }),
      ),
    );
    expect(host.querySelector("form")).toBeNull();
    expect(host.querySelector("details[open]")).toBeNull();
    expect(host.textContent).toContain("viaToken");
    expect(host.textContent).toContain("A real note");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
  }
});

it("a media declaration retains its answer draft when its projected context changes", async () => {
  const { StructuredAskCard } = await import("../structured-ask-card");
  const render = (withContext: boolean) => versionedStructuredAskPublicationSchema.parse({
    kind: "structured_ask",
    version: 2,
    sections: [{
      title: "Review",
      questions: [{
        id: "approve", label: "Approve?", type: "boolean", required: true,
        ...(withContext ? { contextRefs: [{ kind: "task", key: "SHOP-42" }] } : {}),
      }],
    }],
  });
  const submit = vi.fn(async () => undefined);
  const common = { userId: "owner", requestKey: "r3-draft", declarationFingerprint: "immutable-r3-declaration", submit };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(StructuredAskCard, { ...common, schema: render(true) })));
    expect(host.querySelector('a[href="/work/tasks/by-key/SHOP-42"]')).not.toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="structured-ask-approve-no"]')?.click());
    await act(async () => root.render(createElement(StructuredAskCard, { ...common, schema: render(false) })));
    expect(host.querySelector('a[href="/work/tasks/by-key/SHOP-42"]')).toBeNull();
    await act(async () => host.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(submit).toHaveBeenCalledExactlyOnceWith({ answers: { approve: false } });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
  }
});

it("merges delayed uploads with newer review edits and requires removal after a failed replacement", async () => {
  const { StructuredAskCard } = await import("../structured-ask-card");
  const schema = versionedStructuredAskPublicationSchema.parse({
    kind: "structured_ask", version: 2,
    sections: [{ title: "Review", questions: [
      { id: "approve", label: "Approve?", type: "boolean", required: true },
      { id: "layout", label: "Layout", type: "file", required: false },
      { id: "sample", label: "Sample", type: "file", required: false },
    ] }],
  });
  const pending = new Map<string, UploadRequest>();
  const intentByUploadId = new Map<string, string>();
  const drafts = new Map<string, { uploadId: string | null; draftVersion: number; state: string; attachmentId?: string }>();
  class UploadRequest extends EventTarget {
    readonly upload = new EventTarget();
    status = 0;
    response: unknown;
    private field = "";
    open(_method: string, url: string) { this.field = url.split("/").at(-4) ?? ""; }
    setRequestHeader() {}
    send() { pending.set(this.field, this); }
    settle(status: number) {
      const draft = drafts.get(this.field);
      if (!draft) throw new Error("Missing test reservation");
      this.status = status;
      this.response = status === 200
        ? { ...draft, state: "sealed", attachmentId: draft.uploadId }
        : { reason: "invalid_media" };
      if (status === 200) drafts.set(this.field, { ...draft, state: "sealed", attachmentId: draft.uploadId! });
      this.dispatchEvent(new Event("load"));
    }
  }
  vi.stubGlobal("XMLHttpRequest", UploadRequest);
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const field = /\/fields\/([^/]+)/u.exec(url)?.[1];
    if (!field) throw new Error("Unexpected upload URL");
    const draft = drafts.get(field) ?? { uploadId: null, draftVersion: 0, state: "empty" };
    if (init?.method === "POST") {
      const { intentKey, expectedDraftVersion } = JSON.parse(String(init.body)) as {
        intentKey: string;
        expectedDraftVersion: number;
      };
      const replay = draft.uploadId !== null && intentByUploadId.get(draft.uploadId) === intentKey;
      if (!replay && expectedDraftVersion !== draft.draftVersion)
        return Response.json({ details: { reason: "stale_draft" } }, { status: 409 });
      const reserved = replay ? draft : { uploadId: webcrypto.randomUUID(), draftVersion: draft.draftVersion + 1, state: "reserved" };
      drafts.set(field, reserved);
      if (reserved.uploadId) intentByUploadId.set(reserved.uploadId, intentKey);
      const statusPath = `${url}/${reserved.uploadId}`;
      return Response.json({ ...reserved, statusPath, contentPath: `${statusPath}/content` }, { status: replay ? 200 : 201 });
    }
    if (init?.method === "DELETE") {
      drafts.delete(field);
      return new Response(null, { status: 204 });
    }
    return Response.json(draft);
  }));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const submit = vi.fn(async () => undefined);
  const choice = (value: "yes" | "no") => host.querySelector<HTMLButtonElement>(`[data-testid="structured-ask-approve-${value}"]`)!;
  const send = () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  async function selectFile(index: number, size = 2) {
    const input = host.querySelectorAll<HTMLInputElement>('input[type="file"]')[index];
    const file = Object.assign(new File(["{}"], "sample.json"), { arrayBuffer: async () => new TextEncoder().encode("{}").buffer });
    Object.defineProperty(file, "size", { value: size });
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  }
  async function pendingTransfer(field: string) {
    await act(async () => vi.waitFor(() => expect(pending.has(field)).toBe(true)));
    const request = pending.get(field)!;
    pending.delete(field);
    return request;
  }
  try {
    await act(async () => root.render(createElement(StructuredAskCard, {
      schema, requestKey: "r3-concurrent-uploads", userId: "reviewer",
      questionMediaBase: "/api/librarian/cards/review-question", submit,
    })));
    await act(async () => choice("yes").click());
    await selectFile(0);
    const layout = await pendingTransfer("layout");
    await selectFile(1);
    const sample = await pendingTransfer("sample");
    await act(async () => {
      choice("no").click();
      const note = host.querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "Keep this review note");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { sample.settle(200); layout.settle(200); });
    expect.soft(choice("no").getAttribute("aria-pressed")).toBe("true");
    expect.soft(host.querySelector("textarea")?.value).toBe("Keep this review note");

    const layoutGroup = host.querySelectorAll('[role="group"]')[0];
    await selectFile(0, 8 * 1024 * 1024 + 1);
    const check = [...layoutGroup.querySelectorAll("button")].find((button) => button.textContent === "checkUpload");
    await act(async () => check!.click());
    await act(async () => send());
    expect(submit).not.toHaveBeenCalled();

    await selectFile(0);
    const replacement = await pendingTransfer("layout");
    await act(async () => replacement.settle(422));
    await act(async () => send());
    expect(submit).not.toHaveBeenCalled();

    const expired = drafts.get("layout")!;
    drafts.set("layout", { ...expired, state: "expired" });
    const retry = [...layoutGroup.querySelectorAll("button")].find((button) => button.textContent === "retryFile");
    await act(async () => retry!.click());
    const restarted = await pendingTransfer("layout");
    expect(drafts.get("layout")).toMatchObject({ state: "reserved", draftVersion: expired.draftVersion + 1 });
    expect(drafts.get("layout")?.uploadId).not.toBe(expired.uploadId);
    await act(async () => restarted.settle(200));

    const remove = [...layoutGroup.querySelectorAll("button")].find((button) => button.textContent === "removeFile");
    await act(async () => remove!.click());
    await act(async () => send());
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      answers: { approve: false, sample: { attachmentId: drafts.get("sample")?.attachmentId } },
      additionalNote: "Keep this review note",
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
