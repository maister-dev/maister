import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { selectAmbientItems } from "@/lib/brain/ambient";
import {
  buildMultilingualTsQuerySql,
  buildSafeHighlightSnippet,
  buildSafeTsQueryInput,
  fuseRrfRankings,
  HYBRID_RANKER_VERSION,
  MAX_VECTOR_COSINE_DISTANCE,
  normalizeRrfScore,
  normalizeSearchQuery,
  resetHybridSearchCircuitBreaker,
  RRF_K,
  RRF_SCORE_SCALE,
  RRF_WEIGHTS,
  tryEmbedQueryWithFallback,
} from "@/lib/brain/hybrid-search";
import {
  decodeRankedKnowledgeCursor,
  encodeRankedKnowledgeCursor,
  InvalidKeysetCursorError,
  signKnowledgeCursor,
} from "@/lib/brain/knowledge-cursor";
import { BRAIN_POLICY } from "@/lib/brain/policy";
import { MaisterError } from "@/lib/errors";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("normalizeSearchQuery", () => {
  it("applies NFC normalization and handles mixed RU+EN+code identifiers", () => {
    // Decomposed Cyrillic й (и + combining breve) -> NFC composed й
    const decomposed =
      "настрои\u0306ка getAdminAcpRunners web/lib/brain/hybrid-search.ts";
    const result = normalizeSearchQuery(decomposed);

    expect(result.isEmpty).toBe(false);
    expect(result.normalized).toBe(decomposed.normalize("NFC"));
    expect(result.tokens).toContain("настройка");
    expect(result.tokens).toContain("getAdminAcpRunners");
    expect(result.tokens).toContain("get");
    expect(result.tokens).toContain("Admin");
    expect(result.tokens).toContain("Acp");
    expect(result.tokens).toContain("Runners");
    expect(result.tokens).toContain("web/lib/brain/hybrid-search.ts");
    expect(result.tokens).toContain("hybrid");
    expect(result.tokens).toContain("search");
  });

  it("expands snake_case and kebab-case while preserving exact original symbols", () => {
    const result = normalizeSearchQuery(
      "brain_items_revision_consistent agent-memory-vault",
    );

    expect(result.exactTokens).toEqual([
      "brain_items_revision_consistent",
      "agent-memory-vault",
    ]);
    expect(result.tokens).toEqual(
      expect.arrayContaining([
        "brain_items_revision_consistent",
        "brain",
        "items",
        "revision",
        "consistent",
        "agent-memory-vault",
        "agent",
        "memory",
        "vault",
      ]),
    );
  });

  it("clamps queries to 2000 chars without splitting UTF-16 surrogate pairs", () => {
    const prefix = "a".repeat(1999);
    const emoji = "🚀"; // 2 UTF-16 code units
    const result = normalizeSearchQuery(`${prefix}${emoji}tail`);

    expect(result.normalized.length).toBeLessThanOrEqual(2000);
    // Must not leave a lone high surrogate at the end
    const lastCode = result.normalized.charCodeAt(result.normalized.length - 1);

    expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true);
  });

  it("marks empty and whitespace-only queries as isEmpty", () => {
    expect(normalizeSearchQuery("   \n\t  ").isEmpty).toBe(true);
    expect(normalizeSearchQuery("").isEmpty).toBe(true);
  });
});

describe("buildSafeTsQueryInput & buildMultilingualTsQuerySql", () => {
  it("neutralizes kebab-case negation traps, unbalanced quotes, and boolean operators", () => {
    const safe = buildSafeTsQueryInput(
      `agent-memory-vault "unbalanced & | ! (ERROR-123) OR foo`,
    );

    expect(safe).not.toBeNull();
    expect(safe!.exactProse).not.toMatch(/(?:^|\s)-/);
    expect(safe!.exactProse).not.toContain('"');
    expect(safe!.exactProse).not.toContain("&");
    expect(safe!.exactProse).not.toContain("|");
    expect(safe!.exactProse).not.toContain("!");
    expect(safe!.exactProse).toContain("agent memory vault");
    expect(safe!.broadOrInput).toContain(" OR ");
    expect(safe!.broadOrInput).toContain("error");
    expect(safe!.broadOrInput).toContain("123");
  });

  it("returns null for empty or punctuation-only queries", () => {
    expect(buildSafeTsQueryInput("   ")).toBeNull();
    expect(buildSafeTsQueryInput(`"" && || !! () ---`)).toBeNull();
    expect(buildMultilingualTsQuerySql("   ---   ")).toBeNull();
  });

  it("builds SQL fragments for valid multilingual queries", () => {
    const ts = buildMultilingualTsQuerySql(
      "настройка миграций getAdminAcpRunners",
    );

    expect(ts).not.toBeNull();
    expect(ts!.exactTsQuery).toBeDefined();
    expect(ts!.broadTsQuery).toBeDefined();
  });
});

describe("fuseRrfRankings", () => {
  it("computes exact weighted RRF scores with bigint quantization and deterministic tie-breaking", () => {
    expect(HYBRID_RANKER_VERSION).toBe("hybrid-rrf-v2");
    expect(RRF_K).toBe(60);
    expect(RRF_WEIGHTS).toEqual({ vector: 1.0, fts: 0.85, trigram: 0.55 });
    expect(RRF_SCORE_SCALE).toBe(1_000_000_000);

    const t1 = new Date("2026-01-01T00:00:00Z");
    const t2 = new Date("2026-01-02T00:00:00Z");

    const fused = fuseRrfRankings([
      {
        leg: "vector",
        items: [
          { id: "a", createdAt: t1 },
          { id: "b", createdAt: t2 },
        ],
      },
      {
        leg: "fts",
        items: [
          { id: "b", createdAt: t2 },
          { id: "c", createdAt: t1 },
        ],
      },
      {
        leg: "trigram",
        items: [{ id: "b", createdAt: t2 }],
      },
    ]);

    // b is rank 2 vec + rank 1 fts + rank 1 trigram
    const expectedB = 1.0 / (60 + 2) + 0.85 / (60 + 1) + 0.55 / (60 + 1);
    const expectedBScaled = BigInt(Math.round(expectedB * RRF_SCORE_SCALE));

    expect(fused[0]?.id).toBe("b");
    expect(fused[0]?.scoreScaled).toBe(expectedBScaled);
    expect(fused[0]?.score).toBeGreaterThan(0.25);
    expect(fused[0]?.score).toBeLessThanOrEqual(1);
    expect(typeof fused[0]?.scoreScaled).toBe("bigint");
  });

  it("tie-breaks equal scoreScaled deterministically by createdAt DESC, id DESC", () => {
    const older = new Date("2026-01-01T00:00:00Z");
    const newer = new Date("2026-01-03T00:00:00Z");

    const fused = fuseRrfRankings([
      {
        leg: "fts",
        items: [
          { id: "id-1", createdAt: older, legScore: 0.5 },
          { id: "id-2", createdAt: newer, legScore: 0.5 },
          { id: "id-3", createdAt: newer, legScore: 0.5 },
        ],
      },
    ]);

    expect(fused.map((r) => r.id)).toEqual(["id-3", "id-2", "id-1"]);
    expect(fused[0]?.scoreScaled).toBe(fused[1]?.scoreScaled);
    expect(fused[1]?.scoreScaled).toBe(fused[2]?.scoreScaled);
  });

  it("supports graceful 2-leg lexical-only fusion when vector leg is absent", () => {
    const fused = fuseRrfRankings([
      {
        leg: "fts",
        items: [
          { id: "only-lex", createdAt: new Date("2026-01-01T00:00:00Z") },
        ],
      },
      {
        leg: "trigram",
        items: [
          { id: "only-lex", createdAt: new Date("2026-01-01T00:00:00Z") },
        ],
      },
    ]);

    expect(fused).toHaveLength(1);
    expect(fused[0]?.score).toBeCloseTo(1, 6);
  });

  it("calibrates rank-1 trigram-only indexed chunk in 3-leg hybrid mode above ambientIndexedMinScore while preserving scoreScaled and strict monotonicity", () => {
    const t1 = new Date("2026-01-01T00:00:00Z");
    const fused = fuseRrfRankings(
      [
        { leg: "vector", items: [] },
        { leg: "fts", items: [] },
        {
          leg: "trigram",
          items: [
            { id: "trigram-1", createdAt: t1, legScore: 0.9 },
            { id: "trigram-2", createdAt: t1, legScore: 0.7 },
          ],
        },
      ],
      { activeLegs: ["vector", "fts", "trigram"] },
    );

    const expectedRaw1 = RRF_WEIGHTS.trigram / (RRF_K + 1);
    const expectedScaled1 = BigInt(Math.round(expectedRaw1 * RRF_SCORE_SCALE));

    expect(fused[0]?.id).toBe("trigram-1");
    expect(fused[0]?.rawRrf).toBeCloseTo(expectedRaw1, 12);
    expect(fused[0]?.scoreScaled).toBe(expectedScaled1);
    expect(fused[0]?.score).toBeGreaterThanOrEqual(
      BRAIN_POLICY.ambientIndexedMinScore,
    );
    expect(fused[0]?.score).toBeLessThanOrEqual(1);
    expect(fused[0]!.score).toBeGreaterThan(fused[1]!.score);

    const selected = selectAmbientItems([
      {
        tier: "indexed",
        id: fused[0]!.id,
        chunkId: fused[0]!.id,
        kind: "markdown",
        title: "Checkpoint guide",
        content: "PostgreSQL checkpoint recovery steps",
        preview: "PostgreSQL checkpoint recovery steps",
        confidence: 1,
        score: fused[0]!.score,
        pointer: {
          sourcePath: "docs/checkpoint.md",
          stableId: "docs/checkpoint.md#1",
          sourceRange: null,
        },
      },
    ]);

    expect(selected.map((item) => item.id)).toEqual(["trigram-1"]);
  });

  it("normalizeRrfScore matches fuseRrfRankings normalization and defines a strict cosine cutoff below orthogonal 1.0", () => {
    expect(MAX_VECTOR_COSINE_DISTANCE).toBeGreaterThan(0);
    expect(MAX_VECTOR_COSINE_DISTANCE).toBeLessThan(1);

    const activeLegs = ["vector", "fts", "trigram"] as const;
    const rawRank1Vec = RRF_WEIGHTS.vector / (RRF_K + 1);
    const score = normalizeRrfScore(rawRank1Vec, activeLegs);

    expect(score).toBeGreaterThan(0.5);
    expect(score).toBeLessThan(1);
    expect(normalizeRrfScore(0, activeLegs)).toBe(0);
    expect(normalizeRrfScore(-1, activeLegs)).toBe(0);
  });
});

describe("tryEmbedQueryWithFallback", () => {
  it("returns lexical-only when embedding client is unconfigured (never throws)", async () => {
    resetHybridSearchCircuitBreaker();

    const result = await tryEmbedQueryWithFallback("hello", {
      getClient: async () => null,
    });

    expect(result).toEqual({
      mode: "lexical-only",
      vector: null,
      model: null,
      dimensions: null,
      reason: "unconfigured",
    });
  });

  it("degrades to lexical-only on 503/timeout, trips circuit breaker for TTL, and recovers after TTL", async () => {
    resetHybridSearchCircuitBreaker();
    let clock = 10_000;
    let shouldFail = true;
    const embedSpy = vi.fn(async () => {
      if (shouldFail) {
        throw new MaisterError("EMBEDDING_UNAVAILABLE", "503 outage");
      }

      return [[1, 0, 0]];
    });

    const getClient = async () => ({
      provider: "openai_compatible" as const,
      model: "test-model",
      dimensions: 3,
      version: "test-model@3",
      embed: embedSpy,
      complete: async () => "",
    });

    const first = await tryEmbedQueryWithFallback("hello", {
      getClient,
      nowMs: () => clock,
    });

    expect(first.mode).toBe("lexical-only");
    expect(first.vector).toBeNull();
    expect(embedSpy).toHaveBeenCalledTimes(1);

    // Within 60s TTL: circuit is open, embedSpy must NOT be called
    clock += 30_000;
    const second = await tryEmbedQueryWithFallback("hello", {
      getClient,
      nowMs: () => clock,
    });

    expect(second).toMatchObject({
      mode: "lexical-only",
      vector: null,
      reason: "circuit_open",
    });
    expect(embedSpy).toHaveBeenCalledTimes(1);

    // After 60s TTL expires: recovers to hybrid
    clock += 35_000;
    shouldFail = false;
    const third = await tryEmbedQueryWithFallback("hello", {
      getClient,
      nowMs: () => clock,
    });

    expect(third).toEqual({
      mode: "hybrid",
      vector: [1, 0, 0],
      model: "test-model",
      dimensions: 3,
    });
    expect(embedSpy).toHaveBeenCalledTimes(2);
  });

  it("handles slow/hanging embed calls via timeout without throwing", async () => {
    resetHybridSearchCircuitBreaker();

    const result = await tryEmbedQueryWithFallback("timeout query", {
      timeoutMs: 25,
      getClient: async () => ({
        provider: "openai_compatible",
        model: "slow-model",
        dimensions: 3,
        version: "slow-model@3",
        embed: async () =>
          new Promise((resolve) => {
            setTimeout(() => resolve([[1, 0, 0]]), 500);
          }),
        complete: async () => "",
      }),
    });

    expect(result).toMatchObject({
      mode: "lexical-only",
      vector: null,
      reason: "timeout",
    });
  });
});

describe("buildSafeHighlightSnippet", () => {
  it("highlights matched tokens cleanly without HTML injection", () => {
    const content =
      "Use <script>alert(1)</script> never; prefer getAdminAcpRunners for safe execution.";
    const segments = buildSafeHighlightSnippet(
      content,
      "<script> getAdminAcpRunners",
      240,
    );

    const joined = segments.map((s) => s.text).join("");

    expect(joined.length).toBeLessThanOrEqual(240);
    expect(joined).toContain("<script>");
    expect(
      segments.some((s) => s.match && s.text.includes("getAdminAcpRunners")),
    ).toBe(true);
  });

  it("falls back to trigram/substring window for CJK and typo queries", () => {
    const cjkContent =
      "前面有很多无关的说明文字用于测试截断窗口定位，最终这里记录了分布式锁超时处理的详细步骤。";
    const cjkSegments = buildSafeHighlightSnippet(cjkContent, "分布式锁", 32);
    const cjkText = cjkSegments.map((s) => s.text).join("");

    expect(cjkText.length).toBeLessThanOrEqual(32);
    expect(cjkText).toContain("分布式锁");
    expect(
      cjkSegments.some((s) => s.match && s.text.includes("分布式锁")),
    ).toBe(true);

    const typoContent =
      "Long preamble before the section describing PostgreSQL checkpoint recovery steps.";
    const typoSegments = buildSafeHighlightSnippet(
      typoContent,
      "PostgeSQL chekpoint",
      45,
    );
    const typoText = typoSegments.map((s) => s.text).join("");

    expect(typoText.length).toBeLessThanOrEqual(45);
    expect(typoText.toLowerCase()).toContain("checkpoint");
  });

  it("never splits UTF-16 surrogate pairs at windowStart", () => {
    const content =
      "a".repeat(20) + "🚀" + "x".repeat(5) + "needle" + "y".repeat(30);
    const segments = buildSafeHighlightSnippet(content, "needle", 20);
    const joined = segments.map((s) => s.text).join("");

    expect(joined.length).toBeLessThanOrEqual(20);
    expect(joined.isWellFormed()).toBe(true);
    expect(joined).toContain("needle");
  });

  it("avoids offset drift after Unicode case-expanding characters like Turkish İ", () => {
    const content = "İ".repeat(10) + " target";
    const segments = buildSafeHighlightSnippet(content, "target", 240);
    const joined = segments.map((s) => s.text).join("");

    expect(joined).toBe(content);
    expect(segments.some((s) => s.match && s.text === "target")).toBe(true);
  });

  it("enforces maxChars strictly even when maxChars <= 6", () => {
    const content = "prefix content before target word and trailing suffix";

    for (const maxChars of [1, 3, 5, 6]) {
      const segments = buildSafeHighlightSnippet(content, "target", maxChars);
      const joined = segments.map((s) => s.text).join("");

      expect(joined.length).toBeLessThanOrEqual(maxChars);
      expect(joined.isWellFormed()).toBe(true);
    }

    expect(buildSafeHighlightSnippet(content, "target", 0)).toEqual([]);
  });

  it("never splits UTF-16 surrogate pairs at windowEnd across small, default, and matrix maxChars", () => {
    const smallContent = "needle " + "a".repeat(8) + "🚀" + "y".repeat(20);
    const smallSegments = buildSafeHighlightSnippet(smallContent, "needle", 19);
    const smallJoined = smallSegments.map((s) => s.text).join("");

    expect(smallJoined.length).toBeLessThanOrEqual(19);
    expect(smallJoined.isWellFormed()).toBe(true);
    expect(smallJoined).toBe("needle aaaaaaaa...");

    const defaultContent = "needle " + "a".repeat(229) + "🚀" + "y".repeat(20);
    const defaultSegments = buildSafeHighlightSnippet(defaultContent, "needle");
    const defaultJoined = defaultSegments.map((s) => s.text).join("");

    expect(defaultJoined.length).toBeLessThanOrEqual(240);
    expect(defaultJoined.isWellFormed()).toBe(true);
    expect(defaultJoined.endsWith("...")).toBe(true);

    for (let pad = 0; pad <= 25; pad++) {
      const matrixContent = "a".repeat(pad) + "🚀" + "b".repeat(20);

      for (let maxChars = 0; maxChars <= 30; maxChars++) {
        for (const q of ["a", ""]) {
          const segs = buildSafeHighlightSnippet(matrixContent, q, maxChars);
          const joined = segs.map((s) => s.text).join("");

          expect(joined.length).toBeLessThanOrEqual(maxChars);
          expect(joined.isWellFormed()).toBe(true);
        }
      }
    }
  });

  it("bounds snippet extraction runtime (< 50 ms) for 500-token and 2000-char CJK queries on ~49 KB documents", () => {
    const bigDoc = "abcdef ".repeat(7000);
    const prefixes = ["a", "b", "c", "d", "e"] as const;
    const tokens500 = Array.from({ length: 500 }, (_, i) => {
      const prefix = prefixes[Math.floor(i / 100)]!;

      return `${prefix}${String(i % 100).padStart(2, "0")}`;
    }).join(" ");

    const t0Hit = performance.now();
    const hitSegs = buildSafeHighlightSnippet(`${bigDoc} e99 `, tokens500, 240);
    const hitMs = performance.now() - t0Hit;
    const hitJoined = hitSegs.map((s) => s.text).join("");

    expect(hitMs).toBeLessThan(50);
    expect(hitJoined.isWellFormed()).toBe(true);
    expect(hitSegs.some((s) => s.match && s.text === "e99")).toBe(true);

    const t0Miss = performance.now();
    const missSegs = buildSafeHighlightSnippet(bigDoc, tokens500, 240);
    const missMs = performance.now() - t0Miss;
    const missJoined = missSegs.map((s) => s.text).join("");

    expect(missMs).toBeLessThan(50);
    expect(missJoined.isWellFormed()).toBe(true);
    expect(missJoined.length).toBeLessThanOrEqual(240);

    const cjkDoc = "中文测试文档内容".repeat(6000);
    const cjkQuery = "甲乙丙丁戊己庚辛壬癸".repeat(200);
    const t0Cjk = performance.now();
    const cjkSegs = buildSafeHighlightSnippet(cjkDoc, cjkQuery, 240);
    const cjkMs = performance.now() - t0Cjk;
    const cjkJoined = cjkSegs.map((s) => s.text).join("");

    expect(cjkMs).toBeLessThan(50);
    expect(cjkJoined.isWellFormed()).toBe(true);
    expect(cjkJoined.length).toBeLessThanOrEqual(240);

    // Preserve astral CJK/emoji and regex-metacharacter matching
    const astralSegs = buildSafeHighlightSnippet(
      "prefix 𠮷野家XYZ",
      "𠮷野家",
      240,
    );

    expect(astralSegs.some((s) => s.match && s.text === "𠮷野家")).toBe(true);

    const emojiCjkTokenSegs = buildSafeHighlightSnippet(
      "prefix 🚀中🚀文XYZ",
      "中🚀文",
      240,
    );

    expect(emojiCjkTokenSegs.some((s) => s.match && s.text === "中🚀文")).toBe(
      true,
    );

    const emojiCjkFallbackSegs = buildSafeHighlightSnippet(
      "prefix 🚀中🚀文XYZ",
      "🚀中🚀文Q",
      240,
    );

    expect(
      emojiCjkFallbackSegs.some((s) => s.match && s.text === "🚀中🚀文"),
    ).toBe(true);

    const metaSegs = buildSafeHighlightSnippet(
      "literal .*+?^${}()|[]\\ match",
      ".*+?^${}()|[]\\",
      240,
    );

    expect(
      metaSegs
        .map((s) => s.text)
        .join("")
        .isWellFormed(),
    ).toBe(true);
  });
});

describe("rankedCursorSchema INT64_MAX bounds", () => {
  it("accepts INT64_MAX and rejects scoreScaled values exceeding signed bigint max or malformed payloads without SyntaxError", () => {
    vi.stubEnv("AUTH_SECRET", "unit-cursor-int64-secret");
    const scope = "a".repeat(64);
    const upper = "2026-01-02T00:00:00.000000Z";
    const at = "2026-01-01T00:00:00.000000Z";

    const maxValidToken = encodeRankedKnowledgeCursor({
      version: 2,
      scope,
      upper,
      scoreScaled: "9223372036854775807",
      at,
      id: "rec-max",
    });

    expect(decodeRankedKnowledgeCursor(maxValidToken, scope).scoreScaled).toBe(
      "9223372036854775807",
    );

    for (const invalidScore of [
      "9223372036854775808",
      "99999999999999999999",
      "1e5",
      "abc",
      "1.5",
      "-1",
      "",
      " 123",
      "+123",
    ]) {
      let encodeErr: unknown;

      try {
        encodeRankedKnowledgeCursor({
          version: 2,
          scope,
          upper,
          scoreScaled: invalidScore,
          at,
          id: "rec-invalid",
        });
      } catch (err) {
        encodeErr = err;
      }

      expect(encodeErr).toBeInstanceOf(z.ZodError);
      expect(encodeErr).not.toBeInstanceOf(SyntaxError);

      const signedInvalid = signKnowledgeCursor({
        version: 2,
        scope,
        upper,
        scoreScaled: invalidScore,
        at,
        id: "rec-invalid",
      });

      let decodeErr: unknown;

      try {
        decodeRankedKnowledgeCursor(signedInvalid, scope);
      } catch (err) {
        decodeErr = err;
      }

      expect(decodeErr).toBeInstanceOf(InvalidKeysetCursorError);
      expect(decodeErr).not.toBeInstanceOf(SyntaxError);
    }

    const wrongTypePayload = {
      version: 2 as const,
      scope,
      upper,
      scoreScaled: 123 as unknown as string,
      at,
      id: "rec-wrong-type",
    };

    expect(() => encodeRankedKnowledgeCursor(wrongTypePayload)).toThrow(
      z.ZodError,
    );
    expect(() =>
      decodeRankedKnowledgeCursor(
        signKnowledgeCursor(
          wrongTypePayload as unknown as Record<string, unknown>,
        ),
        scope,
      ),
    ).toThrow(InvalidKeysetCursorError);

    const wrongVersionPayload = {
      version: 1 as unknown as 2,
      scope,
      upper,
      scoreScaled: "100",
      at,
      id: "rec-wrong-version",
    };

    expect(() => encodeRankedKnowledgeCursor(wrongVersionPayload)).toThrow(
      z.ZodError,
    );
    expect(() =>
      decodeRankedKnowledgeCursor(
        signKnowledgeCursor(
          wrongVersionPayload as unknown as Record<string, unknown>,
        ),
        scope,
      ),
    ).toThrow(InvalidKeysetCursorError);
  });
});
