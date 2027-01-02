import { createHash } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { randomClientId, sha256Hex } from "@/lib/client-crypto";

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

describe("client-crypto plain-HTTP fallbacks", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("generates RFC-4122 v4 UUIDs with and without crypto.randomUUID", () => {
    expect(randomClientId()).toMatch(UUID_V4_RE);

    const realCrypto = globalThis.crypto;

    vi.stubGlobal("crypto", {
      getRandomValues: (arr: Uint8Array) => realCrypto.getRandomValues(arr),
    });
    const fallback = randomClientId();

    expect(fallback).toMatch(UUID_V4_RE);
    expect(fallback).not.toBe(randomClientId());
  });

  it("computes exact SHA-256 hex with and without crypto.subtle", async () => {
    const vectors = [
      "",
      "abc",
      "The quick brown fox jumps over the lazy dog",
      "Привет мир 🚀 ".repeat(32),
    ];

    for (const input of vectors) {
      const expected = createHash("sha256").update(input, "utf8").digest("hex");

      expect(await sha256Hex(input)).toBe(expected);
    }

    vi.stubGlobal("crypto", {
      getRandomValues: globalThis.crypto.getRandomValues.bind(
        globalThis.crypto,
      ),
    });

    for (const input of vectors) {
      const expected = createHash("sha256").update(input, "utf8").digest("hex");

      expect(await sha256Hex(input)).toBe(expected);
    }
  });
});
