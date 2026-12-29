import { describe, expect, it } from "vitest";

import {
  encodeSessionContent,
  encodeSessionContentInto,
  measureSessionContentBytes,
} from "../session-content-json";

describe("bounded session JSON encoding", () => {
  it("preserves exact JSON bytes across escaping and surrogate boundaries", () => {
    const value = {
      escaped: '\\"\n\r\t\u0000é'.repeat(20_000),
      paired: "x".repeat(8191) + "😀",
      lone: "\ud800",
      omitted: undefined,
      nested: [true, null, undefined, { text: "retained" }],
    };
    const expected = JSON.stringify(value);
    const chunks = [...encodeSessionContent(value)];

    expect(
      Math.max(...chunks.map((chunk) => chunk.byteLength)),
    ).toBeLessThanOrEqual(48 * 1024);
    expect(Buffer.concat(chunks).toString("utf8")).toBe(expected);
    expect(measureSessionContentBytes(value)).toBe(
      Buffer.byteLength(expected, "utf8"),
    );

    // Scratch-buffer streaming produces identical bytes even when a part spans
    // multiple scratch fills across multibyte UTF-8 characters.
    const smallScratch = new Uint8Array(16);
    const streamed: Buffer[] = [];

    for (const chunk of encodeSessionContentInto(value, smallScratch)) {
      expect(chunk.buffer).toBe(smallScratch.buffer);
      streamed.push(Buffer.from(chunk));
    }
    expect(Buffer.concat(streamed).toString("utf8")).toBe(expected);
  });
});
