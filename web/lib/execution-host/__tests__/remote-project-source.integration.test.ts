import type { Db } from "@/lib/execution-host/db";

import { createHash, randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  executionCommands,
  executionHostEnrollments,
  executionHostProjectGrants,
  executionHosts,
  projects,
  users,
  workspaces,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { reserveHostWorkspace } from "@/lib/execution-host/workspace-preparation";
import { getProjectDirectory } from "@/lib/queries/project-directory";
import { getRunDetail } from "@/lib/queries/run";
import { seedRun } from "@/test-support/execution-host-seed";
import {
  closeTestPool,
  createTestPool,
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "remote_project_source",
  });
  await declareCurrentTestDatabaseWriter(database);
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

const locator = "https://example.org/org/worker.git";
const digest = (url: string) => createHash("sha256").update(url).digest("hex");

function remoteProject() {
  const id = randomUUID();

  return {
    id,
    slug: "repo-" + id,
    name: "Remote",
    taskKey: "P" + id.slice(0, 6).toUpperCase(),
    sourceKind: "remote",
    repoUrl: locator,
    sourceLocatorDigest: digest(locator),
    repoPath: null,
  } satisfies typeof projects.$inferInsert;
}

it("IT-RPS-01 reads the directory and historical Run without a Web path", async () => {
  const { db } = database;
  const project = remoteProject();

  await db.insert(projects).values([project, remoteProject()]);
  const runId = await seedRun(db, {
    projectId: project.id,
    runKind: "flow",
    status: "Done",
  });

  expect(
    await getProjectDirectory(project.id, { includePurpose: true }),
  ).toMatchObject({
    project: { id: project.id },
    purpose: null,
  });
  expect(await getRunDetail(runId)).toMatchObject({
    projectId: project.id,
    projectRepoPath: null,
    worktreePath: null,
    parentRepoPath: null,
  });
  await expect(
    db
      .update(projects)
      .set({ repoPath: "/tmp/wrong" })
      .where(eq(projects.id, project.id)),
  ).rejects.toMatchObject({
    cause: { constraint: "projects_source_kind_shape_ck" },
  });
  await expect(
    db
      .update(projects)
      .set({ sourceLocatorDigest: "a".repeat(64) })
      .where(eq(projects.id, project.id)),
  ).rejects.toMatchObject({
    cause: { constraint: "remote_project_source_locator" },
  });
  const next = locator + ".other";
  const [replaced] = await db
    .update(projects)
    .set({
      repoUrl: next,
      sourceLocatorDigest: digest(next),
      mainBranch: "next",
    })
    .where(eq(projects.id, project.id))
    .returning();

  expect(replaced.executionHostSourceRevision).toBe(1n);
  await expect(
    db
      .update(projects)
      .set({
        sourceKind: "local",
        repoPath: "/tmp/invalid",
        sourceLocatorDigest: null,
      })
      .where(eq(projects.id, project.id)),
  ).rejects.toMatchObject({
    cause: { constraint: "project_source_kind_immutable" },
  });
});

it("IT-EDGE-RPS-01 refuses an undeclared writer on a separate connection", async () => {
  const sibling = createTestPool({ connectionString: database.databaseUrl });

  try {
    const saved = remoteProject();

    await database.db.insert(projects).values(saved);
    await expect(
      sibling.query("UPDATE projects SET name='rename' WHERE id=$1", [
        saved.id,
      ]),
    ).rejects.toMatchObject({
      constraint: "remote_project_source_writer_required",
    });
    await expect(
      sibling.query("DELETE FROM projects WHERE id=$1", [saved.id]),
    ).rejects.toMatchObject({
      constraint: "remote_project_source_writer_required",
    });
    await expect(
      sibling.query(
        "INSERT INTO project_registration_tombstones(actor_key_digest,actor_intent_digest,canonical_digest,replay_until) VALUES ($1,$2,$3,now())",
        [digest(saved.id), digest(saved.slug), digest(saved.taskKey)],
      ),
    ).rejects.toMatchObject({
      constraint: "remote_project_ops_writer_required",
    });
    const { id, slug, taskKey, sourceLocatorDigest } = remoteProject();

    await expect(
      sibling.query(
        "INSERT INTO projects(id, slug, task_key, name, source_kind, repo_url, source_locator_digest) VALUES ($1,$2,$3,'remote','remote',$4,$5)",
        [id, slug, taskKey, locator, sourceLocatorDigest],
      ),
    ).rejects.toMatchObject({
      constraint: "remote_project_source_writer_required",
    });
  } finally {
    await closeTestPool(sibling);
  }
});

it("IT-RPS-11 refuses retry without a sealed preparation witness", async () => {
  const { db } = database;
  const project = remoteProject();

  await db.insert(projects).values(project);
  const id = await seedRun(db, {
    projectId: project.id,
    runKind: "agent",
    agentWorkspace: "worktree",
    status: "Crashed",
  });
  const result = await db.execute(
    sql`SELECT project_worktree_retry_source(${id}) AS witness`,
  );

  expect(result.rows[0]).toEqual({ witness: null });
});

it.each(["worktree", "repo_read"] as const)(
  "IT-RPS-11 verifies the original %s host preparation across source replacement",
  async (agentWorkspace) => {
    const { db } = database;
    const project = remoteProject();
    const userId = randomUUID();
    const hostId = randomUUID();
    const storeId = randomUUID();

    await db.insert(projects).values(project);
    await db
      .insert(users)
      .values({ id: userId, email: userId + "@maister.local", role: "admin" });
    const host = await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      const [host] = await tx
        .insert(executionHosts)
        .values({
          id: hostId,
          hostKey: "eh_" + hostId.replaceAll("-", ""),
          kind: "outbound",
          displayName: "Source owner",
          transport: { kind: "outbound" },
        })
        .returning();

      await tx
        .insert(executionHostEnrollments)
        .values({ hostId, storeId, instanceId: randomUUID() });
      await tx.insert(executionHostProjectGrants).values({
        hostId,
        projectId: project.id,
        repositoryId: project.id,
        revision: 1n,
        approvedByUserId: userId,
        sourceRevision: "0",
        bindingDigest: digest(hostId),
        appliedAt: new Date(),
        bindingAckGeneration: 1n,
        bindingAckAction: "install",
      });

      return host;
    });
    const runId = await seedRun(db, {
      projectId: project.id,
      runKind: "agent",
      agentWorkspace,
      status: "Pending",
    });
    const commit = "c".repeat(40);
    const mode =
      agentWorkspace === "worktree" ? "ownWorktree" : "readOnlyCheckout";
    const owner: Db = db;
    const id = await owner.transaction(async (tx) => {
      const assignment = await mintAssignment(tx, {
        runId,
        hostId,
        reason: "launch",
      });

      return reserveHostWorkspace(
        tx,
        { host, assignment },
        {
          projectId: project.id,
          branch: "feature/test",
          baseCommit: commit,
          baseBranch: "main",
        },
        {
          mode,
          repositoryId: project.id,
          commit,
          inputDigest: digest("inputs"),
        },
      );
    });
    const read = async () => {
      const result = await db.execute(
        sql`SELECT ${
          agentWorkspace === "worktree"
            ? sql`project_worktree_retry_source(${runId})`
            : sql`project_readonly_retry_source(${runId})`
        } AS witness`,
      );

      return result.rows[0].witness;
    };

    expect(await read()).toBeNull();
    const handle = "ws_" + randomUUID().replaceAll("-", "");

    await db
      .update(workspaces)
      .set({ executionWorkspaceId: handle })
      .where(eq(workspaces.id, id));
    await db
      .update(executionCommands)
      .set({
        state: "succeeded",
        transportState: "acknowledged",
        completedAt: new Date(),
        result: {
          workspace: { handle, generation: 1, observedCommit: commit, mode },
        },
      })
      .where(eq(executionCommands.targetSessionId, id));
    const proof = await read();

    expect(proof).toMatchObject({
      repositorySha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      preparation: {
        version: 1,
        projectId: project.id,
        hostId,
        storeId,
        generation: 1,
        sourceRevision: "0",
        sourceDigest: digest(locator),
        commit,
        grantRevision: "1",
        bindingDigest: digest(hostId),
      },
    });
    await expect(
      db
        .update(workspaces)
        .set({ preparationSource: {} })
        .where(eq(workspaces.id, id)),
    ).rejects.toMatchObject({
      cause: { constraint: "project_preparation_source_owned" },
    });
    await db
      .update(projects)
      .set({ mainBranch: "reviewed" })
      .where(eq(projects.id, project.id));
    expect(await read()).toBeNull();
    const [grant] = await db
      .select()
      .from(executionHostProjectGrants)
      .where(eq(executionHostProjectGrants.projectId, project.id));

    expect(grant.revokedAt).toBeInstanceOf(Date);
  },
);
