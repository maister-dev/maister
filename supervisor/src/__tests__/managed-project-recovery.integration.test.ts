import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import pino from "pino";
import { expect, it, vi } from "vitest";

import {
  configOperationDigest,
  disposalDigest,
  projectLookup,
  projectMcpProbeDigest,
  projectOperationDigest,
  projectReceiptDigest,
  projectRemoteTargetDigest,
  setupMaterialKey,
  setupOperationDigest,
  setupResourceKey,
} from "../../../runtime/execution-host-project-operation";
import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import { managedRemoteDigest } from "../../../runtime/managed-remote";
import { createProjectChecks } from "../../../runtime/project-checks";
import { openHostState } from "../host-state";
import { disposeManagedCheckout } from "../managed-checkout-disposal";
import { applyManagedConfig } from "../managed-project-config";
import { stageProjectInput } from "../managed-project-input";
import { settleProjectOperation } from "../managed-project-settlement";
import { checkoutSnapshot, gitPolicy } from "../managed-remote";
import { privateDirectory } from "../prepare-owned-workspace";
import { observeProjectChecks, ProviderUnavailable } from "../project-checks";
import { applyProjectSetup, applyProtectedProjectSetup } from "../project-dependency-setup";
import { applyProjectMcpProbe } from "../project-mcp-probe";
import { withSqliteFileLock } from "../sqlite-file-lock";
import { inspectOwnedGitState } from "../workspace-git-checkpoint";
import { executeWorkspaceGit } from "../workspace-source";

const binding = {
  kind: "install", projectId: "project-a", repositoryId: "project-a",
  sourceRevision: "2", revision: "1", digest: "a".repeat(64),
  locator: "https://github.com/org/repo.git", ref: "refs/heads/main",
} as const;

async function fixture() {
  const stateDir = await mkdtemp(join(tmpdir(), "maister-project-recovery-"));
  let now = Date.now();
  const state = openHostState({ stateDir, now: () => new Date(now) });
  state.applyProjectBinding(binding);
  const root = state.stateDirReal!;
  const scope = {
    projectId: binding.projectId, sourceRevision: binding.sourceRevision,
    grantRevision: binding.revision, hostId: "machine-b", storeId: state.storeId,
    deadline: new Date(now + 60_000).toISOString(), authorityDigest: binding.digest,
  };
  const input = async (bytes: Buffer) => {
    const operationId = randomUUID();
    const projection = { objectId: operationId, byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    await stageProjectInput(root, projection, bytes);
    return { ...scope, operationId, projection };
  };
  return {
    root, state, scope, input,
    expire: () => { now += 60_000; },
    async [Symbol.asyncDispose]() {
      state.close();
      await rm(stateDir, { recursive: true, force: true });
    },
  };
}

it("expires only the exact pre-effect writer and releases a later interrupted inspection", async () => {
  await using host = await fixture();
  const { scope, state: { projectOperations: store } } = host;
  const request = {
    ...scope, operationId: randomUUID(), decisionId: randomUUID(),
    action: "fetch", branch: binding.ref, remoteId: "origin",
    expectedHead: "b".repeat(40), checkoutGeneration: 1, fence: 1,
    targetDigest: projectRemoteTargetDigest(binding.locator, binding.ref),
  } as const;
  const claim = { ...request, requestDigest: projectOperationDigest(request) };
  const key = { ...projectLookup(claim), purpose: "remote_mutation", ownerId: claim.projectId, authorityDigest: claim.authorityDigest } as const;
  expect(store.acceptFetch(claim).kind).toBe("execute");
  expect((await settleProjectOperation(host.state, key)).phase).toBe("accepted");
  host.expire();
  await expect(settleProjectOperation(host.state, { ...key, ownerId: "other" })).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await settleProjectOperation(host.state, key)).phase).toBe("rejected");
  const change = { action: "inspect", remoteId: "origin", expectedHead: claim.expectedHead } as const;
  const inspect = {
    ...request, ...change, fence: 2, operationId: randomUUID(),
    deadline: new Date(Date.parse(scope.deadline) + 60_000).toISOString(),
    targetDigest: managedRemoteDigest(binding.locator, binding.ref, change),
  };
  const next = { ...inspect, requestDigest: projectOperationDigest(inspect) };
  expect(store.acceptFetch(next).kind).toBe("execute");
  store.markIndeterminate(next);
  host.expire();
  expect((await settleProjectOperation(host.state, { ...key, ...projectLookup(next) })).phase).toBe("rejected");
});

it("IT-ISO-10 records original-store no-start for a missing protected setup and fences late delivery", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "maister-setup-absence-"));
  let state = openHostState({ stateDir });

  try {
    const operationId = randomUUID();
    const material = {
      operationId, hostId: "machine-b", storeId: state.storeId,
      projectId: binding.projectId, grantRevision: binding.revision,
      sourceRevision: binding.sourceRevision, authorityDigest: binding.digest,
      deadline: new Date(Date.now() - 60_000).toISOString(), trustRevision: 1,
      installGeneration: 1, packageId: "package", memberId: "member", memberRef: "cap",
      physicalKey: setupResourceKey(binding.projectId, "cap"),
      runnerDigest: "c".repeat(64), scriptDigest: "d".repeat(64),
      projection: { objectId: operationId, byteLength: 10, sha256: "e".repeat(64) },
    };
    const { hostKey, storeId, bootId } = state;
    const decision = resolveIsolationPolicy({
      platform: { required: true, workspace: "none", network: "none" },
      restrictions: [], assignedGrants: {},
      demand: { required: true, workspace: "none", network: "none" },
    });
    if (!decision.allowed) throw new Error("Missing fixture isolation policy");
    const isolationIntent = parseIsolationIntent({
      version: 1, policy: decision.policy, policyDigest: decision.policyDigest,
      authorityDigest: material.authorityDigest, expiresAt: material.deadline,
      owner: { kind: "project_setup", operationId, scope: { kind: "project", projectId: material.projectId } },
      target: { hostKey, storeId, bootId, workspace: null, capabilityDigest: "f".repeat(64) },
    });
    const sealed = { ...material, materialKey: setupMaterialKey(material), isolationIntent };
    const setupRequest = { ...sealed, requestDigest: setupOperationDigest(sealed) };
    const key = {
      ...projectLookup(setupRequest), setupRequest, purpose: "dependency_setup",
      ownerId: material.projectId, authorityDigest: material.authorityDigest,
    } as const;

    state.close();
    state = openHostState({ stateDir });
    expect(state.bootId).not.toBe(bootId);
    await expect(settleProjectOperation(state, { ...key, ownerId: "other" })).rejects.toThrow();
    expect(state.projectOperations.lookup(key)).toBeNull();

    const settled = await settleProjectOperation(state, key);
    expect(settled).toMatchObject({
      phase: "rejected",
      error: { reason: "source_unavailable" },
      isolationRetirement: {
        reason: "no_start", owner: isolationIntent.owner, target: isolationIntent.target,
        policyDigest: isolationIntent.policyDigest, evidenceDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
      },
    });
    expect(settled.isolationRetirement).not.toHaveProperty("executionId");
    expect(state.isolation.getOperation(operationId)).toBeNull();
    await expect(applyProtectedProjectSetup(state, setupRequest, isolationIntent, undefined)).resolves.toEqual(settled);
    state.close();
    state = openHostState({ stateDir });
    expect(state.projectOperations.lookup(key)).toEqual(settled);
    const compacted = state.projectOperations.retire({ ...projectLookup(key), appliedDigest: projectReceiptDigest(settled) });
    expect(compacted).toMatchObject({ phase: "retired", isolationRetirement: settled.isolationRetirement });
    await expect(settleProjectOperation(state, key)).resolves.toEqual(compacted);
    expect(state.isolation.getOperation(operationId)).toBeNull();
  } finally {
    state.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

it("rejects retired invalid assets and permits a subsequent non-executable Bash setup", async () => {
  await using host = await fixture();
  const setup = async (script: string, invalid = false) => {
    const bytes = Buffer.from(JSON.stringify([{ path: "setup.sh", executable: false, bytes: Buffer.from(script).toString("base64") }]));
    const scope = {
      ...await host.input(invalid ? Buffer.from("{") : bytes),
      trustRevision: 1, installGeneration: 1, packageId: "package",
      memberId: "member", memberRef: "cap", physicalKey: setupResourceKey(binding.projectId, "cap"),
      runnerDigest: "c".repeat(64), scriptDigest: createHash("sha256").update(script).digest("hex"),
    };
    const request = { ...scope, materialKey: setupMaterialKey(scope) };
    return applyProjectSetup(host.state, { ...request, requestDigest: setupOperationDigest(request) });
  };
  await expect(setup("true", true)).rejects.toMatchObject({ code: "PRECONDITION" });
  await expect(setup("ln -s setup.sh invalid")).resolves.toMatchObject({
    phase: "rejected", error: { reason: "host_setup_unverified" },
  });
  await expect(setup('[[ -n "$BASH_VERSION" ]]')).resolves.toMatchObject({ phase: "completed" });
});

it("validates staged probe input and rechecks authority after a real MCP handshake", async () => {
  await using host = await fixture();
  const probe = async (value: string) => {
    const request = {
      ...await host.input(Buffer.from(value)), runnerId: "runner", runnerRevision: "d".repeat(64),
      approvedProfile: "e".repeat(64), bindingId: "binding", serverId: "server", transport: "stdio",
    } as const;
    let checks = 0;
    return applyProjectMcpProbe(host.state, { ...request, requestDigest: projectMcpProbeDigest(request) },
      () => ++checks <= 3 ? { adapter: "codex", provider: { kind: "openai" } } : undefined, host.root);
  };
  await expect(probe("{}")).rejects.toMatchObject({ code: "PRECONDITION" });
  await expect(probe(JSON.stringify({
    transport: "stdio", command: process.execPath, args: [join(import.meta.dirname, "_fixtures", "fake-mcp-server.mjs"), "ok"],
  }))).resolves.toMatchObject({ phase: "rejected", error: { reason: "mcp_probe_failed" } });
});

it("does not create a directory outside its private parent before refusal", async () => {
  await using host = await fixture();
  const parent = await privateDirectory(host.root, "inside");
  await expect(privateDirectory(parent, "../escaped")).rejects.toMatchObject({ code: "PRECONDITION" });
  expect(await readdir(host.root)).not.toContain("escaped");
});

it("tolerates a small clock difference and distinguishes temporary provider failures from authority failures", async () => {
  await using host = await fixture();
  const giteaBinding = {
    kind: "install", projectId: "project-gitea", repositoryId: "project-gitea",
    sourceRevision: "2", revision: "1", digest: "a".repeat(64),
    locator: "https://gitea.example.test/org/repo.git", ref: "refs/heads/main",
  } as const;
  host.state.applyProjectBinding(giteaBinding);
  vi.stubEnv("GITEA_TOKEN", "test-token");
  const checks = createProjectChecks({
    ...host.scope, projectId: giteaBinding.projectId, operationId: randomUUID(),
    deadline: new Date(Date.now() + 36_000).toISOString(),
    commit: "b".repeat(40), ref: "refs/heads/task", claimedAt: new Date().toISOString(),
    publicationGeneration: 2, repoIdentity: "gitea.example.test/org/repo", publicationId: "b".repeat(64),
    waitId: "c".repeat(64), baseRef: giteaBinding.ref, prNumber: 42, query: "pr", issuer: "gitea-actions", checks: [],
  });
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
  try {
    await expect(observeProjectChecks(host.state, checks, pino({ level: "silent" }))).rejects.toBeInstanceOf(ProviderUnavailable);
    expect(provider).toHaveBeenCalledTimes(1);
  } finally {
    provider.mockRestore();
    vi.unstubAllEnvs();
  }
});

async function seedManagedCheckout(host: Awaited<ReturnType<typeof fixture>>) {
  const { scope, state } = host;
  const store = state.projectOperations;
  const git = (cwd: string, args: string[]) =>
    executeWorkspaceGit([...gitPolicy, "-C", cwd, ...args]);

  const fetchReq = {
    ...scope,
    operationId: randomUUID(),
    decisionId: randomUUID(),
    action: "fetch",
    branch: binding.ref,
    remoteId: "origin",
    expectedHead: "b".repeat(40),
    checkoutGeneration: 1,
    fence: 1,
    targetDigest: projectRemoteTargetDigest(binding.locator, binding.ref),
  } as const;
  const fetchClaim = { ...fetchReq, requestDigest: projectOperationDigest(fetchReq) };
  const accepted = store.acceptFetch(fetchClaim);
  if (accepted.kind !== "execute") throw new Error("expected checkout reservation");
  const checkoutPath = accepted.checkout.path;

  await mkdir(checkoutPath, { recursive: true });
  await git(checkoutPath, ["init", "--template=", "-q", "-b", "main"]);
  await git(checkoutPath, ["config", "user.name", "Test"]);
  await git(checkoutPath, ["config", "user.email", "test@example.test"]);
  await git(checkoutPath, ["remote", "add", "origin", binding.locator]);
  await writeFile(join(checkoutPath, "README.md"), "hello\n");
  await git(checkoutPath, ["add", "README.md"]);
  await git(checkoutPath, ["commit", "-q", "-m", "init"]);
  const head = await git(checkoutPath, ["rev-parse", "HEAD"]);
  const snap = await checkoutSnapshot(
    checkoutPath,
    (args) => git(checkoutPath, args),
    binding.locator,
    binding.ref,
  );
  store.complete(fetchClaim, {
    objectId: fetchClaim.operationId,
    byteLength: 1,
    sha256: "c".repeat(64),
  });

  const change = {
    action: "inspect",
    remoteId: "origin",
    expectedHead: head,
  } as const;
  const inspectReq = {
    ...scope,
    operationId: randomUUID(),
    decisionId: randomUUID(),
    ...change,
    branch: binding.ref,
    checkoutGeneration: 1,
    fence: 2,
    targetDigest: managedRemoteDigest(binding.locator, binding.ref, change),
  };
  const inspectClaim = {
    ...inspectReq,
    requestDigest: projectOperationDigest(inspectReq),
  };
  expect(store.acceptFetch(inspectClaim).kind).toBe("execute");
  const inspectReceipt = store.complete(
    inspectClaim,
    { objectId: inspectClaim.operationId, byteLength: 1, sha256: "d".repeat(64) },
    {
      branch: binding.ref,
      grantRevision: scope.grantRevision,
      sourceRevision: scope.sourceRevision,
      checkoutGeneration: 1,
      fence: 2,
      snapshot: snap.snapshot,
    },
  );
  store.retire({
    ...projectLookup(inspectClaim),
    appliedDigest: projectReceiptDigest(inspectReceipt),
  });
  return {
    checkoutPath,
    head,
    indexDigest: snap.indexDigest,
    quiescenceId: inspectClaim.operationId,
    preservationDigest: snap.snapshot,
  };
}

it("settles interrupted or expired checkout_disposal without deadlocking writer_claim_id", async () => {
  await using host = await fixture();
  const { scope, state } = host;
  const store = state.projectOperations;
  const seeded = await seedManagedCheckout(host);

  const mkDisposal = (fence: number, quiescenceId: string, deadline: string) => {
    const req = {
      ...scope,
      operationId: randomUUID(),
      deadline,
      checkoutGeneration: 1,
      fence,
      quiescenceId,
      preservationDigest: seeded.preservationDigest,
    };
    return { ...req, requestDigest: disposalDigest(req) };
  };

  // Case 1: untouched-expired checkout_disposal rejects and clears writer_claim_id.
  const expiredClaim = mkDisposal(3, seeded.quiescenceId, scope.deadline);
  const expiredKey = {
    ...projectLookup(expiredClaim),
    purpose: "checkout_disposal" as const,
    ownerId: expiredClaim.projectId,
    authorityDigest: expiredClaim.authorityDigest,
  };
  expect(store.acceptDisposal(expiredClaim).kind).toBe("execute");
  expect((await settleProjectOperation(state, expiredKey)).phase).toBe("accepted");
  host.expire();
  const settledExpired = await settleProjectOperation(state, expiredKey);
  expect(settledExpired).toMatchObject({
    phase: "rejected",
    error: { status: 503, code: "EXECUTOR_UNAVAILABLE", reason: "effect_unconfirmed" },
  });

  // Case 2: verified-removed checkout_disposal completes, sets removed_at, and cleans marker.
  const nextDeadline = new Date(Date.parse(scope.deadline) + 120_000).toISOString();
  const inspectChange = {
    action: "inspect",
    remoteId: "origin",
    expectedHead: seeded.head,
  } as const;
  const inspectReq2 = {
    ...scope,
    operationId: randomUUID(),
    decisionId: randomUUID(),
    deadline: nextDeadline,
    ...inspectChange,
    branch: binding.ref,
    checkoutGeneration: 1,
    fence: 4,
    targetDigest: managedRemoteDigest(binding.locator, binding.ref, inspectChange),
  };
  const inspectClaim2 = {
    ...inspectReq2,
    requestDigest: projectOperationDigest(inspectReq2),
  };
  // Proves writer_claim_id was released by Case 1 settlement.
  expect(store.acceptFetch(inspectClaim2).kind).toBe("execute");
  const inspectReceipt2 = store.complete(
    inspectClaim2,
    { objectId: inspectClaim2.operationId, byteLength: 1, sha256: "e".repeat(64) },
    {
      branch: binding.ref,
      grantRevision: scope.grantRevision,
      sourceRevision: scope.sourceRevision,
      checkoutGeneration: 1,
      fence: 4,
      snapshot: seeded.preservationDigest,
    },
  );
  store.retire({
    ...projectLookup(inspectClaim2),
    appliedDigest: projectReceiptDigest(inspectReceipt2),
  });

  const removedClaim = mkDisposal(5, inspectClaim2.operationId, nextDeadline);
  const removedKey = {
    ...projectLookup(removedClaim),
    purpose: "checkout_disposal" as const,
    ownerId: removedClaim.projectId,
    authorityDigest: removedClaim.authorityDigest,
  };
  expect(store.acceptDisposal(removedClaim).kind).toBe("execute");
  const retired = seeded.checkoutPath + ".retiring-" + removedClaim.operationId;
  const marker = retired + ".verified";
  await writeFile(marker, removedClaim.requestDigest, { mode: 0o600 });
  await rm(seeded.checkoutPath, { recursive: true, force: true });

  const settledRemoved = await settleProjectOperation(state, removedKey);
  expect(settledRemoved).toMatchObject({
    phase: "completed",
    result: {
      objectId: removedClaim.operationId,
      byteLength: 0,
      sha256: createHash("sha256").digest("hex"),
    },
  });
  await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
});

it("transitions disposal and config operations to indeterminate cleanly on lock timeout", async () => {
  await using host = await fixture();
  const { scope, state, root } = host;
  const seeded = await seedManagedCheckout(host);
  const locks = await privateDirectory(root, "project-locks");
  const lockPath = join(locks, basename(dirname(seeded.checkoutPath)));

  // Hold the project lock while running disposeManagedCheckout with a tiny remaining deadline.
  const shortDeadline = new Date(Date.now() + 80).toISOString();
  const disposalReq = {
    ...scope,
    operationId: randomUUID(),
    deadline: shortDeadline,
    checkoutGeneration: 1,
    fence: 3,
    quiescenceId: seeded.quiescenceId,
    preservationDigest: seeded.preservationDigest,
  };
  const disposalClaim = { ...disposalReq, requestDigest: disposalDigest(disposalReq) };
  await withSqliteFileLock(lockPath, async () => {
    const result = await disposeManagedCheckout(state, disposalClaim);
    expect(result.phase).toBe("indeterminate");
  });

  // Test applyManagedConfig lock timeout in a fresh fixture so wall-clock deadline matches host clock.
  await using configHost = await fixture();
  const cfgSeeded = await seedManagedCheckout(configHost);
  const cfgLocks = await privateDirectory(configHost.root, "project-locks");
  const cfgLockPath = join(cfgLocks, basename(dirname(cfgSeeded.checkoutPath)));
  const cfgBytes = Buffer.from("version: 1\n");
  const cfgInput = await configHost.input(cfgBytes);
  const cfgReq = {
    ...cfgInput,
    deadline: new Date(Date.now() + 80).toISOString(),
    checkoutGeneration: 1,
    fence: 3,
    configRevision: 1,
    expectedHead: cfgSeeded.head,
    indexDigest: cfgSeeded.indexDigest,
  };
  const cfgClaim = { ...cfgReq, requestDigest: configOperationDigest(cfgReq) };
  await withSqliteFileLock(cfgLockPath, async () => {
    const result = await applyManagedConfig(configHost.state, cfgClaim);
    expect(result.phase).toBe("indeterminate");
  });
});

it("rejects checkout disposal cleanly on ignored directories and oversized ignored listings", async () => {
  await using host = await fixture();
  const { scope, state } = host;
  const seeded = await seedManagedCheckout(host);

  // Create an ignored directory containing many files (would exceed 64 KiB if expanded without --directory)
  // AND enough top-level ignored files to overflow 64 KiB even with --directory.
  await writeFile(join(seeded.checkoutPath, ".gitignore"), "node_modules/\nignored-*\n");
  const git = (args: string[]) =>
    executeWorkspaceGit([...gitPolicy, "-C", seeded.checkoutPath, ...args]);
  await git(["add", ".gitignore"]);
  await git(["commit", "-q", "-m", "add gitignore"]);
  const head = await git(["rev-parse", "HEAD"]);
  const snap = await checkoutSnapshot(
    seeded.checkoutPath,
    git,
    binding.locator,
    binding.ref,
  );
  const inspectChange = { action: "inspect", remoteId: "origin", expectedHead: head } as const;
  const inspectReq = {
    ...scope,
    operationId: randomUUID(),
    decisionId: randomUUID(),
    ...inspectChange,
    branch: binding.ref,
    checkoutGeneration: 1,
    fence: 3,
    targetDigest: managedRemoteDigest(binding.locator, binding.ref, inspectChange),
  };
  const inspectClaim = { ...inspectReq, requestDigest: projectOperationDigest(inspectReq) };
  expect(state.projectOperations.acceptFetch(inspectClaim).kind).toBe("execute");
  const inspectReceipt = state.projectOperations.complete(
    inspectClaim,
    { objectId: inspectClaim.operationId, byteLength: 1, sha256: "f".repeat(64) },
    {
      branch: binding.ref,
      grantRevision: scope.grantRevision,
      sourceRevision: scope.sourceRevision,
      checkoutGeneration: 1,
      fence: 3,
      snapshot: snap.snapshot,
    },
  );
  state.projectOperations.retire({
    ...projectLookup(inspectClaim),
    appliedDigest: projectReceiptDigest(inspectReceipt),
  });

  // 1. Ignored directory with files -> clean rejection (not indeterminate)
  await mkdir(join(seeded.checkoutPath, "node_modules", "pkg"), { recursive: true });
  await writeFile(join(seeded.checkoutPath, "node_modules", "pkg", "index.js"), "x\n");
  const req1 = {
    ...scope,
    operationId: randomUUID(),
    checkoutGeneration: 1,
    fence: 4,
    quiescenceId: inspectClaim.operationId,
    preservationDigest: snap.snapshot,
  };
  const res1 = await disposeManagedCheckout(state, {
    ...req1,
    requestDigest: disposalDigest(req1),
  });
  expect(res1).toMatchObject({
    phase: "rejected",
    error: { status: 409, code: "CONFLICT", reason: "non_run_operation_conflict" },
  });

  // 2. Oversized ignored listing (>64 KiB stdout -> ERR_CHILD_PROCESS_STDIO_MAXBUFFER) -> clean rejection
  const pad = "x".repeat(80);
  await Promise.all(
    Array.from({ length: 900 }, (_, i) =>
      writeFile(join(seeded.checkoutPath, `ignored-${String(i).padStart(4, "0")}-${pad}`), ""),
    ),
  );
  const req2 = {
    ...scope,
    operationId: randomUUID(),
    checkoutGeneration: 1,
    fence: 5,
    quiescenceId: inspectClaim.operationId,
    preservationDigest: snap.snapshot,
  };
  // Re-establish quiescence at fence 5 so disposal at fence 6 passes disposalOwner.
  const inspectReq2 = { ...inspectReq, operationId: randomUUID(), fence: 5 };
  const inspectClaim2 = { ...inspectReq2, requestDigest: projectOperationDigest(inspectReq2) };
  expect(state.projectOperations.acceptFetch(inspectClaim2).kind).toBe("execute");
  const inspectReceipt2 = state.projectOperations.complete(
    inspectClaim2,
    { objectId: inspectClaim2.operationId, byteLength: 1, sha256: "f".repeat(64) },
    {
      branch: binding.ref,
      grantRevision: scope.grantRevision,
      sourceRevision: scope.sourceRevision,
      checkoutGeneration: 1,
      fence: 5,
      snapshot: snap.snapshot,
    },
  );
  state.projectOperations.retire({
    ...projectLookup(inspectClaim2),
    appliedDigest: projectReceiptDigest(inspectReceipt2),
  });
  const reqOver = {
    ...req2,
    fence: 6,
    quiescenceId: inspectClaim2.operationId,
  };
  const res2 = await disposeManagedCheckout(state, {
    ...reqOver,
    requestDigest: disposalDigest(reqOver),
  });
  expect(res2).toMatchObject({
    phase: "rejected",
    error: { status: 409, code: "CONFLICT", reason: "non_run_operation_conflict" },
  });
});

it("inspectOwnedGitState handles >64 KiB ls-files and ls-tree output without maxBuffer overflow", async () => {
  const rootDir = await realpath(await mkdtemp(join(tmpdir(), "maister-large-git-state-")));
  const repoDir = join(rootDir, "repo");
  const worktreeDir = join(rootDir, "wt");
  try {
    await mkdir(repoDir, { recursive: true });
    const repoGit = (args: string[]) =>
      executeWorkspaceGit(["--no-replace-objects", "--no-optional-locks", "-C", repoDir, ...args]);
    await repoGit(["init", "-q", "-b", "main"]);
    await repoGit(["config", "user.name", "Test"]);
    await repoGit(["config", "user.email", "test@example.test"]);
    const dir = join(repoDir, "src", "long-package-segment-for-buffer-test");
    await mkdir(dir, { recursive: true });
    // ~900 files with ~90-byte paths => >80 KiB in ls-tree and >120 KiB in ls-files --stage.
    await Promise.all(
      Array.from({ length: 900 }, (_, i) =>
        writeFile(join(dir, `module-file-${String(i).padStart(4, "0")}-${"a".repeat(32)}.ts`), "export {};\n"),
      ),
    );
    await repoGit(["add", "."]);
    await repoGit(["commit", "-q", "-m", "large tree"]);
    const head = await repoGit(["rev-parse", "HEAD"]);
    await repoGit(["worktree", "add", "--detach", worktreeDir, head]);
    const wtGitArgs = ["--no-replace-objects", "--no-optional-locks", "-C", worktreeDir];
    const state = await inspectOwnedGitState(
      {
        workspace: {
          id: "ws_" + "a".repeat(32),
          runId: randomUUID(),
          projectSlug: "large",
          kind: "git_worktree",
          path: worktreeDir,
          realPath: worktreeDir,
          repoPath: repoDir,
          runDir: worktreeDir,
          contextMounts: null,
          adoptedAt: new Date().toISOString(),
          releasedAt: null,
        },
        git: wtGitArgs,
      },
      head,
      head,
    );
    expect(state.head).toBe(head);
    expect(state.checkpointHead).toBe(head);
    expect(state.indexDigest).toMatch(/^[a-f0-9]{64}$/u);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
