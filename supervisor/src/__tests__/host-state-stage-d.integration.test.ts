import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { expect, it } from "vitest";

import { HOST_STATE_FILE, HOST_STATE_SCHEMA_VERSION, openHostState } from "../host-state";
import { removeIsolationStoreSchema } from "./_fixtures/legacy-host-state";

it("upgrades a main-line host store and reopens the same identity and assignment fence", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-stage-d-host-"));
  const stateDir = join(root, "host-state");
  try {
    const existing = openHostState({ stateDir });
    const hostKey = existing.hostKey;
    existing.setFence("run", "assignment", 1);
    const workspacePath = join(root, "retained-workspace");
    await mkdir(workspacePath);
    const dirtyFile = join(workspacePath, "dirty.txt");
    execFileSync("git", ["-C", workspacePath, "init", "-q"]);
    await writeFile(dirtyFile, "staged version\n");
    execFileSync("git", ["-C", workspacePath, "add", "--", "dirty.txt"]);
    const dirtyBytes = Buffer.from(
      "unsaved changes from the retained workspace\n",
    );
    await writeFile(dirtyFile, dirtyBytes);
    const digest = (bytes: Buffer) =>
      createHash("sha256").update(bytes).digest("hex");
    const workspace = {
      id: "ws_" + "a".repeat(32),
      runId: "run",
      projectSlug: "stage-d-upgrade",
      kind: "directory",
      path: workspacePath,
      realPath: workspacePath,
      repoPath: null,
      runDir: join(root, "run"),
      contextMounts: null,
      adoptedAt: new Date().toISOString(),
      releasedAt: null,
    };
    existing.insertWorkspace(workspace);
    const originalWorkspace = existing.getWorkspace(workspace.id);
    expect(originalWorkspace).toMatchObject(workspace);
    existing.close();
    using predecessor = new DatabaseSync(join(stateDir, HOST_STATE_FILE));
    removeIsolationStoreSchema(predecessor);
    predecessor.exec(
      "DROP TABLE IF EXISTS host_channel_state; DROP TABLE IF EXISTS host_project_bindings; PRAGMA user_version=23;",
    );

    const upgraded = openHostState({ stateDir });
    const storeId = upgraded.storeId;
    expect(storeId).toMatch(/^[a-f0-9-]{36}$/);
    expect(upgraded.hostKey).toBe(hostKey);
    expect(upgraded.getFence("run")).toMatchObject({
      assignmentId: "assignment",
      epoch: 1,
    });
    upgraded.close();

    const reopened = openHostState({ stateDir });
    expect(reopened.storeId).toBe(storeId);
    expect(reopened.hostKey).toBe(hostKey);
    expect(reopened.getWorkspace(workspace.id)).toEqual(originalWorkspace);
    expect(digest(await readFile(dirtyFile))).toBe(digest(dirtyBytes));
    expect(
      execFileSync("git", ["-C", workspacePath, "status", "--short"], {
        encoding: "utf8",
      }),
    ).toContain("AM dirty.txt");
    reopened.close();

    expect(predecessor.prepare("PRAGMA user_version").get()).toEqual({
      user_version: HOST_STATE_SCHEMA_VERSION,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("installs and tombstones current approved sources without reviving withdrawn revisions", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "maister-stage-d-bindings-"));
  try {
    const original = openHostState({ stateDir });
    const storeId = original.storeId;
    original.close();
    using predecessor = new DatabaseSync(join(stateDir, HOST_STATE_FILE));
    removeIsolationStoreSchema(predecessor);
    predecessor.exec("DROP TABLE IF EXISTS host_project_bindings; PRAGMA user_version=24;");

    const binding = {
      kind: "install",
      projectId: "project-a",
      repositoryId: "project-a",
      sourceRevision: "2",
      revision: "1",
      digest: "a".repeat(64),
      locator: "https://git.example.test/team/main.git",
      ref: "refs/heads/main",
    } as const;
    const host = openHostState({ stateDir });
    expect(host.storeId).toBe(storeId);
    expect(host.applyProjectBinding(binding)).toBe("applied");
    expect(host.applyProjectBinding(binding)).toBe("replayed");
    expect(host.applyProjectBinding({ ...binding, digest: "b".repeat(64) })).toBe("conflict");
    expect(host.getProjectRepository("project-a")).toBe(binding.locator);
    host.close();

    const resumed = openHostState({ stateDir });
    expect(resumed.getProjectRepository("project-a")).toBe(binding.locator);
    const withdrawal = {
      kind: "remove",
      projectId: binding.projectId,
      repositoryId: binding.repositoryId,
      revision: binding.revision,
      digest: binding.digest,
    } as const;
    expect(resumed.applyProjectBinding(withdrawal)).toBe("applied");
    expect(resumed.applyProjectBinding(withdrawal)).toBe("replayed");
    expect(resumed.getProjectRepository("project-a")).toBeUndefined();
    expect(resumed.applyProjectBinding(binding)).toBe("stale");
    expect(resumed.applyProjectBinding({ ...binding, revision: "2" })).toBe("applied");
    expect(resumed.applyProjectBinding(withdrawal)).toBe("stale");
    expect(resumed.getProjectRepository("project-a")).toBe(binding.locator);
    resumed.close();
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

it("refuses the divergent isolation v23 marker before changing the file", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "maister-stage-d-foreign-"));
  try {
    const existing = openHostState({ stateDir });
    existing.close();
    using predecessor = new DatabaseSync(join(stateDir, HOST_STATE_FILE));
    removeIsolationStoreSchema(predecessor);
    predecessor.exec(`
      DROP TABLE IF EXISTS host_channel_state;
      CREATE TABLE operation_workload_terminals (operation_id TEXT PRIMARY KEY);
      INSERT INTO operation_workload_terminals VALUES ('retained');
      PRAGMA user_version=23;
    `);

    expect(() => openHostState({ stateDir })).toThrow(
      /unsupported host state schema fingerprint/u,
    );
    expect(predecessor.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 23,
    });
    expect(
      predecessor
        .prepare("SELECT operation_id FROM operation_workload_terminals")
        .all(),
    ).toEqual([{ operation_id: "retained" }]);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

it("upgrades populated v25 process ownership and refuses missing Windows Job tokens", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "maister-stage-d-owners-"));
  try {
    openHostState({ stateDir }).close();
    using db = new DatabaseSync(join(stateDir, HOST_STATE_FILE));
    removeIsolationStoreSchema(db);
    db.exec(`
      ALTER TABLE session_process_obligations DROP COLUMN process_owner_token;
      ALTER TABLE session_process_obligations DROP COLUMN process_owner_kind;
      INSERT INTO session_process_obligations(command_id, run_id, assignment_id, epoch, phase, registered_at)
        VALUES ('prior','run','assignment',1,'unproven',CURRENT_TIMESTAMP);
      PRAGMA user_version=25;`);
    openHostState({ stateDir }).close();
    const row = db.prepare("SELECT process_owner_kind, process_owner_token FROM session_process_obligations").get();
    expect(row).toEqual({ process_owner_kind: "posix_pgid", process_owner_token: null });
    const update = db.prepare("UPDATE session_process_obligations SET process_owner_kind='win32_job',process_owner_token=?");
    expect(() => update.run(null)).toThrow(/CHECK constraint/u);
    expect(() => update.run("g".repeat(32))).toThrow(/CHECK constraint/u);
    update.run("f".repeat(32));
    removeIsolationStoreSchema(db);
    db.exec("PRAGMA user_version=26");
    openHostState({ stateDir }).close();
    expect(db.prepare("SELECT process_owner_token FROM session_process_obligations").get())
      .toEqual({ process_owner_token: "f".repeat(32) });
    expect(() => update.run(null)).toThrow(/CHECK constraint/u);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});
