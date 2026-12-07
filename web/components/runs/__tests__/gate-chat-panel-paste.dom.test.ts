// @vitest-environment jsdom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  GateChatPanel,
  type GateChatLabels,
} from "@/components/runs/gate-chat-panel";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

const labels: GateChatLabels = {
  title: "Ask the agent",
  placeholder: "Ask a question",
  send: "Send",
  sending: "Sending",
  unavailable: "Unavailable",
  idleCostWarning: "Idle resume cost warning",
  revertNotice: "Changes reverted",
  agentLabel: "Agent",
  error: "Failed",
  transcript: {
    thinking: "Thinking",
    rawEvent: "Raw event",
    input: "Input",
    result: "Result",
    copy: "copy",
    copied: "copied",
    toolCount: "{name} x{count}",
  },
};

function makePngFile(name = "image.png"): File {
  return new File(
    [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])],
    name,
    { type: "image/png" },
  );
}

function dispatchImagePaste(target: EventTarget, file: File): void {
  const event = new Event("paste", { bubbles: true, cancelable: true });

  Object.defineProperty(event, "clipboardData", {
    value: {
      items: [
        {
          kind: "file",
          type: file.type,
          getAsFile: () => file,
        },
      ],
      files: [file],
      types: ["Files"],
    },
  });
  target.dispatchEvent(event);
}

describe("IT-CLIP-12 — GateChatPanel clipboard image paste", () => {
  let container: HTMLDivElement;
  let root: Root;
  let createObjectURLSpy: ReturnType<typeof vi.spyOn>;
  let revokeObjectURLSpy: ReturnType<typeof vi.spyOn>;
  const fetchMock = vi.fn();

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    createObjectURLSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:gate-chat-preview");
    revokeObjectURLSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    createObjectURLSpy.mockRestore();
    revokeObjectURLSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("enables image-only send on paste, submits FormData, and renders MessageImageAttachments alongside gate-chat-revert-notice", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            availability: { available: true },
            idleResumeCost: false,
            messages: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            runId: "run-1",
            hitlRequestId: "hitl-1",
            resumed: false,
            userMessage: {
              id: "u-1",
              role: "user",
              authorLabel: "Reviewer",
              body: "",
              seq: 1,
              mutationReverted: false,
              createdAt: "2026-06-10T10:00:00.000Z",
              attachments: [
                {
                  id: "att-1",
                  fileName: "image.png",
                  mediaType: "image/png",
                  byteSize: 12,
                  width: 6,
                  height: 5,
                  previewUrl:
                    "/api/runs/run-1/hitl/hitl-1/chat/attachments/att-1",
                  downloadUrl:
                    "/api/runs/run-1/hitl/hitl-1/chat/attachments/att-1?view=original",
                },
              ],
            },
            agentMessage: {
              id: "a-1",
              role: "agent",
              authorLabel: "Agent",
              body: "Reverted reply",
              seq: 2,
              mutationReverted: true,
              createdAt: "2026-06-10T10:00:01.000Z",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

    await act(async () => {
      root.render(
        createElement(GateChatPanel, {
          runId: "run-1",
          hitlRequestId: "hitl-1",
          canAct: true,
          labels,
        }),
      );
    });

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    const sendBtn = container.querySelector(
      '[data-testid="gate-chat-send"]',
    ) as HTMLButtonElement;

    expect(textarea).toBeTruthy();
    expect(sendBtn.disabled).toBe(true);

    await act(async () => {
      dispatchImagePaste(textarea, makePngFile("image.png"));
    });

    // Preview strip renders and Send button is now enabled with empty text.
    expect(
      container.querySelector('[data-testid="pasted-image-strip"]'),
    ).toBeTruthy();
    expect(sendBtn.disabled).toBe(false);

    await act(async () => {
      sendBtn.click();
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, postInit] = fetchMock.mock.calls[1] as [string, RequestInit];

    expect(postInit.method).toBe("POST");
    expect(postInit.body).toBeInstanceOf(FormData);
    const sentForm = postInit.body as FormData;

    expect(JSON.parse(String(sentForm.get("payload")))).toEqual({
      message: "",
    });
    expect(sentForm.getAll("files")).toHaveLength(1);

    // Strip cleared after success, transcript renders attachment thumbnail AND revert notice.
    expect(
      container.querySelector('[data-testid="pasted-image-strip"]'),
    ).toBeNull();
    const transcript = container.querySelector(
      '[data-testid="gate-chat-transcript"]',
    );

    expect(transcript).toBeTruthy();
    expect(
      transcript?.querySelector('[data-testid="message-image-attachments"]'),
    ).toBeTruthy();
    expect(
      transcript?.querySelector('[data-testid="gate-chat-revert-notice"]'),
    ).toBeTruthy();
  });

  it("renders localized apiErrors key on 422 invalid_media instead of raw English server message", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            availability: { available: true },
            idleResumeCost: false,
            messages: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: "PRECONDITION",
            message: "Raw English server message that should not leak",
            details: { reason: "invalid_media" },
          }),
          { status: 422, headers: { "Content-Type": "application/json" } },
        ),
      );

    await act(async () => {
      root.render(
        createElement(GateChatPanel, {
          runId: "run-1",
          hitlRequestId: "hitl-1",
          canAct: true,
          labels,
        }),
      );
    });

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    const sendBtn = container.querySelector(
      '[data-testid="gate-chat-send"]',
    ) as HTMLButtonElement;

    await act(async () => {
      dispatchImagePaste(textarea, makePngFile("corrupt.png"));
    });
    await act(async () => {
      sendBtn.click();
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("invalid_media");
    expect(alert?.textContent).not.toContain("Raw English server message");
    // Staged file is retained on failed send so user can edit/retry without re-pasting
    expect(
      container.querySelectorAll('[data-testid="pasted-image-item"]'),
    ).toHaveLength(1);
  });

  it("aborts and ignores stale in-flight send() responses when hitlRequestId changes", async () => {
    let resolveStalePost!: (response: Response) => void;
    const stalePostPromise = new Promise<Response>((resolve) => {
      resolveStalePost = resolve;
    });

    fetchMock
      // GET gate-1
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            availability: { available: true },
            idleResumeCost: false,
            messages: [
              {
                id: "m-g1-0",
                role: "user",
                body: "gate 1 message",
                createdAt: new Date().toISOString(),
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      // POST gate-1 (held open)
      .mockImplementationOnce(() => stalePostPromise)
      // GET gate-2
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            availability: { available: true },
            idleResumeCost: false,
            messages: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

    await act(async () => {
      root.render(
        createElement(GateChatPanel, {
          runId: "run-1",
          hitlRequestId: "hitl-1",
          canAct: true,
          labels,
        }),
      );
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("gate 1 message");
    });

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      dispatchImagePaste(textarea, makePngFile("gate1.png"));
    });
    const sendBtn = container.querySelector(
      '[data-testid="gate-chat-send"]',
    ) as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });

    // Switch to hitl-2 while gate-1 POST is still in flight
    await act(async () => {
      root.render(
        createElement(GateChatPanel, {
          runId: "run-1",
          hitlRequestId: "hitl-2",
          canAct: true,
          labels,
        }),
      );
    });
    expect(container.textContent).not.toContain("gate 1 message");
    expect(
      container.querySelectorAll('[data-testid="pasted-image-item"]'),
    ).toHaveLength(0);

    // Stage a new image in gate-2 before stale gate-1 response arrives
    const textarea2 = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      dispatchImagePaste(textarea2, makePngFile("gate2.png"));
    });
    expect(
      container.querySelectorAll('[data-testid="pasted-image-item"]'),
    ).toHaveLength(1);

    // Resolve stale gate-1 POST -> must NOT append to gate-2 or wipe gate-2's staged file
    await act(async () => {
      resolveStalePost(
        new Response(
          JSON.stringify({
            userMessage: {
              id: "m-stale-u",
              role: "user",
              body: "stale gate 1 reply",
              createdAt: new Date().toISOString(),
            },
            agentMessage: {
              id: "m-stale-a",
              role: "agent",
              body: "stale agent reply",
              createdAt: new Date().toISOString(),
            },
            resumed: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await Promise.resolve();
    });

    expect(container.textContent).not.toContain("stale gate 1 reply");
    expect(container.textContent).not.toContain("stale agent reply");
    expect(
      container.querySelectorAll('[data-testid="pasted-image-item"]'),
    ).toHaveLength(1);
  });
});
