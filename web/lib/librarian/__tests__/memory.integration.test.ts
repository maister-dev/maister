import type { Db } from "@/lib/execution-host/db";

import { once } from "node:events";
import { createServer } from "node:http";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { librarianTurns } from "@/lib/db/schema";
import {
  editPersonalMemory,
  forgetPersonalMemory,
  listPersonalMemory,
  rememberFromLibrarianTurn,
  rememberPersonalMemory,
} from "@/lib/librarian/memory";
import {
  browsePersonalMemoryFolders,
  openPersonalMemoryPage,
  searchPersonalMemoryPages,
  traversePersonalMemoryConnections,
} from "@/lib/personal-memory/page-reader";
import {
  personalEmbeddingGeneration,
  runPersonalMemoryEmbeddingSweep,
} from "@/lib/personal-memory/embeddings";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import {
  addProjectMember,
  removeProjectMember,
  seedActiveUser,
  seedLibrarianTurn,
} from "@/test-support/librarian-seed";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;

beforeAll(async () => {
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "librarian_memory",
  });
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

it("IT-KW-10 indexes the current personal revision, enforces source access, and fences Forget in flight", async () => {
  const db = database.db;
  const ownerId = await seedActiveUser(db);
  const { id: projectId, slug: projectSlug } = await seedProjectRow(db);
  const membership = { projectId, userId: ownerId, role: "member" as const };

  await addProjectMember(db, membership);
  const content = "Always put the decision summary above the transcript.";
  const query = "Где разместить итог обсуждения?";
  const itemId = await rememberPersonalMemory(
    ownerId,
    { kind: "preference", scope: "project", projectSlug, content },
    db,
  );
  const lockedOwner = await seedActiveUser(db);
  const lockedContent = "Review release approvals before publishing.";
  const lockedItem = await rememberPersonalMemory(
    lockedOwner,
    { kind: "preference", scope: "general", content: lockedContent },
    db,
  );
  const model = "personal-pilot-test";
  const generation = personalEmbeddingGeneration(model, 3);
  const search = (q: string) => searchPersonalMemoryPages(db, ownerId, { q });

  await expect(search(query)).resolves.toMatchObject({
    items: [],
    retrievalMode: "lexical-only",
  });
  let forgetOnEmbed = false;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];

    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const { input } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      input: string[];
    };

    if (
      forgetOnEmbed &&
      input.some((text) => text.startsWith("Place review notes"))
    ) {
      await forgetPersonalMemory(ownerId, itemId, db);
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        data: input.map((_, index) => ({ index, embedding: [1, 0, 0] })),
      }),
    );
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();

  if (!address || typeof address === "string")
    throw new Error("Embedding test endpoint did not start");

  try {
    await db.execute(sql`INSERT INTO platform_runtime_settings(id,embedding_base_url,embedding_model,embedding_dimensions)
      VALUES('singleton',${`http://127.0.0.1:${address.port}`},${model},3)
      ON CONFLICT(id) DO UPDATE SET embedding_base_url=excluded.embedding_base_url,
        embedding_model=excluded.embedding_model,embedding_dimensions=excluded.embedding_dimensions`);
    await db.execute(sql`
      INSERT INTO librarian_memory_embeddings(user_id,item_id,revision,body_hash,model,dimensions,generation,forget_generation)
      VALUES(${lockedOwner},${lockedItem},1,encode(sha256(convert_to(${lockedContent},'UTF8')),'hex'),${model},3,${generation},0)
    `);
    const currentWorker = await database.pool.connect();
    const workerDb: Db = db;

    try {
      await currentWorker.query("BEGIN");
      await currentWorker.query(
        "SELECT item_id FROM librarian_memory_embeddings WHERE item_id=$1 FOR UPDATE",
        [lockedItem],
      );
      await expect(
        workerDb.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL lock_timeout='1s'`);

          return runPersonalMemoryEmbeddingSweep(tx);
        }),
      ).resolves.toEqual({ claimed: 1, ready: 1, errors: [] });
    } finally {
      await currentWorker.query("ROLLBACK");
      currentWorker.release();
    }

    await expect(runPersonalMemoryEmbeddingSweep(db)).resolves.toEqual({
      claimed: 1,
      ready: 1,
      errors: [],
    });
    await expect(search(query)).resolves.toMatchObject({
      retrievalMode: "hybrid",
      items: [
        {
          ref: { id: itemId, revision: 1 },
          snippet: content,
          matchedBy: ["vector"],
        },
      ],
    });
    await removeProjectMember(db, membership);
    await expect(search(query)).resolves.toMatchObject({ items: [] });
    await expect(
      openPersonalMemoryPage(db, ownerId, { itemId, revision: 1 }),
    ).rejects.toMatchObject({ details: { reason: "not_found" } });
    await addProjectMember(db, membership);
    await editPersonalMemory(
      ownerId,
      itemId,
      {
        expectedRevision: 1,
        content: "Place review notes after the transcript.",
      },
      db,
    );
    await expect(search(query)).resolves.toMatchObject({ items: [] });
    await expect(search("review notes")).resolves.toMatchObject({
      items: [
        { ref: { revision: 2 }, matchedBy: expect.arrayContaining(["fts"]) },
      ],
    });
    forgetOnEmbed = true;
    await expect(runPersonalMemoryEmbeddingSweep(db)).resolves.toMatchObject({
      ready: 0,
    });
    await expect(search("review notes")).resolves.toMatchObject({ items: [] });
  } finally {
    await db.execute(
      sql`UPDATE platform_runtime_settings SET embedding_base_url=NULL,embedding_model=NULL,embedding_dimensions=NULL WHERE id='singleton'`,
    );
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

describe("IT-LMM-01 IT-LMM-02 IT-LMM-06: personal memory lifecycle", () => {
  it("stores an explicit owner-turn item, revisioned edit, and a forgotten tombstone", async () => {
    const db = database.db;
    const ownerId = await seedActiveUser(db);
    const turnId = await seedLibrarianTurn(db, ownerId);
    const itemId = await rememberFromLibrarianTurn(
      ownerId,
      turnId,
      {
        kind: "preference",
        content: "Prefer concise summaries",
        scope: "general",
      },
      async () => undefined,
      db as never,
    );
    const first = await listPersonalMemory(ownerId, db as never);

    expect(first.items).toMatchObject([
      { id: itemId, content: "Prefer concise summaries", revision: 1 },
    ]);
    await editPersonalMemory(
      ownerId,
      itemId,
      {
        expectedRevision: 1,
        content: "Prefer brief summaries",
      },
      db as never,
    );
    const edited = await listPersonalMemory(ownerId, db as never);

    expect(edited.items[0]).toMatchObject({
      content: "Prefer brief summaries",
      revision: 2,
    });
    const original = await db.execute(
      sql`SELECT content FROM librarian_memory_items WHERE id = ${itemId}`,
    );

    expect((original.rows[0] as { content: string }).content).toBe(
      "Prefer concise summaries",
    );
    await forgetPersonalMemory(ownerId, itemId, db as never);
    expect((await listPersonalMemory(ownerId, db as never)).items).toHaveLength(
      0,
    );
    const tombstone = await db.execute(
      sql`SELECT content_digest FROM librarian_memory_tombstones WHERE user_id = ${ownerId}`,
    );

    expect(tombstone.rows).toHaveLength(2);
    const replacement = await rememberPersonalMemory(
      ownerId,
      {
        kind: "preference",
        content: "Prefer brief summaries",
        scope: "general",
      },
      db as never,
    );

    expect(replacement).not.toBe(itemId);
    expect((await listPersonalMemory(ownerId, db as never)).items).toHaveLength(
      1,
    );
    const [conversation] = (
      await db.execute(sql`
      SELECT forget_generation, context_epoch FROM librarian_conversations WHERE user_id = ${ownerId}
    `)
    ).rows as Array<{ forget_generation: number; context_epoch: number }>;

    expect(conversation.forget_generation).toBe(1);
    expect(conversation.context_epoch).toBe(1);
  });

  it("IT-EDGE-LMM-02: forgetting during an owner turn fences a stale remember", async () => {
    const db = database.db;
    const ownerId = await seedActiveUser(db);
    const turnId = await seedLibrarianTurn(db, ownerId);
    const draft = {
      kind: "fact",
      content: "Remember this",
      scope: "general",
    } as const;
    const priorItemId = await rememberPersonalMemory(
      ownerId,
      draft,
      db as never,
    );

    await db
      .update(librarianTurns)
      .set({ variant: "explain" })
      .where(eq(librarianTurns.id, turnId));
    await expect(
      rememberFromLibrarianTurn(
        ownerId,
        turnId,
        draft,
        async () => undefined,
        db as never,
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await db
      .update(librarianTurns)
      .set({ variant: "owner_message" })
      .where(eq(librarianTurns.id, turnId));
    await forgetPersonalMemory(ownerId, priorItemId, db as never);
    await expect(
      rememberFromLibrarianTurn(
        ownerId,
        turnId,
        draft,
        async () => undefined,
        db as never,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await listPersonalMemory(ownerId, db as never)).items).toHaveLength(
      0,
    );
  });

  it("hides project-sourced content after membership is removed", async () => {
    const db = database.db;
    const ownerId = await seedActiveUser(db);
    const project = await seedProjectRow(db);

    await addProjectMember(db, {
      projectId: project.id,
      userId: ownerId,
      role: "member",
    });
    const itemId = await rememberPersonalMemory(
      ownerId,
      {
        kind: "goal",
        content: "Project-only goal",
        scope: "project",
        projectSlug: project.slug,
      },
      db as never,
    );

    expect(
      (await listPersonalMemory(ownerId, db as never)).items[0]?.content,
    ).toBe("Project-only goal");
    await removeProjectMember(db, { projectId: project.id, userId: ownerId });
    expect(
      (await listPersonalMemory(ownerId, db as never)).items[0],
    ).toMatchObject({
      id: itemId,
      content: "",
      excludedReason: "source_unavailable",
    });
  });
});

it("KW-10 edits private page metadata while retaining the original revision", async () => {
  const db = database.db;
  const ownerId = await seedActiveUser(db);
  const otherId = await seedActiveUser(db);
  const content = "Prefer a checklist with file anchors.  \n";

  await expect(
    rememberPersonalMemory(
      ownerId,
      { kind: "preference", scope: "general", content, tags: [" # "] },
      db,
    ),
  ).rejects.toMatchObject({
    issues: [expect.objectContaining({ path: ["tags", 0] })],
  });
  const itemId = await rememberPersonalMemory(
    ownerId,
    {
      kind: "preference",
      scope: "general",
      content,
    },
    db,
  );

  await expect(
    editPersonalMemory(
      ownerId,
      itemId,
      { expectedRevision: 1, aliases: [" "] },
      db,
    ),
  ).rejects.toMatchObject({
    issues: [expect.objectContaining({ path: ["aliases", 0] })],
  });
  await editPersonalMemory(
    ownerId,
    itemId,
    {
      expectedRevision: 1,
      path: "Delivery/Review notes",
      title: "File anchors",
      tags: [" ##Review ", "review"],
      aliases: [" File location "],
    },
    db,
  );
  const { items } = await listPersonalMemory(ownerId, db);

  expect(items).toMatchObject([
    {
      id: itemId,
      revision: 2,
      content,
      path: "Delivery/Review notes",
      tags: ["review"],
      aliases: ["File location"],
      title: "File anchors",
    },
  ]);
  expect((await listPersonalMemory(otherId, db)).items).toEqual([]);
  await expect(
    openPersonalMemoryPage(db, ownerId, { itemId, revision: 1 }),
  ).resolves.toMatchObject({ content, revision: 1, path: null });
  await expect(
    openPersonalMemoryPage(db, otherId, { itemId }),
  ).rejects.toMatchObject({ details: { reason: "not_found" } });
  await expect(
    browsePersonalMemoryFolders(db, ownerId, ""),
  ).resolves.toMatchObject({ folders: [{ path: "Delivery" }] });
  await expect(
    searchPersonalMemoryPages(db, ownerId, {
      q: "file anchors",
      tags: [" # #REVIEW "],
    }),
  ).resolves.toMatchObject({
    items: [
      { ref: { id: itemId, revision: 2 }, matchedBy: ["fts", "trigram"] },
    ],
  });
  const relatedText = "Use [[Delivery/Review notes|this format]] for review.";
  const relatedId = await rememberPersonalMemory(
    ownerId,
    {
      kind: "preference",
      scope: "general",
      content: relatedText,
      tags: ["review"],
      frontmatter: 'depends_on: ["[[Delivery/Review notes]]"]\n',
    },
    db,
  );

  await editPersonalMemory(
    ownerId,
    itemId,
    { expectedRevision: 2, path: "Reviews/Defaults" },
    db,
  );
  await editPersonalMemory(
    ownerId,
    relatedId,
    { expectedRevision: 1, content: `For project work, ${relatedText}` },
    db,
  );
  await expect(
    traversePersonalMemoryConnections(db, ownerId, { itemId, direction: "in" }),
  ).resolves.toMatchObject({
    items: [
      {
        kind: "mention",
        source: { id: relatedId, revision: 2 },
        target: { id: itemId, revision: 3 },
        context: expect.stringContaining("this format"),
      },
      { kind: "relation", property: "depends_on" },
      { kind: "shared_tag", tags: ["review"] },
    ],
  });
  await forgetPersonalMemory(ownerId, itemId, db);
  await expect(
    openPersonalMemoryPage(db, ownerId, { itemId, revision: 1 }),
  ).rejects.toMatchObject({ details: { reason: "not_found" } });
  await expect(
    searchPersonalMemoryPages(db, ownerId, { q: "checklist anchors" }),
  ).resolves.toMatchObject({ items: [] });
  await expect(
    traversePersonalMemoryConnections(db, ownerId, {
      itemId: relatedId,
      direction: "out",
    }),
  ).resolves.toMatchObject({ items: [] });

  const [original] = (
    await db.execute(sql`
    SELECT content,path,tags FROM librarian_memory_item_revisions WHERE item_id=${itemId} AND revision=1
  `)
  ).rows;

  expect(original).toMatchObject({ content, path: null, tags: null });
});

it("preserves chip metadata when adding a relation and keeps the head on an unchanged save", async () => {
  const db = database.db;
  const ownerId = await seedActiveUser(db);
  const itemId = await rememberPersonalMemory(
    ownerId,
    {
      kind: "preference",
      scope: "general",
      content: "Use a checklist.",
      title: "Review format",
      tags: ["review"],
      aliases: ["My format"],
    },
    db,
  );
  const patch = {
    title: "Review format",
    expectedRevision: 1,
    frontmatter: 'related_to: ["[[Delivery/Review]]"]\n',
  };

  await editPersonalMemory(ownerId, itemId, patch, db);
  await expect(
    openPersonalMemoryPage(db, ownerId, { itemId }),
  ).resolves.toMatchObject({
    revision: 2,
    tags: ["review"],
    aliases: ["My format"],
  });
  await editPersonalMemory(
    ownerId,
    itemId,
    { ...patch, expectedRevision: 2 },
    db,
  );
  await editPersonalMemory(
    ownerId,
    itemId,
    { expectedRevision: 2, tags: [], aliases: [] },
    db,
  );
  await expect(
    openPersonalMemoryPage(db, ownerId, { itemId }),
  ).resolves.toMatchObject({
    revision: 3,
    tags: [],
    aliases: [],
  });
});
