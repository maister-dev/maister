import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import test from "node:test";

import { readProviderCi, readProviderPublicationHead } from "../ci-provider.ts";
import {
  executionHostControlTimeoutMs,
  executionHostWssOperations,
} from "../execution-host-control.ts";
import { MULTI_WINDOW_ATTEMPT_DEADLINE_MS } from "../execution-host-object-transfer.ts";
import { operationCatalog } from "../execution-host-profile.ts";
import { PROJECT_RUNNER_CHECK_TIMEOUT_MS } from "../execution-host-runner-check.ts";
import { approvedGitLocator } from "../execution-host-project-binding.ts";
import { registrationLocator } from "../execution-host-registration.ts";
import { MaisterError } from "../maister-error.ts";
import { remoteChange } from "../managed-remote.ts";
import {
  createProjectChecks,
  projectObservation,
  verifyProjectObservation,
} from "../project-checks.ts";
import { readModels, readPresence, readRunnerProbe } from "../project-runner-probe.ts";
import {
  projectTransferAuthorization,
  readTransferWindow,
  validProjectTransferAuthorization,
} from "../project-transfer.ts";
import { GiteaApiAdapter } from "../pull-request.ts";
import { readRepositoryRange } from "../repository-read.ts";
import {
  PUBLICATION_REPO_IDENTITY,
  matchesPublicationPullRequest,
} from "../workspace-publication.ts";
import {
  recoveryClaimSchema,
  restorePayloadSchema,
} from "../workspace-recovery.ts";

const SHA40 = "a".repeat(40);
const SHA64 = "b".repeat(64);

test("T04-2: ci-provider throws MaisterError on bad apiBase, cancels error bodies, and parses Link parameters", async () => {
  await assert.rejects(
    readProviderCi({
      provider: "github",
      apiBase: "not a url",
      repository: "org/repo",
      headSha: SHA40,
      ref: "refs/heads/main",
    }),
    (err: unknown) => err instanceof MaisterError && err.code === "PRECONDITION",
  );

  let cancelled = 0;
  const errorResponse = () => ({
    ok: false,
    status: 503,
    headers: new Headers({ "retry-after": "5" }),
    body: {
      cancel: async () => {
        cancelled++;
        throw new Error("socket already closed");
      },
    },
  }) as unknown as Response;

  await assert.rejects(
    readProviderCi(
      {
        provider: "gitea",
        apiBase: "https://git.example.test/api/v1",
        repository: "org/repo",
        headSha: SHA40,
        ref: "refs/heads/main",
      },
      async () => errorResponse(),
    ),
    (err: unknown) => err instanceof MaisterError && err.code === "EXECUTOR_UNAVAILABLE",
  );
  await assert.rejects(
    readProviderPublicationHead(
      {
        provider: "gitea",
        apiBase: "https://git.example.test/api/v1",
        repository: "org/repo",
        headSha: SHA40,
        ref: "refs/heads/main",
      },
      async () => errorResponse(),
    ),
    (err: unknown) => err instanceof MaisterError && err.code === "EXECUTOR_UNAVAILABLE",
  );
  assert.equal(cancelled, 2);

  const requestedPages: string[] = [];
  const obs = await readProviderCi(
    {
      provider: "gitea",
      apiBase: "https://git.example.test/api/v1",
      repository: "org/repo",
      headSha: SHA40,
      ref: "refs/heads/main",
    },
    async (input) => {
      const url = new URL(String(input));
      const page = url.searchParams.get("page") ?? "1";
      requestedPages.push(page);
      const headers = new Headers({ "content-type": "application/json" });
      if (page === "1") {
        headers.set("link", '<https://git.example.test/api/v1/next>; rel="next"; title="Next"');
      }
      const rows = page === "1"
        ? [{ id: 1, context: "ci/a", status: "success", creator: { login: "bot" }, created_at: "2026-12-18T10:00:00Z" }]
        : [{ id: 2, context: "ci/b", status: "success", creator: { login: "bot" }, created_at: "2026-12-18T10:00:01Z" }];
      return new Response(JSON.stringify(rows), { status: 200, headers });
    },
  );
  assert.deepEqual(requestedPages, ["1", "2"]);
  assert.equal(obs.complete, true);
  assert.equal(obs.checks.length, 2);
});

test("T04-3: executionHostControlTimeoutMs honors catalog deadlines for every control operation", () => {
  assert.equal(executionHostControlTimeoutMs("settleProjectOperation"), 30_000);
  assert.equal(executionHostControlTimeoutMs("probeProjectEnvRefs"), 10_000);
  assert.equal(executionHostControlTimeoutMs("startPrompt"), 30_000);
  assert.equal(executionHostControlTimeoutMs("sendWorkspacePreparation"), 30_000);
  assert.equal(executionHostControlTimeoutMs("sendWorkspaceMaterialization"), 30_000);
  assert.equal(executionHostControlTimeoutMs("sendWorkspaceWorkload"), 30_000);
  assert.equal(executionHostControlTimeoutMs("getWorkspaceStatus"), 10_000);
  assert.equal(executionHostControlTimeoutMs("streamRuntimeEvents"), 25_000);
  assert.equal(executionHostControlTimeoutMs("openRuntimeObjectContent"), 30_000);
  assert.equal(executionHostControlTimeoutMs("resolveWorkspaceRevision"), 75_000);
  assert.equal(executionHostControlTimeoutMs("checkProjectRunner"), PROJECT_RUNNER_CHECK_TIMEOUT_MS);
  assert.equal(executionHostControlTimeoutMs("probeProjectFacade"), 15_000);
  assert.equal(executionHostControlTimeoutMs("applyProjectBinding"), 5_000);
  assert.equal(executionHostControlTimeoutMs("uploadRuntimeObject"), 20_000);
  assert.equal(
    executionHostControlTimeoutMs("uploadRuntimeObject", { multiWindowV2: true }),
    MULTI_WINDOW_ATTEMPT_DEADLINE_MS,
  );
  assert.equal(operationCatalog.observeWorkspaceRevision.deadlineMs, 10_000);
  assert.equal(operationCatalog.getWorkspace.deadlineMs, 10_000);
  for (const operation of executionHostWssOperations) {
    const timeout = executionHostControlTimeoutMs(operation);
    assert.ok(timeout > 1_000, `${operation} timeout must exceed 1s`);
    if (operation === "uploadRuntimeObject") continue;
    if (operation in operationCatalog) {
      const deadline =
        operationCatalog[operation as keyof typeof operationCatalog].deadlineMs;
      assert.equal(typeof deadline, "number", `${operation} catalog deadline`);
      assert.ok(
        timeout >= (deadline as number),
        `${operation}: timeout ${timeout} < catalog deadline ${deadline}`,
      );
    }
  }
});

test("T04-5, T04-6, T19-2: approvedGitLocator, registrationLocator, and managed-remote enforce unified locator rules", () => {
  assert.equal(
    approvedGitLocator("https://GitHub.com:443/org/repo.git"),
    "https://github.com/org/repo.git",
  );
  assert.equal(
    approvedGitLocator("ssh://git@Example.COM/org/repo.git"),
    "ssh://git@example.com/org/repo.git",
  );
  assert.equal(
    approvedGitLocator("ssh://git@[2001:DB8::1]/org/repo.git"),
    "ssh://git@[2001:db8::1]/org/repo.git",
  );
  assert.equal(
    registrationLocator("https://GitHub.com:443/org/repo.git"),
    null,
  );
  assert.equal(
    registrationLocator("https://github.com/org/repo.git"),
    "https://github.com/org/repo.git",
  );
  for (const bad of [
    "ssh://git@example.test:0/org/repo.git",
    "https://example.test:0/org/repo.git",
    "https://.../org/repo.git",
    "https://-bad.test/org/repo.git",
    "https://example.test/org/repo?",
    "https://example.test/org/repo#",
    "https://example.test/org/repo\u0001",
    "https://example.test/org/repo\u007f",
    "https://example.test:99999/org/repo.git",
    "https://github.com/org/" + "é".repeat(1000),
    "https://github.com/org/" + "a".repeat(4074),
  ]) {
    assert.equal(approvedGitLocator(bad), null, bad);
    assert.equal(registrationLocator(bad), null, bad);
    assert.throws(
      () => remoteChange({
        action: "add",
        remoteId: "mirror",
        expectedHead: null,
        locator: bad,
        snapshot: SHA64,
      }),
      /A present Git reference is required/,
    );
    assert.throws(
      () => remoteChange({
        action: "replace",
        remoteId: "mirror",
        expectedHead: SHA40,
        locator: bad,
        snapshot: SHA64,
      }),
      /Invalid managed remote change/,
    );
  }
});

test("T05-2 & T04-1: project-checks validates pr.mergedAt as ISO-8601 and accepts same-second CI timestamps", () => {
  const claimedAt = "2026-12-18T10:00:00.650Z";
  const deadline = "2026-12-18T10:05:00.000Z";
  const baseScope = {
    operationId: randomUUID(),
    hostId: "host-1",
    storeId: "store-1",
    authorityDigest: SHA64,
    projectId: "proj-1",
    grantRevision: "1",
    sourceRevision: "1",
    publicationId: SHA64,
    waitId: SHA64,
    claimedAt,
    publicationGeneration: 1,
    repoIdentity: "github.com/org/repo",
    commit: SHA40,
    ref: "refs/heads/feature",
    baseRef: "refs/heads/main",
    issuer: "github-actions",
    deadline,
  };

  const ciReq = createProjectChecks({ ...baseScope, prNumber: null, query: "ci", checks: ["ci/test"] });
  const ciObs = projectObservation(ciReq, {
    headSha: SHA40,
    outcome: "success",
    attempts: [{ name: "ci/test", id: "10", issuedAt: "2026-12-18T10:00:00Z" }],
    nonPassingChecks: [],
    pr: null,
  });
  assert.equal(verifyProjectObservation(ciReq, ciObs).outcome, "success");

  const prReq = createProjectChecks({ ...baseScope, prNumber: 42, query: "pr", checks: [] });
  const validMerged = projectObservation(prReq, {
    headSha: SHA40,
    outcome: "pending",
    attempts: [],
    nonPassingChecks: [],
    pr: {
      kind: "state",
      state: "merged",
      mergedAt: "2026-12-18T10:01:00+03:00",
      mergeCommitSha: SHA40,
      hasConflicts: false,
      headSha: SHA40,
      baseRef: "refs/heads/main",
    },
  });
  assert.equal(verifyProjectObservation(prReq, validMerged).pr?.mergedAt, "2026-12-18T10:01:00+03:00");

  for (const badMergedAt of ["", "not-a-timestamp", "2026-12-18"]) {
    assert.throws(() =>
      projectObservation(prReq, {
        headSha: SHA40,
        outcome: "pending",
        attempts: [],
        nonPassingChecks: [],
        pr: {
          kind: "state",
          state: "merged",
          mergedAt: badMergedAt,
          mergeCommitSha: SHA40,
          hasConflicts: false,
          headSha: SHA40,
          baseRef: "refs/heads/main",
        },
      }),
    );
  }
});

test("T05-3 & T05-5: PUBLICATION_REPO_IDENTITY rejects traversal/malformed hosts and PR matching is case-insensitive", () => {
  for (const bad of [
    "github.com/org/../other",
    "github.com/org/repo/",
    "github.com/org//repo",
    "github.com/only-one",
    "..:0/org/repo",
    "github.com:0/org/repo",
    "github.com:65536/org/repo",
    "-bad.com/org/repo",
  ]) {
    assert.equal(PUBLICATION_REPO_IDENTITY.test(bad), false, bad);
  }
  assert.equal(PUBLICATION_REPO_IDENTITY.test("github.com/org/repo"), true);
  assert.equal(PUBLICATION_REPO_IDENTITY.test("git.corp.local:8443/team/sub/repo"), true);

  assert.equal(
    matchesPublicationPullRequest("github.com/myorg/myrepo", "https://github.com/MyOrg/MyRepo/pull/42", 42),
    true,
  );
  assert.equal(
    matchesPublicationPullRequest("gitea.local:3000/Team/App", "https://gitea.local:3000/team/app/pulls/7", 7),
    true,
  );
  assert.equal(
    matchesPublicationPullRequest("gitlab.com/org/sub/repo", "https://gitlab.com/ORG/SUB/REPO/-/merge_requests/9", 9),
    true,
  );
  assert.equal(
    matchesPublicationPullRequest("github.com/myorg/myrepo", "https://github.com/other/myrepo/pull/42", 42),
    false,
  );
});

test("T05-3 & T05-4: GiteaApiAdapter refuses non-draft WIP prefix before API calls and confirms case-insensitive repo", async () => {
  const adapter = new GiteaApiAdapter("https://git.example.test/myorg/myrepo.git", "gitea", undefined, "tok");
  await assert.rejects(
    adapter.createOrUpdatePr({
      sourceBranch: "feat/a",
      targetBranch: "main",
      title: "WIP: implement feature",
      body: "body",
      draft: false,
      expectedHead: SHA40,
      providerRepository: "https://git.example.test/myorg/myrepo",
    }),
    (err: unknown) => err instanceof MaisterError && err.code === "PRECONDITION",
  );

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify([
        {
          html_url: "https://git.example.test/MyOrg/MyRepo/pulls/15",
          number: 15,
          title: "Ready change",
          head: { ref: "feat/a", sha: SHA40, repo: { full_name: "MyOrg/MyRepo" } },
          base: { ref: "main" },
        },
      ]),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
  try {
    const confirmed = await adapter.createOrUpdatePr({
      sourceBranch: "feat/a",
      targetBranch: "main",
      title: "Ready change",
      body: "body",
      draft: false,
      expectedHead: SHA40,
      providerRepository: "https://git.example.test/myorg/myrepo",
    });
    assert.equal(confirmed.number, 15);
    assert.equal(confirmed.reused, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("T05-6: readRepositoryRange enforces full-object representation digest equality on single-window blobs", () => {
  const base = {
    objectId: randomUUID(),
    generation: 1,
    representation: SHA64,
    etag: `"1:${SHA64}"`,
    byteLength: 100,
    offset: 0,
    length: 100,
    sha256: SHA64,
    ticketId: randomUUID(),
  };
  assert.equal(readRepositoryRange(base).sha256, SHA64);
  assert.throws(
    () => readRepositoryRange({ ...base, sha256: "c".repeat(64) }),
    /Invalid repository window proof/,
  );
  // Multi-window slice may differ from full-object representation digest.
  assert.equal(
    readRepositoryRange({ ...base, byteLength: 200, length: 100, sha256: "c".repeat(64) }).length,
    100,
  );
});

test("T05-7: workspace-recovery narrows restore actions to restart and gate_chat_rollback", () => {
  const checkpointId = randomUUID();
  const baseClaim = {
    variant: "workspace.git.recovery.v1" as const,
    actorId: "user-1",
    claimId: "claim-1",
    fence: 1,
    runId: "run-1",
    assignmentId: randomUUID(),
    assignmentEpoch: 1,
    hostId: "host-1",
    storeId: "store-1",
    checkpointId,
    expectedTree: SHA40,
  };
  for (const action of ["restart", "gate_chat_rollback"] as const) {
    assert.equal(recoveryClaimSchema.safeParse({ ...baseClaim, action }).success, true);
    assert.equal(
      restorePayloadSchema.safeParse({ generation: 1, checkpointId, recovery: { ...baseClaim, action } }).success,
      true,
    );
  }
  for (const dead of ["rework", "takeover_return"]) {
    assert.equal(recoveryClaimSchema.safeParse({ ...baseClaim, action: dead }).success, false);
    assert.equal(
      restorePayloadSchema.safeParse({ generation: 1, checkpointId, recovery: { ...baseClaim, action: dead } }).success,
      false,
    );
  }
});

test("T05-9: project-runner-probe and project-transfer enforce exact bounds and Ed25519 authorization", () => {
  const scope = {
    hostId: "host-1",
    storeId: "store-1",
    projectId: "proj-1",
    grantRevision: "1",
    sourceRevision: "2",
    runnerId: "runner-1",
    runnerRevision: SHA64,
    approvedProfile: SHA64,
  };
  const envProbe = readRunnerProbe("probeProjectEnvRefs", ["proj-1", { ...scope, envRefNames: ["API_KEY"] }]);
  assert.equal(envProbe.operation, "probeProjectEnvRefs");
  assert.deepEqual(
    readPresence(envProbe, { revision: SHA64, present: { API_KEY: true } }),
    [{ name: "API_KEY", present: true }],
  );
  const modelProbe = readRunnerProbe("resolveProjectModels", ["actor-1", scope]);
  assert.equal(modelProbe.operation, "resolveProjectModels");
  const modelObj = readModels(modelProbe, {
    revision: SHA64,
    models: { objectId: randomUUID(), sha256: SHA64, byteLength: 64 },
  });
  assert.equal(modelObj.byteLength, 64);

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const window = readTransferWindow({
    ticketId: randomUUID(),
    objectId: randomUUID(),
    hostId: "host-1",
    storeId: "store-1",
    sessionId: randomUUID(),
    generation: "1",
    correlationId: randomUUID(),
    direction: "fromHost",
    offset: 0,
    length: 64,
    sha256: SHA64,
    expiresAt: new Date(Date.now() + 15_000).toISOString(),
  });
  const auth = projectTransferAuthorization(window, privateKey);
  assert.equal(validProjectTransferAuthorization(window, publicKey, auth), true);
  assert.equal(
    validProjectTransferAuthorization({ ...window, length: 65 }, publicKey, auth),
    false,
  );
});
