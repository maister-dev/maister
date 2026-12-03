import { randomUUID } from "node:crypto";

import { sql, type SQL } from "drizzle-orm";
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

import {
  fakeEmbeddingClient,
  seedBrainProject,
  seedPlatformSettings,
  startBrainTestDb,
  stopBrainTestDb,
  TEST_EMBEDDING_MODEL,
  type BrainTestDb,
} from "./helpers";

import {
  getAmbientRuntimeLimits,
  resolveAmbientMemoryEnabled,
  resolveLaunchBrainContext,
} from "@/lib/brain/ambient-config";
import {
  AMBIENT_PROMPT_FOOTER,
  AMBIENT_PROMPT_HEADER,
  assembleAmbientMemoryContext,
  formatAmbientPromptBlock,
  resetAmbientFailureCache,
  type AmbientFact,
} from "@/lib/brain/ambient-context";
import { resetHybridSearchCircuitBreaker } from "@/lib/brain/hybrid-search";
import { retain } from "@/lib/brain/retain";
import { bindAmbientSnapshotToDispatch } from "@/lib/brain/snapshot-dispatch";
import { seedActiveUser } from "@/test-support/librarian-seed";

let ctx: BrainTestDb;
const client = fakeEmbeddingClient();

async function getCompanyId(): Promise<string> {
  const { rows } = await ctx.db.execute(sql`SELECT id FROM companies LIMIT 1`);

  return String(rows[0]!.id);
}

async function seedAgentLink(
  projectId: string,
  agentId: string,
  canReadBrain: boolean,
): Promise<void> {
  await ctx.db.execute(sql`
    INSERT INTO agents (id, package_name, version_label, origin, name, description,
                        workspace, mode, triggers, risk_tier, source_path)
    VALUES (${agentId}, 'pkg', 'v1', 'git', ${agentId}, 'd', 'none', 'session',
            '["manual"]'::jsonb, 'read_only', '/tmp/a.md')
    ON CONFLICT (id) DO NOTHING
  `);
  await ctx.db.execute(sql`
    INSERT INTO agent_project_links (id, agent_id, project_id, can_read_brain, can_write_brain)
    VALUES (${randomUUID()}, ${agentId}, ${projectId}, ${canReadBrain}, false)
  `);
}

async function seedLibrarianTurn(userId: string): Promise<string> {
  const convId = randomUUID();
  const segId = randomUUID();
  const msgId = randomUUID();
  const turnId = randomUUID();

  await ctx.db.execute(sql`
    INSERT INTO librarian_conversations (id, user_id)
    VALUES (${convId}, ${userId})
  `);
  await ctx.db.execute(sql`
    INSERT INTO librarian_segments (id, conversation_id, ordinal, started_at)
    VALUES (${segId}, ${convId}, 1, now())
  `);
  await ctx.db.execute(sql`
    INSERT INTO librarian_messages (id, conversation_id, segment_id, seq, author_kind, body)
    VALUES (${msgId}, ${convId}, ${segId}, 1, 'owner', 'Check company knowledge')
  `);
  await ctx.db.execute(sql`
    INSERT INTO librarian_turns (id, conversation_id, segment_id, message_id, variant, status)
    VALUES (${turnId}, ${convId}, ${segId}, ${msgId}, 'owner_message', 'queued')
  `);

  return turnId;
}

async function seedRun(
  projectId: string | null,
  companyId: string | null,
): Promise<string> {
  const id = randomUUID();

  await ctx.db.execute(sql`
    INSERT INTO runs (id, project_id, company_id, run_kind, status, flow_version)
    VALUES (${id}, ${projectId}, ${companyId}, 'flow', 'Running', 'v1')
  `);

  return id;
}

function makeFact(overrides: Partial<AmbientFact> = {}): AmbientFact {
  return {
    itemKey: `project:owned:${overrides.recordId ?? randomUUID()}`,
    scope: "project",
    ownerId: "proj-1",
    recordId: "rec-1",
    revision: 1,
    kind: "lesson",
    title: "Test Fact",
    excerpt: "Always run migrations before tests.",
    score: 0.9,
    statusBadge: "active",
    sourceLabel: "proj-1",
    restrictions: [],
    ...overrides,
  };
}

beforeAll(async () => {
  ctx = await startBrainTestDb();
}, 180_000);

afterAll(async () => {
  await stopBrainTestDb(ctx);
});

beforeEach(async () => {
  resetAmbientFailureCache();
  resetHybridSearchCircuitBreaker();
  await seedPlatformSettings(ctx.db);
  await ctx.db.execute(sql`
    UPDATE platform_runtime_settings
    SET ambient_memory_enabled = true,
        embedding_base_url = NULL,
        embedding_model = NULL,
        embedding_dimensions = NULL,
        embedding_api_key_ref = NULL,
        distill_base_url = NULL,
        distill_model = NULL,
        distill_api_key_ref = NULL
    WHERE id = 'singleton'
  `);
});

afterEach(() => {
  delete process.env.MAISTER_AMBIENT_MEMORY_MAX_CHARS;
  delete process.env.MAISTER_AMBIENT_MEMORY_TIMEOUT_MS;
});

describe("ambient-config: getAmbientRuntimeLimits & resolveAmbientMemoryEnabled", () => {
  it("reads bounded runtime limits from env with 6000 / 1500 defaults", () => {
    expect(getAmbientRuntimeLimits()).toEqual({
      maxChars: 6000,
      timeoutMs: 1500,
      maxFacts: 8,
      maxExcerptChars: 600,
      failureTtlMs: 60_000,
    });

    process.env.MAISTER_AMBIENT_MEMORY_MAX_CHARS = "2500";
    process.env.MAISTER_AMBIENT_MEMORY_TIMEOUT_MS = "500";
    expect(getAmbientRuntimeLimits()).toMatchObject({
      maxChars: 2500,
      timeoutMs: 500,
    });

    process.env.MAISTER_AMBIENT_MEMORY_MAX_CHARS = "50";
    process.env.MAISTER_AMBIENT_MEMORY_TIMEOUT_MS = "999999";
    expect(getAmbientRuntimeLimits()).toMatchObject({
      maxChars: 200,
      timeoutMs: 30000,
    });
  });

  it("enforces inheritance matrix: platform kill switch overrides all, else runOverride > flowOrAgentDefault > projectDefault > platformDefault", async () => {
    const projectDefaultNull = await seedBrainProject(ctx.db);
    const projectDefaultFalse = await seedBrainProject(ctx.db);
    const projectDefaultTrue = await seedBrainProject(ctx.db);

    await ctx.db.execute(
      sql`UPDATE projects SET ambient_memory_enabled = false WHERE id = ${projectDefaultFalse}`,
    );
    await ctx.db.execute(
      sql`UPDATE projects SET ambient_memory_enabled = true WHERE id = ${projectDefaultTrue}`,
    );

    await expect(
      resolveAmbientMemoryEnabled(ctx.db, {
        projectId: projectDefaultNull,
        runOverride: null,
      }),
    ).resolves.toEqual({
      effective: true,
      platformDefault: true,
      projectDefault: null,
      flowOrAgentDefault: null,
      runOverride: null,
    });

    await expect(
      resolveAmbientMemoryEnabled(ctx.db, {
        projectId: projectDefaultFalse,
        runOverride: null,
      }),
    ).resolves.toMatchObject({
      effective: false,
      platformDefault: true,
      projectDefault: false,
      runOverride: null,
    });

    await expect(
      resolveAmbientMemoryEnabled(ctx.db, {
        projectId: projectDefaultFalse,
        runOverride: true,
      }),
    ).resolves.toMatchObject({
      effective: true,
      projectDefault: false,
      runOverride: true,
    });

    await expect(
      resolveAmbientMemoryEnabled(ctx.db, {
        projectId: projectDefaultTrue,
        flowOrAgentDefault: false,
        runOverride: null,
      }),
    ).resolves.toMatchObject({
      effective: false,
      flowOrAgentDefault: false,
      projectDefault: true,
    });

    await expect(
      resolveAmbientMemoryEnabled(ctx.db, {
        projectId: projectDefaultTrue,
        flowOrAgentDefault: true,
        runOverride: false,
      }),
    ).resolves.toMatchObject({
      effective: false,
      runOverride: false,
    });

    await ctx.db.execute(
      sql`UPDATE platform_runtime_settings SET ambient_memory_enabled = false WHERE id = 'singleton'`,
    );

    await expect(
      resolveLaunchBrainContext(ctx.db, {
        projectId: projectDefaultTrue,
        flowOrAgentDefault: true,
        runOverride: true,
      }),
    ).resolves.toBe(false);
  });
});

describe("formatAmbientPromptBlock", () => {
  it("returns empty block when facts array is empty", () => {
    expect(formatAmbientPromptBlock([])).toEqual({
      promptBlock: "",
      includedFacts: [],
      renderedChars: 0,
    });
  });

  it("deduplicates by itemKey and content digest, caps at 8 facts, 600 chars/excerpt, and maxChars, framed in untrusted header/footer", () => {
    const facts: AmbientFact[] = [
      makeFact({
        itemKey: "project:owned:dup-key",
        recordId: "1",
        title: "First",
        excerpt: "A".repeat(750),
      }),
      makeFact({
        itemKey: "project:owned:dup-key",
        recordId: "1",
        title: "First duplicate key",
        excerpt: "Should be skipped by itemKey dedup",
      }),
      makeFact({
        itemKey: "project:owned:other-key",
        recordId: "2",
        title: "First",
        excerpt: "A".repeat(750),
      }),
      ...Array.from({ length: 10 }, (_, idx) =>
        makeFact({
          itemKey: `project:owned:item-${idx}`,
          recordId: `item-${idx}`,
          title: `Fact ${idx}`,
          excerpt: `Content for fact ${idx} ${"x".repeat(400)}`,
        }),
      ),
    ];

    const res = formatAmbientPromptBlock(facts, { maxChars: 6000 });

    expect(res.includedFacts.length).toBeLessThanOrEqual(8);
    expect(res.includedFacts.length).toBeGreaterThan(1);
    expect(res.promptBlock.startsWith(AMBIENT_PROMPT_HEADER)).toBe(true);
    expect(res.promptBlock.endsWith(AMBIENT_PROMPT_FOOTER)).toBe(true);
    expect(res.renderedChars).toBe(res.promptBlock.length);
    expect(res.renderedChars).toBeLessThanOrEqual(6000);
    expect(res.includedFacts[0]?.excerpt.length).toBeLessThanOrEqual(600);
    expect(
      res.includedFacts.filter((f) => f.itemKey === "project:owned:dup-key"),
    ).toHaveLength(1);
    expect(
      res.includedFacts.some((f) => f.itemKey === "project:owned:other-key"),
    ).toBe(false);

    const tight = formatAmbientPromptBlock(facts, { maxChars: 900 });

    expect(tight.renderedChars).toBeLessThanOrEqual(900);
    expect(tight.includedFacts.length).toBeLessThan(res.includedFacts.length);
  });
});

describe("assembleAmbientMemoryContext", () => {
  it("retrieves Project Brain facts in hybrid mode, persists deduplicated brain_snapshots, and returns matching snapshotId", async () => {
    const projectId = await seedBrainProject(ctx.db);
    const runId = await seedRun(projectId, null);

    await retain(
      projectId,
      {
        kind: "lesson",
        title: "Migration Lock Order",
        content:
          "Always run main migrations before Brain migrations in Testcontainers.",
      },
      {},
      { db: ctx.db, client },
    );

    const input = {
      db: ctx.db,
      anchor: {
        surface: "flow" as const,
        projectId,
        runId,
        nodeAttemptId: null,
      },
      actor: { type: "system" as const, id: runId },
      queryText: "migrations Testcontainers",
      projectScopes: [{ projectId, slug: "proj" }],
      client,
    };

    const first = await assembleAmbientMemoryContext(input);
    await ctx.db.execute(sql`
      UPDATE brain_items SET title = 'Archived subject terminology', content = 'Use stable transaction ordering.'
      WHERE id = ${first.facts[0]?.recordId}
    `);
    const unavailableProvider = {
      ...client,
      embed: vi.fn(async () => {
        throw new Error("unavailable");
      }),
    };
    const second = await assembleAmbientMemoryContext({
      ...input,
      client: unavailableProvider,
      maxChars: 200,
    });

    expect(unavailableProvider.embed).not.toHaveBeenCalled();
    expect(second.promptBlock).toBe(first.promptBlock);
    expect(second.returnedItems).toEqual(first.returnedItems);

    expect(first.retrievalMode).toBe("hybrid");
    expect(first.embeddingModel).toBe(TEST_EMBEDDING_MODEL);
    expect(first.facts.length).toBeGreaterThanOrEqual(1);
    expect(first.promptBlock).toContain(AMBIENT_PROMPT_HEADER);
    expect(first.promptBlock).toContain("Migration Lock Order");
    expect(first.snapshotId).toBeTruthy();
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(first.returnedItems[0]).toMatchObject({
      tier: "owned",
      scope: "project",
      ownerId: projectId,
      recordId: expect.any(String),
      statusBadge: "active",
      kind: "lesson",
    });

    const snaps = await ctx.db.execute(
      sql`SELECT id, surface, retrieval_mode, embedding_model, rendered_chars FROM brain_snapshots WHERE run_id = ${runId}`,
    );

    expect(snaps.rows).toHaveLength(1);
    expect(snaps.rows[0]?.surface).toBe("flow");
    expect(snaps.rows[0]?.retrieval_mode).toBe("hybrid");
    expect(snaps.rows[0]?.embedding_model).toBe(TEST_EMBEDDING_MODEL);
    expect(Number(snaps.rows[0]?.rendered_chars)).toBe(first.renderedChars);
    const dispatchKey = `dispatch:test:${runId}`;

    await bindAmbientSnapshotToDispatch(
      ctx.db,
      runId,
      String(first.snapshotId),
      dispatchKey,
    );
    await expect(
      assembleAmbientMemoryContext({
        ...input,
        promptDispatchKey: dispatchKey,
        queryText: "a different prompt",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "ambient_snapshot_replay_conflict" },
    });
    await ctx.db
      .execute(sql`UPDATE brain_items SET expires_at=now()-interval '1 second'
      WHERE id=${first.facts[0]!.recordId}`);
    await expect(assembleAmbientMemoryContext(input)).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "ambient_snapshot_replay_conflict" },
    });
  });

  it("keeps one original selection when concurrent senders use different retrieval modes", async () => {
    const projectId = await seedBrainProject(ctx.db);
    const runId = await seedRun(projectId, null);

    await retain(
      projectId,
      { kind: "lesson", content: "Verify the shared release checklist." },
      {},
      { db: ctx.db, client },
    );
    const embeddingStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const waitingClient = {
      ...client,
      async embed(texts: string[]) {
        embeddingStarted.resolve();
        await release.promise;

        return client.embed(texts);
      },
    };
    const request = {
      db: ctx.db,
      anchor: {
        surface: "flow" as const,
        projectId,
        runId,
        nodeAttemptId: null,
      },
      actor: { type: "system" as const, id: runId },
      queryText: "shared release checklist",
      projectScopes: [{ projectId }],
    };
    const waiting = assembleAmbientMemoryContext({
      ...request,
      client: waitingClient,
    });

    try {
      await embeddingStarted.promise;
      const first = await assembleAmbientMemoryContext(request);

      expect(first.retrievalMode).toBe("lexical-only");
      expect(first.snapshotId).toBeTruthy();
      release.resolve();
      const replay = await waiting;

      expect(replay).toMatchObject({
        snapshotId: first.snapshotId,
        promptBlock: first.promptBlock,
        retrievalMode: first.retrievalMode,
      });
      const rows = await ctx.db.execute(
        sql`SELECT id FROM brain_snapshots WHERE run_id=${runId} AND trigger='ambient'`,
      );

      expect(rows.rows).toHaveLength(1);
    } finally {
      release.resolve();
      await waiting;
    }
  });

  it("degrades cleanly to lexical-only without throwing when embeddings are unconfigured or provider returns 503", async () => {
    const projectId = await seedBrainProject(ctx.db);
    const runId = await seedRun(projectId, null);

    await seedAgentLink(projectId, "pkg:a", true);
    await seedAgentLink(projectId, "pkg:blocked", false);

    await ctx.db.execute(sql`
      INSERT INTO brain_items
        (id, project_id, kind, title, content, status, confidence, content_hash, visibility, source_restrictions)
      VALUES
        (${randomUUID()}, ${projectId}, 'observation', 'Lexical Postgres Rule',
         'Use pg_trgm and multilingual tsvector when embedding provider is unconfigured.',
         'active', 0.6, md5('lexical-pg-rule'), 'owner_grants', '[]'::jsonb)
    `);

    const blocked = await assembleAmbientMemoryContext({
      db: ctx.db,
      anchor: { surface: "agent", projectId, runId },
      actor: { type: "agent", id: "pkg:blocked", agentId: "pkg:blocked" },
      queryText: "multilingual tsvector pg_trgm",
      projectScopes: [{ projectId, slug: "lex-proj" }],
    });

    expect(blocked.facts).toEqual([]);

    await ctx.db.execute(
      sql`INSERT INTO agent_memory_cutover(generation) VALUES (1) ON CONFLICT DO NOTHING`,
    );
    await ctx.db.execute(
      sql`UPDATE agent_project_links SET memory_enabled=false WHERE project_id=${projectId} AND agent_id='pkg:a'`,
    );
    const {
      rows: [disabledVault],
    } = await ctx.db.execute(sql`
      INSERT INTO agent_memory_vaults(project_id, agent_id) VALUES (${projectId}, 'pkg:a') RETURNING id
    `);
    const unconfigured = await assembleAmbientMemoryContext({
      db: ctx.db,
      anchor: { surface: "agent", projectId, runId },
      actor: { type: "agent", id: "pkg:a", agentId: "pkg:a" },
      queryText: "multilingual tsvector pg_trgm",
      projectScopes: [{ projectId, slug: "lex-proj" }],
      vaultScope: { projectId, vaultId: String(disabledVault.id) },
    });

    expect(unconfigured.retrievalMode).toBe("lexical-only");
    expect(unconfigured.embeddingModel).toBeNull();
    expect(unconfigured.facts.length).toBeGreaterThanOrEqual(1);
    expect(unconfigured.snapshotId).toBeTruthy();

    const failingClient = {
      ...client,
      embed: vi.fn(async () => {
        throw new Error("503 Service Unavailable");
      }),
    };
    const runId2 = await seedRun(projectId, null);

    const outageDegraded = await assembleAmbientMemoryContext({
      db: ctx.db,
      anchor: { surface: "agent", projectId, runId: runId2 },
      actor: { type: "system", id: runId2 },
      queryText: "multilingual tsvector",
      projectScopes: [{ projectId }],
      client: failingClient,
    });

    expect(outageDegraded.retrievalMode).toBe("lexical-only");
    expect(outageDegraded.embeddingModel).toBeNull();
    expect(outageDegraded.facts.length).toBeGreaterThanOrEqual(1);
  });

  it("reports the persisted snapshot when its write crosses the retrieval deadline", async () => {
    const projectId = await seedBrainProject(ctx.db);
    const runId = await seedRun(projectId, null);
    const writeStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const bundle = assembleAmbientMemoryContext({
        db: {
          async execute(query: SQL) {
            const result = await ctx.db.execute(query);

            if (result.rows[0]?.id) {
              writeStarted.resolve();
              await release.promise;
            }
            return result;
          },
        },
        anchor: { surface: "agent", projectId, runId },
        actor: { type: "system", id: runId },
        queryText: "bounded disclosure",
        personalFacts: [makeFact({ scope: "personal" })],
      });

      await writeStarted.promise;
      await vi.advanceTimersByTimeAsync(
        getAmbientRuntimeLimits().timeoutMs + 1,
      );
      release.resolve();
      const result = await bundle;
      const stored = await ctx.db.execute(
        sql`SELECT id FROM brain_snapshots WHERE run_id = ${runId}`,
      );

      expect(stored.rows).toHaveLength(1);
      expect(result.snapshotId).toBe(stored.rows[0]!.id);
      expect(result.facts).toHaveLength(1);
    } finally {
      release.resolve();
      vi.useRealTimers();
    }
  });

  it("fails open with 60s negative cache on DB/retrieval failure and recovers after TTL", async () => {
    const projectId = await seedBrainProject(ctx.db);
    const runId = await seedRun(projectId, null);

    await retain(
      projectId,
      { kind: "lesson", content: "recovery verification fact" },
      {},
      { db: ctx.db, client },
    );

    const boomDb = {
      execute: async () => {
        throw new Error("connection terminated");
      },
    };

    const failed = await assembleAmbientMemoryContext({
      db: boomDb,
      anchor: { surface: "flow", projectId, runId, nodeAttemptId: null },
      actor: { type: "system", id: runId },
      queryText: "recovery verification",
      projectScopes: [{ projectId }],
      client,
      nowMs: 1_000_000,
    });

    expect(failed.facts).toEqual([]);
    expect(failed.promptBlock).toBe("");
    expect(failed.snapshotId).toBeNull();
    expect(failed.skippedReason).toBeDefined();

    const cachedSkip = await assembleAmbientMemoryContext({
      db: ctx.db,
      anchor: { surface: "flow", projectId, runId, nodeAttemptId: null },
      actor: { type: "system", id: runId },
      queryText: "recovery verification",
      projectScopes: [{ projectId }],
      client,
      nowMs: 1_030_000,
    });

    expect(cachedSkip.facts).toEqual([]);
    expect(cachedSkip.skippedReason).toBe("negative_cache");

    const otherRunId = await seedRun(projectId, null);
    const independent = await assembleAmbientMemoryContext({
      db: ctx.db,
      anchor: {
        surface: "flow",
        projectId,
        runId: otherRunId,
        nodeAttemptId: null,
      },
      actor: { type: "system", id: otherRunId },
      queryText: "recovery verification",
      projectScopes: [{ projectId }],
      client,
      nowMs: 1_030_000,
    });
    expect(independent.facts.length).toBeGreaterThan(0);

    const recovered = await assembleAmbientMemoryContext({
      db: ctx.db,
      anchor: { surface: "flow", projectId, runId, nodeAttemptId: null },
      actor: { type: "system", id: runId },
      queryText: "recovery verification",
      projectScopes: [{ projectId }],
      client,
      nowMs: 1_061_000,
    });

    expect(recovered.facts.length).toBeGreaterThanOrEqual(1);
    expect(recovered.snapshotId).toBeTruthy();
  });

  it("blends authorized Company Brain records via searchKnowledge and excludes unauthorized callers", async () => {
    const companyId = await getCompanyId();
    const authorizedUserId = await seedActiveUser(ctx.db, {
      role: "member",
    });
    const unauthorizedUserId = await seedActiveUser(ctx.db, {
      role: "member",
    });

    await ctx.db.execute(sql`
      INSERT INTO company_grants (id, company_id, principal_type, principal_id, action, created_by)
      VALUES (${randomUUID()}, ${companyId}, 'user', ${authorizedUserId}, 'knowledge:read', ${authorizedUserId})
    `);

    const recordId = randomUUID();

    await ctx.db.execute(
      sql`SELECT set_config('maister.knowledge_writer', 'native_v1', true)`,
    );
    await ctx.db.execute(sql`
      INSERT INTO brain_items
        (id, company_id, kind, title, content, status, confidence, content_hash, visibility, source_restrictions, current_revision)
      VALUES
        (${recordId}, ${companyId}, 'procedure', 'Company Incident Runbook',
         'Restart systemd service stand-worker safely after draining queues.',
         'active', 0.9, md5('company-runbook'), 'owner_grants', '[]'::jsonb, 1)
    `);

    const turnIdAuth = await seedLibrarianTurn(authorizedUserId);

    const authBundle = await assembleAmbientMemoryContext({
      db: ctx.db,
      anchor: { surface: "librarian", librarianTurnId: turnIdAuth },
      actor: { type: "user", id: authorizedUserId, userId: authorizedUserId },
      queryText: "stand-worker systemd",
      companyScope: { companyId },
    });

    expect(authBundle.facts.some((f) => f.recordId === recordId)).toBe(true);
    expect(authBundle.scopeCounts.company).toBe(1);
    expect(authBundle.snapshotId).toBeTruthy();

    const turnIdUnauth = await seedLibrarianTurn(unauthorizedUserId);

    const unauthBundle = await assembleAmbientMemoryContext({
      db: ctx.db,
      anchor: { surface: "librarian", librarianTurnId: turnIdUnauth },
      actor: {
        type: "user",
        id: unauthorizedUserId,
        userId: unauthorizedUserId,
      },
      queryText: "stand-worker systemd",
      companyScope: { companyId },
    });

    expect(unauthBundle.facts).toEqual([]);
    expect(unauthBundle.snapshotId).toBeNull();
  });
});
