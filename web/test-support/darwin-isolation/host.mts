import type { bootNativeHost as NativeEntry } from "./host-contract.d.mts";

import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";

import { isolationCapabilityDigest } from "../../../runtime/execution-isolation";
import { WORKSPACE_OUTPUT_VERIFICATION_SCHEMA } from "../../../runtime/workspace-output-verification";
import {
  bootHost,
  fixtureIsolationCapability,
  fixtureSupervisorRelease,
} from "../../../supervisor/src/__tests__/_fixtures/boot-host";
import { qualifyDarwinWorkspaceCommand } from "../../../supervisor/scripts/isolation/darwin-workspace-command";
import { captureDarwinExecutableIdentity } from "../../../supervisor/src/darwin-executable-identity";
import { openHostState } from "../../../supervisor/src/host-state";
import { assertCanonicalDirectoryNoFollow } from "../../../supervisor/src/workspace-file-root";
import {
  createDarwinOfflineAcpFixture,
  offlineEdit,
  offlineEditPath,
} from "../../../supervisor/test/fixtures/darwin-offline-acp";
import { NATIVE_TRANSITION_MS } from "./native-timing.mts";
import { prepareProjectMcpHost } from "./project-mcp-host.mts";

function offlineCapability(
  state: ReturnType<typeof openHostState>,
  projectRunMcp?: true,
  repoRead?: true,
): ReturnType<typeof fixtureIsolationCapability> {
  assert.ok(process.arch === "arm64" || process.arch === "x64");
  const base = fixtureIsolationCapability(state);
  return {
    ...base,
    osVersion: release(),
    arch: process.arch,
    profiles: [
      ...base.profiles.map((profile) => projectRunMcp ? { ...profile, projectRunMcp } : profile),
      { workloadClass: "acp_session", workspace: "none", network: "none", hardLimits: [] },
      ...(repoRead ? [{
        workloadClass: "acp_session", workspace: "repo_read", network: "none", hardLimits: [],
      } as const] : []),
      ...base.profiles.map((profile) => ({ ...profile, workloadClass: "workspace_command" as const })),
    ],
  };
}

export const bootNativeHost: typeof NativeEntry = async (
  root,
  runnerId,
  observation,
  projectMcp,
  repoRead,
  producerPauseMaxMs,
) => {
  assert.equal(process.platform, "darwin");
  const homeRoot = join(root, "homes");

  await mkdir(homeRoot, { mode: 0o700 });
  const [acp, installedRelease, homeParent] = await Promise.all([
    createDarwinOfflineAcpFixture(root),
    fixtureSupervisorRelease(root),
    assertCanonicalDirectoryNoFollow(homeRoot),
  ]);
  const state = openHostState({ stateDir: join(root, "db") });

  try {
    const capability = offlineCapability(state, projectMcp ? true : undefined, repoRead);
    const mcp = projectMcp ? await prepareProjectMcpHost({
      root, state, gate: acp.gateIdentity, config: projectMcp, offlineEdit,
    }) : undefined;
    const shell = await captureDarwinExecutableIdentity("/bin/bash");
    const capabilityDigest = isolationCapabilityDigest(capability);
    let approvedRunner = runnerId;
    let launches = 0;
    const supervisor = await bootHost({
      runtimeRoot: root,
      hostState: state,
      producerPauseMaxMs,
      spawnOverrides: {},
      installedRelease,
      verifiedIsolation: () => capability,
      offlineWorkspaceCommand: {
        createCommand(input) {
          return qualifyDarwinWorkspaceCommand({ root, gate: acp.gateIdentity, verifier: acp.verifierIdentity, shell, ...input });
        },
      },
      offlineIsolation: {
        ...mcp,
        homeParent,
        assertRunnerReady(request, intent) {
          assert.ok(approvedRunner);
          assert.equal(request.runner?.runnerId, approvedRunner);
          assert.equal(request.executor.agent, "codex");
          assert.equal(request.executor.model, "gpt-5-codex");
          assert.equal(intent.target.capabilityDigest, capabilityDigest);
        },
        async start(input) {
          launches++;

          if (mcp) return mcp.start(input);
          // A verification worker may restart while this ACP session remains live.
          // The gate also enforces the original isolation intent's earlier deadline.
          const session = { ...input, sessionTimeoutMs: NATIVE_TRANSITION_MS };

          if (!observation) return acp.start(session);
          const worker = await acp.start({
            ...session,
            ...("beforeAuthorize" in observation
              ? { owner: {
                  ...input.owner,
                  async assertCurrent() {
                    await observation.beforeAuthorize();
                    await input.owner.assertCurrent();
                  },
                } }
              : { loopbackPort: observation.loopbackPort }),
          });

          try {
            await observation.workerStarted(worker.registration.workerPid);

            return worker;
          } catch (error) {
            worker.stop();
            await worker.dispose();
            throw error;
          }
        },
      },
    });

    return {
      url: supervisor.url,
      capability,
      offlineEdit,
      offlineEditPath,
      outsideFile: acp.outsideFile,
      launches: () => launches,
      nextRuntimeEventPosition: () => state.nextRuntimeEventPosition(),
      outputVerification(commandId) {
        const receipt = state.getReceipt(commandId);

        assert.equal(receipt?.requestSchema, WORKSPACE_OUTPUT_VERIFICATION_SCHEMA);
        assert.equal(receipt.phase, "completed");

        return receipt.body;
      },
      checkoutPath(handle) {
        const workspace = state.getWorkspace(handle);

        assert.ok(workspace);

        return workspace.realPath;
      },
      async registerCheckout({
        owner,
        handle,
        project,
        checkout,
        inputDigest,
      }) {
        assert.equal(owner.hostKey, state.hostKey);
        const workspace = await assertCanonicalDirectoryNoFollow(checkout);

        state.setFence(owner.runId, owner.assignmentId, owner.assignmentEpoch);
        state.insertWorkspace({
          id: handle,
          runId: owner.runId,
          projectSlug: project.projectId,
          kind: "git_worktree",
          path: checkout,
          realPath: workspace.realPath,
          fileRoots: { workspace },
          repoPath: project.repo,
          runDir: join(
            root,
            ".maister",
            project.projectId,
            "runs",
            owner.runId,
          ),
          adoptedAt: new Date().toISOString(),
          releasedAt: null,
          contextMounts: null,
        });
        state.recordWorkspaceInput(handle, 1, inputDigest, "ownWorktree");
        approvedRunner = project.runnerId;
      },
      phase: (id) => state.isolation.get(id)?.phase,
      retirementKind: (id) => state.isolation.get(id)?.retirement_kind,
      facadeScope(parentExecutionId) {
        const child = state.isolationMcpFacades.get(parentExecutionId);

        if (!child) return undefined;
        return {
          executionId: child.execution_id,
          phase: child.phase,
          retirementKind: child.retirement_kind,
        };
      },
      processPhases: (runId) =>
        state.sessionProcessesForRun(runId).map(({ phase }) => phase),
      async stop() {
        try {
          await supervisor.stop();
        } finally {
          state.close();
        }
      },
    };
  } catch (error) {
    state.close();
    throw error;
  }
};

/** Reopen the original developer store for receipt reads and retirement. */
export const reopenNativeReceiptHost: typeof import("./host-contract.d.mts").reopenNativeReceiptHost =
  async (root) => {
    assert.equal(process.platform, "darwin");
    const installedRelease = await fixtureSupervisorRelease(root);
    const state = openHostState({ stateDir: join(root, "db") });

    try {
      const capability = offlineCapability(state);
      const supervisor = await bootHost({
        runtimeRoot: root,
        hostState: state,
        spawnOverrides: {},
        installedRelease,
        verifiedIsolation: () => capability,
      });

      return {
        url: supervisor.url,
        capability,
        phase: (id) => state.isolation.get(id)?.phase,
        retirementKind: (id) => state.isolation.get(id)?.retirement_kind,
        isScopeCompacted(executionId) {
          const scope = state.isolation.get(executionId);

          return Boolean(scope?.compacted_at && scope.native_witness_json === null);
        },
        processPhases: (runId) =>
          state.sessionProcessesForRun(runId).map(({ phase }) => phase),
        async stop() {
          try {
            await supervisor.stop();
          } finally {
            state.close();
          }
        },
      };
    } catch (error) {
      state.close();
      throw error;
    }
  };
