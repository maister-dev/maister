// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useImagePaste } from "@/components/attachments/use-image-paste";
import {
  ImageAttachButton,
  PastedImageStrip,
} from "@/components/attachments/pasted-image-strip";
import { MessageImageAttachments } from "@/components/attachments/message-image-attachments";
import { DIALOGUE_IMAGE_LIMITS } from "@/lib/attachments/clipboard-images";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));

function TestHarness({ maxFiles = 6 }: { maxFiles?: number }) {
  const paste = useImagePaste({
    limits: { ...DIALOGUE_IMAGE_LIMITS, maxFiles },
  });

  return createElement(
    "div",
    {
      onDragOver: paste.handleDragOver,
      onDrop: paste.handleDrop,
      "data-dragging": String(paste.isDragging),
    },
    createElement("textarea", {
      "data-testid": "harness-input",
      onPaste: paste.handlePaste,
    }),
    createElement(ImageAttachButton, {
      onFiles: (files) => void paste.addFiles(files, "picker"),
    }),
    createElement(PastedImageStrip, {
      files: paste.files,
      previews: paste.previews,
      errorReason: paste.errorReason,
      onRemove: paste.removeFile,
    }),
  );
}

describe("UT-CLIP-02 reusable preview strip, URL revocation and lightbox", () => {
  let container: HTMLDivElement;
  let root: Root;
  let createdUrls: string[];
  let revokedUrls: string[];

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    createdUrls = [];
    revokedUrls = [];
    let counter = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const next = `blob:test-${++counter}`;

      createdUrls.push(next);

      return next;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revokedUrls.push(String(url));
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("stages pasted screenshots additively, revokes object URLs on remove and unmount, and announces bounds errors", async () => {
    await act(async () => {
      root.render(createElement(TestHarness, { maxFiles: 2 }));
    });

    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="harness-input"]',
    )!;
    const png1 = new File([new Uint8Array(64)], "image.png", {
      type: "image/png",
    });
    const png2 = new File([new Uint8Array(64)], "image.png", {
      type: "image/png",
    });
    const png3 = new File([new Uint8Array(64)], "image.png", {
      type: "image/png",
    });

    const firePaste = async (file: File) => {
      const event = new Event("paste", {
        bubbles: true,
        cancelable: true,
      }) as ClipboardEvent;
      Object.defineProperty(event, "clipboardData", {
        value: {
          items: [{ kind: "file", type: file.type, getAsFile: () => file }],
          files: [],
          types: ["Files"],
          getData: () => "",
        },
      });
      await act(async () => {
        textarea.dispatchEvent(event);
        await Promise.resolve();
      });
    };

    await firePaste(png1);
    await firePaste(png2);

    const thumbs = container.querySelectorAll('[data-testid="pasted-image-item"]');

    expect(thumbs).toHaveLength(2);
    expect(createdUrls).toHaveLength(2);
    expect(container.textContent).toContain("pasted-image-1.png");
    expect(container.textContent).toContain("pasted-image-2.png");

    // Third file exceeds maxFiles=2 -> announces alert without dropping existing files
    await firePaste(png3);
    const alert = container.querySelector('[role="alert"]');

    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("tooManyFiles");

    // Removing first item revokes its blob URL
    const removeButtons = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="pasted-image-remove"]',
    );

    await act(async () => {
      removeButtons[0]?.click();
    });
    expect(
      container.querySelectorAll('[data-testid="pasted-image-item"]'),
    ).toHaveLength(1);
    expect(revokedUrls).toContain("blob:test-1");

    // Unmounting revokes remaining blob URL
    await act(async () => {
      root.unmount();
    });
    expect(revokedUrls).toContain("blob:test-2");
  });

  it("opens MessageImageAttachments lightbox, links original download, and closes on Escape restoring focus", async () => {
    await act(async () => {
      root.render(
        createElement(MessageImageAttachments, {
          attachments: [
            {
              id: "att-1",
              fileName: "bug.png",
              mimeType: "image/png",
              byteSize: 2048,
              width: 800,
              height: 600,
              previewUrl: "/api/librarian/attachments/att-1",
            },
          ],
        }),
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="message-image-thumb"]',
    )!;

    trigger.focus();
    await act(async () => {
      trigger.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]');

    expect(dialog).not.toBeNull();
    const downloadLink = dialog?.querySelector<HTMLAnchorElement>("a");

    expect(downloadLink?.getAttribute("href")).toBe(
      "/api/librarian/attachments/att-1?view=original",
    );

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
