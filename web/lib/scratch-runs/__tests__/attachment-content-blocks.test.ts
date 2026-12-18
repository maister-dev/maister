import type { StoredScratchAttachment } from "@/lib/scratch-runs/types";

import { describe, expect, it } from "vitest";

import {
  metadataAttachmentRow,
  scratchPromptContentBlocks,
} from "@/lib/scratch-runs/attachments";

function stored(
  over: Partial<StoredScratchAttachment> &
    Pick<StoredScratchAttachment, "kind" | "value">,
): StoredScratchAttachment {
  return {
    label: null,
    fileName: null,
    mimeType: null,
    byteSize: null,
    sha256: null,
    storagePath: null,
    ...over,
  };
}

describe("scratchPromptContentBlocks — attachments → path-free prompt blocks", () => {
  it("returns undefined when there are no file attachments (string path)", () => {
    expect(scratchPromptContentBlocks("hello", [])).toBeUndefined();
    expect(
      scratchPromptContentBlocks("hello", [
        stored({ kind: "text_note", value: "a note", label: "note" }),
        stored({ kind: "issue_url", value: "https://x/1" }),
      ]),
    ).toBeUndefined();
  });

  it("emits a leading text block then an opaque object reference for an uploaded file", () => {
    const blocks = scratchPromptContentBlocks("review this", [
      stored({
        kind: "uploaded_file",
        value: "b7e5e032-6049-48b2-806f-e5db714a93cb",
        fileName: "notes.txt",
        mimeType: "text/plain",
        storagePath: null,
      }),
    ]);

    expect(blocks).toEqual([
      { type: "text", text: "review this" },
      {
        type: "runtime_object",
        objectId: "b7e5e032-6049-48b2-806f-e5db714a93cb",
        name: "notes.txt",
        mimeType: "text/plain",
      },
    ]);
  });

  it("emits a resource_link for a confined file_path attachment (uri from its absolute path)", () => {
    const blocks = scratchPromptContentBlocks("look here", [
      stored({
        kind: "file_path",
        value: "/repos/demo-wt/src/app.ts",
        label: "entrypoint",
      }),
    ]);

    expect(blocks?.[1]).toEqual({
      type: "resource_link",
      uri: "file:///repos/demo-wt/src/app.ts",
      name: "entrypoint",
    });
  });

  it("falls back to the basename when a file_path attachment has no label", () => {
    const blocks = scratchPromptContentBlocks("x", [
      stored({ kind: "file_path", value: "/repos/demo-wt/src/app.ts" }),
    ]);

    expect(blocks?.[1]).toMatchObject({ name: "app.ts" });
  });

  it("skips issue_url / text_note (not file resources) but keeps file attachments", () => {
    const blocks = scratchPromptContentBlocks("mix", [
      stored({ kind: "text_note", value: "note" }),
      stored({
        kind: "uploaded_file",
        value: "b7e5e032-6049-48b2-806f-e5db714a93cb",
        fileName: "a.txt",
        storagePath: null,
      }),
      stored({ kind: "issue_url", value: "https://x/1" }),
    ]);

    expect(blocks).toHaveLength(2);
    expect(blocks?.[0]).toEqual({ type: "text", text: "mix" });
    expect(blocks?.[1]).toMatchObject({
      type: "runtime_object",
      name: "a.txt",
    });
  });

  it("normalizes blank labels and clamps prompt block names to 1..255 characters", () => {
    expect(
      metadataAttachmentRow({
        kind: "file_path",
        label: "   ",
        value: "src/index.ts",
      }).label,
    ).toBeNull();

    const longBaseName = `${"a".repeat(260)}.ts`;
    const blocks = scratchPromptContentBlocks(
      "check",
      [
        stored({
          kind: "file_path",
          label: "",
          value: "src/readme.md",
        }),
        stored({
          kind: "file_path",
          label: "   ",
          value: `/repos/demo-wt/${longBaseName}`,
        }),
        stored({
          kind: "file_path",
          label: null,
          value: `dir/${longBaseName}`,
        }),
      ],
      { useWorkspaceFileRef: false },
    );

    expect(blocks?.[1]).toMatchObject({
      type: "workspace_file_ref",
      relativePath: "src/readme.md",
      name: "readme.md",
    });
    expect(blocks?.[2]).toMatchObject({
      type: "resource_link",
      name: longBaseName.slice(0, 255),
    });
    expect(blocks?.[3]).toMatchObject({
      type: "workspace_file_ref",
      name: longBaseName.slice(0, 255),
    });
  });
});
