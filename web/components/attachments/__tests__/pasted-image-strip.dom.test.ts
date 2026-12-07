// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement, createRef, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useImagePaste } from "@/components/attachments/use-image-paste";
import {
  ImageAttachButton,
  PastedImageStrip,
} from "@/components/attachments/pasted-image-strip";
import { MessageImageAttachments } from "@/components/attachments/message-image-attachments";
import { useModalA11y } from "@/components/use-modal-a11y";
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
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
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

  it("coordinates stacked modal Escape and ref-counted scroll lock, focuses Close first, handles Arrow navigation and image onError", async () => {
    const outerClose = vi.fn();
    const ref = createRef<HTMLDivElement>();

    function OuterModalHarness({ outerOpen }: { outerOpen: boolean }) {
      useModalA11y(ref, outerClose, outerOpen);

      return createElement(
        "div",
        { ref, role: "dialog", "data-testid": "outer-drawer" },
        createElement("button", { type: "button" }, "Outer Control"),
        createElement(MessageImageAttachments, {
          attachments: [
            {
              id: "att-1",
              fileName: "first.png",
              mediaType: "image/png",
              byteSize: 1024,
              width: 100,
              height: 100,
              previewUrl: "/api/librarian/attachments/att-1",
            },
            {
              id: "att-2",
              fileName: "second.png",
              mediaType: "image/png",
              byteSize: 2048,
              width: 200,
              height: 200,
              previewUrl: "/api/librarian/attachments/att-2",
            },
          ],
        }),
      );
    }

    await act(async () => {
      root.render(createElement(OuterModalHarness, { outerOpen: true }));
    });
    expect(document.body.style.overflow).toBe("hidden");

    const thumbs = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="message-image-thumb"]',
    );
    await act(async () => {
      thumbs[0]?.click();
    });

    const backdrop = document.body.querySelector(
      '[data-testid="message-image-lightbox-backdrop"]',
    );
    expect(backdrop?.className).toContain("z-[200]");

    const lightbox = document.body.querySelector(
      '[data-testid="message-image-lightbox"]',
    )!;
    const closeBtn = lightbox.querySelector<HTMLButtonElement>(
      'button[aria-label="closePreview"]',
    );
    expect(document.activeElement).toBe(closeBtn);

    // ArrowRight advances to second attachment
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
    });
    expect(lightbox.getAttribute("aria-label")).toBe("second.png");

    // Broken image triggers onError fallback
    const img = lightbox.querySelector("img")!;
    await act(async () => {
      img.dispatchEvent(new Event("error"));
    });
    expect(
      lightbox.querySelector('[data-testid="message-image-lightbox-error"]'),
    ).not.toBeNull();

    // Pressing Escape closes ONLY the lightbox, NOT the outer drawer, and keeps body scroll locked
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(
      document.body.querySelector('[data-testid="message-image-lightbox"]'),
    ).toBeNull();
    expect(outerClose).not.toHaveBeenCalled();
    expect(document.body.style.overflow).toBe("hidden");

    // Closing the outer drawer restores body scroll lock
    await act(async () => {
      root.render(createElement(OuterModalHarness, { outerOpen: false }));
    });
    expect(document.body.style.overflow).toBe("");
  });

  it("cancels stale in-flight async rasterization on unmount without leaking blob URLs", async () => {
    let resolveRaster!: (file: File) => void;
    const rasterizeToPng = vi.fn(
      () =>
        new Promise<File>((resolve) => {
          resolveRaster = resolve;
        }),
    );
    let capturedAdd!: (files: File[]) => Promise<File[]>;

    function AsyncHarness({
      onCapture,
    }: {
      onCapture: (add: (files: File[]) => Promise<File[]>) => void;
    }) {
      const paste = useImagePaste({
        limits: { ...DIALOGUE_IMAGE_LIMITS, rasterizeToPng },
      });

      useEffect(() => {
        onCapture((files) => paste.addFiles(files, "paste"));
      }, [onCapture, paste]);

      return createElement("div");
    }

    await act(async () => {
      root.render(
        createElement(AsyncHarness, {
          onCapture: (add) => {
            capturedAdd = add;
          },
        }),
      );
    });

    const webp = new File([new Uint8Array(32)], "clip.webp", {
      type: "image/webp",
    });
    const pending = capturedAdd([webp]);
    await Promise.resolve();

    // Unmount while rasterization is still pending
    await act(async () => {
      root.unmount();
    });

    resolveRaster(
      new File([new Uint8Array(32)], "clip.png", { type: "image/png" }),
    );
    const result = await pending;
    expect(result).toEqual([]);
    expect(createdUrls).toEqual([]);
  });

  it("restores keyboard focus on remove (adjacent item and returnFocusContainerRef fallback), clears isDragging in addFiles, and guards restoreFiles after unmount", async () => {
    let capturedPaste!: ReturnType<typeof useImagePaste>;
    const containerRef = createRef<HTMLDivElement>();

    function FocusAndDragHarness({
      onCapture,
    }: {
      onCapture: (paste: ReturnType<typeof useImagePaste>) => void;
    }) {
      const paste = useImagePaste({ limits: DIALOGUE_IMAGE_LIMITS });

      useEffect(() => {
        onCapture(paste);
      }, [onCapture, paste]);

      return createElement(
        "div",
        {
          ref: containerRef,
          "data-dragging": String(paste.isDragging),
          onDragOver: paste.handleDragOver,
        },
        createElement(PastedImageStrip, {
          files: paste.files,
          previews: paste.previews,
          errorReason: paste.errorReason,
          returnFocusContainerRef: containerRef,
          onRemove: paste.removeFile,
        }),
        createElement("textarea", { "data-testid": "non-form-composer" }),
      );
    }

    await act(async () => {
      root.render(
        createElement(FocusAndDragHarness, {
          onCapture: (paste) => {
            capturedPaste = paste;
          },
        }),
      );
    });

    const hostDiv = container.firstElementChild as HTMLDivElement;
    const composer = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="non-form-composer"]',
    )!;

    // Simulate dragover setting isDragging=true, followed by direct addFiles (as when CapabilityComposer stops drop propagation)
    const dragOver = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(dragOver, "dataTransfer", {
      value: { types: ["Files"] },
    });
    await act(async () => {
      hostDiv.dispatchEvent(dragOver);
    });
    expect(hostDiv.getAttribute("data-dragging")).toBe("true");

    const f1 = new File([new Uint8Array(32)], "a.png", { type: "image/png" });
    const f2 = new File([new Uint8Array(32)], "b.png", { type: "image/png" });
    await act(async () => {
      await capturedPaste.addFiles([f1, f2], "drop");
    });
    expect(hostDiv.getAttribute("data-dragging")).toBe("false");

    // Remove first item -> focus moves to remaining remove button
    const removeButtons = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="pasted-image-remove"]',
    );
    expect(removeButtons).toHaveLength(2);
    await act(async () => {
      removeButtons[0]?.click();
      await Promise.resolve();
    });
    const remainingRemove = container.querySelector<HTMLButtonElement>(
      '[data-testid="pasted-image-remove"]',
    )!;
    expect(document.activeElement).toBe(remainingRemove);

    // Remove last item outside a <form> -> focus restores to composer via returnFocusContainerRef
    await act(async () => {
      remainingRemove.click();
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(composer);

    // Unmount and call restoreFiles -> MUST NOT create leaked blob URLs
    const createdBeforeUnmount = createdUrls.length;
    await act(async () => {
      root.unmount();
    });
    capturedPaste.restoreFiles([f1]);
    expect(createdUrls.length).toBe(createdBeforeUnmount);
  });
});
