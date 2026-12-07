import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  ACP_CONTENT_BLOCK_LIMIT,
  clearDialogueAttachmentBytes,
  insertDialogueAttachments,
  listDialogueAttachmentsByOwners,
  materializeDialogueAttachmentsToHost,
  readDialogueAttachmentContent,
  validateDialogueImages,
} from "@/lib/attachments/dialogue-attachments";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { seedActiveUser } from "@/test-support/librarian-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDb: StartedPostgresTestDb;
let db: Db;

async function makePngFile(name: string, r: number): Promise<File> {
  const buf = await sharp({
    create: { width: 10, height: 10, channels: 4, background: { r, g: 100, b: 150, alpha: 1 } },
  })
    .png()
    .toBuffer();
  return new File([new Uint8Array(buf)], name, { type: "image/png" });
}

beforeAll(async () => {
  testDb = await startMainPostgresTestDb({
    databaseName: "dialogue_attachments_service_test",
  });
  db = testDb.db as unknown as Db;
}, 120_000);

afterAll(async () => {
  await testDb?.stop();
});

describe("dialogue-attachments integration service", () => {
  it("IT-CLIP-08 persists, batch-lists without content_bytes, materializes onto execution host, enforces block ceiling, and clears bytes", async () => {
    const projectId = await seedProject(testDb.db);
    const userId = await seedActiveUser(testDb.db);
    const runId = await seedRun(testDb.db, { projectId, createdByUserId: userId });

    // Seed librarian message owner
    const convId = randomUUID();
    const segId = randomUUID();
    const msgId = randomUUID();
    await testDb.pool.query(
      `INSERT INTO librarian_conversations (id, user_id, current_segment_id, last_seq)
       VALUES ($1, $2, $3, 1)`,
      [convId, userId, segId],
    );
    await testDb.pool.query(
      `INSERT INTO librarian_segments (id, conversation_id, ordinal, started_at)
       VALUES ($1, $2, 1, now())`,
      [segId, convId],
    );
    await testDb.pool.query(
      `INSERT INTO librarian_messages (id, conversation_id, segment_id, seq, author_kind, body)
       VALUES ($1, $2, $3, 1, 'owner', 'Check these two screenshots')`,
      [msgId, convId, segId],
    );

    const files = [await makePngFile("image.png", 10), await makePngFile("image.png", 200)];
    const { images } = await validateDialogueImages(files);

    const owner = { ownerKind: "librarian_message" as const, librarianMessageId: msgId };
    const inserted = await insertDialogueAttachments(db, {
      owner,
      images,
      createdByUserId: userId,
    });
    expect(inserted).toHaveLength(2);
    expect(inserted.map((r) => r.ordinal)).toEqual([0, 1]);

    // Batch list omits content_bytes and reports hasContent = true
    const byOwner = await listDialogueAttachmentsByOwners(db, {
      ownerKind: "librarian_message",
      librarianMessageIds: [msgId],
    });
    const listed = byOwner.get(msgId) ?? [];
    expect(listed).toHaveLength(2);
    expect(listed[0]?.hasContent).toBe(true);
    expect("contentBytes" in (listed[0] as Record<string, unknown>)).toBe(false);

    // Bind a fake execution host and materialize deterministically
    const { hosts } = await fakeExecutionHosts(db, { runId });
    const client = await hosts.forRun(runId, { reason: "launch" });

    const firstMat = await materializeDialogueAttachmentsToHost(db, {
      client,
      owner,
      scopeKey: `turn-1:${client.assignment.id}`,
      existingBlockCount: 1,
    });
    expect(firstMat.contentBlocks).toHaveLength(2);
    expect(firstMat.contentBlocks[0]?.type).toBe("runtime_object");
    expect(firstMat.contentBlocks[0]?.mimeType).toBe("image/png");

    // Idempotent retry yields identical deterministic objectIds
    const secondMat = await materializeDialogueAttachmentsToHost(db, {
      client,
      owner,
      scopeKey: `turn-1:${client.assignment.id}`,
      existingBlockCount: 1,
    });
    expect(secondMat.objectIds).toEqual(firstMat.objectIds);

    // Combined block ceiling (< 64) enforced
    await expect(
      materializeDialogueAttachmentsToHost(db, {
        client,
        owner,
        scopeKey: `turn-1:${client.assignment.id}`,
        existingBlockCount: ACP_CONTENT_BLOCK_LIMIT - 1,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    // Clear bytes -> contentBytes becomes null while metadata stays intact
    const cleared = await clearDialogueAttachmentBytes(db, owner);
    expect(cleared).toBe(2);

    const afterClear = await readDialogueAttachmentContent(db, inserted[0]!.id);
    expect(afterClear?.contentBytes).toBeNull();
    expect(afterClear?.hasContent).toBe(false);

    const afterMat = await materializeDialogueAttachmentsToHost(db, {
      client,
      owner,
      scopeKey: `turn-2:${client.assignment.id}`,
    });
    expect(afterMat.contentBlocks).toEqual([]);
  });
});
