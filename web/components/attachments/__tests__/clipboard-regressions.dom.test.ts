// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TranscriptView } from "@/components/run-transcript/transcript-view";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

describe("Clipboard review regressions: TranscriptView empty-body suppression", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("omits empty text container for image-only user messages while rendering attachments", async () => {
    await act(async () => {
      root.render(
        createElement(TranscriptView, {
          messages: [
            {
              id: "m-1",
              role: "user",
              content: "",
              createdAt: "2026-12-06T12:00:00.000Z",
            },
            {
              id: "m-2",
              role: "user",
              content: "   ",
              createdAt: "2026-12-06T12:00:01.000Z",
            },
          ],
          renderAttachments: (messageId) =>
            messageId === "m-1"
              ? createElement(
                  "div",
                  { "data-testid": "attached-thumb" },
                  "pasted-image-1.png",
                )
              : null,
          labels: {
            thinking: "Thinking",
            rawEvent: "Raw",
            input: "Input",
            result: "Result",
            copy: "Copy",
            copied: "Copied",
            toolCount: (name: string, count: number) => `${name} x${count}`,
          },
        }),
      );
    });

    // Image-only message renders its attachment without an empty text body;
    // whitespace-only message with no attachments renders nothing.
    expect(
      container.querySelector('[data-testid="attached-thumb"]'),
    ).not.toBeNull();
    expect(container.querySelectorAll("article")).toHaveLength(1);
    const proseBodies = container.querySelectorAll("p.whitespace-pre-wrap");
    expect(proseBodies).toHaveLength(0);
  });
});
