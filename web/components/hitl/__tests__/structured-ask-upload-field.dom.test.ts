// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { StructuredAskUploadField } from "@/components/hitl/structured-ask-upload-field";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

describe("UT-CLIP-02 StructuredAskUploadField clipboardData.items fallback and preview", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:ask-preview-1");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("extracts an unnamed screenshot from clipboardData.items when files is empty and renders a thumbnail preview", async () => {
    const reserveBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        reserveBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);

        return new Response(
          JSON.stringify({
            uploadId: "up-1",
            draftVersion: 1,
            state: "reserved",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          uploadId: null,
          draftVersion: 0,
          state: "empty",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    vi.stubGlobal("fetch", fetchMock);

    class FakeXhr {
      upload = { addEventListener: () => {} };
      status = 200;
      response = {
        uploadId: "up-1",
        draftVersion: 1,
        state: "sealed",
        attachmentId: "att-1",
      };
      responseType = "";
      private listeners = new Map<string, () => void>();
      open() {}
      setRequestHeader() {}
      addEventListener(name: string, fn: () => void) {
        this.listeners.set(name, fn);
      }
      send() {
        queueMicrotask(() => this.listeners.get("load")?.());
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr);

    const onAnswer = vi.fn();
    const onPending = vi.fn();

    await act(async () => {
      root.render(
        createElement(StructuredAskUploadField, {
          label: "Screenshot",
          image: true,
          required: false,
          disabled: false,
          url: "/api/runs/run-1/hitl/hitl-1/fields/f1/uploads",
          onAnswer,
          onPending,
        }),
      );
    });

    const group = container.querySelector<HTMLDivElement>('[role="group"]')!;
    const unnamedPng = new File([new Uint8Array([137, 80, 78, 71])], "", {
      type: "image/png",
    });
    const pasteEvent = new Event("paste", {
      bubbles: true,
      cancelable: true,
    }) as ClipboardEvent;

    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => unnamedPng }],
        files: [],
        types: ["Files"],
        getData: () => "",
      },
    });

    await act(async () => {
      group.dispatchEvent(pasteEvent);
    });

    await vi.waitFor(() => {
      expect(onAnswer).toHaveBeenCalledWith({ attachmentId: "att-1" });
    });

    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(reserveBodies).toHaveLength(1);
    expect(String(reserveBodies[0]?.name)).toMatch(/^pasted-image-\d+\.png$/);
    expect(
      container.querySelector('img[src="blob:ask-preview-1"]'),
    ).not.toBeNull();
  });

  it("rejects named non-image drops on image upload fields instead of falling back to upload", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(
        JSON.stringify({ uploadId: null, draftVersion: 0, state: "empty" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        createElement(StructuredAskUploadField, {
          label: "Screenshot",
          image: true,
          required: false,
          disabled: false,
          url: "/api/runs/run-1/hitl/hitl-1/fields/f1/uploads",
          onAnswer: vi.fn(),
          onPending: vi.fn(),
        }),
      );
    });

    const group = container.querySelector<HTMLDivElement>('[role="group"]')!;
    const pdf = new File([new Uint8Array(64)], "report.pdf", {
      type: "application/pdf",
    });
    const dropEvent = new Event("drop", {
      bubbles: true,
      cancelable: true,
    }) as DragEvent;
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: { files: [pdf], types: ["Files"] },
    });

    await act(async () => {
      group.dispatchEvent(dropEvent);
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
    });
    expect(
      fetchMock.mock.calls.filter(
        ([, init]) => (init as RequestInit | undefined)?.method === "POST",
      ),
    ).toHaveLength(0);
  });

  it("cancels upload if field becomes disabled during async image normalization", async () => {
    let resolveImgLoad!: () => void;
    const origCreateImageBitmap = globalThis.createImageBitmap;
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(
        () =>
          new Promise((resolve) => {
            resolveImgLoad = () =>
              resolve({ width: 10, height: 10, close: () => undefined });
          }),
      ),
    );
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    const origToBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => ({ drawImage: vi.fn() }),
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toBlob = vi.fn((cb: BlobCallback) =>
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" })),
    );

    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(
        JSON.stringify({ uploadId: null, draftVersion: 0, state: "empty" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    try {
      await act(async () => {
        root.render(
          createElement(StructuredAskUploadField, {
            label: "Screenshot",
            image: true,
            required: false,
            disabled: false,
            url: "/api/runs/run-1/hitl/hitl-1/fields/f1/uploads",
            onAnswer: vi.fn(),
            onPending: vi.fn(),
          }),
        );
      });

      const group = container.querySelector<HTMLDivElement>('[role="group"]')!;
      const webp = new File([new Uint8Array([1, 2, 3, 4])], "clip.webp", {
        type: "image/webp",
      });
      const pasteEvent = new Event("paste", {
        bubbles: true,
        cancelable: true,
      }) as ClipboardEvent;
      Object.defineProperty(pasteEvent, "clipboardData", {
        value: {
          files: [webp],
          items: [],
          types: ["Files"],
          getData: () => "",
        },
      });

      await act(async () => {
        group.dispatchEvent(pasteEvent);
      });

      // Controls are disabled while async normalization is in flight
      const pickBtn = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("pickFile"),
      );
      expect(pickBtn?.disabled).toBe(true);

      // Flip disabled=true before normalization finishes
      await act(async () => {
        root.render(
          createElement(StructuredAskUploadField, {
            label: "Screenshot",
            image: true,
            required: false,
            disabled: true,
            url: "/api/runs/run-1/hitl/hitl-1/fields/f1/uploads",
            onAnswer: vi.fn(),
            onPending: vi.fn(),
          }),
        );
      });

      await act(async () => {
        resolveImgLoad();
        await Promise.resolve();
      });

      expect(
        fetchMock.mock.calls.filter(
          ([, init]) => (init as RequestInit | undefined)?.method === "POST",
        ),
      ).toHaveLength(0);
    } finally {
      vi.stubGlobal("createImageBitmap", origCreateImageBitmap);
      HTMLCanvasElement.prototype.getContext = origGetContext;
      HTMLCanvasElement.prototype.toBlob = origToBlob;
    }
  });
});
