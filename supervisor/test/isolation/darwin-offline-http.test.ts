import type { IsolationIntent } from "../../../runtime/execution-isolation";
import type { StartSessionRequest } from "../../src/types";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  isolationCapabilityDigest,
  parseIsolationIntent,
} from "../../../runtime/execution-isolation";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import {
  bootHost,
  completePrompt,
  envelope,
  fixtureIsolationCapability,
  fixtureSupervisorRelease,
  postJson,
  waitFor,
  type BootedHost,
} from "../../src/__tests__/_fixtures/boot-host";
import { materializeEmptyInputs } from "../fixtures/darwin-offline-workspace";
import { REPLAYED_HEADER } from "../../src/command-receipts";
import { openHostState } from "../../src/host-state";
import { ProtectedSessionCreateResultSchema } from "../../src/runtime-events";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root";
import {
  createDarwinOfflineAcpFixture,
  createDarwinOfflineWorktree,
  offlineEdit,
  offlineEditPath,
} from "../fixtures/darwin-offline-acp";

for (const scenario of [
  "apply and replay",
  "before native start",
  "after handshake",
] as const)
  test(
    `ordinary protected HTTP create retains native ownership through ${scenario}`,
    { timeout: 30_000 },
    async () => {
      assert.equal(process.platform, "darwin");
      assert.ok(process.arch === "arm64" || process.arch === "x64");
      const root = await realpath(await mkdtemp("/tmp/ms-http."));
      const homeRoot = join(root, "homes");
      const state = openHostState({ stateDir: join(root, "db") });
      let host: BootedHost | undefined;

      try {
        await mkdir(homeRoot, { mode: 0o700 });
        const [worktree, fixture, installedRelease, homeParent] =
          await Promise.all([
            createDarwinOfflineWorktree(root),
            createDarwinOfflineAcpFixture(root),
            fixtureSupervisorRelease(root),
            assertCanonicalDirectoryNoFollow(homeRoot),
          ]);
        const workspace = await assertCanonicalDirectoryNoFollow(
          worktree.checkout,
        );
        const capability = {
          ...fixtureIsolationCapability(state),
          osVersion: release(),
          arch: process.arch,
        };
        const capabilityDigest = isolationCapabilityDigest(capability);
        const commandId = randomUUID();
        let launches = 0;
        const options = {
          runtimeRoot: root,
          hostState: state,
          spawnOverrides: {},
          installedRelease,
          verifiedIsolation: () => {
            if (
              scenario === "before native start" &&
              existsSync(join(homeRoot, commandId))
            )
              return null;
            if (
              scenario === "after handshake" &&
              host?.registry.list().some((record) => record.acpSessionId)
            )
              return null;
            return capability;
          },
          offlineIsolation: {
            homeParent,
            assertRunnerReady(
              request: StartSessionRequest,
              intent: IsolationIntent,
            ) {
              assert.equal(request.executor.agent, "codex");
              assert.equal(request.executor.model, "fixture");
              assert.equal(intent.target.capabilityDigest, capabilityDigest);
            },
            async start(input: Parameters<typeof fixture.start>[0]) {
              launches++;

              return fixture.start(input);
            },
          },
        };

        host = await bootHost(options);
        const fence = {
          hostKey: state.hostKey,
          runId: randomUUID(),
          assignmentId: randomUUID(),
          assignmentEpoch: 1,
        };
        const handle = "ws_" + "f".repeat(32);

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
          runDir: join(root, ".maister", "fixture", "runs", fence.runId),
          adoptedAt: new Date().toISOString(),
          releasedAt: null,
          contextMounts: null,
        });
        await materializeEmptyInputs(
          host,
          { ...fence, kind: "assignment" },
          handle,
        );
        const resolved = resolveIsolationPolicy({
          platform: { required: true, workspace: "worktree", network: "none" },
          restrictions: [],
          assignedGrants: {},
          demand: { required: true, workspace: "worktree", network: "none" },
        });

        assert.ok(resolved.allowed);
        const intent = parseIsolationIntent({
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
          policy: resolved.policy,
          policyDigest: resolved.policyDigest,
          authorityDigest: "b".repeat(64),
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
        });
        const runner = {
          version: 1,
          runnerId: "codex-default",
          adapter: "codex",
          capabilityAgent: "codex",
          model: "fixture",
          provider: { kind: "openai" },
          permissionPolicy: "default",
        };
        const create = envelope(
          "session.create",
          fence,
          {
            executionWorkspaceId: handle,
            sessionName: "default",
            stepId: "fixture",
            executor: { agent: "codex", model: "fixture" },
            runner,
            isolationIntent: intent,
          },
          commandId,
        );
        if (scenario === "apply and replay") {
          const mismatch = await postJson(host.url + "/sessions", {
            ...create,
            payload: {
              ...create.payload,
              runner: { ...runner, model: "unapproved" },
            },
          });
          assert.equal(mismatch.status, 409, JSON.stringify(mismatch.body));
          assert.equal(state.getReceipt(commandId), null);
          assert.equal(launches, 0);
        }
        const created = await postJson(host.url + "/sessions", create);

        if (scenario !== "apply and replay") {
          assert.notEqual(created.status, 201);
          assert.equal(launches, scenario === "before native start" ? 0 : 1);
          await waitFor(
            () => state.getReceipt(commandId)?.phase === "rejected",
            5_000,
          );
          const retired = state.isolation.getCommand(commandId);

          assert.equal(retired?.phase, "retired");
          assert.equal(
            retired.retirement_kind,
            scenario === "before native start" ? "no_start" : "scope_empty",
          );
          assert.equal(retired.applied_digest, null);
          assert.equal(
            await readFile(join(worktree.checkout, offlineEditPath), "utf8"),
            "original\n",
          );
          return;
        }

        assert.equal(created.status, 201, JSON.stringify(created.body));
        const result = ProtectedSessionCreateResultSchema.parse(created.body);

        assert.equal(launches, 1);
        assert.equal(Object.hasOwn(created.body, "pid"), false);
        assert.equal(
          state.isolation.get(result.isolationApplied.executionId)?.phase,
          "applied",
        );
        assert.equal(state.getReceipt(commandId)?.phase, "completed");
        assert.equal(
          await readFile(join(worktree.checkout, offlineEditPath), "utf8"),
          "original\n",
        );
        const replay = await postJson(host.url + "/sessions", create);

        assert.equal(replay.status, 201);
        assert.equal(replay.headers.get(REPLAYED_HEADER), "true");
        assert.deepEqual(replay.body, result);
        assert.equal(launches, 1);
        const prompts = `${host.url}/sessions/${result.sessionId}/prompts`;
        const prompt = {
          stepId: "fixture",
          prompt: "Edit the assigned offline fixture",
        };
        const missingBinding = await postJson(
          prompts,
          envelope("session.prompt", fence, prompt),
        );

        assert.equal(
          missingBinding.status,
          409,
          JSON.stringify(missingBinding.body),
        );
        const completed = await completePrompt(
          host,
          result.sessionId,
          envelope("session.prompt", fence, {
            ...prompt,
            isolationBinding: {
              version: 1,
              createCommandId: commandId,
              executionId: result.isolationApplied.executionId,
              policyDigest: intent.policyDigest,
            },
          }),
        );

        assert.equal(completed.status, 200, JSON.stringify(completed.body));
        assert.equal(
          await readFile(join(worktree.checkout, offlineEditPath), "utf8"),
          offlineEdit,
        );
        assert.match(await worktree.diff(), /^\+Darwin offline ACP edit$/mu);
        assert.equal(
          await readFile(join(worktree.repo, offlineEditPath), "utf8"),
          "original\n",
        );
        assert.equal(
          await readFile(fixture.outsideFile, "utf8"),
          "parent only\n",
        );
        const stopped = await postJson(
          `${host.url}/sessions/${result.sessionId}`,
          envelope("session.delete", fence),
          "DELETE",
        );

        assert.equal(stopped.status, 204, JSON.stringify(stopped.body));
        assert.equal(
          state.isolation.get(result.isolationApplied.executionId)?.phase,
          "retired",
        );
        assert.equal(
          state.sessionProcessesForRun(fence.runId)[0]?.phase,
          "released",
        );
      } finally {
        try {
          await host?.stop();
        } finally {
          state.close();
          if (!(await readdir(root)).some((name) => name.startsWith("owned.")))
            await rm(root, { recursive: true });
        }
      }
    },
  );
