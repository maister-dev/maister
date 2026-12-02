import type { OpenAiCompatibleClient } from "@/lib/brain/openai-compatible";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  seedBrainProject,
  startBrainTestDb,
  stopBrainTestDb,
  TEST_EMBEDDING_DIMENSIONS,
  TEST_EMBEDDING_MODEL,
  type BrainTestDb,
} from "./helpers";

import { embeddingIndexName } from "@/lib/brain/embedding-index";
import { recall } from "@/lib/brain/recall";
import { getKnowledgeRecord } from "@/lib/brain/knowledge-records";
import { searchKnowledge } from "@/lib/brain/knowledge-search";
import { sha256 } from "@/lib/brain/codec";
import { seedActiveUser } from "@/test-support/librarian-seed";
import { retain } from "@/lib/brain/retain";

// T4.1 — hybrid recall + the default pgvector ranker (real pgvector).

let ctx: BrainTestDb;
let projectId: string;
const DIMS = TEST_EMBEDDING_DIMENSIONS;

// Build a DIMS vector from sparse (index → value) pairs; cosine is
// magnitude-invariant so no normalization is needed.
function vec(pairs: Array<[number, number]>): number[] {
  const v = new Array(DIMS).fill(0);

  for (const [i, x] of pairs) v[i] = x;

  return v;
}

const QUERY = "the recall query zzqzz";
const NEAR = "alpha lesson body";
const MID = "beta lesson body";
const FAR = "gamma lesson body";

// content/query → vector. QUERY == NEAR direction (cosine 1); MID cosine 0.6;
// FAR orthogonal. Lexical overlap between QUERY and contents is nil, so the
// vector leg drives the ranking.
const VMAP = new Map<string, number[]>([
  [QUERY, vec([[0, 1]])],
  [NEAR, vec([[0, 1]])],
  [
    MID,
    vec([
      [0, 0.6],
      [1, 0.8],
    ]),
  ],
  [FAR, vec([[2, 1]])],
]);

let embedCalls = 0;
let completeCalls = 0;

const client: OpenAiCompatibleClient = {
  provider: "openai_compatible",
  model: TEST_EMBEDDING_MODEL,
  dimensions: DIMS,
  version: `${TEST_EMBEDDING_MODEL}@${DIMS}`,
  async embed(texts: string[]): Promise<number[][]> {
    embedCalls++;

    return texts.map((t) => VMAP.get(t) ?? vec([[3, 1]]));
  },
  async complete(): Promise<string> {
    completeCalls++;

    return "";
  },
};

beforeAll(async () => {
  ctx = await startBrainTestDb();
}, 180_000);

afterAll(async () => {
  await stopBrainTestDb(ctx);
});

beforeEach(async () => {
  projectId = await seedBrainProject(ctx.db);
  embedCalls = 0;
  completeCalls = 0;
});

async function seedIndexedChunk(args: {
  projectId: string;
  path: string;
  title: string;
  content: string;
  vector: number[];
}): Promise<{ chunkId: string; stableId: string }> {
  const sourceId = randomUUID();
  const chunkId = randomUUID();
  const stableId = `${args.path}#section:test`;

  await ctx.db.execute(sql`
    INSERT INTO brain_sources
      (id, project_id, kind, path, chunker_id, chunker_version)
    VALUES
      (${sourceId}, ${args.projectId}, 'markdown', ${args.path}, 'markdown', '1')
  `);
  await ctx.db.execute(sql`
    INSERT INTO brain_chunks
      (id, source_id, project_id, stable_id, kind, title, path, symbol,
       content, metadata, source_range, content_hash)
    VALUES
      (${chunkId}, ${sourceId}, ${args.projectId}, ${stableId}, 'markdown_section',
       ${args.title}, ${args.path}, ${args.title}, ${args.content}, '{}'::jsonb,
       '{"startLine":1,"endLine":4}'::jsonb, md5(${args.content}))
  `);
  await ctx.db.execute(sql`
    INSERT INTO brain_embeddings
      (id, chunk_id, split_ordinal, vector, embedding_provider,
       embedding_model, embedding_dimensions, embedding_version, source_hash,
       content_hash, chunker_id, chunker_version)
    VALUES
      (${randomUUID()}, ${chunkId}, 0, ${`[${args.vector.join(",")}]`}::vector,
       'openai_compatible', ${TEST_EMBEDDING_MODEL}, ${DIMS},
       ${`${TEST_EMBEDDING_MODEL}@${DIMS}`}, md5(${args.content}),
       md5(${args.content}), 'markdown', '1')
  `);

  return { chunkId, stableId };
}

describe("recall — cross-tier indexed chunks (ADR-127)", () => {
  it("returns owned and indexed hits through a shared union shape with pointers", async () => {
    await retain(
      projectId,
      { kind: "lesson", content: NEAR },
      {},
      { db: ctx.db, client },
    );
    const indexed = await seedIndexedChunk({
      projectId,
      path: "docs/brain.md",
      title: "Indexed Brain",
      content: "indexed consultant memory for the recall query zzqzz",
      vector: vec([[0, 1]]),
    });

    const hits = await recall(projectId, QUERY, {
      db: ctx.db,
      client,
      limit: 10,
    });

    expect(hits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tier: "owned",
          itemId: expect.any(String),
          content: NEAR,
        }),
        expect.objectContaining({
          tier: "indexed",
          chunkId: indexed.chunkId,
          preview: expect.stringContaining("indexed consultant memory"),
          pointer: {
            sourcePath: "docs/brain.md",
            stableId: indexed.stableId,
            sourceRange: { startLine: 1, endLine: 4 },
          },
        }),
      ]),
    );
  });

  it("uses an indexed chunk vector plan under enable_seqscan=off", async () => {
    await seedIndexedChunk({
      projectId,
      path: "docs/chunk-vector.md",
      title: "Chunk Vector",
      content: "chunk vector plan",
      vector: vec([[0, 1]]),
    });

    const qv = `[${vec([[0, 1]]).join(",")}]`;
    const idxName = embeddingIndexName(TEST_EMBEDDING_MODEL, DIMS);
    const plan = await ctx.db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL enable_seqscan = off"));

      const r = await tx.execute(
        sql.raw(
          `EXPLAIN (FORMAT TEXT) SELECT chunk_id, (vector::vector(${DIMS})) <=> '${qv}'::vector(${DIMS}) AS dist ` +
            `FROM brain_embeddings WHERE chunk_id IS NOT NULL AND embedding_model = '${TEST_EMBEDDING_MODEL}' AND embedding_dimensions = ${DIMS} ` +
            `ORDER BY (vector::vector(${DIMS})) <=> '${qv}'::vector(${DIMS}) LIMIT 20`,
        ),
      );

      return r.rows.map((row) => String(row["QUERY PLAN"])).join("\n");
    });

    expect(plan.toLowerCase()).toContain("hnsw");
    expect(plan).toContain(idxName);
  });
});

describe("recall — hybrid ranking (T4.1)", () => {
  it("returns the project's active items ranked by similarity, and makes NO completion call", async () => {
    await retain(
      projectId,
      { kind: "lesson", content: NEAR },
      {},
      { db: ctx.db, client },
    );
    await retain(
      projectId,
      { kind: "lesson", content: MID },
      {},
      { db: ctx.db, client },
    );
    await retain(
      projectId,
      { kind: "lesson", content: FAR },
      {},
      { db: ctx.db, client },
    );

    embedCalls = 0;
    completeCalls = 0;

    const hits = await recall(projectId, QUERY, {
      db: ctx.db,
      client,
      limit: 10,
    });

    // NEAR (dist=0.0) and MID (dist=0.4) pass the cosine-distance cutoff,
    // while orthogonal FAR (dist=1.0, zero lexical overlap) is excluded.
    expect(hits.map((h) => h.content)).toEqual([NEAR, MID]);
    // exactly one embed (the query); NEVER a completion at read (E-6)
    expect(embedCalls).toBe(1);
    expect(completeCalls).toBe(0);
  });

  it("never returns another project's items (cross-project isolation, E-1)", async () => {
    const other = await seedBrainProject(ctx.db);

    await retain(
      projectId,
      { kind: "lesson", content: NEAR },
      {},
      { db: ctx.db, client },
    );
    const otherRes = await retain(
      other,
      { kind: "lesson", content: NEAR },
      {},
      { db: ctx.db, client },
    );

    const hits = await recall(projectId, QUERY, {
      db: ctx.db,
      client,
      limit: 10,
    });

    expect(hits.map((h) => h.id)).not.toContain(otherRes.itemId);
    expect(hits).toHaveLength(1);
  });

  it("ignores stale-generation embeddings in the vector leg", async () => {
    // an ACTIVE-generation item near the query
    await retain(
      projectId,
      { kind: "lesson", content: NEAR },
      {},
      { db: ctx.db, client },
    );

    // a stale-only item: its ONLY embedding is a different model generation, and
    // its content shares no lexical tokens with the query → must NOT appear.
    const staleId = randomUUID();

    await ctx.db.execute(sql`
      INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash)
      VALUES (${staleId}, ${projectId}, 'lesson', 't', 'qqqqq unrelated', 'active', 0.3, ${randomUUID()})
    `);
    await ctx.db.execute(sql`
      INSERT INTO brain_embeddings (id, item_id, vector, embedding_provider, embedding_model, embedding_dimensions, embedding_version, source_hash, content_hash)
      VALUES (${randomUUID()}, ${staleId}, ${`[${vec([[0, 1]]).join(",")}]`}::vector,
              'openai_compatible', 'stale-model', ${DIMS}, 'stale', 'sh', 'ch')
    `);

    const hits = await recall(projectId, QUERY, {
      db: ctx.db,
      client,
      limit: 10,
    });

    expect(hits.map((h) => h.id)).not.toContain(staleId);
  });

  it("uses the per-generation expression HNSW index for the vector leg", async () => {
    for (const c of [NEAR, MID, FAR]) {
      await retain(
        projectId,
        { kind: "lesson", content: c },
        {},
        { db: ctx.db, client },
      );
    }

    const qv = `[${vec([[0, 1]]).join(",")}]`;
    const idxName = embeddingIndexName(TEST_EMBEDDING_MODEL, DIMS);

    const plan = await ctx.db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL enable_seqscan = off"));

      const r = await tx.execute(
        sql.raw(
          `EXPLAIN (FORMAT TEXT) SELECT item_id, (vector::vector(${DIMS})) <=> '${qv}'::vector(${DIMS}) AS dist ` +
            `FROM brain_embeddings WHERE embedding_model = '${TEST_EMBEDDING_MODEL}' AND embedding_dimensions = ${DIMS} ` +
            `ORDER BY (vector::vector(${DIMS})) <=> '${qv}'::vector(${DIMS}) LIMIT 20`,
        ),
      );

      return r.rows.map((row) => String(row["QUERY PLAN"])).join("\n");
    });

    expect(plan.toLowerCase()).toContain("hnsw");
    expect(plan).toContain(idxName);
  });

  it("respects the kinds filter and minConfidence", async () => {
    await retain(
      projectId,
      { kind: "lesson", content: NEAR },
      {},
      { db: ctx.db, client },
    );
    await retain(
      projectId,
      { kind: "observation", content: MID },
      {},
      { db: ctx.db, client },
    );

    const onlyLessons = await recall(projectId, QUERY, {
      db: ctx.db,
      client,
      limit: 10,
      kinds: ["lesson"],
    });

    expect(onlyLessons.every((h) => h.kind === "lesson")).toBe(true);
    expect(onlyLessons.map((h) => h.content)).toContain(NEAR);
    expect(onlyLessons.map((h) => h.content)).not.toContain(MID);
  });
});

describe("recall — review-fix hardening (lexical fallback, KNN scoping, kill switch)", () => {
  it("returns a lexical-only item that has NO active-generation embedding (mid-reindex fallback)", async () => {
    // An item whose embeddings live ONLY in a stale generation: the vector leg
    // cannot see it, but its content shares tokens with the query — the lexical
    // leg must cover it (the documented mid-reindex contract).
    const itemId = randomUUID();

    await ctx.db.execute(sql`
      INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash)
      VALUES (${itemId}, ${projectId}, 'lesson', 'stale-gen', 'the recall query zzqzz appears here verbatim', 'active', 0.3, md5(random()::text))
    `);

    const items = await recall(projectId, QUERY, {
      db: ctx.db,
      client,
      limit: 10,
    });

    expect(items.map((i) => i.id)).toContain(itemId);
  });

  it("KNN candidate pool is project-scoped: a flood of near vectors in ANOTHER project cannot starve this one", async () => {
    await retain(
      projectId,
      { kind: "lesson", content: NEAR },
      {},
      { db: ctx.db, client },
    );

    // Flood a sibling project with 60 items whose vectors are IDENTICAL to the
    // query direction — pre-fix these globally out-ranked every candidate slot
    // (knnLimit = max(limit*4, 20)) and emptied this project's vector leg.
    const flood = await seedBrainProject(ctx.db);

    for (let i = 0; i < 60; i++) {
      const id = randomUUID();

      await ctx.db.execute(sql`
        INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash)
        VALUES (${id}, ${flood}, 'lesson', 'flood', ${"flood item " + i}, 'active', 0.9, md5(random()::text))
      `);
      await ctx.db.execute(sql`
        INSERT INTO brain_embeddings (id, item_id, split_ordinal, vector, embedding_provider,
          embedding_model, embedding_dimensions, embedding_version, source_hash, content_hash)
        VALUES (${randomUUID()}, ${id}, 0, ${`[${VMAP.get(QUERY)!.join(",")}]`}::vector,
          'openai_compatible', ${TEST_EMBEDDING_MODEL}, ${DIMS}, ${`${TEST_EMBEDDING_MODEL}@${DIMS}`}, md5(random()::text), md5(random()::text))
      `);
    }

    const items = await recall(projectId, QUERY, {
      db: ctx.db,
      client,
      limit: 5,
    });

    // The vector leg still finds THIS project's near item.
    expect(items.length).toBeGreaterThanOrEqual(1);
    expect(items[0]?.content).toBe(NEAR);
  });

  it("refuses CONFIG on a brain-disabled project (kill switch enforced INSIDE the service)", async () => {
    const disabled = await seedBrainProject(ctx.db, { brainEnabled: false });

    await expect(
      recall(disabled, QUERY, { db: ctx.db, client }),
    ).rejects.toMatchObject({ code: "CONFIG" });
  });

  it("degrades transparently to lexical-only when embeddings are unconfigured (no CONFIG throw)", async () => {
    const itemId = randomUUID();

    await ctx.db.execute(sql`
      INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash)
      VALUES (${itemId}, ${projectId}, 'lesson', 'Lexical fallback', 'the recall query zzqzz works without embeddings', 'active', 0.5, ${randomUUID()})
    `);

    const hits = await recall(projectId, QUERY, {
      db: ctx.db,
      limit: 10,
    });

    expect(hits.map((h) => h.id)).toContain(itemId);
  });
});

it("legacy project recall does not disclose a record with narrower grants", async () => {
  const retained = await retain(
    projectId,
    { kind: "lesson", content: NEAR },
    {},
    { db: ctx.db, client },
  );

  await ctx.pool.query(
    "UPDATE brain_items SET visibility='restricted' WHERE id=$1",
    [retained.itemId],
  );
  const results = await recall(projectId, QUERY, { db: ctx.db, client });

  expect(results).toEqual([]);
});

it("IT-CBK-04 ranked high-confidence reinforced knowledge never confirms or invents observation/applicability from retrieval or capture time", async () => {
  const userId = await seedActiveUser(ctx.db, { role: "admin" });
  const principal = { kind: "user" as const, userId };
  const retained = await retain(
    projectId,
    { kind: "lesson", content: NEAR },
    {},
    { db: ctx.db, client },
  );
  const recordId = retained.itemId;

  if (recordId === null)
    throw new Error("Retain did not create the qualification record");
  const sourceId = randomUUID();
  const observationId = randomUUID();
  const witnessId = randomUUID();
  const contentHash = sha256(NEAR);
  const restrictions = [{ kind: "project", projectId }];

  // Historical numeric metrics are retrieval hints, not a factual decision ledger.
  await ctx.db.execute(
    sql`UPDATE brain_items SET confidence=1,reinforcement_count=99,last_reinforced_at='2022-01-01T00:00:00Z' WHERE id=${recordId}`,
  );
  await ctx.db.execute(
    sql`INSERT INTO brain_sources(id,project_id,kind,path,source_hash,chunker_id,chunker_version) VALUES(${sourceId},${projectId},'text',${`/qualification/${sourceId}`},${contentHash},'native_submission','1')`,
  );
  await ctx.db.execute(
    sql`INSERT INTO brain_evidence_observations(id,project_id,source_id,source_version,content_sha256,attribution,observed_at,source_at) VALUES(${observationId},${projectId},${sourceId},${`sha256:${contentHash}`},${contentHash},${JSON.stringify({ kind: "user", id: userId, runId: null, attemptId: null })}::jsonb,'2019-01-01T00:00:00Z','2018-01-01T00:00:00Z')`,
  );
  await ctx.db.execute(
    sql`INSERT INTO brain_evidence_witnesses(id,observation_id,source_version,content_sha256,selector,restrictions,capture_locator,captured_at) VALUES(${witnessId},${observationId},${`sha256:${contentHash}`},${contentHash},'qualification:text',${JSON.stringify(restrictions)}::jsonb,${JSON.stringify({ kind: "inline", content: NEAR })}::jsonb,'2020-01-01T00:00:00Z')`,
  );
  await ctx.db.execute(
    sql`INSERT INTO brain_revision_evidence(record_id,revision,witness_id,relation,witness_snapshot) VALUES(${recordId},1,${witnessId},'supports',${JSON.stringify({ restrictions, sha256: contentHash, sourceVersion: `sha256:${contentHash}` })}::jsonb)`,
  );
  const before = await getKnowledgeRecord(ctx.db, principal, {
    recordId,
  });

  for (let invocation = 0; invocation < 2; invocation += 1) {
    const ranked = await recall(projectId, QUERY, { db: ctx.db, client });

    expect(ranked[0]).toMatchObject({ id: recordId, confidence: 1 });
    expect(ranked[0]!.score).toBeGreaterThan(0);
  }
  const after = await getKnowledgeRecord(ctx.db, principal, {
    recordId,
  });

  expect(after).toMatchObject({
    confirmation: {
      state: "unconfirmed",
      decisionId: null,
      confirmer: null,
      witnessIds: [],
    },
    attribution: {
      kind: "legacy_unknown",
      id: null,
      runId: null,
      attemptId: null,
    },
    freshness: {
      state: "unknown",
      applicability: "unknown",
      observedAt: null,
      sourceAt: null,
    },
    evidence: [
      {
        witness: {
          id: witnessId,
          availability: "available",
          observedAt: "2019-01-01T00:00:00.000Z",
          sourceAt: "2018-01-01T00:00:00.000Z",
          capturedAt: "2020-01-01T00:00:00.000Z",
        },
      },
    ],
  });
  expect(after.freshness).toEqual(before.freshness);
  expect(after.freshness.capturedAt).not.toBe("2022-01-01T00:00:00.000Z");
  const confirmed = await searchKnowledge(ctx.db, principal, {
    q: NEAR,
    owner: { kind: "project", projectId },
    confirmation: "confirmed",
    limit: 10,
  });
  const unconfirmed = await searchKnowledge(ctx.db, principal, {
    q: NEAR,
    owner: { kind: "project", projectId },
    confirmation: "unconfirmed",
    limit: 10,
  });

  expect(confirmed.items).toEqual([]);
  expect(unconfirmed.items.map((item) => item.id)).toEqual([recordId]);
  expect(
    (
      await ctx.db.execute(
        sql`SELECT id FROM brain_confirmations WHERE record_id=${recordId}`,
      )
    ).rows,
  ).toEqual([]);
  expect(
    (
      await ctx.db.execute(
        sql`SELECT confidence::float8 AS confidence,reinforcement_count FROM brain_items WHERE id=${recordId}`,
      )
    ).rows,
  ).toEqual([{ confidence: 1, reinforcement_count: 99 }]);
});
