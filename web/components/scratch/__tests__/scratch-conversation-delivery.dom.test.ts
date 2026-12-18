// @vitest-environment jsdom

import type { Root } from "react-dom/client";
import type { TerminalCause } from "@/lib/domain-events/taxonomy";
import type {
  ScratchDetail,
  ScratchDialogStatus,
} from "@/lib/scratch-runs/dialog";
import type { ComponentType, ReactNode } from "react";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ScratchConversation } from "@/components/scratch/scratch-conversation";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";

// ADR-182: what the scratch dialog tells the operator about a message sent
// while the agent was busy — the transcript badge and the composer notice —
// and, since the ownership residuals (D-A2), why a Recover was refused.

const TestIntlProvider = NextIntlClientProvider as ComponentType<{
  locale: string;
  messages: typeof en;
  children?: ReactNode;
}>;

const { router, stream, transcriptProps } = vi.hoisted(() => ({
  router: { refresh: vi.fn(), push: vi.fn() },
  stream: {
    eventCount: 0,
    liveness: "live" as
      "connecting" | "live" | "reconnecting" | "disconnected" | "closed",
    reconnect: vi.fn(),
  },
  transcriptProps: { running: undefined as boolean | undefined },
}));

vi.mock("@/components/run-transcript/transcript-canvas", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/components/run-transcript/transcript-canvas")
  >();

  return {
    ...actual,
    TranscriptCanvas: (
      props: Parameters<typeof actual.TranscriptCanvas>[0],
    ) => {
      transcriptProps.running = props.running;

      return actual.TranscriptCanvas(props);
    },
  };
});

vi.mock("next/navigation", () => ({
  useRouter: () => router,
}));
vi.mock("@/lib/use-run-stream", () => ({
  useRunStream: () => ({
    eventCount: stream.eventCount,
    liveness: stream.liveness,
    reconnect: stream.reconnect,
  }),
}));
vi.mock("@/components/scratch/scratch-composer", () => ({
  ScratchComposer: (props: {
    quickReplies: { label: string; value: string }[];
    deliveryNotice: string | null;
    onRecover: (prompt: string) => Promise<boolean>;
    onSend: (payload: {
      content: string;
      attachments: never[];
      files: never[];
    }) => Promise<boolean>;
  }) =>
    createElement(
      "div",
      null,
      createElement(
        "output",
        { "data-testid": "notice" },
        props.deliveryNotice ?? "",
      ),
      createElement(
        "output",
        { "data-testid": "replies" },
        props.quickReplies.map((reply) => reply.label).join(", "),
      ),
      createElement(
        "button",
        {
          type: "button",
          onClick: () =>
            void props.onSend({
              content: "also X",
              attachments: [],
              files: [],
            }),
        },
        "send",
      ),
      createElement(
        "button",
        {
          type: "button",
          onClick: () => void props.onRecover("go on"),
        },
        "recover",
      ),
    ),
}));

let root: Root;
let container: HTMLDivElement;
let dialogStatus: ScratchDialogStatus;
let runStatus: string;
let recoverRefusal: string | null;
let terminalCause: TerminalCause | null;
let errorMetadata: ScratchDetail["scratch"]["errorMetadata"] = null;
let preCreateStage: ScratchDetail["scratch"]["preCreateStage"] = null;
let errorCode: string | null = null;
let detailAttachments: ScratchDetail["attachments"] = [];
const headerInfo = vi.fn();

function detail(): ScratchDetail {
  return {
    run: {
      id: "run-1",
      projectSlug: "p",
      capabilityAgent: "claude",
      runnerSnapshot: null,
      createdByDisplayName: "Operator",
      status: runStatus,
    },
    scratch: { dialogStatus, preCreateStage, errorCode, errorMetadata },
    messages: [
      {
        id: "m-1",
        runId: "run-1",
        sequence: 1,
        role: "user",
        content: "also X",
        createdAt: "2026-09-26T10:00:00.000Z",
        delivery: "queued",
      },
    ],
    attachments: detailAttachments,
    workspace: null,
    capabilityProfile: null,
    pendingHitl: null,
    terminalCause,
  } as unknown as ScratchDetail;
}

async function render(): Promise<void> {
  await act(async () => {
    root.render(
      createElement(
        TestIntlProvider,
        { locale: "en", messages: en },
        createElement(ScratchConversation, {
          runId: "run-1",
          canAct: true,
          onHeaderInfo: headerInfo,
        }),
      ),
    );
  });
}

// A stream event makes the conversation reload its detail (debounced 250 ms).
async function refresh(
  status: ScratchDialogStatus,
  run = "Running",
): Promise<void> {
  dialogStatus = status;
  runStatus = run;
  stream.eventCount += 1;
  await render();
  await act(async () => {
    vi.advanceTimersByTime(250);
  });
  await act(async () => {});
}

function badge(): string | null {
  return (
    container.querySelector('[data-testid="scratch-delivery-badge"]')
      ?.textContent ?? null
  );
}

function notice(): string {
  return (
    container.querySelector('[data-testid="notice"]')?.textContent ?? "missing"
  );
}

beforeEach(() => {
  headerInfo.mockClear();
  router.refresh.mockReset();
  router.push.mockReset();
  stream.eventCount = 0;
  stream.liveness = "live";
  stream.reconnect.mockReset();
  dialogStatus = "Running";
  runStatus = "Running";
  recoverRefusal = null;
  terminalCause = null;
  errorMetadata = null;
  preCreateStage = null;
  errorCode = null;
  detailAttachments = [];
  transcriptProps.running = undefined;
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === "POST" && url.endsWith("/messages")
        ? new Response(
            JSON.stringify({
              messageId: "m-2",
              sequence: 2,
              dialogStatus: "Running",
              delivery: "queued",
            }),
            { status: 202 },
          )
        : init?.method === "POST" && url.endsWith("/recover")
          ? recoverRefusal !== null
            ? new Response(
                JSON.stringify({
                  code: "CONFLICT",
                  message: "scratch run is not recoverable",
                  details: {
                    reason: "scratch_not_recoverable",
                    status: recoverRefusal,
                    ...(recoverRefusal === "NeedsInputIdle"
                      ? { next: "respond" }
                      : {}),
                  },
                }),
                { status: 409 },
              )
            : new Response(JSON.stringify({ ok: true }), { status: 200 })
          : new Response(JSON.stringify(detail()), { status: 200 }),
    ),
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("scratch host pause (ADR-183)", () => {
  it("says the execution host paused the dialog while the cause is set and the dialog waits for the user", async () => {
    const paused = () =>
      container.querySelector('[data-testid="scratch-host-paused"]')
        ?.textContent ?? null;

    errorMetadata = { cause: "host_pressure" };
    await refresh("WaitingForUser");
    expect(paused()).toBe(en.scratch.hostPaused);
    // A running turn (the operator sent again) is not paused.
    await refresh("Running");
    expect(paused()).toBeNull();
    // A plain retryable failure carries no host cause.
    errorMetadata = null;
    await refresh("WaitingForUser");
    expect(paused()).toBeNull();
  });

  // U5: the notice sits in the column's gutter, like the error notice.
  it("keeps the column's outer margin", async () => {
    errorMetadata = { cause: "host_pressure" };
    await refresh("WaitingForUser");
    expect(
      container.querySelector('[data-testid="scratch-host-paused"]')?.className,
    ).toContain("mx-4");
  });
});

// ADR-184 amendment 2026-09-28: a turn whose prompt was quarantined (its
// terminal could not be stored) failed — the dialog says so and names the
// cause, instead of a spinner that silently stopped.
describe("scratch quarantined turn", () => {
  it("says the last turn's result could not be stored while the dialog waits for the user", async () => {
    const notice = () =>
      container.querySelector('[data-testid="scratch-turn-quarantined"]');

    errorMetadata = {
      reason: "prompt_terminal_conflict",
      causeCode: "terminal_unstorable",
    };
    await refresh("WaitingForUser");
    expect(notice()?.textContent).toContain(en.scratch.turnQuarantined);
    expect(notice()?.textContent).toContain("terminal_unstorable");
    expect(
      container.querySelector('[data-testid="scratch-host-paused"]'),
    ).toBeNull();
    // The operator's next message starts a new turn.
    await refresh("Running");
    expect(notice()).toBeNull();
  });
});

it("directs an unknown-delivery legacy turn to Stop and start a new run", async () => {
  errorMetadata = { reason: "scratch_dispatch_unknown" };
  await refresh("Running");
  expect(
    container.querySelector('[data-testid="scratch-dispatch-unknown"]')
      ?.textContent,
  ).toBe(en.scratch.dispatchUnknown);
  await refresh("Review");
  expect(
    container.querySelector('[data-testid="scratch-dispatch-unknown"]'),
  ).toBeNull();
});

describe("scratch delivery feedback (ADR-182)", () => {
  it("a queued row reads Queued while it can still be sent and Not sent once the dialog ended", async () => {
    await render();
    await act(async () => {});
    expect(badge()).toBe(en.scratch.deliveryQueuedBadge);

    // Recover resumes a crashed dialog, which then sends the queued row.
    await refresh("Crashed");
    expect(badge()).toBe(en.scratch.deliveryQueuedBadge);

    for (const ended of ["Review", "Abandoned", "Done"] as const) {
      await refresh(ended);
      expect(badge(), ended).toBe(en.scratch.deliveryNotSentBadge);
    }
    // A budget stop leaves the dialog `Crashed` over a `Failed` run, which
    // Recover refuses: nothing will ever send the row.
    await refresh("Crashed", "Failed");
    expect(badge()).toBe(en.scratch.deliveryNotSentBadge);
  });

  it.each([
    ["Failed", en.scratch.recoverRefused.Failed],
    ["NeedsInputIdle", en.scratch.recoverRefused.NeedsInputIdle],
    ["Running", en.scratch.recoverRefused.Live],
  ])(
    "a Recover refused for a %s run names why instead of a generic error",
    async (status, text) => {
      recoverRefusal = status;
      dialogStatus = "Crashed";
      runStatus = "Crashed";
      await render();
      await act(async () => {});
      await act(async () => {
        [...container.querySelectorAll("button")]
          .find((button) => button.textContent === "recover")
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await Promise.resolve();
      });
      await act(async () => {});
      expect(
        container.querySelector('[role="alert"]')?.textContent ?? null,
      ).toBe(text);
    },
  );

  // B6 (ADR-177 amendment): the ended dialog says why, and a budget kill says
  // it cannot be recovered instead of offering a resume.
  it("the Crashed and Failed hints carry the run's terminal cause", async () => {
    const causeLine = () =>
      container.querySelector('[data-testid="terminal-cause-notice"]')
        ?.textContent ?? null;

    dialogStatus = "Crashed";
    runStatus = "Crashed";
    terminalCause = {
      code: "CRASH",
      reason: "agent_session_gone",
      source: "scratch",
    };
    await render();
    await act(async () => {});
    expect(container.textContent).toContain(en.scratch.recoverHint);
    expect(causeLine()).toContain(
      en.run.terminalCause.reasons.agent_session_gone,
    );

    terminalCause = {
      code: "BUDGET_EXCEEDED",
      reason: "budget_breach",
      source: "scratch",
    };
    await refresh("Crashed", "Failed");
    expect(container.textContent).toContain(en.scratch.recoverRefused.Failed);
    expect(container.textContent).not.toContain(en.scratch.recoverHint);
    // The reason's copy leads; the code's stands in only when it has none.
    expect(causeLine()).toContain(en.run.terminalCause.reasons.budget_breach);
    expect(causeLine()).not.toContain(en.run.failure.codes.BUDGET_EXCEEDED);
  });

  it("a delivery notice ends with its turn and is not revived by the next dispatched turn", async () => {
    await render();
    await act(async () => {});
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "send")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {});
    expect(notice()).toBe("queued");

    await refresh("WaitingForUser");
    expect(notice()).toBe("");
    // The queued message is dispatched: a new turn, not the one the notice
    // described.
    await refresh("Running");
    expect(notice()).toBe("");
  });
});

describe("scratch live refresh and recovery", () => {
  it("refreshes the selected history page, ignores a late tail, and keeps current replies", async () => {
    const base = detail();
    const message = base.messages[0];
    let currentText = "Older reply";
    let holdTail = false;
    let settleTail: ((response: Response) => void) | undefined;
    let rejectOlder = false;
    let revoke = false;
    let tailText = "Newest reply";

    function pageResponse(
      content: string,
      sequence: number,
      earlier: number | null,
      later: number | null,
    ): Response {
      return Response.json({
        ...base,
        scratch: { ...base.scratch, dialogStatus: "WaitingForUser" },
        run: { ...base.run, projectSlug: null },
        messages: [{ ...message, content, sequence }],
        messagePage: {
          nextBeforeSequence: earlier,
          nextAfterSequence: later,
          latestClearSequence: later === null ? null : 190,
          quickReplies: [{ label: "Answer the current turn", value: "yes" }],
          activeAsk: null,
        },
      });
    }
    const fetchPage = vi.fn(async (url: string, init?: RequestInit) => {
      if (revoke) return new Response(null, { status: 403 });
      if (init?.method === "POST" && url.endsWith("/messages")) {
        tailText = "Accepted user message";

        return Response.json({ delivery: "queued" }, { status: 202 });
      }
      if (url.endsWith("&beforeSequence=200")) {
        return rejectOlder
          ? new Response(null, { status: 503 })
          : pageResponse(currentText, 190, null, 190);
      }
      if (url.endsWith("&afterSequence=190"))
        return pageResponse("Adjacent later page", 210, 200, 210);
      expect(url).toBe("/api/scratch-runs/run-1?messageLimit=100");
      if (holdTail)
        return new Promise<Response>((resolve) => {
          settleTail = resolve;
        });

      return pageResponse(tailText, 299, 200, null);
    });

    vi.stubGlobal("fetch", fetchPage);
    const click = async (id: string): Promise<void> => {
      const button = container.querySelector<HTMLButtonElement>(
        `[data-testid="${id}"]`,
      );

      expect(button).not.toBeNull();
      await act(async () => {
        button?.click();
      });
    };

    await render();
    await act(async () => {});
    expect(container.textContent).toContain("Newest reply");
    expect(
      headerInfo.mock.calls.every(
        ([info]) => info?.status === "WaitingForUser",
      ),
    ).toBe(true);
    rejectOlder = true;
    await click("scratch-history-earlier");
    expect(container.textContent).toContain("Newest reply");
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(headerInfo).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "WaitingForUser" }),
    );

    rejectOlder = false;
    holdTail = true;
    await refresh("Running");
    expect(settleTail).toBeDefined();
    await click("scratch-history-earlier");
    await act(async () => {
      settleTail?.(pageResponse("Obsolete tail", 299, 200, null));
    });
    expect(container.textContent).not.toContain("Obsolete tail");
    expect(container.textContent).not.toContain(currentText);
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="scratch-cleared-history"] button',
    );

    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle?.click();
    });
    expect(container.textContent).toContain(currentText);
    expect(
      container.querySelector('[data-testid="replies"]')?.textContent,
    ).toBe("Answer the current turn");
    currentText = "Edited in place";
    await refresh("Running");
    expect(
      container.querySelector('[data-testid="scratch-cleared-history"] button'),
    ).toBe(toggle);
    expect(container.textContent).toContain(currentText);
    expect(fetchPage.mock.lastCall?.[0]).toContain("beforeSequence=200");
    await click("scratch-history-later");
    expect(container.textContent).toContain("Adjacent later page");
    holdTail = false;
    await click("scratch-history-latest");
    expect(container.textContent).toContain("Newest reply");
    await click("scratch-history-earlier");
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "send")
        ?.click();
    });
    expect(container.textContent).toContain("Accepted user message");
    expect(
      container.querySelector('[data-testid="scratch-history-latest"]'),
    ).toBeNull();
    revoke = true;
    await refresh("Running");
    expect(container.textContent).not.toContain(tailText);
    expect(headerInfo).toHaveBeenLastCalledWith(null);
    expect(
      container.querySelector('[data-testid="scratch-conversation"]'),
    ).toBeNull();
  });

  it("refreshes periodically under continuous 20 Hz eventCount ticks instead of starving", async () => {
    await render();
    await act(async () => {});

    const fetchMock = vi.mocked(fetch);

    fetchMock.mockClear();

    for (let tick = 0; tick < 20; tick += 1) {
      stream.eventCount += 1;
      await render();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
    }

    const detailRefreshes = fetchMock.mock.calls.filter(
      ([url, init]) =>
        url === "/api/scratch-runs/run-1?messageLimit=100" &&
        (init?.method === undefined || init.method === "GET"),
    );

    expect(detailRefreshes.length).toBeGreaterThanOrEqual(3);
    expect(detailRefreshes.length).toBeLessThanOrEqual(5);
  });

  it("keeps a user-visible error alert intact across incoming 20 Hz SSE ticks", async () => {
    recoverRefusal = "Failed";
    dialogStatus = "Crashed";
    runStatus = "Crashed";
    await render();
    await act(async () => {});

    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "recover")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {});

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      en.scratch.recoverRefused.Failed,
    );

    for (let tick = 0; tick < 10; tick += 1) {
      stream.eventCount += 1;
      await render();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
    }

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      en.scratch.recoverRefused.Failed,
    );
  });

  it("fetches project capability-catalog at most once during a 20 Hz SSE burst", async () => {
    const fetchMock = vi.mocked(fetch);

    await render();
    await act(async () => {});

    for (let tick = 0; tick < 20; tick += 1) {
      stream.eventCount += 1;
      await render();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
    }

    const detailRefreshes = fetchMock.mock.calls.filter(
      ([url, init]) =>
        url === "/api/scratch-runs/run-1?messageLimit=100" &&
        (init?.method === undefined || init.method === "GET"),
    );
    const catalogFetches = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes("/capability-catalog"),
    );
    const commandFetches = fetchMock.mock.calls.filter(([url]) =>
      String(url).endsWith("/commands"),
    );

    expect(detailRefreshes.length).toBeGreaterThanOrEqual(4);
    expect(catalogFetches.length).toBeLessThanOrEqual(1);
    expect(commandFetches.length).toBeLessThanOrEqual(1);
  });

  it("calls router.refresh() after a successful recover() on a Crashed run", async () => {
    dialogStatus = "Crashed";
    runStatus = "Crashed";
    recoverRefusal = null;
    await render();
    await act(async () => {});

    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "recover")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {});

    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("renders stream liveness and wires Reconnect on disconnected live runs, hiding when terminal", async () => {
    await render();
    await act(async () => {});

    expect(
      container.querySelector('[data-testid="run-stream-liveness"]')
        ?.textContent,
    ).toBe(en.run.streamLive);

    stream.liveness = "disconnected";
    await render();
    expect(
      container.querySelector('[data-testid="run-stream-liveness"]')
        ?.textContent,
    ).toBe(en.run.streamDisconnected);

    const reconnectButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === en.run.streamReconnect,
    );

    expect(reconnectButton).toBeDefined();
    act(() => {
      reconnectButton?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    expect(stream.reconnect).toHaveBeenCalledOnce();

    stream.liveness = "closed";
    await refresh("Done", "Done");
    expect(
      container.querySelector('[data-testid="run-stream-liveness"]'),
    ).toBeNull();
  });
});

it("edits and retries a checkpointed user turn with its selected attachments before opening a new run", async () => {
  vi.useRealTimers();
  const source = detail();
  const message = {
    ...source.messages[0],
    delivery: "prompted" as const,
    canBranch: true as const,
  };
  const attachment = {
    id: "a-1",
    runId: message.runId,
    messageId: message.id,
    kind: "text_note" as const,
    value: "Old note",
    label: null,
    fileName: null,
    byteSize: null,
    mimeType: null,
    artifactRef: null,
    sha256: null,
  };
  const snapshot: ScratchDetail = {
    ...source,
    messages: [message, { ...source.messages[0], id: "m-2", sequence: 2 }],
    attachments: [attachment],
  };
  const post = vi
    .fn<(init: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(
      Response.json({ code: "EXECUTOR_UNAVAILABLE" }, { status: 503 }),
    )
    .mockResolvedValueOnce(
      Response.json(
        {
          code: "CONFLICT",
          details: { reason: "scratch_checkpoint_unavailable" },
        },
        { status: 409 },
      ),
    )
    .mockResolvedValueOnce(Response.json({ runId: "child-1" }));

  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      expect(url).toBe("/api/scratch-runs/run-1/messages/m-1/branch");

      return post(init);
    }

    return Response.json(snapshot);
  });
  await render();
  const triggers = Array.from(container.querySelectorAll("button")).filter(
    (button) => button.textContent === en.scratch.branch.action,
  );

  expect(triggers).toHaveLength(1);
  await act(async () => triggers[0].click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const textarea = dialog.querySelector("textarea")!;
  const attachmentInput = dialog.querySelector<HTMLInputElement>(
    'input[type="checkbox"]',
  )!;
  const submit = dialog.querySelector<HTMLButtonElement>(
    'button[type="submit"]',
  )!;

  expect(textarea.value).toBe(message.content);
  expect(attachmentInput.checked).toBe(true);
  expect(post).not.toHaveBeenCalled();
  await act(async () => submit.click());
  expect(router.push).not.toHaveBeenCalled();

  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(textarea, "Try the other approach");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    attachmentInput.click();
  });
  await act(async () => submit.click());
  expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
    en.scratch.branch.checkpointUnavailable,
  );
  expect(router.push).not.toHaveBeenCalled();
  await act(async () => submit.click());
  const payloads = post.mock.calls.map(([init]) =>
    JSON.parse(String(init.body)),
  );

  expect(payloads).toEqual([
    {
      requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
      content: message.content,
      attachmentIds: [attachment.id],
    },
    {
      requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
      content: "Try the other approach",
      attachmentIds: [],
    },
    payloads[1],
  ]);
  expect(payloads[0].requestId).not.toBe(payloads[1].requestId);
  expect(router.push).toHaveBeenCalledWith("/scratch-runs/child-1");
  expect(container.textContent).toContain(message.content);
});

describe("T29 ScratchConversation localized error reasons (EN & RU)", () => {
  it("maps allowlisted follow-up error reasons to localized EN and RU copy instead of errorGeneric", async () => {
    const reasons = [
      "transfer_interrupted",
      "invalid_file_reference",
      "request_id_conflict",
      "unsafe_to_retry",
      "workspace_protocol_unsupported",
      "runner_unqualified",
      "file_limit_exceeded",
      "pending_recovery",
    ] as const;

    for (const [locale, messages] of [
      ["en", en],
      ["ru", ru],
    ] as const) {
      for (const reason of reasons) {
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url: string, init?: RequestInit) => {
            if (init?.method === "POST" && url.endsWith("/messages")) {
              return new Response(
                JSON.stringify({
                  code: "CONFLICT",
                  message: "raw server text",
                  details: { reason },
                }),
                { status: 409 },
              );
            }

            return new Response(JSON.stringify(detail()), { status: 200 });
          }),
        );
        await act(async () => {
          root.render(
            createElement(
              TestIntlProvider,
              { locale, messages },
              createElement(ScratchConversation, {
                runId: "run-1",
                canAct: true,
              }),
            ),
          );
        });
        const sendBtn = [...container.querySelectorAll("button")].find(
          (btn) => btn.textContent === "send",
        )!;

        await act(async () => sendBtn.click());
        const alertText =
          container.querySelector('[role="alert"]')?.textContent ?? "";

        expect(alertText).toBe(messages.scratch.errors[reason]);
        expect(alertText).not.toBe(messages.scratch.errorGeneric);
      }
    }
  });

  it("renders scratch-startup-blocked banner and passes running={false} when startup is blocked", async () => {
    dialogStatus = "Starting";
    runStatus = "Pending";
    preCreateStage = "pending_inputs";
    errorCode = null;
    await render();
    await act(async () => {});

    expect(
      container.querySelector('[data-testid="scratch-startup-blocked"]'),
    ).toBeNull();
    expect(transcriptProps.running).toBe(true);

    preCreateStage = "blocked";
    errorCode = null;
    await refresh("Starting", "Pending");

    const banner = container.querySelector(
      '[data-testid="scratch-startup-blocked"]',
    );

    expect(banner).not.toBeNull();
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.className).toContain("bg-danger-soft");
    expect(banner?.textContent).toContain(en.scratch.startupBlockedNotice);
    expect(transcriptProps.running).toBe(false);
  });

  it("propagates errorMetadata.reason on blocked startup for host_ineligible and pre_create_deadline_exceeded (X03-3 / T15-8)", async () => {
    dialogStatus = "Starting";
    runStatus = "Pending";
    preCreateStage = "blocked";
    errorCode = "PRECONDITION";
    errorMetadata = { reason: "host_ineligible" };
    await render();
    await act(async () => {});

    let banner = container.querySelector(
      '[data-testid="scratch-startup-blocked"]',
    );
    expect(banner?.textContent).toContain(en.scratch.errors.host_ineligible);
    expect(banner?.textContent).not.toContain(en.apiErrors.PRECONDITION);

    errorCode = "EXECUTOR_UNAVAILABLE";
    errorMetadata = { reason: "pre_create_deadline_exceeded" };
    await refresh("Starting", "Pending");

    banner = container.querySelector('[data-testid="scratch-startup-blocked"]');
    expect(banner?.textContent).toContain(
      en.scratch.errors.pre_create_deadline_exceeded,
    );
  });

  it("falls back >8 MiB images to a ?view=original download link while keeping exact 8 MiB images inline", async () => {
    const limit = 8 * 1024 * 1024;

    detailAttachments = [
      {
        id: "a-exact",
        runId: "run-1",
        messageId: "m-1",
        kind: "uploaded_file",
        label: null,
        value: "obj-exact",
        fileName: "exact.png",
        mimeType: "image/png",
        byteSize: limit,
        sha256: "a".repeat(64),
        artifactRef: "obj-exact",
      },
      {
        id: "a-over",
        runId: "run-1",
        messageId: "m-1",
        kind: "uploaded_file",
        label: null,
        value: "obj-over",
        fileName: "huge.png",
        mimeType: "image/png",
        byteSize: limit + 1,
        sha256: "b".repeat(64),
        artifactRef: "obj-over",
      },
    ];
    dialogStatus = "WaitingForUser";
    runStatus = "Running";
    await render();
    await act(async () => {});

    const overLink = container.querySelector<HTMLAnchorElement>(
      'a[href="/api/scratch-runs/run-1/attachments/a-over/preview?view=original"]',
    );
    const exactLink = container.querySelector<HTMLAnchorElement>(
      'a[href="/api/scratch-runs/run-1/attachments/a-exact/preview?view=original"]',
    );

    expect(overLink).not.toBeNull();
    expect(overLink?.getAttribute("download")).toBe("huge.png");
    expect(
      container.querySelector(
        'img[src="/api/scratch-runs/run-1/attachments/a-over/preview"]',
      ),
    ).toBeNull();
    expect(exactLink).toBeNull();
    expect(
      container.querySelector(
        'img[src="/api/scratch-runs/run-1/attachments/a-exact/preview"]',
      ),
    ).not.toBeNull();
  });

  it("falls back to apiErrorText for unmapped error codes on send instead of raw server text or errorGeneric", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST" && url.endsWith("/messages")) {
          return new Response(
            JSON.stringify({
              code: "INTERNAL",
              message: "secret internal traceback",
              details: { reason: "unmapped_internal_reason" },
            }),
            { status: 500 },
          );
        }

        return new Response(JSON.stringify(detail()), { status: 200 });
      }),
    );

    await render();
    await act(async () => {});
    const sendBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent === "send",
    )!;

    await act(async () => sendBtn.click());
    await act(async () => {});

    const alertText =
      container.querySelector('[role="alert"]')?.textContent ?? "";

    expect(alertText).toBe(en.apiErrors.CRASH);
    expect(alertText).not.toContain("secret internal traceback");
  });
});
