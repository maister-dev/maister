import { describe, expect, it, vi } from "vitest";

import {
  DIALOGUE_IMAGE_LIMITS,
  extractClipboardImageFiles,
  formatAttachmentBytes,
  normalizePastedImageFiles,
  shouldPreventDefaultPaste,
  type ClipboardDataLike,
} from "@/lib/attachments/clipboard-images";

function fakeFile(name: string, type: string, size = 128): File {
  return new File([new Uint8Array(size)], name, { type });
}

function fakeClipboard(input: {
  items?: Array<{ kind: string; type: string; file: File | null }>;
  files?: File[];
  text?: string;
  types?: string[];
}): ClipboardDataLike {
  const items = input.items ?? [];
  const files = input.files ?? [];

  return {
    items: items.map((entry) => ({
      kind: entry.kind,
      type: entry.type,
      getAsFile: () => entry.file,
    })),
    files,
    types: input.types ?? (input.text !== undefined ? ["text/plain"] : []),
    getData: (format: string) =>
      format === "text/plain" ? (input.text ?? "") : "",
  };
}

describe("UT-CLIP-01 clipboard image extraction, normalization and bounds", () => {
  it("extracts image files from clipboardData.items and deduplicates overlapping clipboardData.files", () => {
    const png = fakeFile("image.png", "image/png", 256);
    const data = fakeClipboard({
      items: [
        { kind: "string", type: "text/plain", file: null },
        { kind: "file", type: "image/png", file: png },
      ],
      files: [png],
      text: "",
    });

    const extracted = extractClipboardImageFiles(data);

    expect(extracted).toHaveLength(1);
    expect(extracted[0]).toBe(png);
    expect(shouldPreventDefaultPaste(data, extracted)).toBe(true);
  });

  it("falls back to clipboardData.files when items is empty and ignores non-image files", () => {
    const jpeg = fakeFile("photo.jpg", "image/jpeg", 512);
    const pdf = fakeFile("spec.pdf", "application/pdf", 512);
    const data = fakeClipboard({ items: [], files: [pdf, jpeg] });

    const extracted = extractClipboardImageFiles(data);

    expect(extracted).toEqual([jpeg]);
  });

  it("never intercepts plain-text paste without image files and preserves mixed prose", () => {
    const textOnly = fakeClipboard({ text: "hello world", types: ["text/plain"] });
    const extractedEmpty = extractClipboardImageFiles(textOnly);

    expect(extractedEmpty).toEqual([]);
    expect(shouldPreventDefaultPaste(textOnly, extractedEmpty)).toBe(false);

    const png = fakeFile("shot.png", "image/png", 64);
    const filenameText = fakeClipboard({
      items: [{ kind: "file", type: "image/png", file: png }],
      text: "shot.png",
      types: ["text/plain", "Files"],
    });
    expect(shouldPreventDefaultPaste(filenameText, [png])).toBe(true);

    const mixedProse = fakeClipboard({
      items: [{ kind: "file", type: "image/png", file: png }],
      text: "See this screenshot below",
      types: ["text/plain", "Files"],
    });
    expect(shouldPreventDefaultPaste(mixedProse, [png])).toBe(false);
  });

  it("deduplicates repeated image.png and unnamed clipboard pastes into safe unique names", async () => {
    const first = fakeFile("image.png", "image/png", 100);
    const second = fakeFile("image.png", "image/png", 100);
    const unnamed = fakeFile("", "image/jpeg", 100);

    const result = await normalizePastedImageFiles(
      [first, second, unnamed],
      ["pasted-image-1.png"],
      DIALOGUE_IMAGE_LIMITS,
    );

    expect(result.rejected).toEqual([]);
    expect(result.accepted.map((file) => file.name)).toEqual([
      "pasted-image-2.png",
      "pasted-image-3.png",
      "pasted-image-1.jpg",
    ]);
    expect(result.accepted.map((file) => file.type)).toEqual([
      "image/png",
      "image/png",
      "image/jpeg",
    ]);
  });

  it("converts pasted image/webp to image/png via rasterizer and reports conversion_failed on error", async () => {
    const webp = fakeFile("clip.webp", "image/webp", 200);
    const convertedPng = fakeFile("clip.png", "image/png", 150);
    const rasterizeToPng = vi.fn().mockResolvedValueOnce(convertedPng);

    const ok = await normalizePastedImageFiles([webp], [], {
      ...DIALOGUE_IMAGE_LIMITS,
      rasterizeToPng,
    });

    expect(rasterizeToPng).toHaveBeenCalledTimes(1);
    expect(ok.rejected).toEqual([]);
    expect(ok.accepted).toHaveLength(1);
    expect(ok.accepted[0]?.type).toBe("image/png");
    expect(ok.accepted[0]?.name).toBe("clip.png");

    const failing = vi.fn().mockRejectedValueOnce(new Error("decode failed"));
    const failed = await normalizePastedImageFiles([webp], [], {
      ...DIALOGUE_IMAGE_LIMITS,
      rasterizeToPng: failing,
    });

    expect(failed.accepted).toEqual([]);
    expect(failed.rejected).toEqual([
      { fileName: "clip.webp", reason: "conversion_failed" },
    ]);
  });

  it("enforces maxFiles, maxFileBytes, maxTotalBytes, and allowedMimeTypes", async () => {
    const valid = fakeFile("a.png", "image/png", 100);
    const tooBig = fakeFile("big.png", "image/png", 250);
    const wrongType = fakeFile("doc.pdf", "application/pdf", 50);
    const third = fakeFile("b.png", "image/png", 100);
    const fourth = fakeFile("c.png", "image/png", 100);

    const result = await normalizePastedImageFiles(
      [wrongType, tooBig, valid, third, fourth],
      [],
      {
        maxFiles: 2,
        maxFileBytes: 200,
        maxTotalBytes: 180,
        allowedMimeTypes: ["image/png", "image/jpeg"],
        existingCount: 0,
        existingTotalBytes: 0,
      },
    );

    expect(result.accepted.map((file) => file.name)).toEqual(["a.png"]);
    expect(result.rejected).toEqual([
      { fileName: "doc.pdf", reason: "unsupported_type" },
      { fileName: "big.png", reason: "file_too_large" },
      { fileName: "b.png", reason: "total_too_large" },
      { fileName: "c.png", reason: "total_too_large" },
    ]);

    const overCount = await normalizePastedImageFiles([valid], [], {
      ...DIALOGUE_IMAGE_LIMITS,
      maxFiles: 1,
      existingCount: 1,
    });
    expect(overCount.rejected).toEqual([
      { fileName: "a.png", reason: "too_many_files" },
    ]);

    expect(formatAttachmentBytes(512)).toBe("512 B");
    expect(formatAttachmentBytes(1536)).toBe("1.5 KB");
    expect(formatAttachmentBytes(2 * 1024 * 1024)).toBe("2.0 MB");
  });

  it("sanitizes Cyrillic/non-ASCII filenames without producing .png.png, handles multi-line Finder paste, dedups items/files across timestamps, and checks maxFiles before rasterizing", async () => {
    const cyrillic = fakeFile("Снимок экрана.png", "image/png", 120);
    const cyrillicWithNum = fakeFile("Снимок экрана 2026.png", "image/png", 120);
    const emptyImg = fakeFile("empty.png", "image/png", 0);

    const res = await normalizePastedImageFiles(
      [cyrillic, cyrillicWithNum, emptyImg],
      [],
      DIALOGUE_IMAGE_LIMITS,
    );
    expect(res.accepted.map((f) => f.name)).toEqual([
      "pasted-image-1.png",
      "2026.png",
    ]);
    expect(res.rejected).toEqual([
      { fileName: "empty.png", reason: "conversion_failed" },
    ]);

    // Multi-line Finder filenames in text/plain should still preventDefault
    const a = fakeFile("a.png", "image/png", 50);
    const b = fakeFile("b.png", "image/png", 60);
    const multiFinder = fakeClipboard({
      items: [
        { kind: "file", type: "image/png", file: a },
        { kind: "file", type: "image/png", file: b },
      ],
      text: "a.png\nb.png\n",
      types: ["text/plain", "Files"],
    });
    expect(shouldPreventDefaultPaste(multiFinder, [a, b])).toBe(true);

    // Dedup identical item + file even with different lastModified
    const itemFile = new File([new Uint8Array(42)], "shot.png", {
      type: "image/png",
      lastModified: 1000,
    });
    const listFile = new File([new Uint8Array(42)], "shot.png", {
      type: "image/png",
      lastModified: 2000,
    });
    expect(
      extractClipboardImageFiles(
        fakeClipboard({
          items: [{ kind: "file", type: "image/png", file: itemFile }],
          files: [listFile],
        }),
      ),
    ).toHaveLength(1);

    // maxFiles checked BEFORE calling rasterizeToPng
    const rasterizeToPng = vi.fn();
    const webp = fakeFile("extra.webp", "image/webp", 120);
    const capped = await normalizePastedImageFiles([webp], ["a.png", "b.png"], {
      ...DIALOGUE_IMAGE_LIMITS,
      maxFiles: 2,
      existingCount: 2,
      rasterizeToPng,
    });
    expect(rasterizeToPng).not.toHaveBeenCalled();
    expect(capped.rejected).toEqual([
      { fileName: "extra.webp", reason: "too_many_files" },
    ]);
  });

  it("maps invalid_media, payload_too_large, and workspace_protocol_unsupported across shared UI error mappers", async () => {
    const { apiErrorText } = await import("@/lib/api-error");
    const { resolveSpaceErrorKey } = await import("@/lib/spaces/ui-helpers");
    const { knowledgeClientErrorKey } = await import(
      "@/components/brain/knowledge-client"
    );
    const { refusalKey } = await import(
      "@/components/librarian/librarian-panel"
    );
    const { MaisterError } = await import("@/lib/errors-core");

    const t = (key: string) => key;
    expect(
      apiErrorText(
        { code: "PRECONDITION", details: { reason: "invalid_media" } },
        t,
      ),
    ).toBe("invalid_media");
    expect(
      apiErrorText(
        {
          code: "PRECONDITION",
          details: { reason: "workspace_protocol_unsupported" },
        },
        t,
      ),
    ).toBe("workspace_protocol_unsupported");
    expect(
      apiErrorText(
        { code: "CONFIG", details: { reason: "payload_too_large" } },
        t,
      ),
    ).toBe("payload_too_large");
    expect(
      apiErrorText(
        { code: "CONFIG", details: { reason: "json_body_too_large" } },
        t,
      ),
    ).toBe("payload_too_large");
    expect(
      resolveSpaceErrorKey(422, {
        code: "PRECONDITION",
        details: { reason: "invalid_media" },
      }),
    ).toBe("errors.invalid_media");
    expect(
      resolveSpaceErrorKey(413, {
        code: "CONFIG",
        details: { reason: "payload_too_large" },
      }),
    ).toBe("errors.invalid_media");
    expect(
      knowledgeClientErrorKey(
        new MaisterError("PRECONDITION", "bad media", {
          details: { reason: "invalid_media" },
        }),
      ),
    ).toBe("errorInvalidMedia");
    expect(
      refusalKey({
        code: "PRECONDITION",
        details: { reason: "invalid_media" },
      }),
    ).toBe("errorInvalidMedia");
    expect(
      refusalKey({
        code: "CONFIG",
        details: { reason: "payload_too_large" },
      }),
    ).toBe("errorInvalidMedia");
  });
});
