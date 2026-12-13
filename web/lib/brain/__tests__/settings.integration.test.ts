import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import { sql } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  seedBrainProject,
  seedPlatformSettings,
  startBrainTestDb,
  stopBrainTestDb,
  type BrainTestDb,
} from "./helpers";

import { embeddingIndexName } from "@/lib/brain/embedding-index";
import { getBrainSettings, updateBrainSettings } from "@/lib/brain/settings";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  GET as getAdminSettings,
  PATCH as patchAdminSettings,
} from "@/app/api/admin/brain-settings/route";
import { GET as getEditorGuide } from "@/app/api/knowledge/authoring-guide/route";
import {
  activateBundledMemoryAuthoring,
  loadBundledMemoryAuthoring,
  readMemoryAuthoringRevision,
  readMemoryAuthoringSettings,
} from "@/lib/memory-authoring/settings";
import {
  retainRunMemoryAuthoring,
  retainRunMemoryAuthoringInTransaction,
} from "@/lib/memory-authoring/run-context";

let authorizedAdmin = true;
const adminId = "test-authoring-admin";

vi.mock("@/lib/db/client", () => ({ getDb: () => ctx.db }));
vi.mock("@/lib/authz", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/authz")>();

  return {
    ...original,
    requireActiveSession: async () => ({
      id: adminId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    }),
    requireGlobalRole: async () => {
      if (!authorizedAdmin)
        throw new MaisterError("UNAUTHORIZED", "Admin required");

      return {
        id: adminId,
        role: "admin",
        accountStatus: "active",
        mustChangePassword: false,
      };
    },
  };
});

// T5.1 — platform embedding config (updateBrainSettings service; the admin route
// is a thin auth wrapper over it).

let ctx: BrainTestDb;

beforeAll(async () => {
  ctx = await startBrainTestDb();
}, 180_000);

afterAll(async () => {
  await stopBrainTestDb(ctx);
});

beforeEach(async () => {
  await seedPlatformSettings(ctx.db);
  await ctx.db.execute(sql`
    UPDATE platform_runtime_settings
    SET embedding_base_url = NULL, embedding_model = NULL, embedding_dimensions = NULL,
        embedding_api_key_ref = NULL, distill_base_url = NULL,
        distill_model = NULL, distill_api_key_ref = NULL
    WHERE id = 'singleton'
  `);
});

// An active item with no embeddings at all — a coverage gap in EVERY generation.
async function seedActiveItem(projectId: string): Promise<void> {
  await ctx.db.execute(sql`
    INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash)
    VALUES (gen_random_uuid()::text, ${projectId}, 'lesson', 't', 'content to re-embed', 'active', 0.3, md5(random()::text))
  `);
}

describe("updateBrainSettings (T5.1)", () => {
  it("SET / CLEAR / re-SET round-trips each field", async () => {
    await updateBrainSettings(
      {
        embeddingBaseUrl: "https://api.test/v1",
        embeddingModel: "text-embedding-3-small",
        embeddingDimensions: 1536,
        distillBaseUrl: "https://distill.test/v1",
        distillModel: "distiller",
        distillApiKeyRef: "env:DISTILL_API_KEY",
      },
      ctx.db,
    );

    let s = await getBrainSettings(ctx.db);

    expect(s.embeddingBaseUrl).toBe("https://api.test/v1");
    expect(s.distillBaseUrl).toBe("https://distill.test/v1");
    expect(s.distillModel).toBe("distiller");
    expect(s.distillApiKeyRef).toBe("env:DISTILL_API_KEY");

    await updateBrainSettings({ ambientMemoryEnabled: false }, ctx.db);

    // An unrelated provider edit preserves the platform ambient switch.
    await updateBrainSettings(
      { distillBaseUrl: null, distillModel: null, distillApiKeyRef: null },
      ctx.db,
    );
    s = await getBrainSettings(ctx.db);
    expect(s.distillBaseUrl).toBeNull();
    expect(s.distillModel).toBeNull();
    expect(s.distillApiKeyRef).toBeNull();
    expect(s.embeddingModel).toBe("text-embedding-3-small");
    expect(s.ambientMemoryEnabled).toBe(false);

    // re-SET
    await updateBrainSettings(
      {
        ambientMemoryEnabled: true,
        distillBaseUrl: "https://distill-2.test/v1",
        distillModel: "distiller-2",
        distillApiKeyRef: "env:DISTILL_2_API_KEY",
      },
      ctx.db,
    );
    s = await getBrainSettings(ctx.db);
    expect(s.distillBaseUrl).toBe("https://distill-2.test/v1");
    expect(s.distillModel).toBe("distiller-2");
    expect(s.ambientMemoryEnabled).toBe(true);
    expect(s.distillApiKeyRef).toBe("env:DISTILL_2_API_KEY");
  });

  it("stores API keys as env:NAME references, never secrets", async () => {
    await updateBrainSettings(
      {
        embeddingApiKeyRef: "env:EMBEDDING_API_KEY",
        distillApiKeyRef: "env:GLM_API_KEY",
      },
      ctx.db,
    );

    const row = await ctx.db.execute(
      sql`SELECT embedding_api_key_ref, distill_api_key_ref FROM platform_runtime_settings WHERE id = 'singleton'`,
    );

    expect(row.rows[0]?.embedding_api_key_ref).toBe("env:EMBEDDING_API_KEY");
    expect(row.rows[0]?.distill_api_key_ref).toBe("env:GLM_API_KEY");
  });

  it("rejects a raw (non-env:) embedding API key with CONFIG", async () => {
    let thrown: unknown;

    try {
      await updateBrainSettings(
        { embeddingApiKeyRef: "sk-raw-secret" },
        ctx.db,
      );
    } catch (err) {
      thrown = err;
    }

    expect(isMaisterError(thrown) && thrown.code).toBe("CONFIG");
  });

  it("rejects a raw (non-env:) distillation API key with CONFIG", async () => {
    let thrown: unknown;

    try {
      await updateBrainSettings({ distillApiKeyRef: "sk-raw-secret" }, ctx.db);
    } catch (err) {
      thrown = err;
    }

    expect(isMaisterError(thrown) && thrown.code).toBe("CONFIG");
  });

  it("rejects a non-positive dimension with CONFIG", async () => {
    await expect(
      updateBrainSettings({ embeddingDimensions: 0 }, ctx.db),
    ).rejects.toMatchObject({ code: "CONFIG" });
  });

  it("on a model change: creates the new expression index and enqueues a reindex job per enabled project with a coverage gap", async () => {
    const projectId = await seedBrainProject(ctx.db); // brain_enabled

    // An active item with NO embeddings in the new generation = the coverage
    // gap the reconcile enqueue keys on (a project with nothing to re-embed
    // gets no job).
    await seedActiveItem(projectId);

    // initial model
    await updateBrainSettings(
      {
        embeddingBaseUrl: "https://api.test/v1",
        embeddingModel: "model-a",
        embeddingDimensions: 1536,
        distillModel: "d",
      },
      ctx.db,
    );

    // switch model → new generation
    await updateBrainSettings({ embeddingModel: "model-b" }, ctx.db);

    const idx = await ctx.db.execute(
      sql`SELECT indexname FROM pg_indexes WHERE indexname = ${embeddingIndexName("model-b", 1536)}`,
    );

    expect(idx.rows).toHaveLength(1);

    const jobs = await ctx.db.execute(
      sql`SELECT reason, status FROM brain_index_jobs WHERE project_id = ${projectId} AND reason = 'model_switch'`,
    );

    expect(jobs.rows.length).toBeGreaterThanOrEqual(1);
    expect(jobs.rows[0]?.status).toBe("queued");
  });

  it("does NOT double-enqueue while a job is already queued/running", async () => {
    const projectId = await seedBrainProject(ctx.db);

    await seedActiveItem(projectId);
    await updateBrainSettings(
      {
        embeddingBaseUrl: "https://api.test/v1",
        embeddingModel: "model-q",
        embeddingDimensions: 1536,
        distillModel: "d",
      },
      ctx.db,
    );

    // Re-saving the same settings reconciles but finds a live job → no dup.
    await updateBrainSettings({ distillModel: "d2" }, ctx.db);

    const jobs = await ctx.db.execute(
      sql`SELECT count(*)::int AS n FROM brain_index_jobs WHERE project_id = ${projectId}`,
    );

    expect(Number(jobs.rows[0]?.n)).toBe(1);
  });

  it("a FAILED job is recoverable: the next settings save re-enqueues the project", async () => {
    const projectId = await seedBrainProject(ctx.db);

    await seedActiveItem(projectId);
    await updateBrainSettings(
      {
        embeddingBaseUrl: "https://api.test/v1",
        embeddingModel: "model-f",
        embeddingDimensions: 1536,
        distillModel: "d",
      },
      ctx.db,
    );

    // The reindex worker gave up on a poison item.
    await ctx.db.execute(
      sql`UPDATE brain_index_jobs SET status = 'failed' WHERE project_id = ${projectId}`,
    );

    // Any settings save reconciles: failed ∉ {queued,running} + coverage gap →
    // a fresh job.
    await updateBrainSettings({ distillModel: "d3" }, ctx.db);

    const queued = await ctx.db.execute(
      sql`SELECT count(*)::int AS n FROM brain_index_jobs WHERE project_id = ${projectId} AND status = 'queued'`,
    );

    expect(Number(queued.rows[0]?.n)).toBe(1);
  });

  it("rejects dimensions above the pgvector HNSW cap (2000) with CONFIG", async () => {
    await expect(
      updateBrainSettings({ embeddingDimensions: 3072 }, ctx.db),
    ).rejects.toMatchObject({ code: "CONFIG" });
  });

  it("a dimension change is also a reindex generation (no schema migration)", async () => {
    await seedBrainProject(ctx.db);
    await updateBrainSettings(
      {
        embeddingBaseUrl: "https://api.test/v1",
        embeddingModel: "model-c",
        embeddingDimensions: 1536,
        distillModel: "d",
      },
      ctx.db,
    );

    await updateBrainSettings({ embeddingDimensions: 768 }, ctx.db);

    const idx = await ctx.db.execute(
      sql`SELECT indexname FROM pg_indexes WHERE indexname = ${embeddingIndexName("model-c", 768)}`,
    );

    expect(idx.rows).toHaveLength(1); // new dimension → new expression index
  });
});

it("KW-07 publishes a full replacement, rejects stale writes and restores the current built-in", async () => {
  await ctx.db.execute(
    sql`DELETE FROM platform_runtime_settings WHERE id='singleton'`,
  );
  const initial = await getAdminSettings();

  expect(initial.status).toBe(200);
  const existing = await initial.json();

  expect(existing.authoringGuide).toMatchObject({
    source: "builtin",
    text: expect.stringContaining("section glossary"),
  });
  expect(
    (
      await ctx.db.execute(
        sql`SELECT default_runner_id FROM platform_runtime_settings WHERE id='singleton'`,
      )
    ).rows,
  ).toEqual([{ default_runner_id: null }]);

  const patch = (input: unknown) =>
    patchAdminSettings(
      new NextRequest("http://localhost/api/admin/brain-settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      }),
    );
  const replacement =
    "# Memory authoring\n\nUse the review glossary for topic names.";
  const oversized = await patch({
    expectedInstallationRevision: existing.installationRevision,
    skillChange: { action: "publish", text: "x".repeat(262144) },
  });

  expect(oversized.status).toBe(413);
  expect(oversized.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await oversized.json()).toMatchObject({
    code: "CONFIG",
    details: { reason: "json_body_too_large" },
  });
  const published = await patch({
    expectedInstallationRevision: existing.installationRevision,
    skillChange: { action: "publish", text: replacement },
    knowledgeLanguage: "ru",
  });

  expect(published.status).toBe(200);
  const custom = await published.json();

  expect(custom.authoringGuide).toMatchObject({
    source: "override",
    text: replacement,
  });
  expect(custom.builtinAuthoringGuide).toEqual(existing.authoringGuide);
  expect(custom.knowledgeLanguage).toBe("ru");

  const stale = await patch({
    expectedInstallationRevision: existing.installationRevision,
    skillChange: { action: "restore" },
  });

  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    details: { reason: "stale_authoring_settings" },
  });

  const bundled = await loadBundledMemoryAuthoring();
  const upgraded = await ctx.db.transaction((tx) =>
    activateBundledMemoryAuthoring(tx, {
      ...bundled,
      release: "next-test-release",
      revision: bundled.revision + 1,
      text: bundled.text + "\nPrefer the first glossary definition.\n",
    }),
  );

  expect(upgraded.authoringGuide).toEqual(custom.authoringGuide);
  expect(upgraded.builtinAuthoringGuide.revision).not.toBe(
    existing.authoringGuide.revision,
  );

  authorizedAdmin = false;
  try {
    expect((await getAdminSettings()).status).toBe(403);
    const editor = await getEditorGuide(
      new NextRequest("http://localhost/api/knowledge/authoring-guide"),
    );

    expect(editor.status).toBe(200);
    expect(await editor.json()).toEqual(custom.authoringGuide);
    expect(editor.headers.get("x-maister-knowledge-language")).toBe("ru");
    const projectId = await seedBrainProject(ctx.db);

    await ctx.db
      .execute(sql`INSERT INTO users(id,email,role,account_status,must_change_password)
      VALUES(${adminId},'knowledge-authoring@test.local','member','active',false) ON CONFLICT DO NOTHING`);
    await ctx.db.execute(
      sql`UPDATE projects SET knowledge_language='en' WHERE id=${projectId}`,
    );
    await ctx.db
      .execute(sql`INSERT INTO project_members(id,project_id,user_id,role)
      VALUES(gen_random_uuid()::text,${projectId},${adminId},'member')`);
    const project = await getEditorGuide(
      new NextRequest(
        `http://localhost/api/knowledge/authoring-guide?projectId=${projectId}`,
      ),
    );

    expect(project.status).toBe(200);
    expect(project.headers.get("x-maister-knowledge-language")).toBe("en");
    expect(await project.json()).toEqual(custom.authoringGuide);
    await ctx.db
      .execute(sql`INSERT INTO librarian_conversations(id,user_id,personal_memory_language)
      VALUES(gen_random_uuid()::text,${adminId},'en')`);
    const personal = await getEditorGuide(
      new NextRequest(
        "http://localhost/api/knowledge/authoring-guide?workspace=personal",
      ),
    );

    expect(personal.status).toBe(200);
    expect(personal.headers.get("x-maister-knowledge-language")).toBe("en");
    expect(await personal.json()).toEqual(custom.authoringGuide);
    const ambiguous = await getEditorGuide(
      new NextRequest(
        "http://localhost/api/knowledge/authoring-guide?workspace=other&workspace=personal",
      ),
    );

    expect(ambiguous.status).toBe(400);
    expect(await ambiguous.json()).toMatchObject({ code: "CONFIG" });
    await ctx.db.execute(
      sql`DELETE FROM project_members WHERE project_id=${projectId} AND user_id=${adminId}`,
    );
    const denied = await getEditorGuide(
      new NextRequest(
        `http://localhost/api/knowledge/authoring-guide?projectId=${projectId}`,
      ),
    );

    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "UNAUTHORIZED" });
  } finally {
    authorizedAdmin = true;
  }
  const restored = await patch({
    expectedInstallationRevision: upgraded.installationRevision,
    skillChange: { action: "restore" },
  });

  expect(restored.status).toBe(200);
  const restoredBody = await restored.json();

  expect(restoredBody.authoringGuide).toEqual(upgraded.builtinAuthoringGuide);
  expect(
    await readMemoryAuthoringRevision(ctx.db, custom.authoringGuide.revision),
  ).toEqual(custom.authoringGuide);
  expect(restoredBody.knowledgeLanguage).toBe("ru");
});

it("replays a pinned Run while missing installation settings are locked", async () => {
  const db = ctx.db as unknown as Db;
  const projectId = await seedBrainProject(ctx.db);
  const runId = randomUUID();

  await db.execute(sql`
    INSERT INTO runs (id, project_id, run_kind, status, flow_version)
    VALUES (${runId}, ${projectId}, 'flow', 'Running', 'test')
  `);
  const pinned = await retainRunMemoryAuthoring(db, runId);
  const { builtinAuthoringGuide } = await readMemoryAuthoringSettings(db);

  await db.execute(sql`
    UPDATE platform_runtime_settings SET builtin_memory_authoring_revision_id=NULL WHERE id='singleton'
  `);

  try {
    await db.transaction(async (settingsTx) => {
      await settingsTx.execute(sql`
        SELECT id FROM platform_runtime_settings WHERE id='singleton' FOR UPDATE
      `);
      await db.transaction(async (runTx) => {
        await runTx.execute(sql`SET LOCAL lock_timeout='250ms'`);
        await expect(
          retainRunMemoryAuthoringInTransaction(runTx, runId),
        ).resolves.toEqual(pinned);
      });
    });
  } finally {
    await db.execute(sql`
      UPDATE platform_runtime_settings SET builtin_memory_authoring_revision_id=${builtinAuthoringGuide.revision}
      WHERE id='singleton'
    `);
  }
});
