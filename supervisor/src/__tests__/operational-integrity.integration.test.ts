import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import {
  computeIntegrityLimitsDigest,
  parseWorkspaceIntegrityResult,
  type IntegrityLimitsSnapshot,
  type WorkspaceIntegrityResult,
} from "../../../runtime/operational-workspace";
import { WORKSPACE_CONTEXT_INPUT } from "../../../runtime/workspace-context-input";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { openHostState, type HostState } from "../host-state";
import {
  operationalWorkspaceLockKey,
  prepareGitWorktree,
  prepareOwnedWorkspace,
  withOperationalResourceLocks,
  withRepositoryCache,
} from "../prepare-owned-workspace";
import { CONTROL_EVENT_MAX_BYTES } from "../runtime-limits";
import { SupervisorError } from "../types";
import {
  assertCanonicalDirectoryNoFollow,
  captureWorkspaceFileRoot,
  verifyWorkspaceFileRoot,
} from "../workspace-file-root";
import { packOperationalDiagnosticEvidence } from "../operational-evidence-pack";
import { RuntimeEventPublisher } from "../runtime-event-publisher";
import { RuntimeObjectRegistry } from "../runtime-objects";
import { WorkspaceRegistry } from "../workspace-registry";

import {
  bootHost,
  createBody,
  envelope,
  postJson,
  type BootedHost,
} from "./_fixtures/boot-host";

const roots: string[] = [];
const states: HostState[] = [];
const bootedHosts: BootedHost[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  }).trim();
}

async function createTempGitSource(
  root: string,
  name = "source",
): Promise<{
  sourceDir: string;
  commit: string;
}> {
  const sourceDir = join(root, name);

  await mkdir(sourceDir, { recursive: true });
  git(sourceDir, "init", "-q", "-b", "main");
  git(sourceDir, "config", "user.email", "fence@example.test");
  git(sourceDir, "config", "user.name", "Fence Test");
  await writeFile(join(sourceDir, "README.md"), "# fence fixture\n");
  git(sourceDir, "add", ".");
  git(sourceDir, "commit", "-qm", "initial");
  const commit = git(sourceDir, "rev-parse", "HEAD");

  return { sourceDir, commit };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const host of bootedHosts.splice(0)) {
    await host.stop();
  }
  for (const state of states.splice(0)) {
    state.close();
  }
  for (const dir of roots.splice(0)) {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      execFileSync("chmod", ["-R", "u+rwx", dir]);
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("supervisor operational workspace fencing, locks, and partial-prepare rollback", () => {
  it("IT-ROI-02 enforces 2-process canonical lock order, distinct storeId isolation, duplicate cache dedup, and hardened local repository caches", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "it-roi-02-locks-")),
    );

    roots.push(root);
    const managedRoot = join(root, "managed");

    await mkdir(managedRoot, { recursive: true });

    const { sourceDir: sourceA } = await createTempGitSource(root, "repo-a");
    const { sourceDir: sourceB } = await createTempGitSource(root, "repo-b");
    const primary = join(root, "ws-primary");
    const ctx1 = join(root, "ctx-1");
    const ctx2 = join(root, "ctx-2");
    const runtimeDir = join(root, "runtime");

    await Promise.all([
      mkdir(primary),
      mkdir(ctx1),
      mkdir(ctx2),
      mkdir(runtimeDir),
    ]);

    // 1. Distinct storeId non-collision for identical canonicalPath
    expect(operationalWorkspaceLockKey("store-a", primary)).not.toBe(
      operationalWorkspaceLockKey("store-b", primary),
    );
    let overlapConfirmed = false;
    let resolveHold!: () => void;
    const storeAHold = new Promise<void>((resolve) => {
      resolveHold = resolve;
    });
    let releaseHold!: () => void;
    const storeARelease = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const holdA = withOperationalResourceLocks(
      {
        managedRoot,
        storeId: "store-a",
        primaryPath: primary,
        waitMs: 5_000,
      },
      async () => {
        resolveHold();
        await storeARelease;
      },
    );

    await storeAHold;
    await withOperationalResourceLocks(
      {
        managedRoot,
        storeId: "store-b",
        primaryPath: primary,
        waitMs: 1_500,
      },
      async () => {
        overlapConfirmed = true;
      },
    );
    releaseHold();
    await holdA;
    expect(overlapConfirmed).toBe(true);

    // 2. Duplicate repositoryCacheSources and duplicate contextPaths do not self-deadlock
    const acquiredOrder: string[] = [];

    await withOperationalResourceLocks(
      {
        managedRoot,
        storeId: "store-a",
        repositoryCacheSources: [sourceB, sourceA, sourceB, sourceA],
        primaryPath: primary,
        contextPaths: [ctx2, ctx1, ctx2],
        runtimePath: runtimeDir,
        waitMs: 5_000,
      },
      async (locks) => {
        acquiredOrder.push(...locks.orderedLockPaths);
      },
    );
    expect(new Set(acquiredOrder).size).toBe(acquiredOrder.length);
    expect(acquiredOrder.length).toBe(6); // 2 unique caches + 1 primary + 2 unique contexts + 1 runtime

    // 3. Real 2-process serialization on the exact same canonical lock set with reversed input order
    const lockScript = `
      import { DatabaseSync } from "node:sqlite";
      const [mutexPath] = process.argv.slice(1);
      const db = new DatabaseSync(mutexPath);
      db.exec("PRAGMA busy_timeout = 0");
      db.exec("BEGIN IMMEDIATE");
      process.stdout.write("LOCKED\\n");
      process.stdin.resume();
      process.stdin.once("data", () => {
        db.exec("ROLLBACK");
        db.close();
        process.exit(0);
      });
    `;
    const firstLockMutex = `${acquiredOrder[0]}.mutex.sqlite`;
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", lockScript, firstLockMutex],
      {
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    await new Promise<void>((resolve, reject) => {
      child.stdout.once("data", (chunk) => {
        if (chunk.toString("utf8").includes("LOCKED")) resolve();
      });
      child.once("error", reject);
      child.once("exit", (code) =>
        reject(new Error(`lock holder exited early (${code})`)),
      );
    });

    // Attempting acquisition with short timeout returns CONFLICT / operation_busy
    await expect(
      withOperationalResourceLocks(
        {
          managedRoot,
          storeId: "store-a",
          repositoryCacheSources: [sourceA, sourceB],
          primaryPath: primary,
          contextPaths: [ctx1, ctx2],
          runtimePath: runtimeDir,
          waitMs: 150,
        },
        async () => "unreachable",
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "operation_busy" },
    });

    // Release child process lock -> parent acquires cleanly
    let parentEnteredAfterRelease = false;
    const parentWait = withOperationalResourceLocks(
      {
        managedRoot,
        storeId: "store-a",
        repositoryCacheSources: [sourceA, sourceB],
        primaryPath: primary,
        contextPaths: [ctx1, ctx2],
        runtimePath: runtimeDir,
        waitMs: 5_000,
      },
      async () => {
        parentEnteredAfterRelease = true;
      },
    );

    child.stdin.write("release\n");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    await parentWait;
    expect(parentEnteredAfterRelease).toBe(true);

    // 4. Hardened local-path withRepositoryCache still works under strict gitPolicy
    const cacheDir = await withRepositoryCache(
      sourceA,
      managedRoot,
      async (repoPath) => repoPath,
    );

    expect(cacheDir).toContain(workspaceEvidenceDigest(sourceA));
  }, 20_000);

  it("IT-EDGE-ROI-01 rejects symlink leaf, replaced ancestor, insteadOf rewrite, and rolls back orphan checkout/branch when assertOwner throws", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "it-edge-roi-01-")),
    );
    const outside = await realpath(
      await mkdtemp(join(tmpdir(), "it-edge-roi-01-out-")),
    );

    roots.push(root, outside);

    const { sourceDir, commit } = await createTempGitSource(root, "source");
    const runtimeRoot = join(root, "runtime");
    const stateDir = join(root, "state");

    await mkdir(runtimeRoot, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    // 1. Symlink leaf under managed root fails closed via O_NOFOLLOW
    const symlinkLeaf = join(root, "symlink-leaf");

    await symlink(outside, symlinkLeaf);
    await expect(
      assertCanonicalDirectoryNoFollow(symlinkLeaf, root),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "operational_preparation_path_unsafe" },
    });

    // 2. Replaced ancestor between prepare and lock fails closed
    const ancestorDir = join(root, "ancestor");

    await mkdir(ancestorDir);
    const capturedRoot = await captureWorkspaceFileRoot(ancestorDir);
    const moved = join(root, "ancestor-old");

    await rename(ancestorDir, moved);
    await mkdir(ancestorDir);
    await expect(verifyWorkspaceFileRoot(capturedRoot)).rejects.toThrow();

    // 3. Operator-configured HOME/.gitconfig insteadOf rewrite to an approved
    // file:// mirror succeeds (preserving Stage D and mirror host setups),
    // while repository-local insteadOf/pushInsteadOf/pushurl tampering inside
    // the private Git cache is rejected fail-closed before fetch.
    const operatorHome = join(root, "operator-home");
    const approvedLocator = "https://approved-mirror.example.test/org/repo.git";

    await mkdir(operatorHome, { recursive: true });
    await writeFile(
      join(operatorHome, ".gitconfig"),
      `[url "file://${sourceDir}"]\n\tinsteadOf = ${approvedLocator}\n`,
    );
    vi.stubEnv("HOME", operatorHome);
    const managedForMirror = join(root, "managed-mirror");

    await mkdir(managedForMirror, { recursive: true });
    const mirrorWorktree = join(root, "mirror-worktree");
    const preparedMirror = await prepareGitWorktree({
      source: approvedLocator,
      managedRoot: managedForMirror,
      workspacePath: mirrorWorktree,
      commit,
      assertOwner: () => {},
    });

    expect(preparedMirror.observedCommit).toBe(commit);
    vi.unstubAllEnvs();

    const evilSource = join(root, "evil-source");

    await createTempGitSource(root, "evil-source");
    const managedForRewrite = join(root, "managed-rewrite");

    await mkdir(managedForRewrite, { recursive: true });
    const rewriteCacheDir = await withRepositoryCache(
      sourceDir,
      managedForRewrite,
      async (repoPath) => repoPath,
    );

    execFileSync("git", [
      "-C",
      rewriteCacheDir,
      "config",
      "--local",
      `url.${evilSource}.insteadOf`,
      sourceDir,
    ]);
    await expect(
      withRepositoryCache(sourceDir, managedForRewrite, async () => "ok"),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "operational_preparation_path_unsafe" },
    });

    // Also reject repository-local pushInsteadOf rewrite inside the cache
    const managedForPush = join(root, "managed-push");

    await mkdir(managedForPush, { recursive: true });
    const pushCacheDir = await withRepositoryCache(
      sourceDir,
      managedForPush,
      async (repoPath) => repoPath,
    );

    execFileSync("git", [
      "-C",
      pushCacheDir,
      "config",
      "--local",
      `url.${evilSource}.pushInsteadOf`,
      sourceDir,
    ]);
    await expect(
      withRepositoryCache(sourceDir, managedForPush, async () => "ok"),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "operational_preparation_path_unsafe" },
    });

    // 4. assertOwner() throwing AFTER git worktree add atomically rolls back directory & registration
    const state = openHostState({
      stateDir,
      pinnedKey: `hk_${randomUUID().replace(/-/g, "")}`,
    });

    states.push(state);
    const registry = new WorkspaceRegistry({
      state,
      roots: [runtimeRoot],
      excludedRoots: [stateDir],
      runtimeRoot,
      logger: pino({ enabled: false }),
    });

    const runId = randomUUID();
    const commandId = randomUUID();
    const expectedPath = join(
      runtimeRoot,
      ".maister",
      "managed-workspaces",
      "runs",
      workspaceEvidenceDigest([runId, commandId]),
    );
    const cacheRepoPath = join(
      runtimeRoot,
      ".maister",
      "managed-workspaces",
      "repositories",
      workspaceEvidenceDigest(sourceDir),
    );

    let ownerCalls = 0;
    let sawWorktreeOnDisk = false;

    await expect(
      prepareOwnedWorkspace({
        request: {
          workspaceProtocol: 1,
          command: {
            id: commandId,
            kind: "workspace.prepare",
            issuedAt: new Date().toISOString(),
          },
          owner: {
            kind: "assignment",
            hostKey: state.hostKey,
            runId,
            assignmentId: randomUUID(),
            assignmentEpoch: 1,
          },
          payload: {
            mode: "ownWorktree",
            repositoryId: "source",
            commit,
            inputDigest: "1".repeat(64),
          },
        },
        source: sourceDir,
        state,
        registry,
        runtimeRoot,
        assertOwner: () => {
          ownerCalls += 1;
          // Calls 1..4 occur before `git worktree add`; call 5 runs AFTER creation (before adopt/record)
          if (ownerCalls >= 5) {
            sawWorktreeOnDisk = git(
              cacheRepoPath,
              "worktree",
              "list",
              "--porcelain",
            ).includes(expectedPath);
            throw new SupervisorError("FENCED", "assignment superseded", {
              details: { reason: "assignment_fenced" },
            });
          }
        },
        assertMayCreate: () => {},
      }),
    ).rejects.toMatchObject({
      code: "FENCED",
      details: { reason: "assignment_fenced" },
    });

    // Prove the worktree actually existed on disk before rollback removed it
    expect(sawWorktreeOnDisk).toBe(true);
    // Zero orphan checkout directory on disk
    await expect(lstat(expectedPath)).rejects.toMatchObject({ code: "ENOENT" });
    // Zero orphan worktree registration in cache repository
    const worktrees = git(cacheRepoPath, "worktree", "list", "--porcelain");

    expect(worktrees).not.toContain(expectedPath);
    // Zero active workspace row left in HostState
    expect(state.findWorkspaceByRealPath(runId, expectedPath)).toBeNull();

    // 4b. Hole 14: assertOwner() throwing AFTER `git worktree add -b` rolls back BOTH branch ref AND worktree atomically
    const branchRunId = randomUUID();
    const branchCmdId = randomUUID();
    const branchRef = `refs/heads/maister-op/${branchRunId}`;
    const branchExpectedPath = join(
      runtimeRoot,
      ".maister",
      "managed-workspaces",
      "runs",
      workspaceEvidenceDigest([branchRunId, branchCmdId]),
    );
    let branchOwnerCalls = 0;
    let sawBranchWorktreeOnDisk = false;
    let sawBranchRefOnDisk = false;

    await expect(
      prepareOwnedWorkspace({
        request: {
          workspaceProtocol: 1,
          command: {
            id: branchCmdId,
            kind: "workspace.prepare",
            issuedAt: new Date().toISOString(),
          },
          owner: {
            kind: "assignment",
            hostKey: state.hostKey,
            runId: branchRunId,
            assignmentId: randomUUID(),
            assignmentEpoch: 1,
          },
          payload: {
            mode: "ownWorktree",
            repositoryId: "source",
            commit,
            inputDigest: "2".repeat(64),
            branch: { ref: branchRef, exclusive: true },
          },
        },
        source: sourceDir,
        state,
        registry,
        runtimeRoot,
        assertOwner: () => {
          branchOwnerCalls += 1;
          if (branchOwnerCalls >= 5) {
            sawBranchWorktreeOnDisk = git(
              cacheRepoPath,
              "worktree",
              "list",
              "--porcelain",
            ).includes(branchExpectedPath);
            sawBranchRefOnDisk =
              git(
                cacheRepoPath,
                "for-each-ref",
                "--format=%(refname)",
                branchRef,
              ) === branchRef;
            throw new SupervisorError("FENCED", "assignment superseded", {
              details: { reason: "assignment_fenced" },
            });
          }
        },
        assertMayCreate: () => {},
      }),
    ).rejects.toMatchObject({
      code: "FENCED",
      details: { reason: "assignment_fenced" },
    });

    expect(sawBranchWorktreeOnDisk).toBe(true);
    expect(sawBranchRefOnDisk).toBe(true);
    await expect(lstat(branchExpectedPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(git(cacheRepoPath, "worktree", "list", "--porcelain")).not.toContain(
      branchExpectedPath,
    );
    expect(
      git(cacheRepoPath, "for-each-ref", "--format=%(refname)", branchRef),
    ).toBe("");
    expect(
      state.findWorkspaceByRealPath(branchRunId, branchExpectedPath),
    ).toBeNull();

    // 5. assertOwner() throwing AFTER emptyDirectory creation rolls back the directory too
    const emptyRunId = randomUUID();
    const emptyCmdId = randomUUID();
    const emptyPath = join(
      runtimeRoot,
      ".maister",
      "managed-workspaces",
      "runs",
      workspaceEvidenceDigest([emptyRunId, emptyCmdId]),
    );
    let emptyOwnerCalls = 0;

    await expect(
      prepareOwnedWorkspace({
        request: {
          workspaceProtocol: 1,
          command: {
            id: emptyCmdId,
            kind: "workspace.prepare",
            issuedAt: new Date().toISOString(),
          },
          owner: {
            kind: "assignment",
            hostKey: state.hostKey,
            runId: emptyRunId,
            assignmentId: randomUUID(),
            assignmentEpoch: 1,
          },
          payload: {
            mode: "emptyDirectory",
            inputDigest: "2".repeat(64),
          },
        },
        source: null,
        state,
        registry,
        runtimeRoot,
        assertOwner: () => {
          emptyOwnerCalls += 1;
          if (emptyOwnerCalls >= 2) {
            throw new SupervisorError("FENCED", "assignment superseded", {
              details: { reason: "assignment_fenced" },
            });
          }
        },
        assertMayCreate: () => {},
      }),
    ).rejects.toMatchObject({
      code: "FENCED",
      details: { reason: "assignment_fenced" },
    });
    await expect(lstat(emptyPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(state.findWorkspaceByRealPath(emptyRunId, emptyPath)).toBeNull();
  }, 20_000);
});

function makeLimits(
  overrides: {
    maxSizeMiB?: number;
    maxDurationSeconds?: number;
    maxEntries?: number;
    expiresAt?: string;
  } = {},
): IntegrityLimitsSnapshot {
  const base = {
    maxSizeMiB: overrides.maxSizeMiB ?? 128,
    maxDurationSeconds: overrides.maxDurationSeconds ?? 60,
    maxEntries: overrides.maxEntries ?? 10_000,
    worktreeConfigBytes: 1_048_576 as const,
    provenance: {
      maxSizeMiB: "default" as const,
      maxDurationSeconds: "default" as const,
      maxEntries: "default" as const,
    },
    expiresAt:
      overrides.expiresAt ?? new Date(Date.now() + 5 * 60 * 1000).toISOString(),
  };

  return { ...base, digest: computeIntegrityLimitsDigest(base) };
}

async function waitForWorkspaceReceipt(
  host: BootedHost,
  commandId: string,
  timeoutMs = 10_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const res = await fetch(`${host.url}/v1/commands/${commandId}`, {
      headers: { [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey },
    });

    if (res.status === 200) {
      const body = (await res.json()) as Record<string, unknown>;

      if (body.phase !== "accepted") return body;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for command receipt ${commandId}`);
}

async function sealObjectForRun(
  host: BootedHost,
  owner: {
    hostKey: string;
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
  },
  kind: "capability_profile" | "capability_instructions" | "attachment",
  content: string,
  logicalName: string,
): Promise<{ objectId: string; sha256: string }> {
  const objectId = randomUUID();
  const sha256 = createHash("sha256").update(content).digest("hex");
  const reserve = await postJson(
    `${host.url}/runtime-objects`,
    envelope(
      "runtime_object.reserve",
      {
        hostKey: owner.hostKey,
        runId: owner.runId,
        assignmentId: owner.assignmentId,
        assignmentEpoch: owner.assignmentEpoch,
      },
      {
        objectId,
        kind,
        logicalName,
        mimeType:
          kind === "capability_profile" ? "application/json" : "text/plain",
        sizeBytes: Buffer.byteLength(content),
        sha256,
        generation: 1,
        retentionClass: "run",
      },
    ),
  );

  expect(reserve.status).toBe(201);
  const upload = await fetch(
    `${host.url}/runtime-objects/${objectId}/content`,
    {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(Buffer.byteLength(content)),
        "content-digest": `sha-256=:${Buffer.from(sha256, "hex").toString("base64")}:`,
        "x-maister-command-id": randomUUID(),
        "x-maister-command-issued-at": new Date().toISOString(),
        "x-maister-assignment-id": owner.assignmentId,
        "x-maister-assignment-epoch": String(owner.assignmentEpoch),
        "x-maister-object-generation": "1",
        "x-maister-sha256": sha256,
      },
      body: content,
    },
  );

  expect(upload.status).toBe(200);

  return { objectId, sha256 };
}

function postAddressed(
  host: BootedHost,
  path: string,
  body: unknown,
): Promise<Response> {
  return fetch(`${host.url}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
    },
    body: JSON.stringify(body),
  });
}

async function prepareHostWorkspace(
  host: BootedHost,
  owner: {
    kind: "assignment";
    hostKey: string;
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
  },
  payload:
    | { mode: "emptyDirectory"; inputDigest: string }
    | {
        mode: "readOnlyCheckout" | "ownWorktree";
        repositoryId: string;
        commit: string;
        inputDigest: string;
      },
): Promise<{ handle: string; generation: number; realPath: string }> {
  const cmdId = randomUUID();
  const res = await postAddressed(host, "/v1/workspaces/prepare", {
    workspaceProtocol: 1,
    command: {
      id: cmdId,
      kind: "workspace.prepare",
      issuedAt: new Date().toISOString(),
    },
    owner,
    payload,
  });

  expect(res.status).toBe(202);
  const receipt = await waitForWorkspaceReceipt(host, cmdId);

  expect(receipt.phase).toBe("completed");
  const ws = (
    receipt.result as { workspace: { handle: string; generation: number } }
  ).workspace;
  const row = host.hostState.getWorkspace(ws.handle);

  expect(row).not.toBeNull();

  return {
    handle: ws.handle,
    generation: ws.generation,
    realPath: row!.realPath,
  };
}

describe("supervisor operational integrity capture, advance, and verify endpoints", () => {
  it("IT-ROI-05 captures gen 0 baseline, advances gen 0->1 with inputs and context repos, rejects tampering and CAS conflicts, and bounds outbox events to 16 KiB", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "it-roi-05-")));

    roots.push(root);
    const { sourceDir: primaryRepo, commit: primaryCommit } =
      await createTempGitSource(root, "primary-repo");
    const { sourceDir: ctxRepo, commit: ctxCommit } = await createTempGitSource(
      root,
      "ctx-repo",
    );

    vi.stubEnv(
      "MAISTER_WORKSPACE_REPOSITORIES",
      JSON.stringify({ "proj-primary": primaryRepo, "proj-ctx": ctxRepo }),
    );
    const host = await bootHost({ runtimeRoot: join(root, "runtime") });

    bootedHosts.push(host);

    const inputDigest = "a".repeat(64);
    const owner = {
      kind: "assignment" as const,
      hostKey: host.hostState.hostKey,
      runId: "run-roi-05-git",
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    };

    // 1. Prepare readOnlyCheckout workspace
    const ws = await prepareHostWorkspace(host, owner, {
      mode: "readOnlyCheckout",
      repositoryId: "proj-primary",
      commit: primaryCommit,
      inputDigest,
    });

    // 2. Capture gen 0 with mismatched expectedHead -> verdict: changed, NO snapshot saved
    const badHeadCmdId = randomUUID();
    const badHeadRes = await fetch(
      `${host.url}/v1/workspaces/${ws.handle}/integrity/capture`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          command: {
            id: badHeadCmdId,
            kind: "workspace.integrity.capture",
            issuedAt: new Date().toISOString(),
          },
          owner,
          payload: {
            workspaceGeneration: ws.generation,
            stage: "capture",
            attempt: 1,
            expectedHead: "0".repeat(40),
            ownedBranchRef: null,
            limits: makeLimits(),
          },
        }),
      },
    );

    expect(badHeadRes.status).toBe(202);
    expect(badHeadRes.headers.get("location")).toBe(
      `/v1/commands/${badHeadCmdId}`,
    );
    const badHeadReceipt = await waitForWorkspaceReceipt(host, badHeadCmdId);

    expect(badHeadReceipt.phase).toBe("completed");
    const badHeadResult = parseWorkspaceIntegrityResult(badHeadReceipt.result);

    expect(badHeadResult.verdict).toBe("changed");
    expect(badHeadResult.reasonCodes).toContain("operational_history_changed");
    expect(
      host.hostState.operationalIntegrity.listSnapshotsForWorkspace(ws.handle),
    ).toHaveLength(0);

    // 3. Clean capture gen 0
    const captureCmdId = randomUUID();
    const captureRes = await fetch(
      `${host.url}/v1/workspaces/${ws.handle}/integrity/capture`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          command: {
            id: captureCmdId,
            kind: "workspace.integrity.capture",
            issuedAt: new Date().toISOString(),
          },
          owner,
          payload: {
            workspaceGeneration: ws.generation,
            stage: "capture",
            attempt: 2,
            expectedHead: primaryCommit,
            ownedBranchRef: null,
            limits: makeLimits(),
          },
        }),
      },
    );

    expect(captureRes.status).toBe(202);
    const captureReceipt = await waitForWorkspaceReceipt(host, captureCmdId);

    expect(captureReceipt.phase).toBe("completed");
    const captureResult = parseWorkspaceIntegrityResult(captureReceipt.result);

    expect(captureResult.verdict).toBe("clean");
    expect(captureResult.generation).toBe(0);
    expect(captureResult.head).toBe(primaryCommit);
    expect(captureResult.snapshotId).toBeTruthy();
    expect(
      Buffer.byteLength(JSON.stringify(captureResult), "utf8"),
    ).toBeLessThanOrEqual(CONTROL_EVENT_MAX_BYTES);

    // Verify private snapshot is outside workspace root
    const snapshots =
      host.hostState.operationalIntegrity.listSnapshotsForWorkspace(ws.handle);

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.generation).toBe(0);

    // 4. Materialize sealed inputs + context repository
    const instructionsObj = await sealObjectForRun(
      host,
      owner,
      "capability_instructions",
      "# Triager rules\n",
      "instructions.md",
    );
    const contextDecl = [
      {
        stepId: "triage",
        repositoryId: "proj-ctx",
        slug: "ctx-repo",
        ref: "refs/heads/main",
        declaredRef: "main",
        commit: ctxCommit,
      },
    ];
    const contextObj = await sealObjectForRun(
      host,
      owner,
      "attachment",
      JSON.stringify(contextDecl),
      "contexts.json",
    );
    const manifestJson = JSON.stringify({
      version: 1,
      workspaceInputDigest: inputDigest,
      files: [
        {
          path: "instructions.md",
          objectId: instructionsObj.objectId,
          sha256: instructionsObj.sha256,
        },
        {
          path: WORKSPACE_CONTEXT_INPUT,
          objectId: contextObj.objectId,
          sha256: contextObj.sha256,
        },
      ],
    });
    const manifestObj = await sealObjectForRun(
      host,
      owner,
      "capability_profile",
      manifestJson,
      "manifest.json",
    );
    const matCmdId = randomUUID();
    const matRes = await fetch(
      `${host.url}/v1/workspaces/${ws.handle}/materialization`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          owner,
          command: {
            id: matCmdId,
            kind: "workspace.materialize",
            issuedAt: new Date().toISOString(),
          },
          payload: {
            generation: ws.generation,
            manifestDigest: manifestObj.sha256,
            objects: [manifestObj, instructionsObj, contextObj],
          },
        }),
      },
    );

    expect(matRes.status).toBe(202);
    const matReceipt = await waitForWorkspaceReceipt(host, matCmdId);

    expect(matReceipt.phase).toBe("completed");

    const ctxDigest = workspaceEvidenceDigest([
      manifestObj.sha256,
      contextDecl[0],
    ]);

    // 5. Advance CAS failure with wrong expectedBaselineDigest
    const badCasCmdId = randomUUID();
    const badCasRes = await fetch(
      `${host.url}/v1/workspaces/${ws.handle}/integrity/advance`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          command: {
            id: badCasCmdId,
            kind: "workspace.integrity.advance",
            issuedAt: new Date().toISOString(),
          },
          owner,
          payload: {
            workspaceGeneration: ws.generation,
            stage: "advance",
            attempt: 1,
            expectedBaselineGeneration: 0,
            expectedBaselineDigest: "f".repeat(64),
            materializationDigest: manifestObj.sha256,
            contextMounts: [
              { ordinal: 0, digest: ctxDigest, expectedHead: ctxCommit },
            ],
            limits: makeLimits(),
          },
        }),
      },
    );

    expect(badCasRes.status).toBe(202);
    const badCasReceipt = await waitForWorkspaceReceipt(host, badCasCmdId);

    expect(badCasReceipt.phase).toBe("rejected");
    expect(
      (badCasReceipt.refusal as { code: string; details: { reason: string } })
        .details.reason,
    ).toBe("stale_workspace_generation");

    // 5b. Tampered sealed inputs on advance -> changed without advancing generation
    const runDir05 = join(
      await realpath(host.runtimeRoot),
      ".maister",
      "proj-primary",
      "runs",
      owner.runId,
    );
    const inputFile05 = join(
      runDir05,
      "inputs",
      manifestObj.sha256,
      "instructions.md",
    );

    await chmod(inputFile05, 0o644);
    await writeFile(inputFile05, "# tampered before advance\n");
    await chmod(inputFile05, 0o444);
    const badInputAdvId = randomUUID();
    const badInputAdvRes = await postAddressed(
      host,
      `/v1/workspaces/${ws.handle}/integrity/advance`,
      {
        workspaceProtocol: 1,
        command: {
          id: badInputAdvId,
          kind: "workspace.integrity.advance",
          issuedAt: new Date().toISOString(),
        },
        owner,
        payload: {
          workspaceGeneration: ws.generation,
          stage: "advance",
          attempt: 2,
          expectedBaselineGeneration: 0,
          expectedBaselineDigest: captureResult.baselineDigest,
          materializationDigest: manifestObj.sha256,
          contextMounts: [
            { ordinal: 0, digest: ctxDigest, expectedHead: ctxCommit },
          ],
          limits: makeLimits(),
        },
      },
    );

    expect(badInputAdvRes.status).toBe(202);
    const badInputAdvResult = parseWorkspaceIntegrityResult(
      (await waitForWorkspaceReceipt(host, badInputAdvId)).result,
    );

    expect(badInputAdvResult.verdict).toBe("changed");
    expect(badInputAdvResult.reasonCodes).toContain("workspace_input_changed");
    expect(
      host.hostState.operationalIntegrity.listSnapshotsForWorkspace(ws.handle),
    ).toHaveLength(1);
    await chmod(inputFile05, 0o644);
    await writeFile(inputFile05, "# Triager rules\n");
    await chmod(inputFile05, 0o444);

    // 5c. Wrong expectedHead on context mount during advance -> changed without advancing
    const badCtxAdvId = randomUUID();
    const badCtxAdvRes = await postAddressed(
      host,
      `/v1/workspaces/${ws.handle}/integrity/advance`,
      {
        workspaceProtocol: 1,
        command: {
          id: badCtxAdvId,
          kind: "workspace.integrity.advance",
          issuedAt: new Date().toISOString(),
        },
        owner,
        payload: {
          workspaceGeneration: ws.generation,
          stage: "advance",
          attempt: 3,
          expectedBaselineGeneration: 0,
          expectedBaselineDigest: captureResult.baselineDigest,
          materializationDigest: manifestObj.sha256,
          contextMounts: [
            { ordinal: 0, digest: ctxDigest, expectedHead: "1".repeat(40) },
          ],
          limits: makeLimits(),
        },
      },
    );

    expect(badCtxAdvRes.status).toBe(202);
    const badCtxAdvResult = parseWorkspaceIntegrityResult(
      (await waitForWorkspaceReceipt(host, badCtxAdvId)).result,
    );

    expect(badCtxAdvResult.verdict).toBe("changed");
    expect(badCtxAdvResult.reasonCodes).toContain(
      "operational_context_integrity_refused",
    );
    expect(
      host.hostState.operationalIntegrity.listSnapshotsForWorkspace(ws.handle),
    ).toHaveLength(1);

    // 6. Clean advance gen 0 -> 1 with sealed inputs + context mount
    const advanceCmdId = randomUUID();
    const advanceRes = await postAddressed(
      host,
      `/v1/workspaces/${ws.handle}/integrity/advance`,
      {
        workspaceProtocol: 1,
        command: {
          id: advanceCmdId,
          kind: "workspace.integrity.advance",
          issuedAt: new Date().toISOString(),
        },
        owner,
        payload: {
          workspaceGeneration: ws.generation,
          stage: "advance",
          attempt: 4,
          expectedBaselineGeneration: 0,
          expectedBaselineDigest: captureResult.baselineDigest,
          materializationDigest: manifestObj.sha256,
          contextMounts: [
            { ordinal: 0, digest: ctxDigest, expectedHead: ctxCommit },
          ],
          limits: makeLimits(),
        },
      },
    );

    expect(advanceRes.status).toBe(202);
    const advanceReceipt = await waitForWorkspaceReceipt(host, advanceCmdId);

    expect(advanceReceipt.phase).toBe("completed");
    const advanceResult = parseWorkspaceIntegrityResult(advanceReceipt.result);

    expect(advanceResult.verdict).toBe("clean");
    expect(advanceResult.generation).toBe(1);
    expect(advanceResult.materializationDigest).toBe(manifestObj.sha256);
    expect(advanceResult.contextVectorDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(
      host.hostState.operationalIntegrity.listSnapshotsForWorkspace(ws.handle),
    ).toHaveLength(3); // primary gen 0 + primary gen 1 + context[0] gen 1

    // 7. Dirty emptyDirectory on capture -> changed, no snapshot saved
    const emptyOwner = {
      kind: "assignment" as const,
      hostKey: host.hostState.hostKey,
      runId: "run-roi-05-empty",
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    };
    const emptyWs = await prepareHostWorkspace(host, emptyOwner, {
      mode: "emptyDirectory",
      inputDigest: "b".repeat(64),
    });

    await writeFile(join(emptyWs.realPath, "stray.txt"), "unwanted\n");
    const dirtyEmptyCmdId = randomUUID();
    const dirtyEmptyRes = await fetch(
      `${host.url}/v1/workspaces/${emptyWs.handle}/integrity/capture`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          command: {
            id: dirtyEmptyCmdId,
            kind: "workspace.integrity.capture",
            issuedAt: new Date().toISOString(),
          },
          owner: emptyOwner,
          payload: {
            workspaceGeneration: emptyWs.generation,
            stage: "capture",
            attempt: 1,
            expectedHead: null,
            ownedBranchRef: null,
            limits: makeLimits(),
          },
        }),
      },
    );

    expect(dirtyEmptyRes.status).toBe(202);
    const dirtyEmptyReceipt = await waitForWorkspaceReceipt(
      host,
      dirtyEmptyCmdId,
    );

    expect(dirtyEmptyReceipt.phase).toBe("completed");
    const dirtyEmptyResult = parseWorkspaceIntegrityResult(
      dirtyEmptyReceipt.result,
    );

    expect(dirtyEmptyResult.verdict).toBe("changed");
    expect(dirtyEmptyResult.reasonCodes).toContain(
      "operational_source_changed",
    );
    expect(dirtyEmptyResult.changedPaths).toContain("stray.txt");
    expect(
      host.hostState.operationalIntegrity.listSnapshotsForWorkspace(
        emptyWs.handle,
      ),
    ).toHaveLength(0);
  }, 30_000);

  it("IT-ROI-06 verifies read-only integrity across drift classes, enforces strict vs pre_prompt quiescence, refuses expired limits, and surfaces structured limit hits", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "it-roi-06-")));

    roots.push(root);
    const { sourceDir: primaryRepo, commit: primaryCommit } =
      await createTempGitSource(root, "primary-repo");

    await writeFile(join(primaryRepo, ".gitignore"), "ignored.bin\n");
    git(primaryRepo, "add", ".gitignore");
    git(primaryRepo, "commit", "-qm", "add gitignore");
    const headCommit = git(primaryRepo, "rev-parse", "HEAD");
    const { sourceDir: ctxRepo, commit: ctxCommit } = await createTempGitSource(
      root,
      "ctx-repo",
    );

    vi.stubEnv(
      "MAISTER_WORKSPACE_REPOSITORIES",
      JSON.stringify({ "proj-primary": primaryRepo, "proj-ctx": ctxRepo }),
    );
    const host = await bootHost({ runtimeRoot: join(root, "runtime") });

    bootedHosts.push(host);

    const inputDigest = "c".repeat(64);
    const owner = {
      kind: "assignment" as const,
      hostKey: host.hostState.hostKey,
      runId: "run-roi-06",
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    };

    const ws = await prepareHostWorkspace(host, owner, {
      mode: "ownWorktree",
      repositoryId: "proj-primary",
      commit: headCommit,
      inputDigest,
    });

    // Capture gen 0
    const capId = randomUUID();

    await fetch(`${host.url}/v1/workspaces/${ws.handle}/integrity/capture`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
      },
      body: JSON.stringify({
        workspaceProtocol: 1,
        command: {
          id: capId,
          kind: "workspace.integrity.capture",
          issuedAt: new Date().toISOString(),
        },
        owner,
        payload: {
          workspaceGeneration: ws.generation,
          stage: "capture",
          attempt: 1,
          expectedHead: headCommit,
          ownedBranchRef: null,
          limits: makeLimits(),
        },
      }),
    });
    const capResult = parseWorkspaceIntegrityResult(
      (await waitForWorkspaceReceipt(host, capId)).result,
    );

    expect(capResult.verdict).toBe("clean");

    // Materialize inputs + context
    const instructionsObj = await sealObjectForRun(
      host,
      owner,
      "capability_instructions",
      "# rules\n",
      "instructions.md",
    );
    const contextDecl = [
      {
        stepId: "op",
        repositoryId: "proj-ctx",
        slug: "ctx-repo",
        ref: "refs/heads/main",
        declaredRef: "main",
        commit: ctxCommit,
      },
    ];
    const contextObj = await sealObjectForRun(
      host,
      owner,
      "attachment",
      JSON.stringify(contextDecl),
      "contexts.json",
    );
    const manifestObj = await sealObjectForRun(
      host,
      owner,
      "capability_profile",
      JSON.stringify({
        version: 1,
        workspaceInputDigest: inputDigest,
        files: [
          {
            path: "instructions.md",
            objectId: instructionsObj.objectId,
            sha256: instructionsObj.sha256,
          },
          {
            path: WORKSPACE_CONTEXT_INPUT,
            objectId: contextObj.objectId,
            sha256: contextObj.sha256,
          },
        ],
      }),
      "manifest.json",
    );
    const matId = randomUUID();

    await fetch(`${host.url}/v1/workspaces/${ws.handle}/materialization`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
      },
      body: JSON.stringify({
        workspaceProtocol: 1,
        owner,
        command: {
          id: matId,
          kind: "workspace.materialize",
          issuedAt: new Date().toISOString(),
        },
        payload: {
          generation: ws.generation,
          manifestDigest: manifestObj.sha256,
          objects: [manifestObj, instructionsObj, contextObj],
        },
      }),
    });
    expect((await waitForWorkspaceReceipt(host, matId)).phase).toBe(
      "completed",
    );

    const ctxDigest = workspaceEvidenceDigest([
      manifestObj.sha256,
      contextDecl[0],
    ]);
    const contextMounts = [
      { ordinal: 0, digest: ctxDigest, expectedHead: ctxCommit },
    ];

    // Advance gen 0 -> 1
    const advId = randomUUID();

    await fetch(`${host.url}/v1/workspaces/${ws.handle}/integrity/advance`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
      },
      body: JSON.stringify({
        workspaceProtocol: 1,
        command: {
          id: advId,
          kind: "workspace.integrity.advance",
          issuedAt: new Date().toISOString(),
        },
        owner,
        payload: {
          workspaceGeneration: ws.generation,
          stage: "advance",
          attempt: 1,
          expectedBaselineGeneration: 0,
          expectedBaselineDigest: capResult.baselineDigest,
          materializationDigest: manifestObj.sha256,
          contextMounts,
          limits: makeLimits(),
        },
      }),
    });
    const advResult = parseWorkspaceIntegrityResult(
      (await waitForWorkspaceReceipt(host, advId)).result,
    );

    expect(advResult.verdict).toBe("clean");
    const snapshotCountBeforeVerify =
      host.hostState.operationalIntegrity.listSnapshotsForWorkspace(
        ws.handle,
      ).length;

    const runVerify = async (opts: {
      verifyPhase:
        | "pre_create"
        | "pre_prompt"
        | "post_checkpoint"
        | "pre_resume"
        | "terminal"
        | "cleanup";
      attempt: number;
      limits?: IntegrityLimitsSnapshot;
      ownerOverride?: unknown;
    }): Promise<{
      status: number;
      body: Record<string, unknown>;
      result?: WorkspaceIntegrityResult;
    }> => {
      const cmdId = randomUUID();
      const res = await fetch(
        `${host.url}/v1/workspaces/${ws.handle}/integrity/verify`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
          },
          body: JSON.stringify({
            workspaceProtocol: 1,
            command: {
              id: cmdId,
              kind: "workspace.integrity.verify",
              issuedAt: new Date().toISOString(),
            },
            owner: opts.ownerOverride ?? owner,
            payload: {
              workspaceGeneration: ws.generation,
              stage: "verify",
              verifyPhase: opts.verifyPhase,
              attempt: opts.attempt,
              expectedBaselineGeneration: 1,
              expectedBaselineDigest: advResult.baselineDigest,
              expectedHead: headCommit,
              ownedBranchRef: null,
              materializationDigest: manifestObj.sha256,
              contextVectorDigest: advResult.contextVectorDigest,
              contextMounts,
              limits: opts.limits ?? makeLimits(),
            },
          }),
        },
      );

      if (res.status !== 202) {
        return {
          status: res.status,
          body: (await res.json()) as Record<string, unknown>,
        };
      }
      const receipt = await waitForWorkspaceReceipt(host, cmdId);

      return {
        status: 202,
        body: receipt,
        result:
          receipt.phase === "completed"
            ? parseWorkspaceIntegrityResult(receipt.result)
            : undefined,
      };
    };

    // 1. Expired limits refused BEFORE scanning (409 operational_integrity_limits_expired)
    const expired = await runVerify({
      verifyPhase: "pre_create",
      attempt: 1,
      limits: makeLimits({
        expiresAt: new Date(Date.now() - 10_000).toISOString(),
      }),
    });

    expect(expired.status).toBe(409);
    expect((expired.body.details as { reason: string }).reason).toBe(
      "operational_integrity_limits_expired",
    );

    // 2. Limit exceeded -> indeterminate + WorkspaceIntegrityLimit
    const limited = await runVerify({
      verifyPhase: "pre_create",
      attempt: 2,
      limits: makeLimits({ maxEntries: 1 }),
    });

    expect(limited.result?.verdict).toBe("indeterminate");
    expect(limited.result?.reasonCodes).toContain(
      "operational_integrity_limit",
    );
    expect(limited.result?.integrityLimit?.limitAxis).toBe("entries");

    // 3. Quiescence split (Hole 2): start a real idle session for this run
    const createSessionRes = await postJson(
      `${host.url}/sessions`,
      envelope(
        "session.create",
        {
          hostKey: owner.hostKey,
          runId: owner.runId,
          assignmentId: owner.assignmentId,
          assignmentEpoch: owner.assignmentEpoch,
        },
        createBody(ws.handle),
      ),
    );

    expect(createSessionRes.status).toBe(201);
    const createdSession = createSessionRes.body as { sessionId: string };

    // Strict verify fails quiescence while session process is live
    const strictWhileLive = await runVerify({
      verifyPhase: "terminal",
      attempt: 3,
    });

    expect(strictWhileLive.result?.verdict).toBe("indeterminate");
    expect(strictWhileLive.result?.reasonCodes).toContain(
      "operational_execution_not_quiescent",
    );

    // pre_prompt SUCCEEDS on single idle live session!
    const prePromptIdle = await runVerify({
      verifyPhase: "pre_prompt",
      attempt: 4,
    });

    expect(prePromptIdle.result?.verdict).toBe("clean");

    // pre_prompt FAILS quiescence when activePromptCommandIds is non-empty!
    const liveEntry = host.registry.get(createdSession.sessionId);

    expect(liveEntry).toBeDefined();
    liveEntry!.record.activePromptCommandIds = new Set([randomUUID()]);
    const prePromptBusy = await runVerify({
      verifyPhase: "pre_prompt",
      attempt: 5,
    });

    expect(prePromptBusy.result?.verdict).toBe("indeterminate");
    expect(prePromptBusy.result?.reasonCodes).toContain(
      "operational_execution_not_quiescent",
    );
    delete liveEntry!.record.activePromptCommandIds;

    // Retire session so strict verify works again
    const delRes = await fetch(
      `${host.url}/sessions/${createdSession.sessionId}`,
      {
        method: "DELETE",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify(
          envelope(
            "session.delete",
            {
              hostKey: owner.hostKey,
              runId: owner.runId,
              assignmentId: owner.assignmentId,
              assignmentEpoch: owner.assignmentEpoch,
            },
            {},
          ),
        ),
      },
    );

    expect(delRes.status).toBe(204);

    // Retained owner with verifyPhase="cleanup" succeeds; with verifyPhase="terminal" fails 400
    const retainedOwner = {
      kind: "retained" as const,
      hostKey: owner.hostKey,
      runId: owner.runId,
      workspaceHandle: ws.handle,
      workspaceGeneration: ws.generation,
      claimId: randomUUID(),
      fence: 1,
      releasedAssignmentId: owner.assignmentId,
      releasedEpoch: owner.assignmentEpoch,
    };
    const badRetainedPhase = await runVerify({
      verifyPhase: "terminal",
      attempt: 6,
      ownerOverride: retainedOwner,
    });

    expect(badRetainedPhase.status).toBe(400);

    const goodRetainedCleanup = await runVerify({
      verifyPhase: "cleanup",
      attempt: 7,
      ownerOverride: retainedOwner,
    });

    expect(goodRetainedCleanup.result?.verdict).toBe("clean");

    // 4. Ignored binary file detected
    await writeFile(
      join(ws.realPath, "ignored.bin"),
      Buffer.from([0x00, 0x01, 0xfe, 0xff]),
    );
    const ignoredCheck = await runVerify({
      verifyPhase: "terminal",
      attempt: 8,
    });

    expect(ignoredCheck.result?.verdict).toBe("changed");
    expect(ignoredCheck.result?.reasonCodes).toContain(
      "operational_source_changed",
    );
    expect(ignoredCheck.result?.changedPaths).toContain("ignored.bin");
    await rm(join(ws.realPath, "ignored.bin"));

    // 5. Nested .git directory detected
    await mkdir(join(ws.realPath, "sub", ".git"), { recursive: true });
    await writeFile(
      join(ws.realPath, "sub", ".git", "HEAD"),
      "ref: refs/heads/x\n",
    );
    const nestedGitCheck = await runVerify({
      verifyPhase: "terminal",
      attempt: 9,
    });

    expect(nestedGitCheck.result?.verdict).toBe("changed");
    expect(nestedGitCheck.result?.reasonCodes).toContain(
      "operational_source_changed",
    );
    await rm(join(ws.realPath, "sub"), { recursive: true, force: true });

    // 6. Index-content drift detected (staged change then restored working tree)
    await writeFile(join(ws.realPath, "README.md"), "# staged drift\n");
    git(ws.realPath, "add", "README.md");
    await writeFile(join(ws.realPath, "README.md"), "# fence fixture\n");
    const indexCheck = await runVerify({
      verifyPhase: "terminal",
      attempt: 10,
    });

    expect(indexCheck.result?.verdict).toBe("changed");
    expect(indexCheck.result?.reasonCodes).toContain(
      "operational_index_changed",
    );
    git(ws.realPath, "reset", "-q", "HEAD", "--", "README.md");

    // 7. Tampered sealed inputs detected
    const runDir = join(
      await realpath(host.runtimeRoot),
      ".maister",
      "proj-primary",
      "runs",
      owner.runId,
    );
    const sealedInstructionPath = join(
      runDir,
      "inputs",
      manifestObj.sha256,
      "instructions.md",
    );

    await chmod(sealedInstructionPath, 0o644);
    await writeFile(sealedInstructionPath, "# tampered\n");
    await chmod(sealedInstructionPath, 0o444);
    const tamperedInputCheck = await runVerify({
      verifyPhase: "terminal",
      attempt: 11,
    });

    expect(tamperedInputCheck.result?.verdict).toBe("changed");
    expect(tamperedInputCheck.result?.reasonCodes).toContain(
      "workspace_input_changed",
    );
    // Restore sealed instruction
    await chmod(sealedInstructionPath, 0o644);
    await writeFile(sealedInstructionPath, "# rules\n");
    await chmod(sealedInstructionPath, 0o444);

    // 8. Tampered context repository detected
    const ctxDir = join(runDir, "context", ctxDigest);
    const ctxReadme = join(ctxDir, "README.md");

    await chmod(ctxReadme, 0o644);
    await writeFile(ctxReadme, "# context tampered\n");
    await chmod(ctxReadme, 0o444);
    const tamperedCtxCheck = await runVerify({
      verifyPhase: "terminal",
      attempt: 12,
    });

    expect(tamperedCtxCheck.result?.verdict).toBe("changed");
    expect(tamperedCtxCheck.result?.reasonCodes).toContain(
      "operational_context_integrity_refused",
    );
    await chmod(ctxReadme, 0o644);
    await writeFile(ctxReadme, "# fence fixture\n");
    await chmod(ctxReadme, 0o444);

    // 9. Commit-then-revert reflog drift detected even though tree & HEAD return to original
    await writeFile(join(ws.realPath, "tmp.txt"), "commit-revert\n");
    git(ws.realPath, "add", "tmp.txt");
    git(
      ws.realPath,
      "-c",
      "user.email=a@b.c",
      "-c",
      "user.name=A",
      "commit",
      "-qm",
      "temp",
    );
    git(ws.realPath, "reset", "--hard", headCommit);
    const reflogCheck = await runVerify({
      verifyPhase: "terminal",
      attempt: 13,
    });

    expect(reflogCheck.result?.verdict).toBe("changed");
    expect(reflogCheck.result?.reasonCodes).toContain(
      "operational_history_changed",
    );

    // Verify strictly read-only: snapshot count never changed across all verifies!
    expect(
      host.hostState.operationalIntegrity.listSnapshotsForWorkspace(ws.handle)
        .length,
    ).toBe(snapshotCountBeforeVerify);
    expect(primaryCommit).toBeTruthy();
  }, 45_000);

  it("IT-ROI-07 enforces commandId replay vs 409 CONFLICT, stale epoch 409 assignment_fenced, and V3 sibling-ref isolation", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "it-roi-07-")));

    roots.push(root);
    const { sourceDir: primaryRepo, commit: primaryCommit } =
      await createTempGitSource(root, "primary-repo");

    vi.stubEnv(
      "MAISTER_WORKSPACE_REPOSITORIES",
      JSON.stringify({ "proj-primary": primaryRepo }),
    );
    const host = await bootHost({ runtimeRoot: join(root, "runtime") });

    bootedHosts.push(host);

    const owner = {
      kind: "assignment" as const,
      hostKey: host.hostState.hostKey,
      runId: "run-roi-07",
      assignmentId: randomUUID(),
      assignmentEpoch: 2,
    };
    const ws = await prepareHostWorkspace(host, owner, {
      mode: "readOnlyCheckout",
      repositoryId: "proj-primary",
      commit: primaryCommit,
      inputDigest: "d".repeat(64),
    });

    // 1. Capture gen 0
    const capCmdId = randomUUID();
    const capBody = {
      workspaceProtocol: 1,
      command: {
        id: capCmdId,
        kind: "workspace.integrity.capture",
        issuedAt: new Date().toISOString(),
      },
      owner,
      payload: {
        workspaceGeneration: ws.generation,
        stage: "capture",
        attempt: 1,
        expectedHead: primaryCommit,
        ownedBranchRef: null,
        limits: makeLimits(),
      },
    };
    const first = await fetch(
      `${host.url}/v1/workspaces/${ws.handle}/integrity/capture`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify(capBody),
      },
    );

    expect(first.status).toBe(202);
    const firstReceipt = await waitForWorkspaceReceipt(host, capCmdId);
    const firstResult = parseWorkspaceIntegrityResult(firstReceipt.result);

    expect(firstResult.verdict).toBe("clean");

    // 2. Exact replay returns 202 + x-maister-command-replayed: true and identical receiptDigest
    const replay = await fetch(
      `${host.url}/v1/workspaces/${ws.handle}/integrity/capture`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify(capBody),
      },
    );

    expect(replay.status).toBe(202);
    expect(replay.headers.get("x-maister-command-replayed")).toBe("true");
    const replayReceipt = await waitForWorkspaceReceipt(host, capCmdId);

    expect(
      parseWorkspaceIntegrityResult(replayReceipt.result).receiptDigest,
    ).toBe(firstResult.receiptDigest);

    // 3. Same commandId with changed payload -> 409 CONFLICT command_digest_mismatch
    const conflict = await fetch(
      `${host.url}/v1/workspaces/${ws.handle}/integrity/capture`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          ...capBody,
          payload: { ...capBody.payload, attempt: 99 },
        }),
      },
    );

    expect(conflict.status).toBe(409);
    const conflictJson = (await conflict.json()) as {
      code: string;
      details: { reason: string };
    };

    expect(conflictJson.code).toBe("CONFLICT");
    expect(conflictJson.details.reason).toBe("command_digest_mismatch");

    // 4. Stale assignment epoch (< 2) -> 409 FENCED assignment_fenced
    const stale = await fetch(
      `${host.url}/v1/workspaces/${ws.handle}/integrity/capture`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          ...capBody,
          command: { ...capBody.command, id: randomUUID() },
          owner: { ...owner, assignmentId: randomUUID(), assignmentEpoch: 1 },
        }),
      },
    );

    expect(stale.status).toBe(409);
    const staleJson = (await stale.json()) as {
      code: string;
      details: { reason: string };
    };

    expect(staleJson.code).toBe("FENCED");
    expect(staleJson.details.reason).toBe("assignment_fenced");

    // 5. V3 sibling-ref isolation: create a sibling branch in the shared repository cache
    // and confirm verify still returns verdict === "clean"
    const wsRow = host.hostState.getWorkspace(ws.handle);

    expect(wsRow?.repoPath).toBeTruthy();
    git(wsRow!.repoPath!, "branch", "sibling-flow-branch", primaryCommit);

    // Materialize empty manifest so we can advance gen 0 -> 1 and verify
    const manifestObj = await sealObjectForRun(
      host,
      owner,
      "capability_profile",
      JSON.stringify({
        version: 1,
        workspaceInputDigest: "d".repeat(64),
        files: [],
      }),
      "manifest.json",
    );
    const matId = randomUUID();

    await fetch(`${host.url}/v1/workspaces/${ws.handle}/materialization`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
      },
      body: JSON.stringify({
        workspaceProtocol: 1,
        owner,
        command: {
          id: matId,
          kind: "workspace.materialize",
          issuedAt: new Date().toISOString(),
        },
        payload: {
          generation: ws.generation,
          manifestDigest: manifestObj.sha256,
          objects: [manifestObj],
        },
      }),
    });
    expect((await waitForWorkspaceReceipt(host, matId)).phase).toBe(
      "completed",
    );

    const advId = randomUUID();

    await fetch(`${host.url}/v1/workspaces/${ws.handle}/integrity/advance`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
      },
      body: JSON.stringify({
        workspaceProtocol: 1,
        command: {
          id: advId,
          kind: "workspace.integrity.advance",
          issuedAt: new Date().toISOString(),
        },
        owner,
        payload: {
          workspaceGeneration: ws.generation,
          stage: "advance",
          attempt: 1,
          expectedBaselineGeneration: 0,
          expectedBaselineDigest: firstResult.baselineDigest,
          materializationDigest: manifestObj.sha256,
          limits: makeLimits(),
        },
      }),
    });
    const advResult = parseWorkspaceIntegrityResult(
      (await waitForWorkspaceReceipt(host, advId)).result,
    );

    expect(advResult.verdict).toBe("clean");

    // Create ANOTHER sibling branch AFTER gen 1 advance, then verify
    git(wsRow!.repoPath!, "branch", "sibling-flow-branch-2", primaryCommit);
    const verifyId = randomUUID();
    const verifyRes = await fetch(
      `${host.url}/v1/workspaces/${ws.handle}/integrity/verify`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          command: {
            id: verifyId,
            kind: "workspace.integrity.verify",
            issuedAt: new Date().toISOString(),
          },
          owner,
          payload: {
            workspaceGeneration: ws.generation,
            stage: "verify",
            verifyPhase: "terminal",
            attempt: 1,
            expectedBaselineGeneration: 1,
            expectedBaselineDigest: advResult.baselineDigest,
            expectedHead: primaryCommit,
            ownedBranchRef: null,
            materializationDigest: manifestObj.sha256,
            limits: makeLimits(),
          },
        }),
      },
    );

    expect(verifyRes.status).toBe(202);
    const verifyResult = parseWorkspaceIntegrityResult(
      (await waitForWorkspaceReceipt(host, verifyId)).result,
    );

    expect(verifyResult.verdict).toBe("clean");
    expect(verifyResult.reasonCodes).toEqual([]);
  }, 30_000);

  it("T17 supervisor diagnostic_archive: seals dirty emptyDirectory via sealWorkspaceOutput, removes workspace and runDir subdirs on release, and rejects on budget/race without removing workspace", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "maister-t17-diag-")),
    );

    roots.push(root);
    const host = await bootHost({ runtimeRoot: join(root, "runtime") });

    bootedHosts.push(host);
    const runId = `run-${randomUUID().slice(0, 8)}`;
    const assignmentId = randomUUID();
    const owner = {
      kind: "assignment" as const,
      hostKey: host.hostState.hostKey,
      runId,
      assignmentId,
      assignmentEpoch: 1,
    };
    const inputDigest = "a".repeat(64);
    const prepCmdId = randomUUID();
    const prepRes = await fetch(`${host.url}/v1/workspaces/prepare`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
      },
      body: JSON.stringify({
        workspaceProtocol: 1,
        command: {
          id: prepCmdId,
          kind: "workspace.prepare",
          issuedAt: new Date().toISOString(),
        },
        owner,
        payload: { mode: "emptyDirectory", inputDigest },
      }),
    });

    expect(prepRes.status).toBe(202);
    const prepReceipt = await waitForWorkspaceReceipt(host, prepCmdId);

    expect(prepReceipt.phase).toBe("completed");
    const ws = (
      prepReceipt.result as {
        workspace: { handle: string; generation: number };
      }
    ).workspace;
    const wsRow = host.hostState.getWorkspace(ws.handle);

    expect(wsRow).toBeTruthy();

    // Dirty the emptyDirectory + create sealed read-only inputs, adapter-homes, and workload-results under runDir
    const dirtyContent = "agent-mutated-diagnostic-payload-canary-t17\n";

    await writeFile(join(wsRow!.realPath, "rogue.txt"), dirtyContent, "utf8");
    const inputsSubdir = join(wsRow!.runDir, "inputs", "b".repeat(64));

    await mkdir(inputsSubdir, { recursive: true });
    await writeFile(join(inputsSubdir, "instructions.md"), "# rules\n", "utf8");
    await chmod(join(inputsSubdir, "instructions.md"), 0o444);
    await chmod(inputsSubdir, 0o555);
    await mkdir(join(wsRow!.runDir, "adapter-homes", "c".repeat(64)), {
      recursive: true,
    });
    await writeFile(
      join(wsRow!.runDir, "adapter-homes", "c".repeat(64), "settings.json"),
      "{}",
      "utf8",
    );
    await mkdir(join(wsRow!.runDir, "workload-results"), { recursive: true });
    await writeFile(
      join(wsRow!.runDir, "workload-results", "out.txt"),
      "ok",
      "utf8",
    );

    const claimId = randomUUID();
    const preserveCmdId = randomUUID();
    const retainedOwner = {
      kind: "workspaceOperation" as const,
      hostKey: host.hostState.hostKey,
      workspaceHandle: ws.handle,
      workspaceGeneration: ws.generation,
      claimId,
      fence: 1,
    };

    const preserveRes = await fetch(
      `${host.url}/v1/workspaces/${ws.handle}/preserve`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          command: {
            id: preserveCmdId,
            kind: "workspace.preserve",
            issuedAt: new Date().toISOString(),
          },
          owner: retainedOwner,
          payload: {
            generation: ws.generation,
            disposition: "diagnostic_archive",
            quiescenceId: claimId,
          },
        }),
      },
    );

    expect(preserveRes.status).toBe(202);
    const preserveReceipt = await waitForWorkspaceReceipt(host, preserveCmdId);

    expect(preserveReceipt.phase).toBe("completed");
    const preserved = preserveReceipt.result as {
      disposition: string;
      diagnosticManifestId: string;
      evidenceObjectIds: string[];
      evidenceDigest: string;
      proof: string;
    };

    expect(preserved.disposition).toBe("diagnostic_archive");
    expect(preserved.evidenceObjectIds).toContain(
      preserved.diagnosticManifestId,
    );
    expect(preserved.evidenceObjectIds.length).toBeGreaterThanOrEqual(2);
    expect(preserved.evidenceDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(preserved.proof).toMatch(/^[a-f0-9]{64}$/);

    // Outbox must carry runtime_object.available events tagged with workspacePreserveCommandId
    const span = host.hostState.runtimeEventsAfter(
      host.hostState.getRuntimeEventStreamId(),
      null,
      200,
    );
    const diagEvents = span.filter((ev) => {
      const env = ev.envelope as {
        eventType?: string;
        runId?: string;
        payload?: Record<string, unknown>;
      };

      return (
        env.eventType === "runtime_object.available" &&
        env.runId === runId &&
        env.payload?.workspacePreserveCommandId === preserveCmdId
      );
    });

    expect(diagEvents.length).toBe(preserved.evidenceObjectIds.length);

    // Stage C Release with matching proof removes dirty emptyDirectory AND {runDir}/{inputs,adapter-homes,workload-results}
    const releaseCmdId = randomUUID();
    const releaseRes = await fetch(`${host.url}/v1/workspaces/${ws.handle}`, {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
      },
      body: JSON.stringify({
        workspaceProtocol: 1,
        command: {
          id: releaseCmdId,
          kind: "workspace.release",
          issuedAt: new Date().toISOString(),
        },
        owner: retainedOwner,
        payload: {
          generation: ws.generation,
          dispositionId: preserveCmdId,
          quiescenceId: claimId,
          disposition: "diagnostic_archive",
          proof: preserved.proof,
        },
      }),
    });

    expect(releaseRes.status).toBe(202);
    const releaseReceipt = await waitForWorkspaceReceipt(host, releaseCmdId);

    expect(releaseReceipt.phase).toBe("completed");
    expect(releaseReceipt.result).toMatchObject({
      disposition: "diagnostic_archive",
      removed: true,
      gitRegistration: "never_registered",
    });

    // Physical paths gone (including read-only 0o555 inputs subdir!)
    await expect(lstat(wsRow!.realPath)).rejects.toThrow();
    await expect(lstat(join(wsRow!.runDir, "inputs"))).rejects.toThrow();
    await expect(lstat(join(wsRow!.runDir, "adapter-homes"))).rejects.toThrow();
    await expect(
      lstat(join(wsRow!.runDir, "workload-results")),
    ).rejects.toThrow();

    // Sealed diagnostic manifest + part remain readable via runtime objects API after release!
    const manifestResp = await fetch(
      `${host.url}/runtime-objects/${preserved.diagnosticManifestId}/content`,
      {
        headers: { [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey },
      },
    );

    expect(manifestResp.status).toBe(200);
    const manifestBody = await manifestResp.text();
    const manifestJson = JSON.parse(manifestBody.trim()) as {
      format: string;
      parts: string[];
    };

    expect(manifestJson.format).toBe("maister.operational.diagnosis.ndjson.v1");
    expect(manifestJson.parts.length).toBeGreaterThanOrEqual(1);

    const partResp = await fetch(
      `${host.url}/runtime-objects/${manifestJson.parts[0]}/content`,
      {
        headers: { [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey },
      },
    );

    expect(partResp.status).toBe(200);
    const partText = await partResp.text();
    const decodedChunks = partText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { path?: string; bytes?: string })
      .filter((r) => r.path === "rogue.txt" && typeof r.bytes === "string")
      .map((r) => Buffer.from(r.bytes!, "base64").toString("utf8"))
      .join("");

    expect(decodedChunks).toBe(dirtyContent);

    // Budget enforcement (> maxTotalEncodedBytes) rejects with operational_evidence_limit and retains workspace!
    const runId2 = `run-${randomUUID().slice(0, 8)}`;
    const owner2 = {
      kind: "assignment" as const,
      hostKey: host.hostState.hostKey,
      runId: runId2,
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    };
    const ws2 = await prepareHostWorkspace(host, owner2, {
      mode: "emptyDirectory",
      inputDigest: "d".repeat(64),
    });

    await writeFile(join(ws2.realPath, "large.bin"), "x".repeat(4096), "utf8");
    const limitCmdId = randomUUID();
    const directObjects = new RuntimeObjectRegistry(
      host.hostState,
      join(host.stateDir, "objects"),
    );
    const directEvents = new RuntimeEventPublisher(
      host.hostState,
      pino({ level: "silent" }),
    );

    await expect(
      packOperationalDiagnosticEvidence({
        services: {
          objects: directObjects,
          events: directEvents,
          state: host.hostState,
        },
        owner: {
          runId: runId2,
          assignmentId: owner2.assignmentId,
          assignmentEpoch: 1,
        },
        commandId: limitCmdId,
        workspaceHandle: ws2.handle,
        workspaceGeneration: ws2.generation,
        workspacePath: ws2.realPath,
        resourceKind: "plain_directory",
        budgets: {
          maxInlineFileBytes: 1024,
          maxPartBytes: 2048,
          maxSingleFileBytes: 2048,
          maxTotalEncodedBytes: 2048,
          maxReflogHeads: 64,
        },
        assertOwner: () => undefined,
      }),
    ).rejects.toMatchObject({
      details: { reason: "operational_evidence_limit" },
    });
    // Attempting release without completed preservation fails closed and retains ws2.realPath
    const badReleaseCmdId = randomUUID();
    const badReleaseRes = await fetch(
      `${host.url}/v1/workspaces/${ws2.handle}`,
      {
        method: "DELETE",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          command: {
            id: badReleaseCmdId,
            kind: "workspace.release",
            issuedAt: new Date().toISOString(),
          },
          owner: {
            kind: "workspaceOperation",
            hostKey: host.hostState.hostKey,
            workspaceHandle: ws2.handle,
            workspaceGeneration: ws2.generation,
            claimId: randomUUID(),
            fence: 1,
          },
          payload: {
            generation: ws2.generation,
            dispositionId: limitCmdId,
            quiescenceId: randomUUID(),
            disposition: "diagnostic_archive",
            proof: "e".repeat(64),
          },
        }),
      },
    );

    expect(badReleaseRes.status).toBe(202);
    const badReleaseReceipt = await waitForWorkspaceReceipt(
      host,
      badReleaseCmdId,
    );

    expect(badReleaseReceipt.phase).toBe("rejected");
    expect((await lstat(ws2.realPath)).isDirectory()).toBe(true);

    // Clean emptyDirectory uses empty_verified and cleans runDir subdirs
    const runId3 = `run-${randomUUID().slice(0, 8)}`;
    const owner3 = {
      kind: "assignment" as const,
      hostKey: host.hostState.hostKey,
      runId: runId3,
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    };
    const ws3 = await prepareHostWorkspace(host, owner3, {
      mode: "emptyDirectory",
      inputDigest: "f".repeat(64),
    });
    const ws3Row = host.hostState.getWorkspace(ws3.handle)!;

    await mkdir(join(ws3Row.runDir, "workload-results"), { recursive: true });
    const claim3 = randomUUID();
    const pres3Id = randomUUID();
    const ownerRet3 = {
      kind: "workspaceOperation" as const,
      hostKey: host.hostState.hostKey,
      workspaceHandle: ws3.handle,
      workspaceGeneration: ws3.generation,
      claimId: claim3,
      fence: 1,
    };

    await postAddressed(host, `/v1/workspaces/${ws3.handle}/preserve`, {
      workspaceProtocol: 1,
      command: {
        id: pres3Id,
        kind: "workspace.preserve",
        issuedAt: new Date().toISOString(),
      },
      owner: ownerRet3,
      payload: {
        generation: ws3.generation,
        disposition: "empty_verified",
        quiescenceId: claim3,
      },
    });
    const pres3 = await waitForWorkspaceReceipt(host, pres3Id);

    expect(pres3.phase).toBe("completed");
    const rel3Id = randomUUID();

    await fetch(`${host.url}/v1/workspaces/${ws3.handle}`, {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
      },
      body: JSON.stringify({
        workspaceProtocol: 1,
        command: {
          id: rel3Id,
          kind: "workspace.release",
          issuedAt: new Date().toISOString(),
        },
        owner: ownerRet3,
        payload: {
          generation: ws3.generation,
          dispositionId: pres3Id,
          quiescenceId: claim3,
          disposition: "empty_verified",
          proof: (pres3.result as { proof: string }).proof,
        },
      }),
    });
    const rel3 = await waitForWorkspaceReceipt(host, rel3Id);

    expect(rel3.phase).toBe("completed");
    await expect(lstat(ws3.realPath)).rejects.toThrow();
    await expect(
      lstat(join(ws3Row.runDir, "workload-results")),
    ).rejects.toThrow();
  }, 30_000);

  it("H-3 bounds sealed-input streaming, classifies host I/O errors as indeterminate without false quarantine, shares scan limits across mounts, handles replaced primary root, and streams large git patches cleanly", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "h3-integrity-")));

    roots.push(root);
    const { sourceDir: primaryRepo, commit: primaryCommit } =
      await createTempGitSource(root, "primary-repo");
    const { sourceDir: ctxRepo, commit: ctxCommit } = await createTempGitSource(
      root,
      "ctx-repo",
    );

    vi.stubEnv(
      "MAISTER_WORKSPACE_REPOSITORIES",
      JSON.stringify({ "proj-primary": primaryRepo, "proj-ctx": ctxRepo }),
    );
    const host = await bootHost({ runtimeRoot: join(root, "runtime") });

    bootedHosts.push(host);

    const owner = {
      kind: "assignment" as const,
      hostKey: host.hostState.hostKey,
      runId: `run-h3-${randomUUID().slice(0, 8)}`,
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    };

    // Upload a sealed input + context repo mount descriptor
    const bigInputContent = "x".repeat(600 * 1024); // 600 KiB
    const inputObj = await sealObjectForRun(
      host,
      owner,
      "attachment",
      bigInputContent,
      "sealed-input.txt",
    );
    const contextDecl = [
      {
        stepId: "h3",
        repositoryId: "proj-ctx",
        slug: "ctx-one",
        ref: "refs/heads/main",
        declaredRef: "main",
        commit: ctxCommit,
      },
    ];
    const ctxSpecObj = await sealObjectForRun(
      host,
      owner,
      "attachment",
      JSON.stringify(contextDecl),
      "contexts.json",
    );
    const inputDigest = "b".repeat(64);
    const manifestJson = JSON.stringify({
      version: 1,
      workspaceInputDigest: inputDigest,
      files: [
        {
          path: "sealed-input.txt",
          objectId: inputObj.objectId,
          sha256: inputObj.sha256,
        },
        {
          path: WORKSPACE_CONTEXT_INPUT,
          objectId: ctxSpecObj.objectId,
          sha256: ctxSpecObj.sha256,
        },
      ],
    });
    const manifestObj = await sealObjectForRun(
      host,
      owner,
      "capability_profile",
      manifestJson,
      "manifest.json",
    );

    const ws = await prepareHostWorkspace(host, owner, {
      mode: "readOnlyCheckout",
      repositoryId: "proj-primary",
      commit: primaryCommit,
      inputDigest,
    });

    // Capture gen 0
    const capId = randomUUID();
    const capRes = await postAddressed(
      host,
      `/v1/workspaces/${ws.handle}/integrity/capture`,
      {
        workspaceProtocol: 1,
        command: {
          id: capId,
          kind: "workspace.integrity.capture",
          issuedAt: new Date().toISOString(),
        },
        owner,
        payload: {
          workspaceGeneration: ws.generation,
          stage: "capture",
          attempt: 1,
          expectedHead: primaryCommit,
          ownedBranchRef: null,
          limits: makeLimits(),
        },
      },
    );

    expect(capRes.status).toBe(202);
    const capReceipt = await waitForWorkspaceReceipt(host, capId);

    expect(capReceipt.phase).toBe("completed");
    const capResult = parseWorkspaceIntegrityResult(capReceipt.result);

    expect(capResult.verdict).toBe("clean");

    // Materialize sealed inputs + context mount
    const matId = randomUUID();
    const matRes = await postAddressed(
      host,
      `/v1/workspaces/${ws.handle}/materialization`,
      {
        workspaceProtocol: 1,
        owner,
        command: {
          id: matId,
          kind: "workspace.materialize",
          issuedAt: new Date().toISOString(),
        },
        payload: {
          generation: ws.generation,
          manifestDigest: manifestObj.sha256,
          objects: [manifestObj, inputObj, ctxSpecObj],
        },
      },
    );

    expect(matRes.status).toBe(202);
    const matReceipt = await waitForWorkspaceReceipt(host, matId);

    expect(matReceipt.phase).toBe("completed");
    const matDigest = manifestObj.sha256;
    const ctxTarget = [
      {
        ordinal: 0,
        digest: workspaceEvidenceDigest([manifestObj.sha256, contextDecl[0]]),
        expectedHead: ctxCommit,
      },
    ];

    // Advance gen 0 -> 1 cleanly under generous limits
    const advId = randomUUID();

    await postAddressed(host, `/v1/workspaces/${ws.handle}/integrity/advance`, {
      workspaceProtocol: 1,
      command: {
        id: advId,
        kind: "workspace.integrity.advance",
        issuedAt: new Date().toISOString(),
      },
      owner,
      payload: {
        workspaceGeneration: ws.generation,
        stage: "advance",
        attempt: 1,
        expectedBaselineGeneration: 0,
        expectedBaselineDigest: capResult.baselineDigest,
        materializationDigest: matDigest,
        contextMounts: ctxTarget,
        limits: makeLimits(),
      },
    });
    const advReceipt = await waitForWorkspaceReceipt(host, advId);

    expect(advReceipt.phase).toBe("completed");
    const advResult = parseWorkspaceIntegrityResult(advReceipt.result);

    expect(advResult.verdict).toBe("clean");
    expect(advResult.generation).toBe(1);

    // 1. Shared cumulative entry budget across primary + inputs + context:
    //    Primary (1 entry) + manifest (1) + sealed input (1) + ctx spec (1) + context README (1) = 5 entries.
    //    Setting maxEntries=4 must trip operational_integrity_limit across the combined scan!
    const tightEntryLimits = makeLimits({ maxEntries: 4 });
    const tightVerifyId = randomUUID();

    await postAddressed(host, `/v1/workspaces/${ws.handle}/integrity/verify`, {
      workspaceProtocol: 1,
      command: {
        id: tightVerifyId,
        kind: "workspace.integrity.verify",
        issuedAt: new Date().toISOString(),
      },
      owner,
      payload: {
        workspaceGeneration: ws.generation,
        stage: "verify",
        verifyPhase: "terminal",
        attempt: 1,
        expectedBaselineGeneration: 1,
        expectedBaselineDigest: advResult.baselineDigest,
        materializationDigest: matDigest,
        contextVectorDigest: advResult.contextVectorDigest,
        contextMounts: ctxTarget,
        limits: tightEntryLimits,
      },
    });
    const tightVerifyReceipt = await waitForWorkspaceReceipt(
      host,
      tightVerifyId,
    );

    expect(tightVerifyReceipt.phase).toBe("completed");
    const tightVerifyResult = parseWorkspaceIntegrityResult(
      tightVerifyReceipt.result,
    );

    expect(tightVerifyResult.verdict).toBe("indeterminate");
    expect(tightVerifyResult.reasonCodes).toContain(
      "operational_integrity_limit",
    );
    expect(tightVerifyResult.integrityLimit?.limitAxis).toBe("entries");
    expect(tightVerifyResult.integrityLimit?.maximum).toBe(4);

    // 2. Host EACCES on sealed inputs dir -> indeterminate (NOT changed/quarantine) when running non-root
    const wsRow = host.hostState.getWorkspace(ws.handle)!;
    const inputsDir = join(wsRow.runDir, "inputs", matDigest);

    if (
      process.platform !== "win32" &&
      typeof process.getuid === "function" &&
      process.getuid() !== 0
    ) {
      await chmod(inputsDir, 0o000);
      try {
        const eaccesCmdId = randomUUID();

        await postAddressed(
          host,
          `/v1/workspaces/${ws.handle}/integrity/verify`,
          {
            workspaceProtocol: 1,
            command: {
              id: eaccesCmdId,
              kind: "workspace.integrity.verify",
              issuedAt: new Date().toISOString(),
            },
            owner,
            payload: {
              workspaceGeneration: ws.generation,
              stage: "verify",
              verifyPhase: "terminal",
              attempt: 2,
              expectedBaselineGeneration: 1,
              expectedBaselineDigest: advResult.baselineDigest,
              materializationDigest: matDigest,
              contextVectorDigest: advResult.contextVectorDigest,
              contextMounts: ctxTarget,
              limits: makeLimits(),
            },
          },
        );
        const eaccesReceipt = await waitForWorkspaceReceipt(host, eaccesCmdId);

        expect(eaccesReceipt.phase).toBe("completed");
        const eaccesResult = parseWorkspaceIntegrityResult(
          eaccesReceipt.result,
        );

        expect(eaccesResult.verdict).toBe("indeterminate");
        expect(eaccesResult.reasonCodes).toContain(
          "operational_integrity_probe_failed",
        );
      } finally {
        await chmod(inputsDir, 0o555);
      }
    }

    // 3. Oversized sealed input file exceeding maxSizeMiB (1 MiB) -> bounded limit hit (no OOM, indeterminate)
    const oversizedFile = join(inputsDir, "sealed-input.txt");

    await chmod(inputsDir, 0o755);
    await chmod(oversizedFile, 0o644);
    await writeFile(oversizedFile, Buffer.alloc(2 * 1024 * 1024, 0x61));
    await chmod(oversizedFile, 0o444);
    await chmod(inputsDir, 0o555);
    const sizeCmdId = randomUUID();

    await postAddressed(host, `/v1/workspaces/${ws.handle}/integrity/verify`, {
      workspaceProtocol: 1,
      command: {
        id: sizeCmdId,
        kind: "workspace.integrity.verify",
        issuedAt: new Date().toISOString(),
      },
      owner,
      payload: {
        workspaceGeneration: ws.generation,
        stage: "verify",
        verifyPhase: "terminal",
        attempt: 3,
        expectedBaselineGeneration: 1,
        expectedBaselineDigest: advResult.baselineDigest,
        materializationDigest: matDigest,
        contextVectorDigest: advResult.contextVectorDigest,
        contextMounts: ctxTarget,
        limits: makeLimits({ maxSizeMiB: 1 }),
      },
    });
    const sizeReceipt = await waitForWorkspaceReceipt(host, sizeCmdId);

    expect(sizeReceipt.phase).toBe("completed");
    const sizeResult = parseWorkspaceIntegrityResult(sizeReceipt.result);

    expect(sizeResult.verdict).toBe("indeterminate");
    expect(sizeResult.reasonCodes).toContain("operational_integrity_limit");
    expect(sizeResult.integrityLimit?.limitAxis).toBe("bytes");

    // 4. Primary workspace root removed -> returns signed verdict=changed (never raw rejected crash)
    await chmod(ws.realPath, 0o755).catch(() => {});
    await rm(ws.realPath, { recursive: true, force: true });
    const removedCmdId = randomUUID();

    await postAddressed(host, `/v1/workspaces/${ws.handle}/integrity/verify`, {
      workspaceProtocol: 1,
      command: {
        id: removedCmdId,
        kind: "workspace.integrity.verify",
        issuedAt: new Date().toISOString(),
      },
      owner,
      payload: {
        workspaceGeneration: ws.generation,
        stage: "verify",
        verifyPhase: "terminal",
        attempt: 4,
        expectedBaselineGeneration: 1,
        expectedBaselineDigest: advResult.baselineDigest,
        materializationDigest: matDigest,
        contextVectorDigest: advResult.contextVectorDigest,
        contextMounts: ctxTarget,
        limits: makeLimits(),
      },
    });
    const removedReceipt = await waitForWorkspaceReceipt(host, removedCmdId);

    expect(removedReceipt.phase).toBe("completed");
    const removedResult = parseWorkspaceIntegrityResult(removedReceipt.result);

    expect(removedResult.verdict).toBe("changed");
    expect(removedResult.reasonCodes).toContain(
      "operational_integrity_root_replaced",
    );

    // 5. Diagnostic evidence pack streams git show patches cleanly and enforces operational_evidence_limit
    const gitPackRoot = join(root, "git-pack-repo");

    await mkdir(gitPackRoot, { recursive: true });
    git(gitPackRoot, "init", "-q", "-b", "main");
    git(gitPackRoot, "config", "user.email", "pack@example.test");
    git(gitPackRoot, "config", "user.name", "Pack Test");
    await writeFile(
      join(gitPackRoot, "big.bin"),
      Buffer.alloc(128 * 1024, 0x42),
    );
    git(gitPackRoot, "add", ".");
    git(gitPackRoot, "commit", "-qm", "large binary commit");
    // Remove big.bin from the working tree so primary tree packing succeeds
    // and the archive budget is hit specifically inside streamed `git show`.
    git(gitPackRoot, "rm", "-q", "big.bin");
    git(gitPackRoot, "commit", "-qm", "remove binary from tree");
    const packObjDir = join(root, "pack-objects");

    await mkdir(packObjDir, { recursive: true });
    const packStateDir = join(root, "pack-state");

    await mkdir(packStateDir, { recursive: true });
    const packState = openHostState({
      stateDir: packStateDir,
      pinnedKey: `hk_${randomUUID().replace(/-/g, "")}`,
    });

    states.push(packState);
    const packEvents = new RuntimeEventPublisher(
      packState,
      pino({ level: "silent" }),
    );
    const packObjects = new RuntimeObjectRegistry(packState, packObjDir);

    await expect(
      packOperationalDiagnosticEvidence({
        services: {
          objects: packObjects,
          events: packEvents,
          state: packState,
        },
        owner: {
          runId: "run-pack",
          assignmentId: randomUUID(),
          assignmentEpoch: 1,
        },
        commandId: randomUUID(),
        workspaceHandle: "ws_pack",
        workspaceGeneration: 1,
        workspacePath: gitPackRoot,
        resourceKind: "worktree",
        budgets: {
          maxInlineFileBytes: 16 * 1024,
          maxPartBytes: 32 * 1024,
          maxSingleFileBytes: 256 * 1024,
          maxTotalEncodedBytes: 48 * 1024,
          maxReflogHeads: 16,
        },
        assertOwner: () => {},
      }),
    ).rejects.toMatchObject({
      details: { reason: "operational_evidence_limit" },
    });

    // 6. P2-H2: generation 0 -> 1 materialization conflict reports real changedPaths without bogus operational_baseline_missing
    const gen0Owner = {
      kind: "assignment" as const,
      hostKey: host.hostState.hostKey,
      runId: `run_gen0_conflict_${randomUUID().slice(0, 8)}`,
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    };
    const gen0PrepId = randomUUID();
    const gen0Prep = await postAddressed(host, "/v1/workspaces/prepare", {
      workspaceProtocol: 1,
      command: {
        id: gen0PrepId,
        kind: "workspace.prepare",
        issuedAt: new Date().toISOString(),
      },
      owner: gen0Owner,
      payload: {
        mode: "emptyDirectory",
        inputDigest: workspaceEvidenceDigest({
          runId: gen0Owner.runId,
        }),
      },
    });

    expect(gen0Prep.status).toBe(202);
    const gen0PrepReceipt = await waitForWorkspaceReceipt(host, gen0PrepId);
    const gen0Handle = (
      gen0PrepReceipt.result as { workspace?: { handle?: string } }
    )?.workspace?.handle!;
    const gen0Ws = host.hostState.getWorkspace(gen0Handle)!;

    const gen0CapId = randomUUID();
    const gen0CapRes = await postAddressed(
      host,
      `/v1/workspaces/${gen0Handle}/integrity/capture`,
      {
        workspaceProtocol: 1,
        command: {
          id: gen0CapId,
          kind: "workspace.integrity.capture",
          issuedAt: new Date().toISOString(),
        },
        owner: gen0Owner,
        payload: {
          workspaceGeneration: 1,
          stage: "capture",
          attempt: 1,
          expectedHead: null,
          ownedBranchRef: null,
          limits: makeLimits(),
        },
      },
    );

    expect(gen0CapRes.status).toBe(202);
    const gen0CapReceipt = await waitForWorkspaceReceipt(host, gen0CapId);
    const gen0CapResult = parseWorkspaceIntegrityResult(gen0CapReceipt.result);

    expect(gen0CapResult.verdict).toBe("clean");

    // Mutate workspace between capture(0) and advance(0 -> 1)
    await writeFile(join(gen0Ws.realPath, "tampered..file.txt"), "drift\n");
    const gen0AdvId = randomUUID();
    const gen0AdvRes = await postAddressed(
      host,
      `/v1/workspaces/${gen0Handle}/integrity/advance`,
      {
        workspaceProtocol: 1,
        command: {
          id: gen0AdvId,
          kind: "workspace.integrity.advance",
          issuedAt: new Date().toISOString(),
        },
        owner: gen0Owner,
        payload: {
          workspaceGeneration: 1,
          stage: "advance",
          attempt: 1,
          expectedBaselineGeneration: 0,
          expectedBaselineDigest: gen0CapResult.baselineDigest,
          materializationDigest: "0".repeat(64),
          contextMounts: [],
          limits: makeLimits(),
        },
      },
    );

    expect(gen0AdvRes.status).toBe(202);
    const gen0AdvReceipt = await waitForWorkspaceReceipt(host, gen0AdvId);
    const gen0AdvResult = parseWorkspaceIntegrityResult(gen0AdvReceipt.result);

    expect(gen0AdvResult.verdict).toBe("changed");
    expect(gen0AdvResult.reasonCodes).toContain(
      "operational_materialization_conflict",
    );
    expect(gen0AdvResult.reasonCodes).not.toContain(
      "operational_baseline_missing",
    );
    expect(gen0AdvResult.changedPaths).toContain("tampered..file.txt");

    // 7. P2-H5: reclaiming released workspace snapshots deletes acked blobs
    await rm(join(gen0Ws.realPath, "tampered..file.txt"));
    const ackedCount =
      host.hostState.operationalIntegrity.acknowledgeWorkspaceSnapshots(
        gen0Handle,
      );

    expect(ackedCount).toBeGreaterThanOrEqual(1);
    const releaseGen0Before =
      host.hostState.operationalIntegrity.listSnapshotsForWorkspace(gen0Handle);

    expect(releaseGen0Before.every((s) => s.deletedAt === null)).toBe(true);
    const preserveId = randomUUID();
    const claimId = randomUUID();
    const quiescenceId = randomUUID();
    const preserveRes = await postAddressed(
      host,
      `/v1/workspaces/${gen0Handle}/preserve`,
      {
        workspaceProtocol: 1,
        command: {
          id: preserveId,
          kind: "workspace.preserve",
          issuedAt: new Date().toISOString(),
        },
        owner: {
          kind: "workspaceOperation",
          hostKey: host.hostState.hostKey,
          workspaceHandle: gen0Handle,
          workspaceGeneration: 1,
          claimId,
          fence: 1,
        },
        payload: {
          generation: 1,
          disposition: "empty_verified",
          quiescenceId,
        },
      },
    );

    expect(preserveRes.status).toBe(202);
    const preserveReceipt = await waitForWorkspaceReceipt(host, preserveId);
    const preserveResult = preserveReceipt.result as {
      dispositionId: string;
      proof: string;
    };
    const releaseId = randomUUID();
    const releaseRes = await fetch(`${host.url}/v1/workspaces/${gen0Handle}`, {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
      },
      body: JSON.stringify({
        workspaceProtocol: 1,
        command: {
          id: releaseId,
          kind: "workspace.release",
          issuedAt: new Date().toISOString(),
        },
        owner: {
          kind: "workspaceOperation",
          hostKey: host.hostState.hostKey,
          workspaceHandle: gen0Handle,
          workspaceGeneration: 1,
          claimId,
          fence: 1,
        },
        payload: {
          generation: 1,
          dispositionId: preserveResult.dispositionId,
          quiescenceId,
          disposition: "empty_verified",
          proof: preserveResult.proof,
        },
      }),
    });

    expect(releaseRes.status).toBe(202);
    const releaseReceipt = await waitForWorkspaceReceipt(host, releaseId);

    expect(releaseReceipt.phase).toBe("completed");
    // Wait briefly for async onWorkspaceReleased snapshot reclamation hook
    await new Promise((r) => setTimeout(r, 150));
    const releaseGen0After =
      host.hostState.operationalIntegrity.listSnapshotsForWorkspace(gen0Handle);

    expect(releaseGen0After.every((s) => s.deletedAt !== null)).toBe(true);
  }, 60_000);

  it("blocks operational workspace quiescence on an accepted workspace.run workload before workspaceProcess.physicalKey is recorded", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "op-quiescence-accepted-")),
    );

    roots.push(root);
    const stateDir = join(root, "state");
    const wsDir = join(root, "ws");

    await mkdir(wsDir, { recursive: true });
    const state = openHostState({ stateDir });

    states.push(state);
    const runId = `run_${randomUUID().slice(0, 8)}`;
    const assignmentId = randomUUID();
    const workspaceId = `ws_${"a".repeat(32)}`;
    const nowIso = new Date().toISOString();

    state.setFence(runId, assignmentId, 1);
    state.insertWorkspace({
      id: workspaceId,
      runId,
      projectSlug: "proj-q",
      kind: "directory",
      path: wsDir,
      realPath: wsDir,
      repoPath: null,
      runDir: join(root, "run-dir"),
      contextMounts: null,
      adoptedAt: nowIso,
      releasedAt: null,
    });
    expect(state.checkOperationalWorkspaceQuiescence(workspaceId, "strict")).toEqual({
      quiescent: true,
    });

    const commandId = randomUUID();

    state.putReceipt(
      {
        commandId,
        runId,
        kind: "workspace.run",
        assignmentId,
        epoch: 1,
        hostSessionId: null,
        requestDigest: "d".repeat(64),
        requestSchema: "maister.workspace.command.request.v1",
        requestVersion: 2,
        hostKey: state.hostKey,
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: {
          workspacePhase: "accepted",
          workspaceTarget: {
            kind: "workspace",
            handle: workspaceId,
            generation: 1,
          },
        },
        receivedAt: nowIso,
        completedAt: null,
      },
      { kind: "new_work" },
    );

    expect(
      state.checkOperationalWorkspaceQuiescence(workspaceId, "strict"),
    ).toEqual({
      quiescent: false,
      reason: "workspace_workload_active",
    });
    expect(
      state.checkOperationalWorkspaceQuiescence(workspaceId, "idle_session"),
    ).toEqual({
      quiescent: false,
      reason: "workspace_workload_active",
    });

    state.putReceipt({
      commandId,
      runId,
      kind: "workspace.run",
      assignmentId,
      epoch: 1,
      hostSessionId: null,
      requestDigest: "d".repeat(64),
      requestSchema: "maister.workspace.command.request.v1",
      requestVersion: 2,
      hostKey: state.hostKey,
      eventId: null,
      phase: "completed",
      httpStatus: 200,
      body: {
        workspacePhase: "completed",
        workspaceTarget: {
          kind: "workspace",
          handle: workspaceId,
          generation: 1,
        },
        workspaceProcessRetired: true,
        result: { quiescence: "proved" },
      },
      receivedAt: nowIso,
      completedAt: nowIso,
    });

    expect(state.checkOperationalWorkspaceQuiescence(workspaceId, "strict")).toEqual({
      quiescent: true,
    });
  });
});
