// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CapabilityComposer } from "@/components/capabilities/capability-composer";

describe("UT-CLIP-03 CapabilityComposer image paste and drop hooks", () => {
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

  it("invokes onPasteFiles on image paste, leaves plain-text paste untouched, handles drop, and ignores events when disabled", async () => {
    const onPasteFiles = vi.fn();
    const onDropFiles = vi.fn();
    const onChange = vi.fn();

    const sampleCatalog = [
      {
        kind: "skill" as const,
        refId: "skill-plan",
        slug: "plan",
        displayName: "plan",
        description: "Create a plan",
        argHint: null,
        canonicalToken: "@skill:plan",
        surfaceForm: "/plan",
        supported: true,
      },
    ];

    await act(async () => {
      root.render(
        createElement(CapabilityComposer, {
          agent: "claude",
          catalog: sampleCatalog,
          labels: {
            placeholder: "Write a prompt",
            unsupportedBadge: "unsupported",
          },
          value: "",
          onChange,
          onPasteFiles,
          onDropFiles,
        }),
      );
    });

    let editorEl!: HTMLElement;
    await vi.waitFor(() => {
      const found = container.querySelector<HTMLElement>(
        '[data-testid="capability-composer-input"]',
      );
      expect(found).not.toBeNull();
      editorEl = found!;
    });

    // 1. Pasting an image invokes onPasteFiles and prevents default ProseMirror handling
    const png = new File([new Uint8Array(64)], "image.png", {
      type: "image/png",
    });
    const imagePaste = new Event("paste", {
      bubbles: true,
      cancelable: true,
    }) as ClipboardEvent;
    Object.defineProperty(imagePaste, "clipboardData", {
      value: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => png }],
        files: [],
        types: ["Files"],
        getData: () => "",
      },
    });

    await act(async () => {
      editorEl.dispatchEvent(imagePaste);
    });

    expect(onPasteFiles).toHaveBeenCalledTimes(1);
    expect(onPasteFiles).toHaveBeenCalledWith([png]);
    expect(imagePaste.defaultPrevented).toBe(true);

    // 2. Plain-text paste does NOT call onPasteFiles
    const textPaste = new Event("paste", {
      bubbles: true,
      cancelable: true,
    }) as ClipboardEvent;
    Object.defineProperty(textPaste, "clipboardData", {
      value: {
        items: [],
        files: [],
        types: ["text/plain"],
        getData: (format: string) =>
          format === "text/plain" ? "/plan check" : "",
      },
    });

    await act(async () => {
      editorEl.dispatchEvent(textPaste);
    });

    expect(onPasteFiles).toHaveBeenCalledTimes(1);
    expect(editorEl.textContent).toContain("/plan check");

    // 3. Dropping files invokes onDropFiles and prevents default
    const dropEvent = new Event("drop", {
      bubbles: true,
      cancelable: true,
    }) as DragEvent;
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: { files: [png], types: ["Files"] },
    });

    await act(async () => {
      editorEl.dispatchEvent(dropEvent);
    });

    expect(onDropFiles).toHaveBeenCalledTimes(1);
    expect(onDropFiles).toHaveBeenCalledWith([png]);
    expect(dropEvent.defaultPrevented).toBe(true);

    // 3b. Re-rendering with a new onPasteFiles callback invokes the latest handler (useLatestRef)
    const nextOnPasteFiles = vi.fn();
    await act(async () => {
      root.render(
        createElement(CapabilityComposer, {
          agent: "claude",
          catalog: sampleCatalog,
          labels: {
            placeholder: "Write a prompt",
            unsupportedBadge: "unsupported",
          },
          value: "",
          onChange,
          onPasteFiles: nextOnPasteFiles,
          onDropFiles,
        }),
      );
    });
    const refreshedPaste = new Event("paste", {
      bubbles: true,
      cancelable: true,
    }) as ClipboardEvent;
    Object.defineProperty(refreshedPaste, "clipboardData", {
      value: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => png }],
        files: [],
        types: ["Files"],
        getData: () => "",
      },
    });
    await act(async () => {
      editorEl.dispatchEvent(refreshedPaste);
    });
    expect(onPasteFiles).toHaveBeenCalledTimes(1);
    expect(nextOnPasteFiles).toHaveBeenCalledTimes(1);

    // 4. Disabled composer ignores paste & drop (while still preventing default on file drops)
    await act(async () => {
      root.render(
        createElement(CapabilityComposer, {
          agent: "claude",
          catalog: [],
          disabled: true,
          labels: {
            placeholder: "Write a prompt",
            unsupportedBadge: "unsupported",
          },
          value: "",
          onChange,
          onPasteFiles,
          onDropFiles,
        }),
      );
    });

    const disabledPaste = new Event("paste", {
      bubbles: true,
      cancelable: true,
    }) as ClipboardEvent;
    Object.defineProperty(disabledPaste, "clipboardData", {
      value: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => png }],
        files: [],
        types: ["Files"],
        getData: () => "",
      },
    });

    await act(async () => {
      editorEl.dispatchEvent(disabledPaste);
    });

    const disabledDrop = new Event("drop", {
      bubbles: true,
      cancelable: true,
    }) as DragEvent;
    Object.defineProperty(disabledDrop, "dataTransfer", {
      value: { files: [png], types: ["Files"] },
    });
    await act(async () => {
      editorEl.dispatchEvent(disabledDrop);
    });

    expect(onPasteFiles).toHaveBeenCalledTimes(1);
    expect(onDropFiles).toHaveBeenCalledTimes(1);
    expect(disabledDrop.defaultPrevented).toBe(true);
  });
});
