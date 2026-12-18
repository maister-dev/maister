import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pino from "pino";
import { expect, it, vi } from "vitest";

import {
  projectLookup,
  projectMcpProbeDigest,
  projectOperationDigest,
  projectRemoteTargetDigest,
  setupMaterialKey,
  setupOperationDigest,
  setupResourceKey,
} from "../../../runtime/execution-host-project-operation";
import { managedRemoteDigest } from "../../../runtime/managed-remote";
import { createProjectChecks } from "../../../runtime/project-checks";
import { openHostState } from "../host-state";
import { stageProjectInput } from "../managed-project-input";
import { settleProjectOperation } from "../managed-project-settlement";
import { privateDirectory } from "../prepare-owned-workspace";
import { observeProjectChecks, ProviderUnavailable } from "../project-checks";
import { applyProjectSetup } from "../project-dependency-setup";
import { applyProjectMcpProbe } from "../project-mcp-probe";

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
