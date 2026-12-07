// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ScratchComposer } from "@/components/scratch/scratch-composer";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));

vi.mock("@/components/librarian/librarian-provider", () => ({
  useLibrarianHostComposer: () => {},
}));

describe("UT-CLIP-04 ScratchComposer clipboard image paste, busy-state attach, and image-only submit", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    let n = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(
      () => `blob:scratch-composer-${++n}`,
    );
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("pastes repeated image.png screenshots, enables image-only send, works while busy with sendsWhileBusy, and stays disabled on recover", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const onRecover = vi.fn().mockResolvedValue(true);

    await act(async () => {
      root.render(
        createElement(ScratchComposer, {
          status: "WaitingForUser",
          runStatus: "Running",
          pending: false,
          quickReplies: [],
          onSend,
          onRecover,
        }),
      );
    });

    let input!: HTMLElement;
    await vi.waitFor(() => {
      const found = container.querySelector<HTMLElement>(
        '[data-testid="capability-composer-input"]',
      );
      expect(found).not.toBeNull();
      input = found!;
    });
    const pastePng = async () => {
      const file = new File([new Uint8Array(64)], "image.png", {
        type: "image/png",
      });
      const event = new Event("paste", {
        bubbles: true,
        cancelable: true,
      }) as ClipboardEvent;
      Object.defineProperty(event, "clipboardData", {
        value: {
          items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
          files: [],
          types: ["Files"],
          getData: () => "",
        },
      });
      await act(async () => {
        input.dispatchEvent(event);
        await Promise.resolve();
      });
    };

    await pastePng();
    await pastePng();

    expect(
      container.querySelectorAll('[data-testid="pasted-image-item"]'),
    ).toHaveLength(2);
    expect(container.textContent).toContain("pasted-image-1.png");
    expect(container.textContent).toContain("pasted-image-2.png");

    const sendBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="scratch-composer-send"]',
    )!;

    expect(sendBtn.disabled).toBe(false);

    await act(async () => {
      sendBtn.click();
      await Promise.resolve();
    });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]?.content).toBe("");
    expect(onSend.mock.calls[0]?.[0]?.files).toHaveLength(2);

    // Failed onSend (returning false) restores staged files into PastedImageStrip
    onSend.mockResolvedValueOnce(false);
    await pastePng();
    expect(
      container.querySelectorAll('[data-testid="pasted-image-item"]'),
    ).toHaveLength(1);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="scratch-composer-send"]')!
        .click();
      await Promise.resolve();
    });
    expect(
      container.querySelectorAll('[data-testid="pasted-image-item"]'),
    ).toHaveLength(1);
    // Clear restored file before next check
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="pasted-image-remove"]')!
        .click();
    });
    expect(
      container.querySelectorAll('[data-testid="pasted-image-item"]'),
    ).toHaveLength(0);

    // Busy with sendsWhileBusy=true still allows pasting and sending
    await act(async () => {
      root.render(
        createElement(ScratchComposer, {
          status: "Running",
          runStatus: "Running",
          pending: false,
          quickReplies: [],
          sendWhileBusy: true,
          onSend,
          onRecover,
        }),
      );
    });

    await pastePng();
    expect(
      container.querySelectorAll('[data-testid="pasted-image-item"]'),
    ).toHaveLength(1);
    const busySend = container.querySelector<HTMLButtonElement>(
      '[data-testid="scratch-composer-send"]',
    )!;
    expect(busySend.disabled).toBe(false);

    // Crashed/recover disables file attach button
    await act(async () => {
      root.render(
        createElement(ScratchComposer, {
          status: "Crashed",
          runStatus: "Crashed",
          pending: false,
          quickReplies: [],
          onSend,
          onRecover,
        }),
      );
    });
    const attachBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="attach-image-button"]',
    );
    expect(attachBtn?.disabled).toBe(true);
  });
});
