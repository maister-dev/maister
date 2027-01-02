import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { bootTestHost, createRuntimeRoot } from "./_fixtures/owned-runtime";
import { addressedRequest, prepareAndRead } from "./_fixtures/prepare-workspace";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

async function seedPublishFixture(prefix: string) {
  const root = await createRuntimeRoot(prefix);
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const rival = join(root, "rival");

  git(root, "init", "--bare", "-b", "main", remote);
  git(root, "init", "-b", "main", seed);
  await writeFile(join(seed, "app.txt"), "base\n", "utf8");
  git(seed, "add", "--", "app.txt");
  git(seed, "commit", "-m", "base");
  git(seed, "push", "--", remote, "HEAD:refs/heads/main");
  const priorTarget = git(seed, "rev-parse", "HEAD");

  git(root, "clone", "--quiet", remote, rival);
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: remote }));
  const host = await bootTestHost({ runtimeRoot: root });
  const prepared = await prepareAndRead(host, {
    mode: "ownWorktree",
    repositoryId: "fixture",
    commit: priorTarget,
    inputDigest: "9".repeat(64),
  });

  if (prepared.phase !== "completed") {
    throw new Error("workspace preparation did not complete");
  }
  const { handle, generation } = prepared.result.workspace;
  const workspace = host.hostState.getWorkspace(handle);

  if (!workspace) throw new Error("missing owned workspace");
  await writeFile(join(workspace.realPath, "app.txt"), "reviewed\n", "utf8");
  git(workspace.realPath, "commit", "-am", "reviewed");
  const head = git(workspace.realPath, "rev-parse", "HEAD");

  return { host, remote, rival, handle, generation, workspace, priorTarget, head };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("B5: returns target_ref_changed and releases the operation claim when a competing remote push wins before force-with-lease", async () => {
  const { host, remote, rival, handle, generation, priorTarget, head } =
    await seedPublishFixture("stage-c-publish-b5-");

  const originalClaim = host.hostState.claimWorkspaceGitOperation.bind(host.hostState);
  let rivalHead = "";

  vi.spyOn(host.hostState, "claimWorkspaceGitOperation").mockImplementationOnce((args) => {
    const claimed = originalClaim(args);

    // Advance the remote ref after pre-claim observation and before git push --force-with-lease.
    execFileSync("sh", ["-c", 'printf "rival\\n" > rival.txt'], { cwd: rival });
    git(rival, "add", "--", "rival.txt");
    git(rival, "commit", "-m", "competing remote push");
    git(rival, "push", "origin", "HEAD:refs/heads/main");
    rivalHead = git(rival, "rev-parse", "HEAD");

    return claimed;
  });

  const commandId = randomUUID();
  const command = {
    workspaceProtocol: 1,
    command: {
      id: commandId,
      kind: "workspace.publish",
      issuedAt: new Date().toISOString(),
    },
    owner: {
      kind: "workspaceOperation",
      hostKey: host.hostState.hostKey,
      workspaceHandle: handle,
      workspaceGeneration: generation,
      claimId: randomUUID(),
      fence: 1,
    },
    payload: {
      generation,
      expected: {
        head,
        remoteId: "fixture",
        targetRef: "refs/heads/main",
        priorTarget,
      },
      publication: "promote",
    },
  };

  const accepted = await addressedRequest(host, `/v1/workspaces/${handle}/publication`, command);

  expect(accepted.status).toBe(202);
  await accepted.body?.cancel();

  await vi.waitFor(async () => {
    const response = await addressedRequest(host, `/v1/commands/${commandId}`);

    expect(await response.json()).toMatchObject({
      operationId: "stageCPublish",
      phase: "rejected",
      refusal: {
        details: { reason: "target_ref_changed" },
      },
    });
  }, { timeout: 10_000 });

  expect(rivalHead).toMatch(/^[a-f0-9]{40}$/u);
  expect(git(remote, "rev-parse", "refs/heads/main")).toBe(rivalHead);
  expect(host.hostState.getWorkspaceExecutionState(handle)?.operationClaimId).toBeNull();
}, 30_000);

it("M4: rejects with workspace_rejected and releases the claim when worktree drifts between pre-claim check and claim", async () => {
  const { host, remote, handle, generation, workspace, priorTarget, head } =
    await seedPublishFixture("stage-c-publish-m4-");

  const originalClaim = host.hostState.claimWorkspaceGitOperation.bind(host.hostState);

  vi.spyOn(host.hostState, "claimWorkspaceGitOperation").mockImplementationOnce((args) => {
    const claimed = originalClaim(args);

    // Dirty the checkout right as the claim is taken, after pre-claim inspectWorkspace passed.
    execFileSync("sh", ["-c", 'printf "untracked\\n" > drift.txt'], {
      cwd: workspace.realPath,
    });

    return claimed;
  });

  const commandId = randomUUID();
  const command = {
    workspaceProtocol: 1,
    command: {
      id: commandId,
      kind: "workspace.publish",
      issuedAt: new Date().toISOString(),
    },
    owner: {
      kind: "workspaceOperation",
      hostKey: host.hostState.hostKey,
      workspaceHandle: handle,
      workspaceGeneration: generation,
      claimId: randomUUID(),
      fence: 1,
    },
    payload: {
      generation,
      expected: {
        head,
        remoteId: "fixture",
        targetRef: "refs/heads/main",
        priorTarget,
      },
      publication: "promote",
    },
  };

  const accepted = await addressedRequest(host, `/v1/workspaces/${handle}/publication`, command);

  expect(accepted.status).toBe(202);
  await accepted.body?.cancel();

  await vi.waitFor(async () => {
    const response = await addressedRequest(host, `/v1/commands/${commandId}`);

    expect(await response.json()).toMatchObject({
      operationId: "stageCPublish",
      phase: "rejected",
      refusal: {
        details: { reason: "workspace_rejected" },
      },
    });
  }, { timeout: 10_000 });

  expect(git(remote, "rev-parse", "refs/heads/main")).toBe(priorTarget);
  expect(host.hostState.getWorkspaceExecutionState(handle)?.operationClaimId).toBeNull();
}, 30_000);
