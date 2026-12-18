// @vitest-environment jsdom

import type { Root } from "react-dom/client";
import type { ScratchComposerProps } from "@/components/scratch/scratch-composer";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ScratchComposer } from "@/components/scratch/scratch-composer";
import { LivePreviewBrowser } from "@/components/workbench/live-preview-browser";
import { livePreviewDraftReceipt } from "@/lib/product-workspace/live-preview-draft";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("next-intl", () => {
  const translations = new Map<string, (key: string) => string>();
  return {
    useTranslations(namespace: string) {
      const translate = translations.get(namespace) ?? ((key: string) => `${namespace}.${key}`);
      translations.set(namespace, translate);
      return translate;
    },
  };
});

vi.mock("@/components/capabilities/capability-composer", () => ({
  CapabilityComposer: (props: {
    disabled?: boolean;
    onChange: (value: string) => void;
    onSubmitShortcut?: () => void;
    testId?: string;
    value: string;
  }) =>
    createElement("textarea", {
      "data-testid": props.testId,
      disabled: props.disabled,
      value: props.value,
      onChange: (event: { currentTarget: { value: string } }) =>
        props.onChange(event.currentTarget.value),
      onKeyDown: (event: {
        key: string;
        metaKey: boolean;
        ctrlKey: boolean;
      }) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey))
          props.onSubmitShortcut?.();
      },
    }),
}));

const roots: Root[] = [];

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });

  return { promise, resolve };
}

function mount(onSend: () => Promise<boolean>): HTMLDivElement {
  const container = document.createElement("div");
  const root = createRoot(container);

  document.body.appendChild(container);
  roots.push(root);

  act(() => {
    root.render(
      createElement(ScratchComposer, {
        status: "WaitingForUser",
        runStatus: "Running",
        pending: false,
        quickReplies: [],
        onRecover: async () => true,
        onSend: async (payload) => {
          expect(payload.content).toBe("ship it");

          return onSend();
        },
      }),
    );
  });

  return container;
}

function setTextarea(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    "value",
  )?.set;

  act(() => {
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => root.unmount());
  }
  vi.unstubAllGlobals();
});

describe("live capture in the Scratch draft", () => {
  const runId = "scratch-capture";
  const leaseId = "00000000-0000-4000-8000-000000000011";
  const frameId = "00000000-0000-4000-8000-000000000012";
  const sessionId = "00000000-0000-4000-8000-000000000013";
  const receipt = "fixture-frame-receipt";

  function installPreviewFixture(): HTMLDivElement {
    const container = document.createElement("div");
    document.body.append(container);
    vi.stubGlobal("EventSource", class { close(): void {} });
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL(): string { return "blob:http://localhost/capture"; }
      static revokeObjectURL(): void {}
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      if (url.endsWith("/live-previews")) return Response.json({
        available: true, canOperate: true, profiles: [], leases: [{ id: leaseId, state: "ready" }],
      });
      if (init?.method === "POST") return Response.json({
        sessionId, frameId, path: "/", viewport: { width: 640, height: 480 },
      });
      if (url.includes("capture=1")) return new Response("displayed fixture frame", { headers: {
        "Content-Type": "image/png", "X-Maister-Capture-Receipt": receipt,
      } });
      throw new Error("Unexpected preview request");
    }));

    return container;
  }

  function button(container: HTMLElement, key: string) {
    return [...container.querySelectorAll("button")].find(
      (item) => item.textContent === `livePreview.${key}`,
    );
  }

  async function confirmDisplayedFrame(container: HTMLElement) {
    const frame = container.querySelector<HTMLImageElement>('img[alt="livePreview.liveFrame"]');
    expect(frame?.getAttribute("src")).toContain(`frame=${frameId}`);
    await act(async () => frame?.dispatchEvent(new Event("load")));
    expect(button(container, "capture")?.disabled).toBe(false);
    await act(async () => button(container, "capture")?.click());
    expect(container.querySelector('img[alt="livePreview.capturedFrame"]')).not.toBeNull();
  }

  it("does not offer a conversation action in a standalone preview", async () => {
    const container = installPreviewFixture();
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(createElement(LivePreviewBrowser, { runId, leaseId })));

    await confirmDisplayedFrame(container);

    expect(button(container, "attachDraft")).toBeUndefined();
    expect(button(container, "discardCapture")).toBeDefined();
  });

  it("adds the displayed frame only on confirmation and sends it with the existing draft", async () => {
    const container = installPreviewFixture();
    const root = createRoot(container);
    const onSend = vi.fn<ScratchComposerProps["onSend"]>(async () => true);
    roots.push(root);
    const render = (disabledReason?: string) => act(async () => root.render(createElement(ScratchComposer, {
      showLivePreview: true, runId, status: "WaitingForUser", runStatus: "Running", pending: false,
      disabledReason, quickReplies: [], onSend, onRecover: async () => true,
    })));
    await render();
    const panel = container.querySelector("details");
    expect(panel).not.toBeNull();
    await act(async () => {
      if (panel) {
        const toggled = new Promise((resolve) => panel.addEventListener("toggle", resolve, { once: true }));
        panel.open = true;
        await toggled;
      }
    });
    await act(async () => button(container, "open")?.click());
    const composer = container.querySelector<HTMLTextAreaElement>('[data-testid="scratch-message-composer"]');
    if (!composer) throw new Error("Scratch composer is unavailable");
    setTextarea(composer, "Keep the revised layout");
    await confirmDisplayedFrame(container);
    expect(onSend).not.toHaveBeenCalled();
    await render("Conversation is read-only");
    expect(button(container, "attachDraft")).toBeUndefined();
    await render();
    expect(button(container, "attachDraft")).toBeDefined();
    await act(async () => button(container, "attachDraft")?.click());
    expect(composer.value).toBe("Keep the revised layout");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="scratch-composer-send"]')?.click());

    const sent = onSend.mock.calls[0]?.[0];
    expect(sent?.content).toBe("Keep the revised layout");
    expect(sent?.files.map((file) => [file.name, livePreviewDraftReceipt(file)])).toEqual([
      [`live-preview-${frameId}.png`, receipt],
    ]);
  });
});


describe("ScratchComposer draft clearing", () => {
  it("clears the draft immediately after submit while onSend is still pending", async () => {
    const send = deferred<boolean>();
    const container = mount(() => send.promise);
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="scratch-message-composer"]',
    );
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="scratch-composer-send"]',
    );

    expect(textarea).not.toBeNull();
    expect(button).not.toBeNull();
    setTextarea(textarea as HTMLTextAreaElement, "ship it");

    act(() => {
      button?.click();
    });
    await flush();

    expect(
      container.querySelector<HTMLTextAreaElement>(
        '[data-testid="scratch-message-composer"]',
      )?.value,
    ).toBe("");

    send.resolve(true);
    await flush();
  });
});

// ADR-182 D-D4: the browser-side auto-send queue is deleted. A message typed
// while the agent is busy leaves the browser at once (the server steers or
// queues it), so a reload has nothing client-side to lose, and nothing fires
// later on its own.
describe("ScratchComposer while the agent is busy", () => {
  type BusyStatus = "Starting" | "Running" | "WaitingForUser";

  function mountBusy(props: {
    status: BusyStatus;
    // The POST that started the running turn is still in flight — it stays
    // pending for the whole turn.
    pending?: boolean;
    onSend: (payload: { content: string }) => Promise<boolean>;
    onInterrupt: () => Promise<boolean>;
  }): {
    container: HTMLDivElement;
    rerender: (status: BusyStatus) => void;
  } {
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = (status: BusyStatus): void => {
      act(() => {
        root.render(
          createElement(ScratchComposer, {
            status,
            runStatus: "Running",
            pending: props.pending ?? false,
            quickReplies: [],
            sendWhileBusy: true,
            onRecover: async () => true,
            onSend: props.onSend,
            onInterrupt: props.onInterrupt,
          }),
        );
      });
    };

    document.body.appendChild(container);
    roots.push(root);
    render(props.status);

    return { container, rerender: render };
  }

  it("sends a message typed while Running immediately and keeps no client queue", async () => {
    const sent: string[] = [];
    const busy = mountBusy({
      status: "Running",
      onSend: async (payload) => {
        sent.push(payload.content);

        return true;
      },
      onInterrupt: async () => true,
    });
    const textarea = busy.container.querySelector<HTMLTextAreaElement>(
      '[data-testid="scratch-message-composer"]',
    ) as HTMLTextAreaElement;

    setTextarea(textarea, "also check the migration");
    act(() => {
      busy.container
        .querySelector<HTMLButtonElement>(
          '[data-testid="scratch-composer-send"]',
        )
        ?.click();
    });
    await flush();
    expect(sent).toEqual(["also check the migration"]);
    expect(textarea.value).toBe("");

    // The turn ends: nothing was held back, so nothing sends by itself.
    busy.rerender("WaitingForUser");
    await flush();
    expect(sent).toEqual(["also check the migration"]);
  });

  it("Stop no longer arms an auto-send: a draft is only ever sent by the user", async () => {
    const sent: string[] = [];
    const first = mountBusy({
      status: "Running",
      onSend: async (payload) => {
        sent.push(payload.content);

        return true;
      },
      onInterrupt: async () => true,
    });

    setTextarea(
      first.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="scratch-message-composer"]',
      ) as HTMLTextAreaElement,
      "draft only",
    );
    act(() => {
      first.container
        .querySelector<HTMLButtonElement>(
          '[data-testid="scratch-composer-stop"]',
        )
        ?.click();
    });
    await flush();
    first.rerender("WaitingForUser");
    await flush();
    // A draft is only ever sent by the user: the Stop click did not queue it.
    expect(sent).toEqual([]);
    expect(
      first.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="scratch-message-composer"]',
      )?.value,
    ).toBe("draft only");
  });
  function sendButton(container: HTMLDivElement): HTMLButtonElement {
    return container.querySelector<HTMLButtonElement>(
      '[data-testid="scratch-composer-send"]',
    ) as HTMLButtonElement;
  }

  it("keeps Send usable while the turn-starting request is still pending", async () => {
    const sent: string[] = [];
    const busy = mountBusy({
      status: "Running",
      pending: true,
      onSend: async (payload) => {
        sent.push(payload.content);

        return true;
      },
      onInterrupt: async () => true,
    });
    const textarea = busy.container.querySelector<HTMLTextAreaElement>(
      '[data-testid="scratch-message-composer"]',
    ) as HTMLTextAreaElement;

    setTextarea(textarea, "steer this");
    expect(sendButton(busy.container).disabled).toBe(false);
    expect(sendButton(busy.container).textContent).toBe("scratch.send");
    act(() => sendButton(busy.container).click());
    await flush();
    expect(sent).toEqual(["steer this"]);

    setTextarea(textarea, "and this");
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          metaKey: true,
          bubbles: true,
        }),
      );
    });
    await flush();
    expect(sent).toEqual(["steer this", "and this"]);
  });

  it("keeps drafts editable without Send or turn Stop while session creation is unconfirmed", async () => {
    const sent: string[] = [];
    const starting = mountBusy({
      status: "Starting",
      onSend: async (payload) => {
        sent.push(payload.content);

        return true;
      },
      onInterrupt: async () => true,
    });
    const textarea = starting.container.querySelector<HTMLTextAreaElement>(
      '[data-testid="scratch-message-composer"]',
    ) as HTMLTextAreaElement;

    setTextarea(textarea, "too early");
    expect(sendButton(starting.container)).toBeNull();
    expect(
      starting.container.querySelector('[data-testid="scratch-composer-stop"]'),
    ).toBeNull();
    expect(starting.container.textContent).toContain("scratch.startupStage.starting_session");
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          ctrlKey: true,
          bubbles: true,
        }),
      );
    });
    await flush();
    expect(sent).toEqual([]);
    starting.rerender("Running");
    expect(
      starting.container.querySelector('[data-testid="scratch-composer-stop"]'),
    ).not.toBeNull();
    expect(textarea.value).toBe("too early");
  });

  it("T29: renders dedicated Pending startup stage without agentBusy spinner or non-functional Stop button", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);

    document.body.appendChild(container);
    roots.push(root);

    act(() => {
      root.render(
        createElement(ScratchComposer, {
          status: "Starting",
          runStatus: "Pending",
          preCreateStage: "pending_inputs",
          pending: false,
          quickReplies: [],
          sendWhileBusy: true,
          onRecover: async () => true,
          onSend: async () => true,
          onInterrupt: async () => true,
        } as ScratchComposerProps),
      );
    });

    expect(
      container.querySelector('[data-testid="scratch-startup-stage"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="scratch-startup-stage"]')
        ?.textContent,
    ).toContain("scratch.startupStage.publishing_attachments");
    expect(
      container.querySelector('[data-testid="scratch-agent-busy"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="scratch-composer-stop"]'),
    ).toBeNull();
  });

  it("T29: sends a file reference while busy and keeps a note-only draft unsent", async () => {
    const onSend = vi.fn(async () => true);
    const busy = mountBusy({
      status: "Running",
      onSend,
      onInterrupt: async () => true,
    });
    const addMetaBtn = [...busy.container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.includes("scratch.attachment"),
    );

    expect(addMetaBtn).toBeDefined();
    expect(addMetaBtn?.disabled).toBe(false);
    await act(async () => addMetaBtn!.click());
    const value = busy.container.querySelector<HTMLInputElement>(
      'input[aria-label="scratch.attachmentValue"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )!.set!;

    act(() => {
      setter.call(value, "README.md");
      value.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(sendButton(busy.container).disabled).toBe(true);
    const kind = busy.container.querySelector<HTMLButtonElement>(
      'button[aria-label="scratch.composerKindAria"]',
    )!;
    await act(async () => kind.click());
    const path = document.querySelector<HTMLElement>(
      '[role="option"][data-key="v:file_path"]',
    )!;
    await act(async () => path.click());
    expect(sendButton(busy.container).disabled).toBe(false);
    await act(async () => sendButton(busy.container).click());
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({
      content: "",
      attachments: [expect.objectContaining({ kind: "file_path", value: "README.md" })],
    }));
  });

  it("T29: reuses requestId UUID across unchanged retry and rotates on draft edit or after success", async () => {
    const seenRequestIds: Array<string | undefined> = [];
    let shouldSucceed = false;
    const container = document.createElement("div");
    const root = createRoot(container);

    document.body.appendChild(container);
    roots.push(root);

    act(() => {
      root.render(
        createElement(ScratchComposer, {
          status: "WaitingForUser",
          runStatus: "Running",
          pending: false,
          quickReplies: [],
          onRecover: async () => true,
          onSend: async (payload) => {
            seenRequestIds.push(
              (payload as { requestId?: string }).requestId,
            );

            return shouldSucceed;
          },
        }),
      );
    });

    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="scratch-message-composer"]',
    )!;
    const sendBtn = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="scratch-composer-send"]',
      )!;

    setTextarea(textarea, "retry me cleanly");
    act(() => sendBtn().click());
    await flush();

    // First attempt failed -> draft restored -> unchanged retry MUST reuse same UUID
    act(() => sendBtn().click());
    await flush();

    expect(seenRequestIds[0]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(seenRequestIds[1]).toBe(seenRequestIds[0]);

    // Editing the draft rotates requestId; succeeding clears it for the next intentional send
    shouldSucceed = true;
    setTextarea(textarea, "retry me cleanly v2");
    act(() => sendBtn().click());
    await flush();

    expect(seenRequestIds[2]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(seenRequestIds[2]).not.toBe(seenRequestIds[0]);

    // Sending identical text AGAIN after previous success is a new intentional send -> fresh UUID
    setTextarea(textarea, "retry me cleanly v2");
    act(() => sendBtn().click());
    await flush();

    expect(seenRequestIds[3]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(seenRequestIds[3]).not.toBe(seenRequestIds[2]);
  });

  it("hides metadata attach control and guards submit() when sendPending is true", async () => {
    const onSend = vi.fn<ScratchComposerProps["onSend"]>(async () => true);
    const container = document.createElement("div");
    const root = createRoot(container);

    document.body.appendChild(container);
    roots.push(root);

    const render = (pending: boolean) =>
      act(() => {
        root.render(
          createElement(ScratchComposer, {
            status: "WaitingForUser",
            runStatus: "Running",
            pending,
            quickReplies: [],
            onRecover: async () => true,
            onSend,
          }),
        );
      });

    render(false);
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="scratch-message-composer"]',
    )!;

    setTextarea(textarea, "pending guard check");
    expect(
      [...container.querySelectorAll("button")].some((btn) =>
        btn.textContent?.includes("scratch.attachment"),
      ),
    ).toBe(true);

    render(true);
    expect(
      [...container.querySelectorAll("button")].some((btn) =>
        btn.textContent?.includes("scratch.attachment"),
      ),
    ).toBe(false);
    expect(sendButton(container).disabled).toBe(true);

    // Direct form requestSubmit() and Cmd+Enter shortcut must both be no-ops while sendPending is true.
    act(() => {
      container.querySelector("form")!.requestSubmit();
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          metaKey: true,
          bubbles: true,
        }),
      );
    });
    await flush();
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea.value).toBe("pending guard check");
  });

  it("reads draftRef.current on double-submit before re-render and ignores blank attachment rows in requestId fingerprint", async () => {
    const calls: Array<{ content: string; requestId?: string }> = [];
    const onSend = vi.fn<ScratchComposerProps["onSend"]>(async (payload) => {
      calls.push({ content: payload.content, requestId: payload.requestId });

      return false;
    });
    const container = document.createElement("div");
    const root = createRoot(container);

    document.body.appendChild(container);
    roots.push(root);

    act(() => {
      root.render(
        createElement(ScratchComposer, {
          status: "WaitingForUser",
          runStatus: "Running",
          pending: false,
          quickReplies: [],
          onRecover: async () => true,
          onSend,
        }),
      );
    });

    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="scratch-message-composer"]',
    )!;
    const form = container.querySelector("form")!;

    setTextarea(textarea, "single shot");
    // Two synchronous form submissions before React commits the cleared state:
    // the second submit reads draftRef.current (already cleared by clearDraft()) and bails out.
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    await flush();
    expect(calls).toHaveLength(1);
    const firstRequestId = calls[0]?.requestId;

    expect(firstRequestId).toMatch(/^[0-9a-f-]{36}$/i);

    // Add a blank attachment row (only whitespace in label/value) and retry -> requestId stays identical.
    const addMetaBtn = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("scratch.attachment"),
    )!;

    await act(async () => addMetaBtn.click());
    const labelInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="scratch.attachmentLabel"]',
    )!;
    const valueInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="scratch.attachmentValue"]',
    )!;
    const inputSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )!.set!;

    act(() => {
      inputSetter.call(labelInput, "   ");
      labelInput.dispatchEvent(new Event("input", { bubbles: true }));
      inputSetter.call(valueInput, "   ");
      valueInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => sendButton(container).click());
    await flush();

    expect(calls).toHaveLength(2);
    expect(calls[1]?.requestId).toBe(firstRequestId);
  });

  it("disables composer textarea when startupStage is blocked, styles pill with danger tokens, disables quick replies when sendPending, and isolates concurrent busy retry requestIds (T15-5 / X03-10)", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    document.body.appendChild(container);
    roots.push(root);

    // 1. Blocked startup disables textarea and uses danger styling + role=alert.
    act(() => {
      root.render(
        createElement(ScratchComposer, {
          status: "Starting",
          runStatus: "Pending",
          preCreateStage: "blocked",
          startupBlocked: true,
          pending: false,
          quickReplies: [],
          onRecover: async () => true,
          onSend: async () => true,
        }),
      );
    });
    const blockedTextarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="scratch-message-composer"]',
    )!;
    const blockedPill = container.querySelector(
      '[data-testid="scratch-startup-stage"]',
    )!;
    expect(blockedTextarea.disabled).toBe(true);
    expect(blockedPill.getAttribute("role")).toBe("alert");
    expect(blockedPill.className).toContain("bg-danger-soft");

    // 2. Quick replies are disabled while sendPending is true.
    act(() => {
      root.render(
        createElement(ScratchComposer, {
          status: "WaitingForUser",
          runStatus: "Running",
          pending: true,
          quickReplies: [{ label: "Ship it", value: "Ship it" }],
          onRecover: async () => true,
          onSend: async () => true,
        }),
      );
    });
    const quickBtn = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Ship it"),
    ) as HTMLButtonElement;
    expect(quickBtn.disabled).toBe(true);

    // 3. Overlapping busy sends preserve independent per-fingerprint retry requestIds.
    const deferredA = Promise.withResolvers<boolean>();
    const deferredB = Promise.withResolvers<boolean>();
    const seen: Array<{ content: string; requestId?: string }> = [];
    act(() => {
      root.render(
        createElement(ScratchComposer, {
          status: "Running",
          runStatus: "Running",
          sendWhileBusy: true,
          pending: false,
          quickReplies: [],
          onRecover: async () => true,
          onSend: async (payload) => {
            seen.push({ content: payload.content, requestId: payload.requestId });
            if (payload.content === "msg-a" && seen.length === 1) {
              return deferredA.promise;
            }
            if (payload.content === "msg-b") {
              return deferredB.promise;
            }
            return true;
          },
        }),
      );
    });
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="scratch-message-composer"]',
    )!;
    setTextarea(textarea, "msg-a");
    act(() => sendButton(container).click());
    setTextarea(textarea, "msg-b");
    act(() => sendButton(container).click());
    deferredA.resolve(false);
    deferredB.resolve(true);
    await flush();

    // Retrying msg-a must reuse its original requestId (not clobbered by msg-b).
    setTextarea(textarea, "msg-a");
    act(() => sendButton(container).click());
    await flush();

    expect(seen).toHaveLength(3);
    expect(seen[0]?.content).toBe("msg-a");
    expect(seen[1]?.content).toBe("msg-b");
    expect(seen[2]?.content).toBe("msg-a");
    expect(seen[2]?.requestId).toBe(seen[0]?.requestId);
    expect(seen[1]?.requestId).not.toBe(seen[0]?.requestId);
  });
});
