import { createServer } from "node:http";
import { once } from "node:events";

import { sql } from "drizzle-orm";
import { expect, it } from "vitest";

import { rememberPersonalMemory } from "@/lib/librarian/memory";
import { runPersonalMemoryEmbeddingSweep } from "@/lib/personal-memory/embeddings";
import { searchPersonalMemoryPages } from "@/lib/personal-memory/page-reader";
import { seedActiveUser } from "@/test-support/librarian-seed";
import { startMainPostgresTestDb } from "@/test-support/pg-container";

it("keeps personal search lexical and does not call the provider before the Brain lineage is installed", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "main_only_personal_memory",
  });
  let providerCalls = 0;
  const endpoint = createServer((_, response) => {
    providerCalls++;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }),
    );
  });

  try {
    endpoint.listen(0, "127.0.0.1");
    await once(endpoint, "listening");
    const address = endpoint.address();

    if (!address || typeof address === "string")
      throw new Error("Provider fixture did not bind");
    const { db } = database;
    const owner = await seedActiveUser(db);
    const itemId = await rememberPersonalMemory(
      owner,
      {
        kind: "preference",
        scope: "general",
        content: "Keep the release checklist under Delivery.",
      },
      db,
    );

    await db.execute(sql`INSERT INTO platform_runtime_settings(id, embedding_base_url, embedding_model, embedding_dimensions)
      VALUES('singleton', ${`http://127.0.0.1:${address.port}`}, 'unused-model', 3)
      ON CONFLICT(id) DO UPDATE SET embedding_base_url=excluded.embedding_base_url,
        embedding_model=excluded.embedding_model, embedding_dimensions=excluded.embedding_dimensions`);

    const checks = await Promise.allSettled([
      searchPersonalMemoryPages(db, owner, { q: "release checklist" }),
      runPersonalMemoryEmbeddingSweep(db),
    ]);

    expect(checks).toMatchObject([
      {
        status: "fulfilled",
        value: {
          retrievalMode: "lexical-only",
          items: [{ ref: { id: itemId } }],
        },
      },
      { status: "fulfilled", value: { claimed: 0, ready: 0, errors: [] } },
    ]);
    expect(providerCalls).toBe(0);
  } finally {
    endpoint.closeAllConnections();
    endpoint.close();
    await database.stop();
  }
});
