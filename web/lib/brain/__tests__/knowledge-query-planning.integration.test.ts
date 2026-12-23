import type { SQL } from "drizzle-orm";
import type {
  KnowledgePrincipalIdentity,
  KnowledgeTransaction,
} from "../knowledge-access";
import type { KnowledgePrincipal } from "../knowledge-types";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import { rankedKnowledgeCte } from "../knowledge-search";
import { ensureEmbeddingIndex } from "../embedding-index";
import { knowledgeConflictEdges } from "../knowledge-conflict-query";
import { lockKnowledgeReadConsumer } from "../knowledge-disclosure";
import { knowledgeRevisionReadPolicyCte } from "../knowledge-query-policy";
import { listKnowledgeRevisions } from "../knowledge-revisions";

import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const log = pino({
  name: "knowledge-query-planning-test",
  level: process.env.LOG_LEVEL ?? "info",
});

type QueryPlan = Readonly<{
  JIT?: Readonly<{ Functions: number }>;
  "Execution Time": number;
}>;
let database: StartedPostgresTestDb;
let allowedId: string;
let runId: string;
let agentIdentity: KnowledgePrincipalIdentity;
let userIdentity: KnowledgePrincipalIdentity;
let candidates: SQL;

beforeAll(async () => {
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "knowledge_query_planning",
    poolMax: 1,
  });
  const project = await seedProjectRow(database.db);
  const inaccessible = await seedProjectRow(database.db);
  const companyId = (
    await database.pool.query<{ id: string }>("SELECT id FROM companies")
  ).rows[0]!.id;

  await database.pool.query("UPDATE projects SET brain_enabled=true");
  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status) VALUES('planning-reader','planning-reader@example.test','viewer','active')",
  );
  await database.pool.query(
    "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) VALUES($1,'agent','planning-agent','knowledge:read','planning-reader'),($1,'user','planning-reader','knowledge:read','planning-reader')",
    [companyId],
  );
  runId = await seedRun(database.db, { projectId: project.id });
  await database.pool.query(
    'UPDATE runs SET knowledge_access=\'{"schemaVersion":1,"state":"complete","generation":1,"restrictions":[]}\'::jsonb WHERE id=$1',
    [runId],
  );
  const ids = [randomUUID(), randomUUID(), randomUUID()];

  allowedId = ids[1]!;
  for (const [index, id] of ids.entries()) {
    const restrictions =
      index === 2 ? [{ kind: "project", projectId: inaccessible.id }] : [];

    await database.pool.query(
      "INSERT INTO brain_items(id,company_id,kind,title,content,confidence,content_hash,source_restrictions) VALUES($1,$2,'assertion','Planning fixture','Synthetic assertion',0.3,$1,$3::jsonb)",
      [id, companyId, JSON.stringify(restrictions)],
    );
  }
  for (const id of ids.slice(1)) {
    await database.pool.query(
      'INSERT INTO brain_edges(id,company_id,from_ref,to_ref,relation,confidence,claim_state,from_revision,to_revision,claim_actor) VALUES($1,$2,$3::jsonb,$4::jsonb,\'contradicts\',0.5,\'potential_conflict\',1,1,\'{"kind":"user","id":"planning-reader"}\')',
      [
        randomUUID(),
        companyId,
        JSON.stringify({ type: "item", id: ids[0] }),
        JSON.stringify({ type: "item", id }),
      ],
    );
  }
  agentIdentity = {
    kind: "agent",
    actor: {
      kind: "agent",
      id: "planning-agent",
      runId,
      attemptId: randomUUID(),
    },
    projectId: project.id,
    bindingId: randomUUID(),
    canReadBrain: true,
    canWriteBrain: false,
  };
  userIdentity = {
    kind: "user",
    actor: {
      kind: "user",
      id: "planning-reader",
      runId: null,
      attemptId: null,
    },
    user: {
      id: "planning-reader",
      role: "viewer",
      accountStatus: "active",
      mustChangePassword: false,
    },
    boundProjectId: null,
  };
  const edges = knowledgeConflictEdges(ids[0]!, 1);

  candidates = sql`SELECT e.record_id,e.revision FROM (${edges}) e`;
  // Force compilation regardless of table statistics; no wall-clock threshold is part of this regression.
  await database.pool.query("SET jit_above_cost=0");
  await database.pool.query("SET jit_inline_above_cost=-1");
  await database.pool.query("SET jit_optimize_above_cost=-1");
}, 180_000);

beforeEach(async () => {
  // The populated index cases switch JIT off on this single pooled session.
  await database.pool.query("SET jit=on");
});

afterAll(async () => {
  await database?.stop();
});

async function executePolicy(
  tx: KnowledgeTransaction,
  principal: KnowledgePrincipal,
  identity: KnowledgePrincipalIdentity,
): Promise<QueryPlan> {
  await lockKnowledgeReadConsumer(tx, principal);
  const policy = knowledgeRevisionReadPolicyCte(identity, candidates);
  const query = sql`${policy} SELECT id FROM knowledge_readable_records ORDER BY id`;
  const result = await tx.execute(query);

  expect(result.rows.map((row) => row.id)).toEqual([allowedId]);
  const explained = await tx.execute(
    sql`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${query}`,
  );
  const plans = explained.rows[0]?.["QUERY PLAN"] as readonly QueryPlan[];
  const plan = plans[0]!;

  log.info(
    {
      principalKind: principal.kind,
      jitFunctions: plan.JIT?.Functions ?? 0,
      executionMs: plan["Execution Time"],
    },
    "FIX native policy query plan inspected on real PostgreSQL",
  );

  return plan;
}

it("native execution admission avoids JIT compilation of source authorization and restores the pooled session after commit", async () => {
  const plan = await database.db.transaction((tx) =>
    executePolicy(
      tx,
      { kind: "execution", runId, nodeAttemptId: null },
      agentIdentity,
    ),
  );

  expect(plan.JIT).toBeUndefined();
  expect(
    (await database.pool.query<{ jit: string }>("SHOW jit")).rows[0]!.jit,
  ).toBe("on");
});

it("human admission applies the same query policy before its early return and restores the pooled session after rollback", async () => {
  const rollback = new Error("Intentional query-policy rollback");
  let plan: QueryPlan | undefined;

  await expect(
    database.db.transaction(async (tx) => {
      plan = await executePolicy(
        tx,
        { kind: "user", userId: "planning-reader" },
        userIdentity,
      );
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  expect(plan).toBeDefined();
  expect(plan!.JIT).toBeUndefined();
  expect(
    (await database.pool.query<{ jit: string }>("SHOW jit")).rows[0]!.jit,
  ).toBe("on");
});

it("interprets the record history policy for a non-admin reader without changing the pooled session", async () => {
  await database.db.transaction(async (tx) => {
    const history = await listKnowledgeRevisions(
      tx,
      { kind: "user", userId: "planning-reader" },
      allowedId,
      { limit: 20 },
    );

    expect(history.items).toMatchObject([{ recordId: allowedId, revision: 1 }]);
    expect((await tx.execute(sql`SHOW jit`)).rows).toEqual([{ jit: "off" }]);
  });
  expect(
    (await database.pool.query<{ jit: string }>("SHOW jit")).rows[0]!.jit,
  ).toBe("on");
});

it("uses the search GIN indexes before source closure on a populated authorized owner", async () => {
  // This corpus measures the production search plan. The sibling JIT tests deliberately force compilation.
  await database.pool.query("SET jit=off");
  const {
    rows: [company],
  } = await database.pool.query<{ id: string }>("SELECT id FROM companies");
  await database.pool.query(
    `
    INSERT INTO brain_items(id,company_id,kind,title,content,confidence,content_hash)
    SELECT 'rank-plan-' || n,$1,'assertion','Planning row ' || md5(n::text),
      CASE WHEN n = 1 THEN 'quasarxylophone' ELSE 'Documentation for ' || md5((n+1)::text) END,
      0.8,'rank-plan-' || n
    FROM generate_series(1, 4000) n
  `,
    [company!.id],
  );
  await database.pool.query("VACUUM ANALYZE brain_items");
  await database.db.transaction(async (tx) => {
    await lockKnowledgeReadConsumer(tx, {
      kind: "user",
      userId: "planning-reader",
    });
    const { cte } = rankedKnowledgeCte(
      userIdentity,
      sql`i.company_id=${company!.id} AND i.status='active' AND (i.expires_at IS NULL OR i.expires_at>now())`,
      { q: "quasarxylophone", limit: 5 },
      {
        mode: "lexical-only",
        vector: null,
        model: null,
        dimensions: null,
        reason: "unconfigured",
      },
    );
    const query = sql`${cte} SELECT id FROM scored ORDER BY score_scaled DESC,created_at DESC,id DESC LIMIT 5`;
    expect((await tx.execute(query)).rows.map((row) => row.id)).toEqual([
      "rank-plan-1",
    ]);
    const { rows } = await tx.execute(
      sql`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${query}`,
    );
    const plan = rows[0]!["QUERY PLAN"] as readonly QueryPlan[];
    const serialized = JSON.stringify(plan);
    expect(serialized).toContain("brain_items_tsv_multi_gin");
    expect(serialized).toContain("brain_items_trgm_body_gin");
    log.info(
      { items: 4000, executionMs: plan[0]!["Execution Time"] },
      "Authorized ranked search plan",
    );
  });
});

type PlanNode = Readonly<{
  Alias?: string;
  "Index Name"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  "Shared Hit Blocks"?: number;
  Plans?: readonly PlanNode[];
}>;

function flattenPlan(plan: PlanNode): readonly PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(flattenPlan)];
}

it("uses the active ordered vector index for authorized nearest records across owners and segments", async () => {
  await database.pool.query("SET jit=off");
  const other = await seedProjectRow(database.db);
  const {
    rows: [company],
  } = await database.pool.query<{ id: string }>("SELECT id FROM companies");
  const blocked = JSON.stringify([{ kind: "project", projectId: other.id }]);

  await database.pool.query(
    `
    INSERT INTO brain_items(id,company_id,project_id,kind,title,content,confidence,content_hash,source_restrictions)
    SELECT 'knn-' || n, CASE WHEN n%3=0 THEN NULL ELSE $1 END,
      CASE WHEN n%3=0 THEN $2 ELSE NULL END, 'assertion','Vector corpus',md5(n::text),0.8,'knn-' || n,
      CASE WHEN n BETWEEN 2 AND 16 THEN $3::jsonb ELSE '[]'::jsonb END FROM generate_series(1,8000) n`,
    [company!.id, other.id, blocked],
  );
  await database.pool.query(`
    INSERT INTO brain_embeddings(id,item_id,split_ordinal,vector,embedding_provider,embedding_model,embedding_dimensions,embedding_version,source_hash,content_hash)
    SELECT 'embedding-' || n,'knn-' || n,0,
      ARRAY[1.0,CASE WHEN n = 1 THEN 10 ELSE n::real/200 END,0,0,0,0,0,0]::vector,
      'openai_compatible','planning-knn',8,'planning-knn@8','knn-' || n,'knn-' || n FROM generate_series(1,8000) n
    UNION ALL SELECT 'best-second-segment','knn-1',1,'[1,0,0,0,0,0,0,0]'::vector,
      'openai_compatible','planning-knn',8,'planning-knn@8','knn-first-extra','knn-1'`);
  await ensureEmbeddingIndex(database.db, "planning-knn", 8);
  await database.pool.query("VACUUM ANALYZE brain_embeddings");
  await database.pool.query("VACUUM ANALYZE brain_items");
  await database.db.transaction(async (tx) => {
    await lockKnowledgeReadConsumer(tx, {
      kind: "user",
      userId: "planning-reader",
    });
    const check = async (
      selection: SQL,
      expected: readonly string[],
      total: number,
      completesExactly: boolean,
    ) => {
      const { cte } = rankedKnowledgeCte(
        userIdentity,
        selection,
        { q: "semanticonly", limit: 5 },
        {
          mode: "hybrid",
          vector: [1, 0, 0, 0, 0, 0, 0, 0],
          model: "planning-knn",
          dimensions: 8,
        },
      );
      const query = sql`${cte} SELECT id FROM scored ORDER BY score_scaled DESC,created_at DESC,id DESC LIMIT 5`;
      const results = await tx.execute(query);

      expect(results.rows.map((r) => r.id)).toEqual(expected);
      const totals = await tx.execute(
        sql`${cte} SELECT count(*)::int AS n FROM scored`,
      );

      expect(totals.rows[0]?.n).toBe(total);
      const { rows } = await tx.execute(
        sql`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${query}`,
      );
      const plan = (
        rows[0]!["QUERY PLAN"] as readonly (QueryPlan & { Plan: PlanNode })[]
      )[0]!;
      const nodes = flattenPlan(plan.Plan);
      const scan = nodes.find(
        (n) => n["Index Name"] === "brain_embeddings_hnsw_planning_knn_8",
      );
      const full = nodes
        .filter((n) => n.Alias === "full_scan")
        .some((n) => (n["Actual Loops"] ?? 0) > 0);

      log.info(
        {
          items: 8000,
          embeddings: 8001,
          actualRows: results.rows.length,
          executionMs: plan["Execution Time"],
          bufferHits: plan.Plan["Shared Hit Blocks"],
          probeRows: scan?.["Actual Rows"],
          exactCompletion: full,
        },
        "Authorized hybrid search plan",
      );
      expect(scan?.["Actual Rows"]).toBe(401);
      expect(full).toBe(completesExactly);
    };
    const owner = sql`i.company_id=${company!.id} AND i.status='active'`;

    await check(
      owner,
      ["knn-1", "knn-17", "knn-19", "knn-20", "knn-22"],
      200,
      false,
    );
    // A selective owner/filter includes only neighbors beyond the initial vector window.
    await check(
      sql`${owner} AND i.id IN ('knn-421','knn-422','knn-424')`,
      ["knn-421", "knn-422", "knn-424"],
      3,
      true,
    );
    // Narrow the nearest records to another principal. The same owner and query
    // must refill from authorized neighbors beyond the vector probe.
    await tx.execute(sql`
      INSERT INTO brain_record_grants(record_id,principal_type,principal_id,action,created_by)
      SELECT 'knn-'||n,'agent','planning-agent','knowledge:read','{"kind":"user","id":"planning-reader"}'::jsonb
      FROM generate_series(1,420) n WHERE n%3<>0
    `);
    await check(
      owner,
      ["knn-421", "knn-422", "knn-424", "knn-425", "knn-427"],
      77,
      true,
    );
  });
});
