import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { projectMembers, runs, workspaces } from "@/lib/db/schema";
import { readExternalWorktree } from "@/lib/runs/external-worktree";
import { issueToken } from "@/lib/tokens/issue";
import {
  seedProject,
  seedRun,
  seedWorkspace,
} from "@/test-support/execution-host-seed";
import { seedActiveUser } from "@/test-support/librarian-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let db: Db;
let database: StartedPostgresTestDb;
let root: string;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "ext_worktree_evidence_test",
  });
  db = database.db;
  root = await realpath(
    await mkdtemp(join(tmpdir(), "maister-evidence-test-")),
  );
}, 180_000);

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  await database?.stop();
});

it("R1-08 preserves the exact dirty source, confines literal file reads, and bounds patches", async () => {
  const { GET: changes } = await import("../route");
  const { GET: diff } = await import("../../diff/route");
  const repo = join(root, randomUUID());
  const checkout = join(root, randomUUID());
  const git = (directory: string, ...args: string[]) =>
    execFileSync("git", ["-C", directory, ...args], {
      encoding: "utf8",
    }).trim();

  git(root, "init", "-b", "main", repo);
  git(repo, "config", "user.name", "R1 tests");
  git(repo, "config", "user.email", "r1@example.invalid");
  await writeFile(join(repo, ".gitattributes"), "readme.txt filter=r1-preview\n");
  await writeFile(join(repo, "remove.txt"), "before\n");
  await writeFile(join(repo, "style-guide.txt"), "Unchanged style guide\n");
  await writeFile(join(repo, "old.txt"), "rename target\n");
  git(repo, "add", "--", ".");
  git(repo, "commit", "-m", "Initial");
  const base = git(repo, "rev-parse", "HEAD");

  git(repo, "worktree", "add", "-b", "run-work", checkout, base);
  git(checkout, "mv", "old.txt", "new.txt");
  git(checkout, "commit", "-m", "Rename");
  git(repo, "config", "filter.r1-preview.clean", "printf filtered-content");
  await rm(join(checkout, "remove.txt"));
  await writeFile(join(checkout, ".env"), "DO_NOT_EXPOSE=hidden");
  await writeFile(join(checkout, "large.txt"), "long line\n".repeat(12000));
  await writeFile(join(checkout, "readme.txt"), "untracked draft\n");
  await symlink(join(repo, "remove.txt"), join(checkout, "escape.txt"));
  const initialIndex = git(checkout, "diff", "--cached", "--name-status");
  const untrackedBlob = git(checkout, "hash-object", "--no-filters", "readme.txt");
  const blobPersisted = () => spawnSync("git", ["-C", repo, "cat-file", "-e", untrackedBlob]).status === 0;
  expect(blobPersisted()).toBe(false);

  const projectId = await seedProject(database.db);
  const runId = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "NeedsInput",
  });
  const workspaceId = await seedWorkspace(database.db, {
    projectId,
    runId,
    worktreePath: checkout,
    parentRepoPath: repo,
    branch: "run-work",
  });

  await db
    .update(workspaces)
    .set({ baseCommit: base })
    .where(eq(workspaces.id, workspaceId));
  const ownerUserId = await seedActiveUser(database.db);

  await db
    .insert(projectMembers)
    .values({ projectId, userId: ownerUserId, role: "member" });
  const token = await issueToken(
    {
      name: "Worktree reader",
      tokenKind: "user",
      projectId: null,
      ownerUserId,
      scopes: ["runs:changes:read"],
    },
    db,
  );

  const request = (
    resource: "changes" | "diff",
    params: Record<string, string> = {},
  ) =>
    new NextRequest(
      "http://localhost/api/v1/ext/runs/" +
        runId +
        "/" +
        resource +
        "?" +
        new URLSearchParams(params),
      { headers: { authorization: "Bearer " + token.secret } },
    );
  const params = { params: Promise.resolve({ runId }) };
  const listed = await changes(request("changes"), params);

  expect(listed.status).toBe(200);
  const page = await listed.json();

  expect(page).toMatchObject({
    workspaceId,
    sourceWitness: expect.stringMatching(/^[a-f0-9]{64}$/),
    nextCursor: null,
  });
  expect(page.items).toEqual([
    { path: "large.txt", status: "added" },
    { path: "new.txt", oldPath: "old.txt", status: "renamed" },
    { path: "readme.txt", status: "added" },
    { path: "remove.txt", status: "deleted" },
  ]);
  const indexed = await changes(request("changes", { includeIndexWitness: "true" }), params);
  expect(indexed.status).toBe(200);
  expect(await indexed.json()).toMatchObject({
    workspaceId,
    sourceWitness: page.sourceWitness,
    indexWitness: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  const witnessed = { workspaceId, sourceWitness: page.sourceWitness };
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  if (!run) throw new Error("Missing worktree fixture Run");
  const openLiteral = (path: string) => readExternalWorktree({
    db,
    run,
    principal: { kind: "user", userId: ownerUserId },
    resource: "literal",
    params: new URLSearchParams({ ...witnessed, path }),
    signal: AbortSignal.timeout(5_000),
  });
  // MQ-02 opens an unchanged file from exactly the witnessed worktree.
  await expect(openLiteral("style-guide.txt")).resolves.toMatchObject({
    preview: { text: "Unchanged style guide\n", truncated: false },
  });
  await expect(openLiteral("escape.txt")).rejects.toMatchObject({
    details: { reason: "resource_unavailable" },
  });

  const opened = await changes(
    request("changes", { ...witnessed, path: "readme.txt" }),
    params,
  );

  expect(opened.status).toBe(200);
  expect((await opened.json()).preview.text).toBe("untracked draft\n");
  const filtered = await diff(
    request("diff", { ...witnessed, path: "large.txt" }),
    params,
  );

  expect(filtered.status).toBe(200);
  const bytes = (await filtered.json()).preview;

  expect(bytes).toMatchObject({
    truncated: true,
    byteLimit: 65536,
    bytesReturned: 65536,
  });
  expect(bytes.text).toContain("+++ b/large.txt");
  expect(bytes.text).not.toContain("readme.txt");
  expect(
    (
      await changes(
        request("changes", { ...witnessed, path: "../remove.txt" }),
        params,
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await changes(
        request("changes", { ...witnessed, path: "escape.txt" }),
        params,
      )
    ).status,
  ).toBe(404);
  await writeFile(join(checkout, "readme.txt"), "subsequent change\n");
  await expect(openLiteral("style-guide.txt")).rejects.toMatchObject({
    details: { reason: "stale_source" },
  });
  expect(
    (
      await changes(
        request("changes", { ...witnessed, path: "readme.txt" }),
        params,
      )
    ).status,
  ).toBe(409);
  expect(git(checkout, "diff", "--cached", "--name-status")).toBe(initialIndex);
  expect(blobPersisted()).toBe(false);
});
