import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { projectMembers } from "@/lib/db/schema";
import { insertActivePrincipal } from "@/test-support/active-principal";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import { git, initRepo } from "@/test-support/git-fixture";
import { startMainPostgresTestDb } from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let treeRoute: typeof import("@/app/api/v1/ext/spaces/repository/tree/route");
let fileRoute: typeof import("@/app/api/v1/ext/spaces/repository/file/route");

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "space_repo_sources_it",
  });
  treeRoute = await import("@/app/api/v1/ext/spaces/repository/tree/route");
  fileRoute = await import("@/app/api/v1/ext/spaces/repository/file/route");
}, 120_000);

afterAll(async () => {
  await database?.stop();
});

it("IT-SDS-REPO-01 records tracked file provenance at the turn-pinned revision", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "space-repo-sources-"));

  try {
    const repoPath = await initRepo(path.join(root, "product"));
    const file = path.join(repoPath, "README.md");
    const firstContent = "Product engine version 4.2\n";

    await writeFile(file, firstContent);
    await git(repoPath, "add", "README.md");
    await git(repoPath, "commit", "-qm", "document supported version");
    const revision = await git(repoPath, "rev-parse", "HEAD");
    const product = await seedProjectRow(database.db, { repoPath });
    const excluded = await seedProjectRow(database.db);
    const { id: userId } = await insertActivePrincipal(database.db, {
      role: "member",
      name: "Owner",
    });
    const spaceId = randomUUID();
    const discussionId = randomUUID();
    const turnId = randomUUID();
    const triggerId = randomUUID();

    // Both grants exist. Only the turn's pinned selection excludes the second repository.
    await database.db.insert(projectMembers).values([
      { projectId: product.id, userId, role: "member" },
      { projectId: excluded.id, userId, role: "member" },
    ]);
    await database.pool.query(
      "INSERT INTO spaces (id, name, slug, created_by_user_id) VALUES ($1, 'Platform', 'repo-sources', $2)",
      [spaceId, userId],
    );
    await database.pool.query(
      "INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'owner')",
      [spaceId, userId],
    );
    await database.pool.query(
      "INSERT INTO space_projects (id, space_id, project_id, added_in_generation) VALUES ($1, $2, $3, 1), ($4, $2, $5, 1)",
      [randomUUID(), spaceId, product.id, randomUUID(), excluded.id],
    );
    await database.pool.query(
      "INSERT INTO space_discussions (id, scope_kind, space_id, title, created_by_user_id) VALUES ($1, 'space', $2, 'Versions', $3)",
      [discussionId, spaceId, userId],
    );
    await database.pool.query(
      "INSERT INTO space_discussion_messages (id, discussion_id, seq, role, author_user_id, body, scope_generation, context_epoch) VALUES ($1, $2, 1, 'user', $3, 'Which version?', 1, 1)",
      [triggerId, discussionId, userId],
    );
    await database.pool.query(
      "INSERT INTO space_discussion_turns (id, discussion_id, trigger_message_id, requested_by_user_id, selected_project_ids, scope_generation, context_epoch, status, started_at) VALUES ($1, $2, $3, $4, $5, 1, 1, 'running', now())",
      [turnId, discussionId, triggerId, userId, JSON.stringify([product.id])],
    );
    const { issueSpaceLibrarianTurnToken } = await import("../turn-authority");
    const token = await issueSpaceLibrarianTurnToken(database.db, {
      turnId,
      discussionId,
      ownerUserId: userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const headers = { authorization: `Bearer ${token.secret}` };
    const base = "http://localhost/api/v1/ext/spaces/repository";
    const readFile = (projectId: string) =>
      fileRoute.GET(
        new Request(
          `${base}/file?${new URLSearchParams({ projectId, path: "README.md" })}`,
          { headers },
        ),
      );
    const tree = await treeRoute.GET(
      new Request(`${base}/tree?projectId=${product.id}`, { headers }),
    );

    expect(tree.status).toBe(200);
    expect(await tree.json()).toEqual({
      projectId: product.id,
      commitSha: revision,
      path: "",
      entries: [{ name: "README.md", type: "file" }],
      nextCursor: null,
    });
    await writeFile(file, "Product engine version 4.3\n");
    await git(repoPath, "commit", "-qam", "advance supported version");
    const blob = await readFile(product.id);

    expect(blob.status).toBe(200);
    expect(await blob.json()).toEqual({
      projectId: product.id,
      commitSha: revision,
      path: "README.md",
      content: firstContent,
    });
    expect((await readFile(excluded.id)).status).toBe(404);
    await database.pool.query(
      "UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",
      [product.id, userId],
    );
    expect((await readFile(product.id)).status).toBe(404);
    const recorded = await database.pool.query(
      "SELECT source_id, source_revision, restriction_class FROM space_discussion_turn_sources WHERE turn_id=$1 ORDER BY source_id",
      [turnId],
    );

    expect(recorded.rows).toEqual([
      {
        source_id: ".",
        source_revision: revision,
        restriction_class: "project_repo_tree",
      },
      {
        source_id: "README.md",
        source_revision: revision,
        restriction_class: "project_repo_file",
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
