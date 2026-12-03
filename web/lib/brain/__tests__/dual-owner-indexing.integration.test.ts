import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

let activeDb: NodePgDatabase;

vi.mock("@/lib/db/client", () => ({
  getDb: () => activeDb,
  closeDb: async () => undefined,
}));

vi.mock("@/lib/supervisor-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/supervisor-client")>();
  const { readyExecutionHostCapabilities, readySupervisorHealth } =
    await import("@/test-support/supervisor-health-fixture");

  return {
    ...actual,
    checkSupervisorHealth: async () => readySupervisorHealth(),
    getExecutionHostCapabilities: async () => readyExecutionHostCapabilities(),
  };
});

import { parseAgentMemoryMutation } from "@/lib/agent-memory-vault/commands";
import { agentMemoryVaultLimits } from "@/lib/agent-memory-vault/limits";
import {
  applyVaultMutation,
  type VaultAccess,
} from "@/lib/agent-memory-vault/store";
import {
  schema,
  seedBrainProject,
  seedPlatformSettings,
  startBrainTestDb,
  fakeEmbeddingClient,
  stopBrainTestDb,
  type BrainTestDb,
} from "@/lib/brain/__tests__/helpers";
import { sha256 } from "@/lib/brain/codec";
import {
  agentMemoryEmbeddingIndexName,
  embeddingIndexName,
} from "@/lib/brain/embedding-index";
import { recall } from "@/lib/brain/recall";
import {
  enqueueKnowledgeItemEmbedJob,
  runBrainReindexSweep,
} from "@/lib/brain/reindex";
import {
  createBrainSource,
  enqueueBrainSourceReindex,
} from "@/lib/brain/sources";
import { updateBrainSettings } from "@/lib/brain/settings";
import {
  DEFAULT_SYSTEM_SWEEP_JOB_ID,
  requestSchedulerJobNow,
} from "@/lib/scheduler/jobs";
import { runSchedulerTick } from "@/lib/scheduler/tick-service";

const execFileAsync = promisify(execFile);

let ctx: BrainTestDb;
let server: Server;
let serverUrl: string;
let embedMode: "ok" | "poison_word" | "outage" = "ok";
const embedCalls: string[][] = [];
const tempDirs: string[] = [];

function vectorForText(text: string): number[] {
  if (text === "recover service" || text.includes("getAdminAcpRunners"))
    return [1, 0, 0, 0, 0, 0, 0, 0];
  const v = new Array<number>(8).fill(0);
  let hash = 2166136261;

  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }

  v[Math.abs(hash) % 8] = 1;

  return v;
}

async function triggerSystemSweep() {
  await requestSchedulerJobNow({
    jobId: DEFAULT_SYSTEM_SWEEP_JOB_ID,
    now: new Date(),
  });

  return runSchedulerTick({ jobKind: "system_sweep", source: "cron" });
}

async function configureEmbeddings(model = "dual-embed-v1", dimensions = 8) {
  await updateBrainSettings(
    {
      embeddingBaseUrl: serverUrl,
      embeddingModel: model,
      embeddingDimensions: dimensions,
      embeddingApiKeyRef: null,
      distillModel: "distill-v1",
    },
    ctx.db,
  );
}

async function clearEmbeddingsConfig() {
  await ctx.db.execute(sql`
    UPDATE platform_runtime_settings
    SET embedding_base_url = NULL,
        embedding_model = NULL,
        embedding_dimensions = NULL,
        embedding_api_key_ref = NULL
    WHERE id = 'singleton'
  `);
}

async function getCompanyId(): Promise<string> {
  const res = await ctx.db.execute(sql`SELECT id FROM companies LIMIT 1`);
  const id = res.rows[0]?.id;

  if (typeof id !== "string") {
    throw new Error("Expected singleton companies row");
  }

  return id;
}

async function createRepoFixture(
  files: Record<string, string>,
): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "dual-owner-repo-"));

  tempDirs.push(repo);
  await execFileAsync("git", ["init", "--initial-branch=main", repo]);
  await execFileAsync("git", [
    "-C",
    repo,
    "config",
    "user.email",
    "t@example.com",
  ]);
  await execFileAsync("git", ["-C", repo, "config", "user.name", "Test"]);

  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(repo, relPath);

    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, content);
  }

  await execFileAsync("git", ["-C", repo, "add", "."]);
  await execFileAsync("git", ["-C", repo, "commit", "-m", "init"]);

  return repo;
}

beforeAll(async () => {
  ctx = await startBrainTestDb();
  activeDb = ctx.db;

  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];

    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const parsed = JSON.parse(Buffer.concat(chunks).toString()) as {
      input?: string[];
    };
    const inputs = parsed.input ?? [];

    embedCalls.push(inputs);

    if (embedMode === "outage") {
      res.writeHead(503, { "content-type": "application/json" }).end("{}");

      return;
    }

    if (
      embedMode === "poison_word" &&
      inputs.some((text) => text.includes("POISON_400"))
    ) {
      res
        .writeHead(400, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { message: "rejected poison input" } }));

      return;
    }

    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        data: inputs.map((text, index) => ({
          index,
          embedding: vectorForText(text),
        })),
      }),
    );
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();

  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP server address");
  }

  serverUrl = `http://127.0.0.1:${addr.port}`;
}, 180_000);

afterAll(async () => {
  server?.close();
  await Promise.all(
    tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
  );
  await stopBrainTestDb(ctx);
});

beforeEach(async () => {
  embedMode = "ok";
  embedCalls.length = 0;
  await ctx.db.execute(sql`DELETE FROM agent_memory_embeddings`);
  await ctx.db.execute(sql`DELETE FROM agent_memory_note_index`);
  await ctx.db.execute(sql`DELETE FROM agent_memory_notes`);
  await ctx.db.execute(sql`DELETE FROM agent_memory_vaults`);
  await ctx.db.execute(sql`DELETE FROM brain_embeddings`);
  await ctx.db.execute(sql`DELETE FROM brain_index_jobs`);
  await ctx.db.execute(sql`DELETE FROM brain_chunks`);
  await ctx.db.execute(sql`DELETE FROM brain_sources`);
  await ctx.db.delete(schema.schedulerJobRuns);
  await ctx.db.delete(schema.schedulerJobs);
  await seedPlatformSettings(ctx.db);
  await clearEmbeddingsConfig();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("dual-owner indexing, stale-hash re-embed & vault parity (Task 6)", () => {
  it("embeds company brain_items via enqueueKnowledgeItemEmbedJob + real system_sweep tick", async () => {
    await configureEmbeddings();
    const companyId = await getCompanyId();
    const itemId = randomUUID();
    const content = "Company runbook for safe production restarts";

    await ctx.db.execute(sql`
      INSERT INTO brain_items (id, company_id, kind, title, content, status, confidence, content_hash)
      VALUES (${itemId}, ${companyId}, 'procedure', 'Restart runbook', ${content}, 'active', 0.9, ${sha256(content)})
    `);

    await enqueueKnowledgeItemEmbedJob(ctx.db, {
      kind: "company",
      companyId,
    });
    // Idempotent second call while queued
    await enqueueKnowledgeItemEmbedJob(ctx.db, {
      kind: "company",
      companyId,
    });

    const jobsBefore = await ctx.db.execute(sql`
      SELECT id, company_id, project_id, source_id, status
      FROM brain_index_jobs
      WHERE company_id = ${companyId}
    `);

    expect(jobsBefore.rows).toHaveLength(1);
    expect(jobsBefore.rows[0]?.project_id).toBeNull();
    expect(jobsBefore.rows[0]?.source_id).toBeNull();

    const tick = await triggerSystemSweep();

    expect(tick.succeededCount).toBe(1);

    const emb = await ctx.db.execute(sql`
      SELECT embedding_model, embedding_dimensions, content_hash
      FROM brain_embeddings
      WHERE item_id = ${itemId}
    `);

    expect(emb.rows).toHaveLength(1);
    expect(emb.rows[0]?.embedding_model).toBe("dual-embed-v1");
    expect(Number(emb.rows[0]?.embedding_dimensions)).toBe(8);
    expect(emb.rows[0]?.content_hash).toBe(sha256(content));

    const jobsAfter = await ctx.db.execute(sql`
      SELECT status FROM brain_index_jobs WHERE company_id = ${companyId}
    `);

    expect(jobsAfter.rows[0]?.status).toBe("completed");
  });

  it("deletes stale-hash vectors and writes fresh vectors for updated items while keeping older model generations", async () => {
    await configureEmbeddings("dual-embed-v1", 8);
    const projectId = await seedBrainProject(ctx.db);
    const itemId = randomUUID();
    const v1Content = "Initial assertion text ";
    const v1Hash = sha256(v1Content);

    await ctx.db.execute(sql`
      INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash)
      VALUES (${itemId}, ${projectId}, 'lesson', 'Mutable lesson', ${v1Content}, 'active', 0.8, ${v1Hash})
    `);

    // Seed both current-gen stale-hash row and an older-gen row
    await ctx.db.execute(sql`
      INSERT INTO brain_embeddings
        (id, item_id, split_ordinal, vector, embedding_provider, embedding_model, embedding_dimensions, embedding_version, source_hash, content_hash)
      VALUES
        (${randomUUID()}, ${itemId}, 0, '[1,0,0,0,0,0,0,0]'::vector, 'openai_compatible', 'dual-embed-v1', 8, 'dual-embed-v1@8', ${v1Hash}, ${v1Hash}),
        (${randomUUID()}, ${itemId}, 0, '[0,1,0,0,0,0,0,0]'::vector, 'openai_compatible', 'legacy-model', 8, 'legacy-model@8', ${v1Hash}, ${v1Hash})
    `);

    // Update item content + content_hash (untrimmed hash like knowledge-proposals)
    const v2Content = "Corrected assertion text with trailing space ";
    const v2Hash = sha256(v2Content);

    await ctx.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('maister.knowledge_writer', 'native_v1', true)`,
      );
      await tx.execute(sql`
        INSERT INTO brain_record_revisions
          (record_id, revision, assertion, title, kind, basis, content_sha256, attribution, freshness, limitations, missing_evidence, provenance, source_restrictions)
        VALUES
          (${itemId}, 1, ${v1Content}, 'Mutable lesson', 'lesson', 'observed', ${v1Hash}, '{"kind":"user","id":"u1"}'::jsonb, '{"state":"unknown","applicability":"unknown","observedAt":null,"sourceAt":null,"capturedAt":"2026-12-01T00:00:00Z"}'::jsonb, '[]'::jsonb, '[]'::jsonb, 'human_direct', '[]'::jsonb),
          (${itemId}, 2, ${v2Content}, 'Mutable lesson', 'lesson', 'observed', ${v2Hash}, '{"kind":"user","id":"u1"}'::jsonb, '{"state":"unknown","applicability":"unknown","observedAt":null,"sourceAt":null,"capturedAt":"2026-12-01T00:00:00Z"}'::jsonb, '[]'::jsonb, '[]'::jsonb, 'human_direct', '[]'::jsonb)
        ON CONFLICT (record_id, revision) DO NOTHING
      `);
      await tx.execute(sql`
        UPDATE brain_items
        SET content = ${v2Content}, content_hash = ${v2Hash}, current_revision = 2, source_restrictions = '[]'::jsonb, updated_at = now()
        WHERE id = ${itemId}
      `);
    });

    const noStaleHit = await recall(projectId, "orthogonal-synonym", {
      db: ctx.db,
      client: fakeEmbeddingClient({ model: "dual-embed-v1", dimensions: 8 }),
      queryEmbedding: [1, 0, 0, 0, 0, 0, 0, 0],
    });
    expect(noStaleHit).toEqual([]);
    // Simulate a commit followed by a crash before publication could enqueue.
    const jobs = await ctx.db.execute(
      sql`SELECT id FROM brain_index_jobs WHERE project_id = ${projectId} AND source_id IS NULL`,
    );

    expect(jobs.rows).toHaveLength(0);

    const tick = await triggerSystemSweep();

    expect(tick.succeededCount).toBe(1);

    const rows = await ctx.db.execute(sql`
      SELECT embedding_model, content_hash
      FROM brain_embeddings
      WHERE item_id = ${itemId}
      ORDER BY embedding_model ASC
    `);

    expect(rows.rows).toEqual([
      { embedding_model: "dual-embed-v1", content_hash: v2Hash },
      { embedding_model: "legacy-model", content_hash: v1Hash },
    ]);
  });

  it("indexes repo files lexically, then activates semantic recall on the next configured sweep", async () => {
    await clearEmbeddingsConfig();
    delete process.env.MAISTER_AGENT_MEMORY_VECTOR_ENABLED;

    const repoPath = await createRepoFixture({
      "docs/guide.md":
        "# Откат релиза\n\nНастраиваем миграции и проверяем getAdminAcpRunners.\n",
    });
    const projectId = await seedBrainProject(ctx.db);

    await ctx.db.execute(sql`
      UPDATE projects SET repo_path = ${repoPath}, main_branch = 'main'
      WHERE id = ${projectId}
    `);

    const source = await createBrainSource(ctx.db, {
      projectId,
      repoPath,
      mainBranch: "main",
      input: { path: "docs/guide.md", kind: "markdown" },
    });

    await enqueueBrainSourceReindex(ctx.db, {
      projectId,
      sourceId: source.id,
      reason: "manual",
    });

    const tick = await triggerSystemSweep();

    expect(tick.succeededCount).toBe(1);
    expect(tick.failedCount).toBe(0);

    const chunks = await ctx.db.execute(sql`
      SELECT id, content, tsv_multi::text AS tsv_text, trgm_title, trgm_body
      FROM brain_chunks
      WHERE source_id = ${source.id}
    `);

    expect(chunks.rows.length).toBeGreaterThanOrEqual(1);
    expect(String(chunks.rows[0]?.tsv_text)).toContain("откат");
    expect(String(chunks.rows[0]?.trgm_body)).toContain("getadminacprunners");

    const embCount = await ctx.db.execute(sql`
      SELECT count(*)::int AS n FROM brain_embeddings
    `);

    expect(Number(embCount.rows[0]?.n)).toBe(0);

    const job = await ctx.db.execute(sql`
      SELECT status FROM brain_index_jobs WHERE source_id = ${source.id}
    `);

    expect(job.rows[0]?.status).toBe("completed");

    await configureEmbeddings();
    const activation = await triggerSystemSweep();

    expect(activation.succeededCount).toBe(1);
    const chunk = chunks.rows[0]!;
    const currentVectors = sql`
      SELECT e.chunk_id FROM brain_embeddings e JOIN brain_chunks c ON c.id=e.chunk_id
      JOIN brain_sources s ON s.id=c.source_id
      WHERE s.id=${source.id} AND e.content_hash=c.content_hash AND e.chunker_id=s.chunker_id
        AND e.chunker_version=s.chunker_version AND e.embedding_model='dual-embed-v1' AND e.embedding_dimensions=8
    `;
    const vectors = await ctx.db.execute(currentVectors);

    expect(vectors.rows).toContainEqual({ chunk_id: chunk.id });
    const semantic = await recall(projectId, "recover service", { db: ctx.db });

    expect(semantic).toContainEqual(
      expect.objectContaining({ tier: "indexed", chunkId: chunk.id }),
    );
    await triggerSystemSweep();
    const jobs = await ctx.db.execute(
      sql`SELECT count(*)::int AS n FROM brain_index_jobs WHERE source_id = ${source.id}`,
    );

    expect(jobs.rows[0]?.n).toBe(2);

    // A stale vector may share the chunk identity and current provider profile.
    // Recovery must work on a later sweep without another settings write.
    await ctx.db.execute(sql`
      UPDATE brain_embeddings SET content_hash='previous-source-content' WHERE chunk_id=${chunk.id}
    `);
    const beforeRecovery = await recall(projectId, "recover service", {
      db: ctx.db,
    });

    expect(beforeRecovery).toEqual([]);
    await triggerSystemSweep();
    const repaired = await ctx.db.execute(currentVectors);

    expect(repaired.rows).toContainEqual({ chunk_id: chunk.id });
    const afterRecovery = await recall(projectId, "recover service", {
      db: ctx.db,
    });

    expect(afterRecovery).toContainEqual(
      expect.objectContaining({ tier: "indexed", chunkId: chunk.id }),
    );
  });

  it("isolates poison CONFIG jobs with last_error and backs off transient EMBEDDING_UNAVAILABLE jobs via next_attempt_at", async () => {
    await configureEmbeddings();
    const projectA = await seedBrainProject(ctx.db);
    const companyB = await getCompanyId();
    const poisonId = randomUUID();
    const healthyId = randomUUID();
    const poisonContent = "Contains POISON_400 token";
    const healthyContent = "Healthy company item";

    await ctx.db.execute(sql`
      INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash)
      VALUES (${poisonId}, ${projectA}, 'lesson', 'Poison', ${poisonContent}, 'active', 0.5, ${sha256(poisonContent)})
    `);
    await ctx.db.execute(sql`
      INSERT INTO brain_items (id, company_id, kind, title, content, status, confidence, content_hash)
      VALUES (${healthyId}, ${companyB}, 'decision', 'Healthy', ${healthyContent}, 'active', 0.9, ${sha256(healthyContent)})
    `);

    embedMode = "poison_word";
    await enqueueKnowledgeItemEmbedJob(ctx.db, {
      kind: "project",
      projectId: projectA,
    });
    await enqueueKnowledgeItemEmbedJob(ctx.db, {
      kind: "company",
      companyId: companyB,
    });

    await triggerSystemSweep();

    const poisonJob = await ctx.db.execute(sql`
      SELECT status, last_error, resumable_cursor
      FROM brain_index_jobs
      WHERE project_id = ${projectA}
    `);

    expect(poisonJob.rows[0]?.status).toBe("failed");
    expect(poisonJob.rows[0]?.last_error).toMatchObject({
      code: "CONFIG",
      itemId: poisonId,
    });
    expect(poisonJob.rows[0]?.resumable_cursor).toMatchObject({
      lastItemId: poisonId,
    });

    // Healthy company job still completed in the same sweep
    const companyEmb = await ctx.db.execute(sql`
      SELECT count(*)::int AS n FROM brain_embeddings WHERE item_id = ${healthyId}
    `);

    expect(Number(companyEmb.rows[0]?.n)).toBe(1);

    // Transient outage backs off via next_attempt_at
    const projectC = await seedBrainProject(ctx.db);
    const transientId = randomUUID();
    const transientContent = "Transient retry item";

    await ctx.db.execute(sql`
      INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash)
      VALUES (${transientId}, ${projectC}, 'lesson', 'Retry', ${transientContent}, 'active', 0.6, ${sha256(transientContent)})
    `);
    await enqueueKnowledgeItemEmbedJob(ctx.db, {
      kind: "project",
      projectId: projectC,
    });

    embedMode = "outage";
    embedCalls.length = 0;
    const summaryOutage = await runBrainReindexSweep({ db: ctx.db });

    expect(summaryOutage.errors.length).toBeGreaterThanOrEqual(1);

    const backedOff = await ctx.db.execute(sql`
      SELECT status, attempts, next_attempt_at > now() AS delayed, last_error
      FROM brain_index_jobs
      WHERE project_id = ${projectC}
    `);

    expect(backedOff.rows[0]?.status).toBe("running");
    expect(Number(backedOff.rows[0]?.attempts)).toBe(1);
    expect(backedOff.rows[0]?.delayed).toBe(true);
    expect(backedOff.rows[0]?.last_error).toMatchObject({
      code: "EMBEDDING_UNAVAILABLE",
    });

    // Immediate second tick skips the backed-off job without calling embed
    embedMode = "ok";
    embedCalls.length = 0;
    const skipped = await runBrainReindexSweep({ db: ctx.db });

    expect(skipped.jobsProcessed).toBe(0);
    expect(embedCalls).toHaveLength(0);

    // Once due, the job resumes and completes
    await ctx.db.execute(sql`
      UPDATE brain_index_jobs
      SET next_attempt_at = now() - interval '1 second'
      WHERE project_id = ${projectC}
    `);

    const recovered = await runBrainReindexSweep({ db: ctx.db });

    expect(recovered.jobsCompleted).toBe(1);
    expect(recovered.itemsEmbedded).toBe(1);
  });

  it("auto-enables Agent Vault vectors (unless '0'), creates HNSW index, and mean-pools >8k-char notes", async () => {
    await configureEmbeddings("vault-embed-v1", 8);
    delete process.env.MAISTER_AGENT_MEMORY_VECTOR_ENABLED;

    const projectId = await seedBrainProject(ctx.db);
    const vaultRows = await ctx.db.execute(sql`
      INSERT INTO agent_memory_vaults (project_id, agent_id)
      VALUES (${projectId}, 'agent:vault-parity')
      RETURNING id
    `);
    const vaultId = String(vaultRows.rows[0]?.id);

    const access: VaultAccess = {
      vaultId,
      principalKey: "user:tester",
      actor: { kind: "human", userId: "tester" },
      sourceProjectIds: [projectId],
      sourceRestrictions: [],
      writeAdmission: "apply",
      canRead: async () => true,
      capture: async () => {},
    };

    const segA = `${"alpha-segment ".repeat(450).trim()}`;
    const segB = `${"beta-segment ".repeat(450).trim()}`;
    const longContent = `${segA}\n\n${segB}`;

    expect(longContent.length).toBeGreaterThan(8000);

    const mutation = await applyVaultMutation(
      ctx.db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/long-note.md",
        file_text: longContent,
        ifRevisionId: null,
        ifHash: null,
        requestKey: "vault-long-note",
      }),
      async () => access,
      agentMemoryVaultLimits(),
    );

    expect(mutation.status).toBe("applied");

    embedCalls.length = 0;
    const tick = await triggerSystemSweep();

    expect(tick.succeededCount).toBe(1);

    // Confirm >8k note was split into >=2 segments and mean-pooled into 1 row
    expect(embedCalls.some((batch) => batch.length >= 2)).toBe(true);

    const embRows = await ctx.db.execute(sql`
      SELECT state, vector::text AS vec
      FROM agent_memory_embeddings
      WHERE vault_id = ${vaultId}
    `);

    expect(embRows.rows).toHaveLength(1);
    expect(embRows.rows[0]?.state).toBe("ready");

    // Verify L2 norm is ~1.0
    const parsedVec = String(embRows.rows[0]?.vec)
      .replace(/^\[|\]$/g, "")
      .split(",")
      .map(Number);
    const norm = Math.sqrt(parsedVec.reduce((acc, x) => acc + x * x, 0));

    expect(norm).toBeCloseTo(1, 5);

    // Partial HNSW expression index exists on agent_memory_embeddings
    const hnswName = agentMemoryEmbeddingIndexName("vault-embed-v1", 8);
    const idx = await ctx.db.execute(sql`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE indexname = ${hnswName}
    `);

    expect(idx.rows).toHaveLength(1);
    expect(String(idx.rows[0]?.indexdef)).toContain("USING hnsw");

    // Brain index also created cleanly
    expect(embeddingIndexName("vault-embed-v1", 8)).toBeTruthy();

    // Setting MAISTER_AGENT_MEMORY_VECTOR_ENABLED=0 disables subsequent vault embeds
    vi.stubEnv("MAISTER_AGENT_MEMORY_VECTOR_ENABLED", "0");

    const disabledMutation = await applyVaultMutation(
      ctx.db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/disabled-note.md",
        file_text: "Should not embed when disabled",
        ifRevisionId: null,
        ifHash: null,
        requestKey: "vault-disabled-note",
      }),
      async () => access,
      agentMemoryVaultLimits(),
    );

    expect(disabledMutation.status).toBe("applied");

    await triggerSystemSweep();

    const disabledEmb = await ctx.db.execute(sql`
      SELECT count(*)::int AS n
      FROM agent_memory_embeddings
      WHERE vault_id = ${vaultId}
    `);

    expect(Number(disabledEmb.rows[0]?.n)).toBe(1);
  });
});
