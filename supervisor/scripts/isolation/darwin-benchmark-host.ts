import type {
  BootedHost,
  FenceInput,
} from "../../src/__tests__/_fixtures/boot-host";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";

import {
  isolationCapabilityDigest,
  parseIsolationIntent,
} from "../../../runtime/execution-isolation";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import {
  bootHost,
  envelope,
  fixtureIsolationCapability,
  fixtureSupervisorRelease,
} from "../../src/__tests__/_fixtures/boot-host";
import { openHostState } from "../../src/host-state";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root";
import {
  createDarwinOfflineAcpFixture,
  createDarwinOfflineWorktree,
} from "../../test/fixtures/darwin-offline-acp";
import { materializeEmptyInputs } from "../../test/fixtures/darwin-offline-workspace";

export async function bootDarwinBenchmarkHost(root: string): Promise<
  Readonly<{
    host: BootedHost;
    prepare: (
      fence: Required<FenceInput>,
    ) => Promise<ReturnType<typeof envelope>>;
  }>
> {
  const { arch } = process;

  assert.ok(arch === "arm64" || arch === "x64");
  const runtimeRoot = await realpath(root);
  const homeRoot = join(runtimeRoot, "homes");

  await mkdir(homeRoot, { mode: 0o700 });
  const [fixture, installedRelease, homeParent] = await Promise.all([
    createDarwinOfflineAcpFixture(runtimeRoot),
    fixtureSupervisorRelease(runtimeRoot),
    assertCanonicalDirectoryNoFollow(homeRoot),
  ]);
  const state = openHostState({ stateDir: join(runtimeRoot, "db") });
  const capability = {
    ...fixtureIsolationCapability(state),
    osVersion: release(),
    arch,
  };
  const capabilityDigest = isolationCapabilityDigest(capability);
  const resolved = resolveIsolationPolicy({
    platform: { required: true, workspace: "worktree", network: "none" },
    restrictions: [],
    assignedGrants: {},
    demand: { required: true, workspace: "worktree", network: "none" },
  });

  if (!resolved.allowed) {
    state.close();
    throw new Error("Offline benchmark isolation policy is unavailable");
  }
  const { policy, policyDigest } = resolved;
  let booted: BootedHost;

  try {
    booted = await bootHost({
      runtimeRoot,
      hostState: state,
      spawnOverrides: {},
      installedRelease,
      verifiedIsolation: () => capability,
      offlineIsolation: {
        homeParent,
        assertRunnerReady(request, intent) {
          assert.equal(request.executor.agent, "codex");
          assert.equal(request.executor.model, "fixture");
          assert.equal(intent.target.capabilityDigest, capabilityDigest);
        },
        start: fixture.start,
      },
    });
  } catch (error) {
    state.close();
    throw error;
  }

  const host: BootedHost = {
    ...booted,
    async stop() {
      try {
        await booted.stop();
      } finally {
        state.close();
      }
    },
  };

  async function prepare(
    fence: Required<FenceInput>,
  ): Promise<ReturnType<typeof envelope>> {
    const commandId = randomUUID();
    const handle = "ws_" + randomUUID().replaceAll("-", "");
    const runRoot = join(runtimeRoot, fence.runId);

    await mkdir(runRoot, { mode: 0o700 });
    const worktree = await createDarwinOfflineWorktree(runRoot);
    const workspace = await assertCanonicalDirectoryNoFollow(worktree.checkout);

    state.setFence(fence.runId, fence.assignmentId, fence.assignmentEpoch);
    state.insertWorkspace({
      id: handle,
      runId: fence.runId,
      projectSlug: "fixture",
      kind: "git_worktree",
      path: worktree.checkout,
      realPath: workspace.realPath,
      fileRoots: { workspace },
      repoPath: worktree.repo,
      runDir: join(runtimeRoot, ".maister", "fixture", "runs", fence.runId),
      adoptedAt: new Date().toISOString(),
      releasedAt: null,
      contextMounts: null,
    });
    await materializeEmptyInputs(
      host,
      { ...fence, kind: "assignment" },
      handle,
    );

    return envelope(
      "session.create",
      fence,
      {
        executionWorkspaceId: handle,
        sessionName: "default",
        stepId: "fixture",
        executor: { agent: "codex", model: "fixture" },
        runner: {
          version: 1,
          runnerId: "codex-default",
          adapter: "codex",
          capabilityAgent: "codex",
          model: "fixture",
          provider: { kind: "openai" },
          permissionPolicy: "default",
        },
        isolationIntent: parseIsolationIntent({
          version: 1,
          owner: {
            kind: "acp_session",
            commandId,
            runId: fence.runId,
            assignmentId: fence.assignmentId,
            assignmentEpoch: fence.assignmentEpoch,
            slot: "default",
          },
          target: {
            hostKey: state.hostKey,
            storeId: state.storeId,
            bootId: state.bootId,
            workspace: { id: handle, generation: 1 },
            capabilityDigest,
          },
          policy,
          policyDigest,
          authorityDigest: "b".repeat(64),
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
        }),
      },
      commandId,
    );
  }

  return { host, prepare };
}
