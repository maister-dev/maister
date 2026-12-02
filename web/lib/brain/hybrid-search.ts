import "server-only";

import type { OpenAiCompatibleClient } from "./openai-compatible";

import { sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { isMaisterError } from "@/lib/errors";

const log = pino({
  name: "brain:hybrid-search",
  level: process.env.LOG_LEVEL ?? "info",
});

export const HYBRID_RANKER_VERSION = "hybrid-rrf-v2";
export const RRF_K = 60;
export const RRF_WEIGHTS = {
  vector: 1.0,
  fts: 0.85,
  trigram: 0.55,
} as const;
export const RRF_SCORE_SCALE = 1_000_000_000;
export const MAX_VECTOR_COSINE_DISTANCE = 0.65;
export const DEFAULT_HYBRID_CB_TTL_MS = 60_000;
export const DEFAULT_HYBRID_EMBED_TIMEOUT_MS = 1_500;
export const DEFAULT_SNIPPET_MAX_CHARS = 240;
export const MAX_QUERY_CHARS = 2_000;
const MAX_TRIGRAM_QUERY_CHARS = 1_000;
const MAX_SNIPPET_HIGHLIGHT_TOKENS = 512;
const MAX_FALLBACK_QUERY_CHARS = 96;
const MAX_FALLBACK_TRIGRAM_WORDS = 64;

export type RetrievalMode = "hybrid" | "lexical-only";
export type HybridLegName = "vector" | "fts" | "trigram";

export type HighlightSnippetSegment = Readonly<{
  text: string;
  match: boolean;
}>;

export interface NormalizedSearchQuery {
  readonly raw: string;
  readonly normalized: string;
  readonly expandedText: string;
  readonly tokens: readonly string[];
  readonly exactTokens: readonly string[];
  readonly trigramQuery: string;
  readonly isEmpty: boolean;
}

export interface SafeTsQueryInput {
  readonly exactProse: string;
  readonly broadOrInput: string;
  readonly proseTokens: readonly string[];
  readonly codeProseTokens: readonly string[];
}

function isCodeIdentifierToken(token: string): boolean {
  return (
    /[a-z][A-Z]/.test(token) ||
    token.includes("_") ||
    token.includes("/") ||
    /\.[a-z0-9]{1,8}$/i.test(token) ||
    /^[A-Z0-9]+_[A-Z0-9_]+$/.test(token)
  );
}

export function buildSafeTsQueryInput(
  rawOrNormalized: string | NormalizedSearchQuery,
): SafeTsQueryInput | null {
  const normalized =
    typeof rawOrNormalized === "string"
      ? normalizeSearchQuery(rawOrNormalized)
      : rawOrNormalized;

  if (normalized.isEmpty) return null;

  const exactCleaned = cleanLettersDigits(normalized.normalized).toLowerCase();
  const expandedTokens = normalized.tokens
    .flatMap((tok) => cleanLettersDigits(tok).toLowerCase().split(/\s+/))
    .filter((tok) => tok.length > 0);

  const dedupedAll: string[] = [];
  const seen = new Set<string>();

  for (const tok of expandedTokens) {
    if (!seen.has(tok)) {
      seen.add(tok);
      dedupedAll.push(tok);
    }
  }

  if (dedupedAll.length === 0) return null;

  const contentTokens = dedupedAll.filter(
    (tok) =>
      !STOPWORDS_MINIMAL.has(tok) &&
      (tok.length >= 2 || /[^\u0000-\u007f]/.test(tok)),
  );
  const broadTokens = contentTokens.length > 0 ? contentTokens : dedupedAll;

  const proseTokens: string[] = [];
  const seenProse = new Set<string>();

  for (const tok of exactCleaned.split(/\s+/)) {
    if (tok.length > 0 && !STOPWORDS_MINIMAL.has(tok) && !seenProse.has(tok)) {
      seenProse.add(tok);
      proseTokens.push(tok);
    }
  }

  const codeProseTokens: string[] = [];

  for (const exactTok of normalized.exactTokens) {
    if (isCodeIdentifierToken(exactTok)) {
      const cleaned = cleanLettersDigits(exactTok).toLowerCase();

      if (cleaned.length > 0) codeProseTokens.push(cleaned);
    }
  }

  return {
    exactProse: exactCleaned || dedupedAll.join(" "),
    broadOrInput: broadTokens.join(" OR "),
    proseTokens,
    codeProseTokens,
  };
}

export function buildMultilingualTsQuerySql(
  rawOrNormalized: string | NormalizedSearchQuery,
): MultilingualTsQuerySql | null {
  const safe = buildSafeTsQueryInput(rawOrNormalized);

  if (!safe) return null;

  const exactTsQuery = sql`(
    websearch_to_tsquery('russian', ${safe.exactProse})
    || websearch_to_tsquery('english', ${safe.exactProse})
    || websearch_to_tsquery('simple', ${safe.exactProse})
  )`;

  const broadTsQuery = sql`(
    websearch_to_tsquery('russian', ${safe.broadOrInput})
    || websearch_to_tsquery('english', ${safe.broadOrInput})
    || websearch_to_tsquery('simple', ${safe.broadOrInput})
  )`;

  const codeTsQuery =
    safe.codeProseTokens.length > 0
      ? sql`(${sql.join(
          safe.codeProseTokens.map(
            (tok) =>
              sql`(websearch_to_tsquery('english', ${tok}) || websearch_to_tsquery('simple', ${tok}))`,
          ),
          sql` || `,
        )})`
      : null;

  return {
    exactTsQuery,
    broadTsQuery,
    proseTokens: safe.proseTokens,
    codeTsQuery,
  };
}

export function buildFtsMatchPredicateSql(
  tsvExpr: SQL,
  tsQuery: MultilingualTsQuerySql,
): SQL {
  if (tsQuery.codeTsQuery !== null) {
    return sql`(${tsvExpr} @@ ${tsQuery.broadTsQuery} AND (${tsvExpr} @@ ${tsQuery.exactTsQuery} OR ${tsvExpr} @@ ${tsQuery.codeTsQuery}))`;
  }

  if (tsQuery.proseTokens.length >= 3) {
    const minHits = Math.ceil(tsQuery.proseTokens.length * 0.6);
    const tokenList = sql.join(
      tsQuery.proseTokens.map((tok) => sql`${tok}`),
      sql`, `,
    );

    return sql`(${tsvExpr} @@ ${tsQuery.broadTsQuery} AND (
      ${tsvExpr} @@ ${tsQuery.exactTsQuery}
      OR (
        SELECT count(*)
        FROM unnest(ARRAY[${tokenList}]::text[]) AS t(tok)
        WHERE ${tsvExpr} @@ (
          websearch_to_tsquery('russian', t.tok)
          || websearch_to_tsquery('english', t.tok)
          || websearch_to_tsquery('simple', t.tok)
        )
      ) >= ${minHits}
    ))`;
  }

  return sql`${tsvExpr} @@ ${tsQuery.broadTsQuery}`;
}

export interface MultilingualTsQuerySql {
  readonly exactTsQuery: SQL;
  readonly broadTsQuery: SQL;
  readonly proseTokens: readonly string[];
  readonly codeTsQuery: SQL | null;
}

export interface RrfLegCandidate<TMeta = unknown> {
  readonly id: string;
  readonly createdAt: Date | string | number;
  readonly legScore?: number;
  readonly rank?: number;
  readonly meta?: TMeta;
}

export interface RrfLegInput<TMeta = unknown> {
  readonly leg: HybridLegName;
  readonly items: readonly RrfLegCandidate<TMeta>[];
}

export interface FusedRrfResult<TMeta = unknown> {
  readonly id: string;
  readonly createdAtMs: number;
  readonly score: number;
  readonly rawRrf: number;
  readonly scoreScaled: bigint;
  readonly meta: TMeta | undefined;
}

export type EmbedFallbackReason =
  | "unconfigured"
  | "config_error"
  | "circuit_open"
  | "timeout"
  | "unavailable"
  | "unusable_vector";

export type EmbedQueryFallbackResult =
  | {
      readonly mode: "hybrid";
      readonly vector: number[];
      readonly model: string;
      readonly dimensions: number;
    }
  | {
      readonly mode: "lexical-only";
      readonly vector: null;
      readonly model: null;
      readonly dimensions: null;
      readonly reason: EmbedFallbackReason;
    };

export interface EmbedQueryFallbackDeps {
  readonly getClient?: () => Promise<OpenAiCompatibleClient | null>;
  readonly timeoutMs?: number;
  readonly circuitBreakerTtlMs?: number;
  readonly nowMs?: () => number;
  readonly circuitBreakerKey?: string;
}

const STOPWORDS_MINIMAL = new Set([
  "в",
  "во",
  "на",
  "и",
  "а",
  "но",
  "или",
  "с",
  "со",
  "к",
  "ко",
  "по",
  "о",
  "об",
  "от",
  "до",
  "из",
  "у",
  "за",
  "при",
  "для",
  "как",
  "что",
  "это",
  "не",
  "ни",
  "the",
  "and",
  "or",
  "for",
  "with",
  "from",
  "into",
  "in",
  "on",
  "at",
  "to",
  "of",
  "is",
  "are",
  "was",
  "be",
  "an",
  "as",
  "by",
]);

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sliceUtf16Safe(
  value: string,
  start: number,
  maxChars: number,
): string {
  if (maxChars <= 0 || start >= value.length) return "";
  let end = Math.min(value.length, start + maxChars);

  while (end > start && isHighSurrogate(value.charCodeAt(end - 1))) {
    end -= 1;
  }

  return value.slice(start, end);
}

function truncateUtf16Safe(value: string, maxChars: number): string {
  return sliceUtf16Safe(value, 0, maxChars);
}

function splitIdentifierSegments(token: string): string[] {
  const parts: string[] = [];
  const delimParts = token.split(/[_\-./:\\]+/).filter((p) => p.length > 0);

  for (const part of delimParts) {
    const camelParts = part
      .replace(/([a-z\d])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/\s+/)
      .filter((p) => p.length > 0);

    if (camelParts.length > 1) {
      if (part !== token) parts.push(part);
      parts.push(...camelParts);
    } else if (part !== token) {
      parts.push(part);
    }
  }

  return parts;
}

function detectScripts(text: string): string[] {
  const scripts: string[] = [];

  if (/\p{Script=Cyrillic}/u.test(text)) scripts.push("cyrillic");
  if (/\p{Script=Latin}/u.test(text)) scripts.push("latin");
  if (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u.test(text)) {
    scripts.push("cjk");
  }
  if (/\p{Script=Hangul}/u.test(text)) scripts.push("hangul");
  if (/\p{Script=Arabic}/u.test(text)) scripts.push("arabic");

  return scripts;
}

export function normalizeSearchQuery(rawQuery: string): NormalizedSearchQuery {
  const nfc = rawQuery.normalize("NFC").trim();
  const normalized = truncateUtf16Safe(nfc, MAX_QUERY_CHARS).trim();

  if (normalized.length === 0) {
    return {
      raw: rawQuery,
      normalized: "",
      expandedText: "",
      tokens: [],
      exactTokens: [],
      trigramQuery: "",
      isEmpty: true,
    };
  }

  const rawWords = normalized
    .split(/\s+/)
    .map((word) =>
      word.replace(/^[^\p{L}\p{N}_/.-]+|[^\p{L}\p{N}_/.-]+$/gu, ""),
    )
    .filter((word) => word.length > 0);

  const exactTokens: string[] = [];
  const seenExact = new Set<string>();
  const tokens: string[] = [];
  const seenTokens = new Set<string>();

  const pushToken = (tok: string) => {
    const key = tok.toLowerCase();

    if (!seenTokens.has(key)) {
      seenTokens.add(key);
      tokens.push(tok);
    }
  };

  for (const word of rawWords) {
    const exactKey = word.toLowerCase();

    if (!seenExact.has(exactKey)) {
      seenExact.add(exactKey);
      exactTokens.push(word);
    }
    pushToken(word);
    for (const seg of splitIdentifierSegments(word)) {
      pushToken(seg);
    }
  }

  const expandedText = tokens.join(" ");
  const trigramQuery = truncateUtf16Safe(
    normalized.toLowerCase(),
    MAX_TRIGRAM_QUERY_CHARS,
  ).trim();

  log.debug(
    {
      len: normalized.length,
      scripts: detectScripts(normalized),
      tokenCount: tokens.length,
    },
    "[HybridSearch.normalize] query normalized",
  );

  return {
    raw: rawQuery,
    normalized,
    expandedText,
    tokens,
    exactTokens,
    trigramQuery,
    isEmpty: tokens.length === 0,
  };
}

function cleanLettersDigits(input: string): string {
  return input
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildFtsRankSql(
  tsvExpr: SQL,
  tsQuery: MultilingualTsQuerySql,
): SQL {
  return sql`(
    ts_rank_cd(${tsvExpr}, ${tsQuery.exactTsQuery}) * 4.0
    + ts_rank_cd(${tsvExpr}, ${tsQuery.broadTsQuery})
  )`;
}

export function buildTrigramPredicateSql(
  trgmCols: readonly SQL[],
  trigramQuery: string,
): SQL {
  const q = trigramQuery.trim();

  if (q.length === 0 || trgmCols.length === 0) return sql`false`;

  const clauses = trgmCols.map(
    (col) =>
      sql`((${col} % ${q} OR ${q} <% ${col}) AND (similarity(${col}, ${q}) >= 0.45 OR word_similarity(${q}, ${col}) >= 0.5))`,
  );

  return sql`(${sql.join(clauses, sql` OR `)})`;
}

export function buildTrigramRankSql(
  trgmCols: readonly SQL[],
  trigramQuery: string,
): SQL {
  const q = trigramQuery.trim();

  if (q.length === 0 || trgmCols.length === 0) return sql`0`;

  const exprs = trgmCols.map(
    (col) =>
      sql`GREATEST(COALESCE(similarity(${col}, ${q}), 0), COALESCE(word_similarity(${q}, ${col}), 0))`,
  );

  if (exprs.length === 1) return exprs[0]!;

  return sql`GREATEST(${sql.join(exprs, sql`, `)})`;
}

function toEpochMs(value: Date | string | number): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(value);

  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveCandidateRanks<TMeta>(
  items: readonly RrfLegCandidate<TMeta>[],
): number[] {
  const ranks = new Array<number>(items.length);
  let lastScore: number | undefined;
  let currentDenseRank = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;

    if (typeof item.rank === "number" && item.rank > 0) {
      ranks[i] = item.rank;
      continue;
    }

    if (typeof item.legScore === "number") {
      if (lastScore === undefined || item.legScore !== lastScore) {
        currentDenseRank += 1;
        lastScore = item.legScore;
      }
      ranks[i] = currentDenseRank;
      continue;
    }

    ranks[i] = i + 1;
  }

  return ranks;
}

export function normalizeRrfScore(
  rawRrf: number,
  activeLegs: readonly HybridLegName[],
  k: number = RRF_K,
  weights: Partial<Record<HybridLegName, number>> = RRF_WEIGHTS,
): number {
  if (!Number.isFinite(rawRrf) || rawRrf <= 0) return 0;

  const maxPossibleRrf = activeLegs.reduce(
    (sum, leg) => sum + (weights[leg] ?? RRF_WEIGHTS[leg]) / (k + 1),
    0,
  );
  const linear = maxPossibleRrf > 0 ? Math.min(1, rawRrf / maxPossibleRrf) : 0;

  return (2 * linear) / (1 + linear);
}

export function fuseRrfRankings<TMeta = unknown>(
  legs: readonly RrfLegInput<TMeta>[],
  opts: {
    k?: number;
    weights?: Partial<Record<HybridLegName, number>>;
    activeLegs?: readonly HybridLegName[];
  } = {},
): FusedRrfResult<TMeta>[] {
  const startedAt = Date.now();
  const k = opts.k ?? RRF_K;
  const weights: Record<HybridLegName, number> = {
    vector: opts.weights?.vector ?? RRF_WEIGHTS.vector,
    fts: opts.weights?.fts ?? RRF_WEIGHTS.fts,
    trigram: opts.weights?.trigram ?? RRF_WEIGHTS.trigram,
  };

  const acc = new Map<
    string,
    {
      id: string;
      createdAtMs: number;
      rawRrf: number;
      meta: TMeta | undefined;
    }
  >();

  let vectorCount = 0;
  let ftsCount = 0;
  let trigramCount = 0;
  const presentLegs = new Set<HybridLegName>();

  for (const legInput of legs) {
    if (legInput.leg === "vector") vectorCount = legInput.items.length;
    if (legInput.leg === "fts") ftsCount = legInput.items.length;
    if (legInput.leg === "trigram") trigramCount = legInput.items.length;

    if (legInput.items.length > 0) {
      presentLegs.add(legInput.leg);
    }

    const weight = weights[legInput.leg];
    const ranks = resolveCandidateRanks(legInput.items);

    for (let i = 0; i < legInput.items.length; i++) {
      const item = legInput.items[i]!;
      const contribution = weight / (k + ranks[i]!);
      const existing = acc.get(item.id);
      const createdAtMs = toEpochMs(item.createdAt);

      if (existing) {
        existing.rawRrf += contribution;
        if (existing.meta === undefined && item.meta !== undefined) {
          existing.meta = item.meta;
        }
        if (createdAtMs > existing.createdAtMs) {
          existing.createdAtMs = createdAtMs;
        }
      } else {
        acc.set(item.id, {
          id: item.id,
          createdAtMs,
          rawRrf: contribution,
          meta: item.meta,
        });
      }
    }
  }

  const activeLegNames =
    opts.activeLegs && opts.activeLegs.length > 0
      ? opts.activeLegs
      : presentLegs.size > 0
        ? [...presentLegs]
        : legs.map((l) => l.leg);

  const results: FusedRrfResult<TMeta>[] = [];

  for (const entry of acc.values()) {
    const scoreScaled = BigInt(Math.round(entry.rawRrf * RRF_SCORE_SCALE));
    const score = normalizeRrfScore(entry.rawRrf, activeLegNames, k, weights);

    results.push({
      id: entry.id,
      createdAtMs: entry.createdAtMs,
      score,
      rawRrf: entry.rawRrf,
      scoreScaled,
      meta: entry.meta,
    });
  }

  results.sort((a, b) => {
    if (a.scoreScaled !== b.scoreScaled) {
      return b.scoreScaled > a.scoreScaled ? 1 : -1;
    }
    if (a.createdAtMs !== b.createdAtMs) {
      return b.createdAtMs - a.createdAtMs;
    }
    if (a.id === b.id) return 0;

    return a.id < b.id ? 1 : -1;
  });

  log.debug(
    {
      vectorCount,
      ftsCount,
      trigramCount,
      fusedCount: results.length,
      mode: activeLegNames.includes("vector") ? "hybrid" : "lexical-only",
      durationMs: Date.now() - startedAt,
    },
    "[HybridSearch.fuse] RRF fusion complete",
  );

  return results;
}

const circuitBreakerOpenUntil = new Map<string, number>();

export function resetHybridSearchCircuitBreaker(key?: string): void {
  if (key !== undefined) {
    circuitBreakerOpenUntil.delete(key);
  } else {
    circuitBreakerOpenUntil.clear();
  }
}

function isUsableVector(vec: readonly number[] | undefined): vec is number[] {
  return (
    Array.isArray(vec) &&
    vec.length > 0 &&
    vec.some((v) => Math.fround(v) !== 0) &&
    vec.every((v) => Number.isFinite(v))
  );
}

export async function tryEmbedQueryWithFallback(
  queryText: string,
  deps: EmbedQueryFallbackDeps = {},
): Promise<EmbedQueryFallbackResult> {
  const startedAt = Date.now();
  const nowMs = deps.nowMs ?? (() => Date.now());
  const ttlMs = deps.circuitBreakerTtlMs ?? DEFAULT_HYBRID_CB_TTL_MS;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_HYBRID_EMBED_TIMEOUT_MS;
  const breakerKey = deps.circuitBreakerKey ?? "default";

  const openUntil = circuitBreakerOpenUntil.get(breakerKey) ?? 0;

  if (openUntil > nowMs()) {
    log.info(
      { reason: "circuit_open", breakerKey },
      "[HybridSearch.embedFallback] lexical-only degraded mode active",
    );

    return {
      mode: "lexical-only",
      vector: null,
      model: null,
      dimensions: null,
      reason: "circuit_open",
    };
  }

  let client: OpenAiCompatibleClient | null;

  try {
    client = deps.getClient ? await deps.getClient() : null;
  } catch (err) {
    const reason: EmbedFallbackReason =
      isMaisterError(err) && err.code === "CONFIG"
        ? "config_error"
        : "unavailable";

    if (reason === "unavailable") {
      circuitBreakerOpenUntil.set(breakerKey, nowMs() + ttlMs);
    }

    log.info(
      { reason, code: isMaisterError(err) ? err.code : "ERROR" },
      "[HybridSearch.embedFallback] entering lexical-only mode (client load)",
    );

    return {
      mode: "lexical-only",
      vector: null,
      model: null,
      dimensions: null,
      reason,
    };
  }

  if (!client) {
    log.info(
      { reason: "unconfigured" },
      "[HybridSearch.embedFallback] entering lexical-only mode",
    );

    return {
      mode: "lexical-only",
      vector: null,
      model: null,
      dimensions: null,
      reason: "unconfigured",
    };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const embedPromise = client.embed([queryText]);
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("HYBRID_EMBED_TIMEOUT"));
      }, timeoutMs);
    });

    const vectors = await Promise.race([embedPromise, timeoutPromise]);
    const vector = vectors[0];

    if (!isUsableVector(vector)) {
      circuitBreakerOpenUntil.set(breakerKey, nowMs() + ttlMs);
      log.warn(
        { code: "EMBEDDING_UNAVAILABLE", durationMs: Date.now() - startedAt },
        "[HybridSearch.embedFallback] unusable vector, degrading to lexical-only",
      );

      return {
        mode: "lexical-only",
        vector: null,
        model: null,
        dimensions: null,
        reason: "unusable_vector",
      };
    }

    circuitBreakerOpenUntil.delete(breakerKey);

    return {
      mode: "hybrid",
      vector,
      model: client.model,
      dimensions: client.dimensions,
    };
  } catch (err) {
    const isTimeout =
      err instanceof Error &&
      (err.message === "HYBRID_EMBED_TIMEOUT" ||
        err.name === "TimeoutError" ||
        err.name === "AbortError");
    const reason: EmbedFallbackReason = isTimeout
      ? "timeout"
      : isMaisterError(err) && err.code === "CONFIG"
        ? "config_error"
        : "unavailable";

    circuitBreakerOpenUntil.set(breakerKey, nowMs() + ttlMs);
    log.warn(
      {
        code: isMaisterError(err) ? err.code : isTimeout ? "TIMEOUT" : "ERROR",
        reason,
        durationMs: Date.now() - startedAt,
      },
      "[HybridSearch.embedFallback] embedding failed, entering lexical-only mode",
    );

    return {
      mode: "lexical-only",
      vector: null,
      model: null,
      dimensions: null,
      reason,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface MatchSpan {
  start: number;
  end: number;
}

function mergeSpans(spans: MatchSpan[]): MatchSpan[] {
  if (spans.length === 0) return [];
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: MatchSpan[] = [sorted[0]!];

  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1]!;
    const curr = sorted[i]!;

    if (curr.start <= prev.end) {
      prev.end = Math.max(prev.end, curr.end);
    } else {
      merged.push({ ...curr });
    }
  }

  return merged;
}

function findTokenSpans(text: string, tokens: readonly string[]): MatchSpan[] {
  const deduped: string[] = [];
  const seen = new Set<string>();

  for (const token of tokens) {
    if (token.length < 2 && !/[^\u0000-\u007f]/.test(token)) continue;
    const key = token.toLowerCase();

    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(token);
  }

  if (deduped.length === 0) return [];

  deduped.sort((a, b) => b.length - a.length);
  const bounded = deduped.slice(0, MAX_SNIPPET_HIGHLIGHT_TOKENS);
  const re = new RegExp(bounded.map(escapeRegExp).join("|"), "giu");
  const spans: MatchSpan[] = [];
  let match: RegExpExecArray | null;

  while ((match = re.exec(text)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    spans.push({ start: match.index, end: match.index + match[0].length });
  }

  return mergeSpans(spans);
}

function characterTrigrams(value: string): Set<string> {
  const padded = `  ${value.toLowerCase()} `;
  const set = new Set<string>();

  for (let i = 0; i <= padded.length - 3; i++) {
    set.add(padded.slice(i, i + 3));
  }

  return set;
}

function build2UnitSeedRegex(qSample: string): RegExp | null {
  const seeds: string[] = [];
  const seenLower = new Set<string>();

  for (let i = 0; i <= qSample.length - 2; i++) {
    const seed = qSample.slice(i, i + 2);

    if (seed.trim().length === 0) continue;
    if (
      isLowSurrogate(seed.charCodeAt(0)) ||
      isHighSurrogate(seed.charCodeAt(1))
    ) {
      continue;
    }

    const key = seed.toLowerCase();

    if (seenLower.has(key)) continue;
    seenLower.add(key);
    seeds.push(seed);
  }

  return seeds.length > 0
    ? new RegExp(seeds.map(escapeRegExp).join("|"), "iu")
    : null;
}

function findFallbackSubstringSpan(
  text: string,
  qSample: string,
): { spans: MatchSpan[]; anchorIndex: number } | null {
  const seedRe = build2UnitSeedRegex(qSample);

  if (!seedRe || !seedRe.test(text)) {
    return null;
  }

  for (let len = Math.min(qSample.length, 16); len >= 2; len--) {
    const subs: string[] = [];
    const seenLower = new Set<string>();

    for (let i = 0; i <= qSample.length - len; i++) {
      const sub = qSample.slice(i, i + len).trim();

      if (sub.length < 2) continue;
      if (
        isLowSurrogate(sub.charCodeAt(0)) ||
        isHighSurrogate(sub.charCodeAt(sub.length - 1))
      ) {
        continue;
      }

      const key = sub.toLowerCase();

      if (seenLower.has(key)) continue;
      seenLower.add(key);
      subs.push(sub);
    }

    if (subs.length === 0) continue;

    subs.sort((a, b) => b.length - a.length);
    const re = new RegExp(subs.map(escapeRegExp).join("|"), "iu");
    const match = re.exec(text);

    if (match && match[0].length > 0) {
      return {
        spans: [{ start: match.index, end: match.index + match[0].length }],
        anchorIndex: match.index,
      };
    }
  }

  return null;
}

function findFallbackFuzzySpans(
  text: string,
  query: string,
): { spans: MatchSpan[]; anchorIndex: number } {
  const qNorm = query.normalize("NFC");
  const qSample = truncateUtf16Safe(qNorm, MAX_FALLBACK_QUERY_CHARS);

  // Check 2+ char contiguous substrings (covers CJK / unsegmented scripts)
  const subMatch = findFallbackSubstringSpan(text, qSample);

  if (subMatch) {
    return subMatch;
  }

  // Word-level trigram similarity for typos (inverted index + unique-word cache)
  const rawQueryWords = qNorm
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length >= 3);
  const queryWords: string[] = [];
  const seenQueryWords = new Set<string>();

  for (const w of rawQueryWords) {
    if (seenQueryWords.has(w)) continue;
    seenQueryWords.add(w);
    queryWords.push(w);
    if (queryWords.length >= MAX_FALLBACK_TRIGRAM_WORDS) break;
  }

  if (queryWords.length === 0) {
    return { spans: [], anchorIndex: 0 };
  }

  const queryTrigCounts = new Uint16Array(queryWords.length);
  const triToQueryIdx = new Map<string, number[]>();

  for (let qIdx = 0; qIdx < queryWords.length; qIdx++) {
    const qTris = characterTrigrams(queryWords[qIdx]!);

    queryTrigCounts[qIdx] = qTris.size;
    for (const tri of qTris) {
      let list = triToQueryIdx.get(tri);

      if (!list) {
        list = [];
        triToQueryIdx.set(tri, list);
      }
      list.push(qIdx);
    }
  }

  const wordRegex = /[\p{L}\p{N}_-]+/gu;
  const seenWords = new Set<string>();
  const hitCounts = new Uint16Array(queryWords.length);
  let bestWordSpan: MatchSpan | null = null;
  let bestWordScore = 0;
  let m: RegExpExecArray | null;

  while ((m = wordRegex.exec(text)) !== null) {
    const word = m[0];
    const lower = word.toLowerCase();

    if (seenWords.has(lower)) continue;
    seenWords.add(lower);

    const wTris = characterTrigrams(lower);

    if (wTris.size === 0) continue;

    hitCounts.fill(0);
    const touched: number[] = [];

    for (const tri of wTris) {
      const qIndices = triToQueryIdx.get(tri);

      if (!qIndices) continue;
      for (const qIdx of qIndices) {
        if (hitCounts[qIdx] === 0) touched.push(qIdx);
        hitCounts[qIdx] = (hitCounts[qIdx] ?? 0) + 1;
      }
    }

    for (const qIdx of touched) {
      const denom = Math.max(queryTrigCounts[qIdx]!, wTris.size);
      const score = denom > 0 ? hitCounts[qIdx]! / denom : 0;

      if (score > bestWordScore) {
        bestWordScore = score;
        bestWordSpan = { start: m.index, end: m.index + word.length };
      }
    }
  }

  if (bestWordSpan && bestWordScore >= 0.3) {
    return { spans: [bestWordSpan], anchorIndex: bestWordSpan.start };
  }

  return { spans: [], anchorIndex: 0 };
}

export function buildSafeHighlightSnippet(
  content: string,
  query: string,
  maxChars: number = DEFAULT_SNIPPET_MAX_CHARS,
): HighlightSnippetSegment[] {
  const nfcContent = content.normalize("NFC").trim();

  if (nfcContent.length === 0 || maxChars <= 0) return [];

  const normalized = normalizeSearchQuery(query);

  if (normalized.isEmpty) {
    const plain = truncateUtf16Safe(nfcContent, maxChars);

    return plain.length > 0 ? [{ text: plain, match: false }] : [];
  }

  let spans = findTokenSpans(nfcContent, normalized.tokens);
  let anchor = spans[0]?.start ?? 0;

  if (spans.length === 0) {
    const fallback = findFallbackFuzzySpans(nfcContent, normalized.normalized);

    spans = fallback.spans;
    anchor = fallback.anchorIndex;
  }

  let windowStart = 0;

  if (nfcContent.length > maxChars) {
    const leadChars = Math.floor(maxChars * 0.3);

    windowStart = Math.max(0, anchor - leadChars);
    if (windowStart > 0) {
      const nextSpace = nfcContent.indexOf(" ", windowStart);

      if (
        nextSpace !== -1 &&
        nextSpace - windowStart < 16 &&
        nextSpace < anchor
      ) {
        windowStart = nextSpace + 1;
      }

      while (
        windowStart < nfcContent.length &&
        isLowSurrogate(nfcContent.charCodeAt(windowStart))
      ) {
        windowStart += 1;
      }

      if (windowStart >= nfcContent.length) {
        windowStart = 0;
      }
    }
  }

  const wantPrefix = windowStart > 0;
  let prefix = wantPrefix && maxChars >= 4 ? "..." : "";
  const remainingAfterPrefix = maxChars - prefix.length;

  const slicedWithoutSuffix = sliceUtf16Safe(
    nfcContent,
    windowStart,
    remainingAfterPrefix,
  );
  const hasTail = windowStart + slicedWithoutSuffix.length < nfcContent.length;
  let suffix = hasTail && remainingAfterPrefix >= 4 ? "..." : "";

  const allowedBody = Math.max(0, maxChars - prefix.length - suffix.length);
  let body = sliceUtf16Safe(nfcContent, windowStart, allowedBody);

  if (body.length === 0 && suffix.length > 0) {
    suffix = "";
    const retryBodyLen = Math.max(0, maxChars - prefix.length);

    body = sliceUtf16Safe(nfcContent, windowStart, retryBodyLen);
  }

  if (body.length === 0 && prefix.length > 0) {
    prefix = "";
    body = sliceUtf16Safe(nfcContent, windowStart, maxChars);
  }

  const bodyEnd = windowStart + body.length;

  const segments: HighlightSnippetSegment[] = [];

  if (prefix) {
    segments.push({ text: prefix, match: false });
  }

  let cursor = windowStart;

  for (const span of spans) {
    const s = Math.max(span.start, windowStart);
    const e = Math.min(span.end, bodyEnd);

    if (s >= e) continue;
    if (s > cursor) {
      segments.push({ text: nfcContent.slice(cursor, s), match: false });
    }
    segments.push({ text: nfcContent.slice(s, e), match: true });
    cursor = e;
  }

  if (cursor < bodyEnd) {
    segments.push({ text: nfcContent.slice(cursor, bodyEnd), match: false });
  }

  if (suffix) {
    segments.push({ text: suffix, match: false });
  }

  // Coalesce adjacent segments with identical `match` flag
  const coalesced: HighlightSnippetSegment[] = [];

  for (const seg of segments) {
    if (seg.text.length === 0) continue;
    const prev = coalesced[coalesced.length - 1];

    if (prev && prev.match === seg.match) {
      coalesced[coalesced.length - 1] = {
        text: prev.text + seg.text,
        match: prev.match,
      };
    } else {
      coalesced.push(seg);
    }
  }

  return coalesced;
}
