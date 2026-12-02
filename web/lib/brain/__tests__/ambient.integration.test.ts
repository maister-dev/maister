import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  fakeEmbeddingClient,
  seedBrainProject,
  startBrainTestDb,
  stopBrainTestDb,
  type BrainTestDb,
} from "./helpers";

import {
  getAmbientBrainProjection,
  resetAmbientCache,
  selectAmbientItems,
} from "@/lib/brain/ambient";
import { BRAIN_POLICY } from "@/lib/brain/policy";
import { retain } from "@/lib/brain/retain";
import { writeRunContext } from "@/lib/flows/graph/run-context";
import { buildFlowExportContract } from "@/lib/run-results/contract";

// T4.3 — ambient P7 (flow runs). Real pgvector; the embedding client is injected.

let ctx: BrainTestDb;
let projectId: string;
let runId: string;
const client = fakeEmbeddingClient();

async function seedRun(pid: string): Promise<string> {
  const id = randomUUID();

  await ctx.db.execute(sql`
    INSERT INTO runs (id, project_id, run_kind, status, flow_version)
    VALUES (${id}, ${pid}, 'flow', 'Running', 'v1')
  `);

  return id;
}

async function ambientSnapshotCount(): Promise<number> {
  const r = await ctx.db.execute(
    sql`SELECT count(*)::int AS n FROM brain_snapshots WHERE project_id = ${projectId} AND trigger = 'ambient'`,
  );

  return Number(r.rows[0]?.n);
}

beforeAll(async () => {
  ctx = await startBrainTestDb();
}, 180_000);

afterAll(async () => {
  await stopBrainTestDb(ctx);
});

beforeEach(async () => {
  resetAmbientCache();
  projectId = await seedBrainProject(ctx.db);
  runId = await seedRun(projectId);
  await retain(
    projectId,
    { kind: "lesson", content: "ambient-worthy lesson" },
    {},
    { db: ctx.db, client },
  );
});

describe("getAmbientBrainProjection (T4.3)", () => {
  it("IT-CBE-06 native context injects ambient projection, records brain_snapshots, and retains structured knowledge in run.json", async () => {
    const contract = buildFlowExportContract({
      flowRefId: "native-context",
      resolvedRevision: "a".repeat(40),
      flowRevisionId: "pinned-context",
      schemaPath: "./schemas/findings.v1.json",
      nativeContract: "evidence_findings_v1",
      schema: { schemaVersion: 1, fields: [] },
      sha256: "b".repeat(64),
      required: true,
      producerNodeIds: ["coordinator"],
    });

    await ctx.db.execute(
      sql`UPDATE runs SET result_contract=${JSON.stringify(contract)}::jsonb WHERE id=${runId}`,
    );
    const brain = await getAmbientBrainProjection({
      db: ctx.db,
      projectId,
      brainContext: true,
      taskTitle: "Fix",
      taskPrompt: "ambient-worthy lesson",
      runId,
      client,
    });

    expect(brain).toBeDefined();
    expect(brain?.length).toBeGreaterThanOrEqual(1);
    expect(await ambientSnapshotCount()).toBe(1);
    const worktreePath = await mkdtemp(join(tmpdir(), "native-run-context-"));

    try {
      await mkdir(join(worktreePath, ".maister"), { recursive: true });
      await writeRunContext({
        runId,
        worktreePath,
        taskPrompt: "Use evidence-linked findings.",
        db: ctx.db,
        resultContract: contract,
        brain,
      });
      const context: unknown = JSON.parse(
        await readFile(join(worktreePath, ".maister", "run.json"), "utf8"),
      );

      expect(context).toMatchObject({
        knowledge: {
          schemaVersion: 1,
          resultContract: "evidence_findings_v1",
          retrieval: "structured_tools",
        },
        brain: expect.arrayContaining([
          expect.objectContaining({ kind: "lesson" }),
        ]),
      });
    } finally {
      await rm(worktreePath, { recursive: true, force: true });
    }
  });

  it("returns top-K and writes an ambient snapshot when brain_context = true", async () => {
    const brain = await getAmbientBrainProjection({
      db: ctx.db,
      projectId,
      brainContext: true,
      taskTitle: "Fix",
      taskPrompt: "ambient-worthy lesson",
      runId,
      client,
    });

    expect(brain).toBeDefined();
    expect(brain?.length).toBeGreaterThanOrEqual(1);
    expect(brain?.[0]).toMatchObject({ kind: "lesson" });
    expect(await ambientSnapshotCount()).toBe(1);

    const snap = await ctx.db.execute(
      sql`SELECT run_id, trigger FROM brain_snapshots WHERE project_id = ${projectId}`,
    );

    expect(snap.rows[0]?.run_id).toBe(runId);
    expect(snap.rows[0]?.trigger).toBe("ambient");
  });

  it("returns undefined and writes NO snapshot when brain_context = false", async () => {
    const brain = await getAmbientBrainProjection({
      db: ctx.db,
      projectId,
      brainContext: false,
      taskTitle: "Fix",
      taskPrompt: "x",
      runId,
      client,
    });

    expect(brain).toBeUndefined();
    expect(await ambientSnapshotCount()).toBe(0);
  });

  it("treats null brain_context as inherit (defaults ON when platform/project policy is enabled)", async () => {
    const brain = await getAmbientBrainProjection({
      db: ctx.db,
      projectId,
      brainContext: null,
      taskTitle: "Fix",
      taskPrompt: "ambient-worthy lesson",
      runId,
      client,
    });

    expect(brain).toBeDefined();
    expect(brain?.length).toBeGreaterThanOrEqual(1);
    expect(await ambientSnapshotCount()).toBe(1);
  });

  it("honors the project kill switch: disabled project → no recall, no snapshot even with brain_context = true (F1)", async () => {
    // A run can be launched with brain_context=true, then the admin disables the
    // project's Brain. Ambient MUST re-check brain_enabled and no-op. (Retain
    // happens WHILE enabled — retain itself refuses on a disabled project.)
    const laterDisabled = await seedBrainProject(ctx.db);
    const disabledRun = await seedRun(laterDisabled);

    await retain(
      laterDisabled,
      { kind: "lesson", content: "should never be recalled" },
      {},
      { db: ctx.db, client },
    );
    await ctx.db.execute(
      sql`UPDATE brain_items SET confidence = 0.5 WHERE project_id = ${laterDisabled}`,
    );
    await ctx.db.execute(
      sql`UPDATE projects SET brain_enabled = false WHERE id = ${laterDisabled}`,
    );

    const brain = await getAmbientBrainProjection({
      db: ctx.db,
      projectId: laterDisabled,
      brainContext: true,
      taskTitle: "Fix",
      taskPrompt: "should never be recalled",
      runId: disabledRun,
      client,
    });

    expect(brain).toBeUndefined();

    const snaps = await ctx.db.execute(
      sql`SELECT count(*)::int AS n FROM brain_snapshots WHERE project_id = ${laterDisabled}`,
    );

    expect(Number(snaps.rows[0]?.n)).toBe(0);
  });

  it("injects a freshly retained item: the ambient floor never exceeds the initial confidence", async () => {
    // Retain no longer reinforces, so nothing can lift an item above confidence₀.
    expect(BRAIN_POLICY.ambientMinConfidence).toBeLessThanOrEqual(
      BRAIN_POLICY.initialConfidence,
    );
    const freshProject = await seedBrainProject(ctx.db);
    const freshRun = await seedRun(freshProject);

    await retain(
      freshProject,
      { kind: "lesson", content: "fresh lesson" },
      {},
      { db: ctx.db, client },
    );

    const brain = await getAmbientBrainProjection({
      db: ctx.db,
      projectId: freshProject,
      brainContext: true,
      taskTitle: "Fix",
      taskPrompt: "fresh lesson",
      runId: freshRun,
      client,
    });

    expect(brain?.map((entry) => entry.content)).toEqual(["fresh lesson"]);
  });

  it("floors ambient injection at ambientMinConfidence: an item below the floor is NOT injected", async () => {
    const lowProject = await seedBrainProject(ctx.db);
    const lowRun = await seedRun(lowProject);

    await retain(
      lowProject,
      { kind: "lesson", content: "low-confidence lesson" },
      {},
      { db: ctx.db, client },
    );
    await ctx.db.execute(
      sql`UPDATE brain_items SET confidence = ${BRAIN_POLICY.ambientMinConfidence - 0.1} WHERE project_id = ${lowProject}`,
    );

    const brain = await getAmbientBrainProjection({
      db: ctx.db,
      projectId: lowProject,
      brainContext: true,
      taskTitle: "Fix",
      taskPrompt: "low-confidence lesson",
      runId: lowRun,
      client,
    });

    expect(brain).toBeUndefined();
  });

  it("keeps ambient owned-first when five owned memories are relevant", () => {
    const owned = Array.from({ length: 5 }, (_, i) => ({
      tier: "owned" as const,
      id: `item-${i}`,
      itemId: `item-${i}`,
      kind: "lesson" as const,
      title: `Owned ${i}`,
      content: `owned ${i}`,
      confidence: 0.5,
      score: 1 - i * 0.01,
      tags: [],
      createdAt: new Date(),
      expiresAt: null,
      provenance: { runId: null, gateKind: null },
    }));
    const indexed = [
      {
        tier: "indexed" as const,
        id: "chunk-1",
        chunkId: "chunk-1",
        kind: "markdown_section",
        title: "Indexed",
        content: "indexed",
        preview: "indexed",
        confidence: 1,
        score: 0.99,
        pointer: { sourcePath: "docs/a.md" },
      },
    ];

    const selected = selectAmbientItems([...owned, ...indexed]);

    expect(selected).toHaveLength(5);
    expect(selected.every((entry) => entry.tier === "owned")).toBe(true);
  });

  it("fills ambient leftovers with at most two indexed chunks", () => {
    const owned = Array.from({ length: 4 }, (_, i) => ({
      tier: "owned" as const,
      id: `item-${i}`,
      itemId: `item-${i}`,
      kind: "lesson" as const,
      title: `Owned ${i}`,
      content: `owned ${i}`,
      confidence: 0.5,
      score: 1 - i * 0.01,
      tags: [],
      createdAt: new Date(),
      expiresAt: null,
      provenance: { runId: null, gateKind: null },
    }));
    const indexed = Array.from({ length: 3 }, (_, i) => ({
      tier: "indexed" as const,
      id: `chunk-${i}`,
      chunkId: `chunk-${i}`,
      kind: "markdown_section",
      title: `Indexed ${i}`,
      content: `indexed ${i}`,
      preview: `indexed ${i}`,
      confidence: 1,
      score: 0.9 - i * 0.01,
      pointer: { sourcePath: `docs/${i}.md` },
    }));

    const selected = selectAmbientItems([...owned, ...indexed]);
    const indexedCount = selected.filter(
      (entry) => entry.tier === "indexed",
    ).length;

    expect(selected).toHaveLength(5);
    expect(indexedCount).toBeGreaterThan(0);
    expect(indexedCount).toBeLessThanOrEqual(2);
  });

  it("NEVER throws: a failing db (even on the enablement check) degrades to undefined and negative-caches", async () => {
    const boom = {
      execute: async () => {
        throw new Error("pool exhausted");
      },
    };

    const args = {
      projectId,
      brainContext: true as const,
      taskTitle: "Fix",
      taskPrompt: "ambient-worthy lesson",
      runId,
      client,
    };

    // Enablement query fails → undefined, not a thrown CRASH into the runner.
    await expect(
      getAmbientBrainProjection({ ...args, db: boom, nowMs: 1_000_000 }),
    ).resolves.toBeUndefined();

    // Within the failure TTL even a HEALTHY db is skipped (no retry storm on
    // every node transition).
    await expect(
      getAmbientBrainProjection({ ...args, db: ctx.db, nowMs: 1_030_000 }),
    ).resolves.toBeUndefined();

    // Past the TTL, ambient recovers.
    const recovered = await getAmbientBrainProjection({
      ...args,
      db: ctx.db,
      nowMs: 1_000_000 + 61_000,
    });

    expect(recovered?.length).toBeGreaterThanOrEqual(1);
  });

  it("memoizes the query embedding across repeated calls (no re-embed)", async () => {
    let embedCalls = 0;
    const countingClient = fakeEmbeddingClient();
    const origEmbed = countingClient.embed.bind(countingClient);

    countingClient.embed = async (texts: string[]) => {
      embedCalls++;

      return origEmbed(texts);
    };

    const argsBase = {
      db: ctx.db,
      projectId,
      brainContext: true as const,
      taskTitle: "Fix",
      taskPrompt: "ambient-worthy lesson",
      runId,
      client: countingClient,
    };

    await getAmbientBrainProjection(argsBase);
    await getAmbientBrainProjection(argsBase);

    expect(embedCalls).toBe(1); // second call reused the memoized embedding
    // ... and the repeat inject wrote NO duplicate snapshot: one row per
    // (run, query_hash, model).
    expect(await ambientSnapshotCount()).toBe(1);
  });
});

describe("writeRunContext brain injection (T4.3)", () => {
  it("writes the brain projection into .maister/run.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "brain-run-ctx-"));

    await mkdir(join(dir, ".maister"), { recursive: true });

    const brain = await getAmbientBrainProjection({
      db: ctx.db,
      projectId,
      brainContext: true,
      taskTitle: "Fix",
      taskPrompt: "ambient-worthy lesson",
      runId,
      client,
    });

    await writeRunContext({
      runId,
      worktreePath: dir,
      taskPrompt: "ambient-worthy lesson",
      db: ctx.db,
      brain,
    });

    const raw = await readFile(join(dir, ".maister", "run.json"), "utf8");
    const parsed = JSON.parse(raw);

    expect(Array.isArray(parsed.brain)).toBe(true);
    expect(parsed.brain[0]).toMatchObject({ kind: "lesson" });
  });
});
