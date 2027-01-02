import { insertActivePrincipal } from "@/test-support/active-principal";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { resetBrainSchemaProbe } from "@/lib/brain/guard";
import { updateBrainSettings } from "@/lib/brain/settings";
import {
  seedBrainProject,
  seedPlatformSettings,
  startBrainTestDb,
  stopBrainTestDb,
  type BrainTestDb,
} from "@/lib/brain/__tests__/helpers";

// Project settings are persisted against the migrated database using a fixed
// session and a test-owned PostgreSQL connection.

let ctx: BrainTestDb;
let dbRef: NodePgDatabase;

let actorId: string;

vi.mock("@/lib/db/client", async (orig) => {
  const actual = await orig<typeof import("@/lib/db/client")>();

  return { ...actual, getDb: () => dbRef };
});

vi.mock("@/lib/authz", async (orig) => {
  const actual = await orig<typeof import("@/lib/authz")>();

  return {
    ...actual,
    requireActiveSession: async () => ({
      id: actorId,
      role: "admin",
      accountStatus: "active",
      mustChangePassword: false,
    }),
    requireProjectAction: async () => ({ user: { id: actorId }, role: "owner" }),
  };
});

let PATCH: typeof import("@/app/api/projects/[slug]/settings/route").PATCH;

async function fullyConfigure(): Promise<void> {
  await updateBrainSettings(
    {
      embeddingBaseUrl: "https://api.test/v1",
      embeddingModel: "text-embedding-3-small",
      embeddingDimensions: 1536,
      distillModel: "distiller",
    },
    dbRef,
  );
}

async function slugOf(projectId: string): Promise<string> {
  const r = await dbRef.execute(
    sql`SELECT slug FROM projects WHERE id = ${projectId}`,
  );

  return String(r.rows[0]?.slug);
}

async function brainEnabledOf(projectId: string): Promise<boolean> {
  const r = await dbRef.execute(
    sql`SELECT brain_enabled FROM projects WHERE id = ${projectId}`,
  );

  return Boolean(r.rows[0]?.brain_enabled);
}

async function brainSourcePathsOf(projectId: string): Promise<string[]> {
  const r = await dbRef.execute(sql`
    SELECT path
    FROM brain_sources
    WHERE project_id = ${projectId}
    ORDER BY path ASC
  `);

  return r.rows.map((row) => String(row.path));
}

async function homeResolutionOf(
  projectId: string,
): Promise<Record<string, string>> {
  const r = await dbRef.execute(sql`
    SELECT home_resolution
    FROM brain_project_config
    WHERE project_id = ${projectId}
  `);

  return (r.rows[0]?.home_resolution ?? {}) as Record<string, string>;
}

async function brainProjectConfigOf(projectId: string): Promise<{
  homeResolution: Record<string, string>;
  projectionFlowId: string | null;
  autonomyPolicy: Record<string, string>;
  indexingProfile: string;
}> {
  const r = await dbRef.execute(sql`
    SELECT home_resolution, projection_flow_id, autonomy_policy,
           indexing_profile
    FROM brain_project_config
    WHERE project_id = ${projectId}
  `);

  return {
    homeResolution: (r.rows[0]?.home_resolution ?? {}) as Record<
      string,
      string
    >,
    projectionFlowId: (r.rows[0]?.projection_flow_id as string | null) ?? null,
    autonomyPolicy: (r.rows[0]?.autonomy_policy ?? {}) as Record<
      string,
      string
    >,
    indexingProfile: String(r.rows[0]?.indexing_profile ?? "docs"),
  };
}

function patchReq(slug: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost/api/projects/${slug}/settings`, {
    method: "PATCH",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", origin: new URL(process.env.AUTH_URL || "http://localhost").origin },
  });
}

beforeAll(async () => {
  ctx = await startBrainTestDb();
  dbRef = ctx.db;
  actorId = (await insertActivePrincipal(ctx.db, { role: "admin" })).id;

  const mod = await import("@/app/api/projects/[slug]/settings/route");

  PATCH = mod.PATCH;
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

describe("project settings brain enable-gate (T5.2)", () => {
  it("enables the Brain when platform config is complete", async () => {
    await fullyConfigure();
    const projectId = await seedBrainProject(ctx.db, { brainEnabled: false });
    const slug = await slugOf(projectId);

    const res = await PATCH(patchReq(slug, { brainEnabled: true }), {
      params: Promise.resolve({ slug }),
    });

    expect(res.status).toBe(200);
    expect(await brainEnabledOf(projectId)).toBe(true);
    expect(new Set(await brainSourcePathsOf(projectId))).toEqual(
      new Set([
        "AGENTS.md",
        "CLAUDE.md",
        "README.md",
        "docs/**/*.md",
        "docs/ROADMAP.md",
        "docs/api/*.yaml",
        "docs/decisions.md",
        "maister.yaml",
      ]),
    );
  });

  it("does not restore deleted default sources after first setup", async () => {
    await fullyConfigure();
    const projectId = await seedBrainProject(ctx.db, { brainEnabled: false });
    const slug = await slugOf(projectId);

    const enable = await PATCH(patchReq(slug, { brainEnabled: true }), {
      params: Promise.resolve({ slug }),
    });

    expect(enable.status).toBe(200);

    await dbRef.execute(sql`
      DELETE FROM brain_sources
      WHERE project_id = ${projectId} AND path = 'docs/decisions.md'
    `);

    const saveAgain = await PATCH(patchReq(slug, { brainEnabled: true }), {
      params: Promise.resolve({ slug }),
    });

    expect(saveAgain.status).toBe(200);
    expect(await brainSourcePathsOf(projectId)).not.toContain(
      "docs/decisions.md",
    );
  });

  it("saves the project indexing profile and reconciles managed source rows", async () => {
    const projectId = await seedBrainProject(ctx.db, { brainEnabled: true });
    const slug = await slugOf(projectId);

    const res = await PATCH(
      patchReq(slug, { brainIndexingProfile: "docs_source" }),
      { params: Promise.resolve({ slug }) },
    );

    expect(res.status).toBe(200);
    await expect(brainProjectConfigOf(projectId)).resolves.toMatchObject({
      indexingProfile: "docs_source",
    });
    expect(await brainSourcePathsOf(projectId)).toEqual(
      expect.arrayContaining([
        "docs/**/*.md",
        "src/**/*.{ts,tsx,js,jsx,py,rs,go,java}",
      ]),
    );
  });

  it("enables the Brain (200) lexical-first when distillModel is unset and embedding config is empty", async () => {
    await updateBrainSettings(
      {
        embeddingBaseUrl: null,
        embeddingModel: null,
        embeddingDimensions: null,
        embeddingApiKeyRef: null,
        distillBaseUrl: null,
        distillModel: null,
        distillApiKeyRef: null,
      },
      dbRef,
    );
    const projectId = await seedBrainProject(ctx.db, { brainEnabled: false });
    const slug = await slugOf(projectId);

    const res = await PATCH(patchReq(slug, { brainEnabled: true }), {
      params: Promise.resolve({ slug }),
    });

    expect(res.status).toBe(200);
    expect(await brainEnabledOf(projectId)).toBe(true);
  });

  it("refuses with 409 PRECONDITION when the Brain schema is NOT applied", async () => {
    const projectId = await seedBrainProject(ctx.db, { brainEnabled: false });
    const slug = await slugOf(projectId);

    await dbRef.execute(
      sql`ALTER TABLE public.brain_items RENAME TO brain_items_hidden`,
    );
    resetBrainSchemaProbe();

    try {
      const res = await PATCH(patchReq(slug, { brainEnabled: true }), {
        params: Promise.resolve({ slug }),
      });

      expect(res.status).toBe(409);
      const body = await res.json();

      expect(body.code).toBe("PRECONDITION");
      expect(await brainEnabledOf(projectId)).toBe(false);
    } finally {
      await dbRef.execute(
        sql`ALTER TABLE public.brain_items_hidden RENAME TO brain_items`,
      );
      resetBrainSchemaProbe();
    }
  });

  it("disabling never hits the gate", async () => {
    // no platform config at all
    const projectId = await seedBrainProject(ctx.db, { brainEnabled: true });
    const slug = await slugOf(projectId);

    const res = await PATCH(patchReq(slug, { brainEnabled: false }), {
      params: Promise.resolve({ slug }),
    });

    expect(res.status).toBe(200);
    expect(await brainEnabledOf(projectId)).toBe(false);
  });

  it("disables ambient memory explicitly and restores inheritance without changing Brain activation", async () => {
    const projectId = await seedBrainProject(ctx.db, { brainEnabled: true });
    const slug = await slugOf(projectId);

    for (const ambientMemoryEnabled of [false, null] as const) {
      const response = await PATCH(patchReq(slug, { ambientMemoryEnabled }), {
        params: Promise.resolve({ slug }),
      });
      expect(response.status).toBe(200);
      const settings = await ctx.db.execute(sql`
        SELECT ambient_memory_enabled, brain_enabled FROM projects WHERE id = ${projectId}
      `);
      expect(settings.rows[0]).toMatchObject({
        ambient_memory_enabled: ambientMemoryEnabled,
        brain_enabled: true,
      });
    }
  });

  it("saves and clears decision/direction home resolution without touching brainEnabled", async () => {
    const projectId = await seedBrainProject(ctx.db, { brainEnabled: true });
    const slug = await slugOf(projectId);

    const save = await PATCH(
      patchReq(slug, {
        homeResolution: { decision: "indexed", direction: "owned" },
      }),
      { params: Promise.resolve({ slug }) },
    );

    expect(save.status).toBe(200);
    expect(await brainEnabledOf(projectId)).toBe(true);
    expect(await homeResolutionOf(projectId)).toEqual({
      decision: "indexed",
      direction: "owned",
    });

    const clear = await PATCH(patchReq(slug, { homeResolution: {} }), {
      params: Promise.resolve({ slug }),
    });

    expect(clear.status).toBe(200);
    expect(await homeResolutionOf(projectId)).toEqual({});
  });

  it("saves projection flow and autonomy policy without enabling Brain", async () => {
    const projectId = await seedBrainProject(ctx.db, { brainEnabled: false });
    const slug = await slugOf(projectId);

    const save = await PATCH(
      patchReq(slug, {
        projectionFlowId: null,
        autonomyDefaults: { "rule.low": "auto_draft" },
      }),
      { params: Promise.resolve({ slug }) },
    );

    expect(save.status).toBe(200);
    expect(await brainEnabledOf(projectId)).toBe(false);
    await expect(brainProjectConfigOf(projectId)).resolves.toMatchObject({
      projectionFlowId: null,
      autonomyPolicy: { "rule.low": "auto_draft" },
    });
  });

  it("rejects auto_publish in project autonomy policy", async () => {
    const projectId = await seedBrainProject(ctx.db, { brainEnabled: false });
    const slug = await slugOf(projectId);

    const res = await PATCH(
      patchReq(slug, {
        autonomyDefaults: { "rule.low": "auto_publish" },
      }),
      { params: Promise.resolve({ slug }) },
    );
    const body = await res.json();

    expect(res.status).toBe(422);
    expect(body.code).toBe("CONFIG");
    await expect(brainProjectConfigOf(projectId)).resolves.toMatchObject({
      autonomyPolicy: {},
    });
  });
});
