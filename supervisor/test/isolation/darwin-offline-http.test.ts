import type { IsolationIntent } from "../../../runtime/execution-isolation";
import type { StartSessionRequest } from "../../src/types";

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { release } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { EXECUTION_HOST_KEY_HEADER, WORKLOAD_WEB_ORIGIN_HEADER } from "../../../runtime/execution-host-address";
import { parseCommandReceiptV2, type CommandReceiptV2 } from "../../../runtime/command-evidence";
import {
  isolationCapabilityDigest,
  parseIsolationIntent,
} from "../../../runtime/execution-isolation";
import { computeIntegrityLimitsDigest, parseWorkspaceIntegrityResult } from "../../../runtime/operational-workspace";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import {
  prepareDarwinProtectedSessionProfile,
  startOwnedDarwinSessionProbe,
} from "../../scripts/isolation/darwin-launch";
import { createNativeDeveloperFacadeStarter } from "../../scripts/isolation/darwin-mcp-launch";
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
import { compileColdDarwinGate } from "./darwin-test-binaries";
import { REPLAYED_HEADER } from "../../src/command-receipts";
import { executeWorkloadControl } from "../../src/connector/read-dispatch";
import { captureDarwinExecutableIdentity } from "../../src/darwin-executable-identity";
import { captureDarwinMcpShim } from "../../src/darwin-owned-mcp";
import { openHostState, workspaceProjectBindingDigest } from "../../src/host-state";
import { DEFAULT_KILL_GRACE_MS } from "../../src/http-api/types";
import { workspaceIsolationKey } from "../../src/isolation-store";
import { ProtectedSessionCreateResultSchema } from "../../src/runtime-events";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root";
import { executeWorkspaceGit, repositoryGitPolicy } from "../../src/workspace-source";
import {
  createDarwinOfflineAcpFixture,
  createDarwinOfflineWorktree,
  offlineEdit,
  offlineEditPath,
} from "../fixtures/darwin-offline-acp";

async function readReceipt(
  host: BootedHost,
  commandId: string,
): Promise<CommandReceiptV2> {
  const response = await host.app.inject({ url: `/commands/${commandId}` });

  assert.equal(response.statusCode, 200, response.body);

  return parseCommandReceiptV2(response.json());
}

async function verifyPreLaunchRefusal(
  host: BootedHost,
  intent: IsolationIntent,
): Promise<void> {
  assert.equal(intent.owner.kind, "acp_session");
  const { commandId, runId } = intent.owner;
  const receipt = await readReceipt(host, commandId);

  assert.equal(receipt.phase, "rejected");
  assert.equal(receipt.hostSessionId, null);
  assert.equal(receipt.terminal?.status, "failed");
  assert.equal(receipt.isolationRetirement?.reason, "no_start");
  assert.deepEqual(receipt.isolationRetirement.owner, intent.owner);
  assert.deepEqual(receipt.isolationRetirement.target, intent.target);
  assert.equal(receipt.isolationRetirement.policyDigest, intent.policyDigest);
  assert.equal(host.hostState.isolation.getCommand(commandId), null);
  assert.deepEqual(host.hostState.sessionProcessesForRun(runId), []);
}

async function verifyRetiredCreate(
  host: BootedHost,
  commandId: string,
  reason: "no_start" | "scope_empty",
): Promise<void> {
  const path = `/commands/${commandId}`;
  const original = await readReceipt(host, commandId);
  const proof = original.isolationRetirement;

  assert.ok(proof);
  assert.equal(proof.reason, reason);
  assert.equal(proof.owner.kind, "acp_session");
  assert.equal(proof.owner.commandId, commandId);
  assert.equal(proof.owner.slot, "default");
  assert.ok(original.terminal);
  const { streamId, sequence, eventId } = original.terminal;
  const retire = () =>
    host.app.inject({
      url: `${path}/retirement`,
      method: "POST",
      payload: {
        expectedRequestSha256: original.requestSha256,
        expectedPhase: original.phase,
        assignmentEpoch: original.assignmentEpoch,
      },
    });
  const early = await retire();

  assert.equal(early.statusCode, 409, early.body);
  assert.match(early.body, /terminal_event_unacked/u);
  host.hostState.ackRuntimeEvents(streamId, sequence);
  const compacted = await retire();

  assert.equal(compacted.statusCode, 200, compacted.body);
  const after = await readReceipt(host, commandId);

  assert.equal(after.phase, original.phase);
  assert.equal(after.requestSha256, original.requestSha256);
  assert.equal(after.terminal?.status, original.terminal.status);
  assert.equal(after.terminal?.eventId, eventId);
  assert.deepEqual(after.isolationRetirement, proof);
  if (after.phase === "completed") {
    assert.deepEqual(after.terminal?.result, { retired: true });
  } else {
    assert.deepEqual(after.terminal?.error, {
      code: original.terminal.error?.code,
      message: "The protected session rejection has been retired",
    });
  }
}

for (const scenario of [
  "apply and replay",
  "checkpoint across supervisor boots",
  "explicit fresh fallback after rejected resume",
  "before native start",
  "overlong gate socket before bootstrap",
  "after handshake",
  "Stop before launchd bootstrap",
  "Stop in an unknown driver",
  "Stop before cold gate connection",
  "Stop before gate authorization",
] as const)
  test(
    `ordinary protected HTTP create retains native ownership through ${scenario}`,
    { timeout: 30_000 },
    async () => {
      assert.equal(process.platform, "darwin");
      assert.ok(process.arch === "arm64" || process.arch === "x64");
      const freshFallback =
        scenario === "explicit fresh fallback after rejected resume";
      const coldStop = scenario === "Stop before cold gate connection";
      const longSocket = scenario === "overlong gate socket before bootstrap";
      const preflightStop =
        scenario === "Stop before launchd bootstrap" ||
        scenario === "Stop in an unknown driver";
      const checkpointed =
        scenario === "checkpoint across supervisor boots" || freshFallback;
      const root = await realpath(await mkdtemp("/tmp/ms-http."));
      const fixtureRoot = longSocket ? join(root, "x".repeat(48)) : root;
      const homeRoot = join(root, "homes");
      const stateDir = join(root, "db");
      const workloadSocket = join(root, "workload.sock");
      let ipc: ReturnType<typeof createServer> | undefined;
      let ipcConnections = 0;
      let state = openHostState({ stateDir });
      let host: BootedHost | undefined;
      let gateReachedAuthorization = false;
      let preflightFailure: unknown;
      let controlDenialPath: string | undefined;
      let releaseGate: () => void = () => {};
      const gateBarrier = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let creating: ReturnType<typeof postJson> | undefined;

      try {
        await mkdir(homeRoot, { mode: 0o700 });
        if (longSocket) await mkdir(fixtureRoot, { mode: 0o700 });
        const [worktree, fixture, installedRelease, homeParent] =
          await Promise.all([
            createDarwinOfflineWorktree(root),
            createDarwinOfflineAcpFixture(fixtureRoot),
            fixtureSupervisorRelease(root),
            assertCanonicalDirectoryNoFollow(homeRoot),
          ]);
        const workspace = await assertCanonicalDirectoryNoFollow(
          worktree.checkout,
        );
        const coldGate = coldStop
          ? await captureDarwinExecutableIdentity(await compileColdDarwinGate(join(root, "cold-gate")))
          : undefined;
        let capability = {
          ...fixtureIsolationCapability(state),
          osVersion: release(),
          arch: process.arch,
        };
        let capabilityDigest = isolationCapabilityDigest(capability);
        const commandId = randomUUID();
        let launches = 0;
        const options = {
          runtimeRoot: root,
          ...(coldStop && { killGraceMs: DEFAULT_KILL_GRACE_MS }),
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

              if (longSocket)
                return fixture.start(input).catch((cause: unknown) => {
                  preflightFailure = cause;
                  throw cause;
                });

              if (preflightStop) {
                if (!input.signal.aborted) await once(input.signal, "abort");
                if (scenario === "Stop in an unknown driver")
                  input.signal.throwIfAborted();

                return fixture.start(input);
              }

              if (coldGate)
                return fixture.start({
                  ...input,
                  gate: coldGate,
                  owner: {
                    ...input.owner,
                    async assertCurrent() {
                      gateReachedAuthorization = true;
                      await input.owner.assertCurrent();
                    },
                  },
                });

              if (scenario === "Stop before gate authorization")
                return fixture.start({
                  ...input,
                  owner: {
                    ...input.owner,
                    async assertCurrent() {
                      gateReachedAuthorization = true;
                      await gateBarrier;
                      await input.owner.assertCurrent();
                    },
                  },
                });

              if (scenario === "apply and replay") {
                assert.ok(host);
                const listener = host.app.server.address();

                assert.ok(listener && typeof listener !== "string");
                assert.equal(listener.address, "127.0.0.1");
                assert.equal(String(listener.port), new URL(host.url).port);
                controlDenialPath = join(
                  input.launch.childEnv.CODEX_HOME,
                  "supervisor-loopback-denied.fixture",
                );

                return fixture.start({
                  ...input,
                  loopbackPort: listener.port,
                  workloadSocket,
                });
              }

              return fixture.start(input);
            },
          },
        };

        async function restart(current: BootedHost): Promise<BootedHost> {
          await current.stop();
          host = undefined;
          const oldBoot = state.bootId;

          state.close();
          state = openHostState({ stateDir });
          assert.notEqual(oldBoot, state.bootId);
          capability = { ...capability, bootId: state.bootId };
          capabilityDigest = isolationCapabilityDigest(capability);

          return bootHost({ ...options, hostState: state });
        }

        host = await bootHost(options);
        if (scenario === "apply and replay") {
          const supervisor = host.app.server;

          ipc = createServer((socket) => {
            ipcConnections++;
            supervisor.emit("connection", socket);
          });
          ipc.listen(workloadSocket);
          await once(ipc, "listening");
        }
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
          const refusedId = randomUUID();
          const refusedIntent = parseIsolationIntent({
            ...intent,
            owner: { ...intent.owner, commandId: refusedId },
          });
          const mismatch = await postJson(host.url + "/sessions",
            envelope("session.create", fence, {
              ...create.payload,
              runner: { ...runner, model: "unapproved" },
              isolationIntent: refusedIntent,
            }, refusedId),
          );

          assert.equal(mismatch.status, 409, JSON.stringify(mismatch.body));
          await verifyPreLaunchRefusal(host, refusedIntent);
          assert.equal(launches, 0);
        }
        creating = postJson(host.url + "/sessions", create);
        if (coldStop || preflightStop) {
          await waitFor(() => {
            if (preflightStop) return launches === 1;
            const scope = state.isolation.getCommand(commandId);

            return !!scope && existsSync(join(root, `owned.${scope.execution_id}`, "launch.err"));
          }, 10_000);
          const pending = await readReceipt(host, commandId);
          assert.equal(state.isolation.getCommand(commandId)?.phase, "pending");
          assert.ok(pending.pendingCreate);
          const stopped = await postJson(
            `${host.url}/sessions/${pending.pendingCreate.hostSessionId}`,
            envelope("session.delete", fence),
            "DELETE",
          );
          const cancelled = await creating;

          assert.notEqual(cancelled.status, 201);
          assert.equal(gateReachedAuthorization, false);
          assert.equal(state.isolation.getCommand(commandId)?.applied_digest, null);
          assert.deepEqual(state.sessionProcessesForRun(fence.runId), []);
          if (scenario === "Stop in an unknown driver") {
            assert.equal(stopped.status, 503, JSON.stringify(stopped.body));
            assert.equal(cancelled.status, 503);
            assert.equal(state.isolation.hasCommandHold(commandId), true);
            const retained = await readReceipt(host, commandId);

            assert.equal(retained.phase, "accepted");
            assert.equal(retained.isolationRetirement, undefined);

            return;
          }
          assert.equal(stopped.status, 204, JSON.stringify(stopped.body));
          assert.equal(state.isolation.hasCommandHold(commandId), false);
          assert.equal((await readReceipt(host, commandId)).pendingCreate, undefined);
          await verifyRetiredCreate(host, commandId, "no_start");
          assert.equal(await readFile(join(worktree.checkout, offlineEditPath), "utf8"), "original\n");
          assert.equal((await readdir(root)).some((name) => name.startsWith("owned.")), false);

          return;
        }
        if (scenario === "Stop before gate authorization") {
          await waitFor(() => gateReachedAuthorization, 10_000);
          const scope = state.isolation.getCommand(commandId);
          const obligation = state.sessionProcessesForRun(fence.runId)[0];

          assert.ok(scope);
          assert.equal(scope.phase, "registered");
          assert.equal(state.getReceipt(commandId)?.phase, "accepted");
          assert.ok(obligation?.hostSessionId);
          assert.ok(obligation.processGroup);
          assert.equal(host.registry.get(obligation.hostSessionId), undefined);
          assert.equal(
            state.releaseWorkspace(handle, new Date().toISOString()),
            false,
          );
          const inventory = await fetch(
            `${host.url}/sessions?runId=${fence.runId}`,
          );
          const held = (await inventory.json()) as {
            details?: { sessionId?: string };
          };

          assert.equal(inventory.status, 503);
          assert.equal(held.details?.sessionId, obligation.hostSessionId);
          const receipt = await readReceipt(host, commandId);

          assert.equal(receipt.hostSessionId, null);
          assert.deepEqual(receipt.pendingCreate, {
            hostSessionId: obligation.hostSessionId,
            storeId: state.storeId,
            bootId: state.bootId,
          });
          const sessionUrl = `${host.url}/sessions/${receipt.pendingCreate.hostSessionId}`;
          const foreignStop = envelope("session.delete", {
            ...fence,
            assignmentId: randomUUID(),
          });
          const fenced = await postJson(sessionUrl, foreignStop, "DELETE");

          assert.equal(fenced.status, 409, JSON.stringify(fenced.body));
          assert.equal(fenced.body.code, "FENCED");
          assert.equal(state.getFence(fence.runId)?.epoch, 1);
          assert.equal(state.getReceipt(foreignStop.command.id), null);
          assert.equal(
            state.isolation.getCommand(commandId)?.phase,
            "registered",
          );
          const prompt = envelope("session.prompt", fence, {
            stepId: "fixture",
            prompt: "Edit the assigned offline fixture",
            isolationBinding: {
              version: 1,
              createCommandId: commandId,
              executionId: scope.execution_id,
              policyDigest: intent.policyDigest,
            },
          });

          const denied = await postJson(`${sessionUrl}/prompts`, prompt);

          assert.equal(denied.status, 404, JSON.stringify(denied.body));
          const stop = envelope("session.delete", fence);
          const stopped = await postJson(sessionUrl, stop, "DELETE");

          assert.equal(stopped.status, 204, JSON.stringify(stopped.body));
          const replayedStop = await postJson(sessionUrl, stop, "DELETE");

          assert.equal(replayedStop.status, 204, JSON.stringify(replayedStop.body));
          assert.equal(
            replayedStop.headers.get("x-maister-command-replayed"),
            "true",
          );
          releaseGate();
          const cancelled = await creating;

          assert.notEqual(
            cancelled.status,
            201,
            JSON.stringify(cancelled.body),
          );
          assert.equal(state.getReceipt(stop.command.id)?.phase, "completed");
          assert.equal(
            state
              .runtimeEventsAfter(state.getRuntimeEventStreamId(), null)
              .some(({ envelope: evt }) => {
                const payload = evt.payload as Record<string, unknown> | null;

                return (
                  evt.eventType === "session.command" &&
                  payload?.commandId === stop.command.id &&
                  payload.kind === "session.delete" &&
                  payload.phase === "completed" &&
                  payload.status === "succeeded"
                );
              }),
            true,
          );
          assert.equal(state.getReceipt(commandId)?.phase, "rejected");
          assert.equal((await readReceipt(host, commandId)).pendingCreate, undefined);
          assert.equal(state.getReceipt(prompt.command.id), null);
          assert.equal(state.isolation.getCommand(commandId)?.phase, "retired");
          assert.equal(
            state.isolation.getCommand(commandId)?.retirement_kind,
            "scope_empty",
          );
          assert.equal(
            state.isolation.getCommand(commandId)?.applied_digest,
            null,
          );
          assert.equal(
            state.sessionProcessesForRun(fence.runId)[0]?.phase,
            "released",
          );
          assert.throws(() => process.kill(obligation.processGroup!, 0), {
            code: "ESRCH",
          });
          await verifyRetiredCreate(host, commandId, "scope_empty");
          assert.equal(
            state
              .runtimeEventsAfter(state.getRuntimeEventStreamId(), null)
              .some(({ envelope }) => envelope.eventType === "session.created"),
            false,
          );
          assert.equal(
            await readFile(join(worktree.checkout, offlineEditPath), "utf8"),
            "original\n",
          );

          return;
        }
        const created = await creating;

        if (longSocket) {
          assert.ok(preflightFailure instanceof Error);
          assert.match(preflightFailure.message, /Darwin fixture socket path is too long/u);
          assert.equal((await readdir(fixtureRoot)).some((name) => name.startsWith("owned.")), false);
          assert.deepEqual(state.sessionProcessesForRun(fence.runId), []);
          assert.equal(state.isolation.getCommand(commandId)?.registered_at, null);
          assert.equal(state.isolation.hasCommandHold(commandId), false);
          const rejected = await readReceipt(host, commandId);

          assert.equal(rejected.phase, "rejected");
          assert.equal(rejected.isolationRetirement?.reason, "no_start");
          const replay = await postJson(host.url + "/sessions", create);

          assert.equal(replay.status, created.status);
          assert.equal(replay.headers.get(REPLAYED_HEADER), "true");
          assert.equal(launches, 1);
          host = await restart(host);
          assert.deepEqual((await readReceipt(host, commandId)).isolationRetirement, rejected.isolationRetirement);
          assert.equal(state.isolation.hasWorkspaceHold(workspaceIsolationKey(workspace.realPath)), false);
          await verifyRetiredCreate(host, commandId, "no_start");

          return;
        }
        if (scenario !== "apply and replay" && !checkpointed) {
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
          if (scenario === "before native start")
            await verifyRetiredCreate(host, commandId, "no_start");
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
        if (checkpointed) {
          if (freshFallback) {
            const firstTurn = await completePrompt(
              host,
              result.sessionId,
              envelope("session.prompt", fence, {
                prompt: "defer-offline-edit refuse-offline-resume",
                stepId: "fixture",
                isolationBinding: {
                  version: 1,
                  createCommandId: commandId,
                  executionId: result.isolationApplied.executionId,
                  policyDigest: intent.policyDigest,
                },
              }),
            );

            assert.equal(firstTurn.status, 200, JSON.stringify(firstTurn.body));
            assert.equal(await worktree.diff(), "");
          }
          const missingBindingCheckpoint = await postJson(
            `${host.url}/sessions/${result.sessionId}/checkpoint`,
            envelope("session.checkpoint", fence),
          );

          assert.equal(
            missingBindingCheckpoint.status,
            409,
            JSON.stringify(missingBindingCheckpoint.body),
          );
          assert.equal(
            (missingBindingCheckpoint.body as { details?: { reason?: string } })
              .details?.reason,
            "isolation_unavailable",
          );

          const mismatchedBindingCheckpoint = await postJson(
            `${host.url}/sessions/${result.sessionId}/checkpoint`,
            envelope("session.checkpoint", fence, {
              isolationBinding: {
                version: 1,
                createCommandId: randomUUID(),
                executionId: result.isolationApplied.executionId,
                policyDigest: intent.policyDigest,
              },
            }),
          );

          assert.equal(
            mismatchedBindingCheckpoint.status,
            409,
            JSON.stringify(mismatchedBindingCheckpoint.body),
          );
          assert.equal(
            (
              mismatchedBindingCheckpoint.body as {
                details?: { reason?: string };
              }
            ).details?.reason,
            "isolation_unavailable",
          );

          const checkpoint = await postJson(
            `${host.url}/sessions/${result.sessionId}/checkpoint`,
            envelope("session.checkpoint", fence, {
              isolationBinding: {
                version: 1,
                createCommandId: commandId,
                executionId: result.isolationApplied.executionId,
                policyDigest: intent.policyDigest,
              },
            }),
          );

          assert.equal(checkpoint.status, 200, JSON.stringify(checkpoint.body));
          await verifyRetiredCreate(host, commandId, "scope_empty");
          assert.equal(
            state.isolation.getCommand(commandId)?.retirement_kind,
            "scope_empty",
          );
          host = await restart(host);
          const next = (acpSessionId?: string) => {
            const id = randomUUID();

            return envelope(
              "session.create",
              fence,
              {
                ...create.payload,
                ...(acpSessionId ? { resumeSessionId: acpSessionId } : {}),
                isolationIntent: {
                  ...intent,
                  owner: { ...intent.owner, commandId: id },
                  target: {
                    ...intent.target,
                    bootId: state.bootId,
                    capabilityDigest,
                  },
                },
              },
              id,
            );
          };
          const wrong = await postJson(
            host.url + "/sessions",
            next("different-session"),
          );

          assert.equal(wrong.status, 409, JSON.stringify(wrong.body));
          assert.equal(launches, 1);
          const resumedRequest = next(result.acpSessionId);
          const resumed = await postJson(
            host.url + "/sessions",
            resumedRequest,
          );

          if (freshFallback) {
            assert.equal(resumed.status, 500, JSON.stringify(resumed.body));
            assert.equal(resumed.body.code, "CHECKPOINT");
            assert.match(
              resumed.body.message,
              /Offline fixture session not found after checkpoint marker/u,
            );
            assert.equal(
              resumed.body.details?.sessionCreateFailure?.stage,
              "acp_handshake",
            );
            assert.equal(
              resumed.body.details?.sessionCreateQuiescence?.process,
              "terminated",
            );
            assert.equal(launches, 2);
            const refusedCommand = resumedRequest.command.id;
            const refusedScope = state.isolation.getCommand(refusedCommand);

            assert.equal(state.getReceipt(refusedCommand)?.phase, "rejected");
            assert.equal(refusedScope?.phase, "retired");
            assert.equal(refusedScope.applied_digest, null);
            assert.equal(
              state
                .sessionProcessesForRun(fence.runId)
                .find((record) => record.commandId === refusedCommand)?.phase,
              "released",
            );
            await verifyRetiredCreate(host, refusedCommand, "scope_empty");
            const retainedHome = join(homeRoot, commandId, "home", "codex");
            const marker = "resume-unavailable.fixture";

            assert.equal(
              await readFile(join(retainedHome, marker), "utf8"),
              "refuse-offline-resume\n",
            );
            assert.equal(
              await readFile(join(retainedHome, "session.fixture"), "utf8"),
              result.acpSessionId,
            );
            assert.equal(await worktree.diff(), "");

            const freshRequest = next();
            const freshHome = join(
              homeRoot,
              freshRequest.command.id,
              "home",
              "codex",
            );

            assert.equal(existsSync(freshHome), false);
            const fresh = await postJson(host.url + "/sessions", freshRequest);

            assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
            assert.equal(launches, 3);
            const successor = ProtectedSessionCreateResultSchema.parse(
              fresh.body,
            );

            assert.notEqual(successor.acpSessionId, result.acpSessionId);
            assert.notEqual(successor.sessionId, result.sessionId);
            assert.notEqual(
              successor.isolationApplied.executionId,
              result.isolationApplied.executionId,
            );
            assert.notEqual(
              successor.isolationApplied.executionId,
              refusedScope.execution_id,
            );
            assert.equal(
              await readFile(join(freshHome, "session.fixture"), "utf8"),
              successor.acpSessionId,
            );
            assert.equal(existsSync(join(freshHome, marker)), false);
            const edit = await completePrompt(
              host,
              successor.sessionId,
              envelope("session.prompt", fence, {
                prompt:
                  "MAIster Output Repair\nFresh conversation fallback\nPrior turn: defer-offline-edit refuse-offline-resume",
                stepId: "fixture",
                isolationBinding: {
                  version: 1,
                  createCommandId: freshRequest.command.id,
                  executionId: successor.isolationApplied.executionId,
                  policyDigest: intent.policyDigest,
                },
              }),
            );

            assert.equal(edit.status, 200, JSON.stringify(edit.body));
            assert.equal(
              await readFile(join(worktree.checkout, offlineEditPath), "utf8"),
              offlineEdit,
            );
            assert.match(
              await worktree.diff(),
              /^\+Darwin offline ACP edit$/mu,
            );
            assert.equal(existsSync(join(freshHome, marker)), false);
            const stopped = await postJson(
              `${host.url}/sessions/${successor.sessionId}`,
              envelope("session.delete", fence),
              "DELETE",
            );

            assert.equal(stopped.status, 204, JSON.stringify(stopped.body));
            await verifyRetiredCreate(
              host,
              freshRequest.command.id,
              "scope_empty",
            );

            return;
          }

          assert.equal(resumed.status, 201, JSON.stringify(resumed.body));
          const successor = ProtectedSessionCreateResultSchema.parse(
            resumed.body,
          );

          assert.equal(successor.acpSessionId, result.acpSessionId);
          assert.notEqual(successor.sessionId, result.sessionId);
          assert.notEqual(
            successor.isolationApplied.executionId,
            result.isolationApplied.executionId,
          );
          assert.equal(launches, 2);
          const send = (createCommandId: string, executionId: string) =>
            envelope("session.prompt", fence, {
              prompt: "Edit after the checkpoint",
              stepId: "fixture",
              isolationBinding: {
                version: 1,
                createCommandId,
                executionId,
                policyDigest: intent.policyDigest,
              },
            });
          const stale = await postJson(
            `${host.url}/sessions/${successor.sessionId}/prompts`,
            send(commandId, result.isolationApplied.executionId),
          );

          assert.equal(stale.status, 409);
          assert.equal(
            await readFile(join(worktree.checkout, offlineEditPath), "utf8"),
            "original\n",
          );
          const edit = await completePrompt(
            host,
            successor.sessionId,
            send(
              resumedRequest.command.id,
              successor.isolationApplied.executionId,
            ),
          );

          assert.equal(edit.status, 200, JSON.stringify(edit.body));
          assert.match(await worktree.diff(), /^\+Darwin offline ACP edit$/mu);
          const stop = (id: string) =>
            postJson(
              `${host?.url}/sessions/${id}`,
              envelope("session.delete", fence),
              "DELETE",
            );

          assert.equal((await stop(successor.sessionId)).status, 204);
          const reused = await postJson(
            host.url + "/sessions",
            next(result.acpSessionId),
          );

          assert.equal(reused.status, 409);
          assert.equal(launches, 2);
          const fresh = await postJson(host.url + "/sessions", next());

          assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
          assert.equal(launches, 3);
          assert.equal(
            (
              await stop(
                ProtectedSessionCreateResultSchema.parse(fresh.body).sessionId,
              )
            ).status,
            204,
          );

          return;
        }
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
        const isolationBinding = {
          version: 1,
          createCommandId: commandId,
          executionId: result.isolationApplied.executionId,
          policyDigest: intent.policyDigest,
        };
        const deferred = await completePrompt(
          host,
          result.sessionId,
          envelope("session.prompt", fence, {
            stepId: "before-repair",
            prompt: "defer-offline-edit",
            isolationBinding,
          }),
        );

        assert.equal(deferred.status, 200, JSON.stringify(deferred.body));
        assert.equal(
          await readFile(join(worktree.checkout, offlineEditPath), "utf8"),
          "original\n",
        );
        const edited = envelope("session.prompt", fence, {
          ...prompt,
          prompt: "report-supervisor-loopback",
          isolationBinding,
        });
        const completed = await completePrompt(host, result.sessionId, edited);

        assert.equal(completed.status, 200, JSON.stringify(completed.body));
        const receiptResponse = await fetch(
          `${host.url}/commands/${edited.command.id}`,
        );

        assert.equal(receiptResponse.status, 200);
        const receipt = (await receiptResponse.json()) as {
          commandId?: string;
          phase?: string;
          runId?: string;
          assignmentEpoch?: number;
        };

        assert.equal(receipt.commandId, edited.command.id);
        assert.equal(receipt.phase, "completed");
        assert.equal(receipt.runId, fence.runId);
        assert.equal(receipt.assignmentEpoch, fence.assignmentEpoch);
        assert.equal(ipcConnections, 0);
        const previousWorkloadSocket = process.env.MAISTER_WORKLOAD_SOCKET;

        try {
          process.env.MAISTER_WORKLOAD_SOCKET = workloadSocket;
          const connectorReceipt = await executeWorkloadControl(
            { operation: "getCommandReceipt", arguments: [edited.command.id] },
            AbortSignal.timeout(3000),
            fence.hostKey,
          );

          assert.equal(connectorReceipt.status, 200);
          assert.deepEqual(connectorReceipt.body, receipt);
          assert.equal(ipcConnections, 1);
        } finally {
          if (previousWorkloadSocket === undefined)
            delete process.env.MAISTER_WORKLOAD_SOCKET;
          else process.env.MAISTER_WORKLOAD_SOCKET = previousWorkloadSocket;
        }
        assert.ok(controlDenialPath);
        assert.equal(
          await readFile(controlDenialPath, "utf8"),
          `127.0.0.1:${new URL(host.url).port} denied\n${workloadSocket} denied\n`,
        );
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
          releaseGate();
          if (creating) await Promise.allSettled([creating]);
          await host?.stop();
          if (ipc?.listening) {
            const closed = once(ipc, "close");

            ipc.close();
            await closed;
          }
        } finally {
          state.close();
          if (!(await readdir(root)).some((name) => name.startsWith("owned.")))
            await rm(root, { recursive: true });
        }
      }
    },
  );


for (const [workspaceMode, drift] of [
  ["none", null],
  ["repo_read", null],
  ["worktree", null],
  ["worktree", "missing V3 advance"],
  ["worktree", "branch before create"],
  ["worktree", "commit before create"],
  ["worktree", "branch before gate release"],
  ["worktree", "commit before gate release"],
  ["worktree", "detached HEAD before gate release"],
] as const)
test(`protected operational HTTP create uses a prepared ${workspaceMode} workspace${drift ? ` and refuses ${drift}` : ""}`, { timeout: 30_000 }, async () => {
  const repoRead = workspaceMode === "repo_read";
  const usesWorktree = workspaceMode === "worktree";
  const readOnlySession = !usesWorktree;
  const originalRepositories = process.env.MAISTER_WORKSPACE_REPOSITORIES;
  const root = await realpath(await mkdtemp("/tmp/ms-no-repo."));
  const homeRoot = join(root, "homes");
  const state = openHostState({ stateDir: join(root, "db") });
  let host: BootedHost | undefined;

  try {
    await mkdir(homeRoot, { mode: 0o700 });
    const [fixture, installedRelease, homeParent] = await Promise.all([
      createDarwinOfflineAcpFixture(root),
      fixtureSupervisorRelease(root),
      assertCanonicalDirectoryNoFollow(homeRoot),
    ]);
    const source = workspaceMode !== "none" ? await createDarwinOfflineWorktree(root) : undefined;
    const commit = source ? await executeWorkspaceGit([
      ...repositoryGitPolicy(), "-C", source.repo, "rev-parse", "--verify", "HEAD^{commit}",
    ]) : null;
    if (source) process.env.MAISTER_WORKSPACE_REPOSITORIES = JSON.stringify({ fixture: source.repo });
    const capability = {
      ...fixtureIsolationCapability(state),
      profiles: [{ workloadClass: "acp_session", workspace: workspaceMode, network: "none", hardLimits: [] }] as const,
    };
    let launches = 0;
    let mutateCheckout: (() => Promise<void>) | undefined;
    host = await bootHost({
      hostState: state,
      runtimeRoot: root,
      installedRelease,
      verifiedIsolation: () => capability,
      offlineIsolation: {
        homeParent,
        assertRunnerReady() {},
        async start(input) {
          launches++;
          if (drift?.endsWith("gate release")) await mutateCheckout?.();
          return fixture.start(input);
        },
      },
    });
    const fence = {
      hostKey: state.hostKey,
      runId: randomUUID(),
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    };
    const owner = { kind: "assignment", ...fence } as const;
    const ownedBranchRef = usesWorktree ? `refs/heads/maister-op/${fence.runId}` : null;
    const prepareId = randomUUID();
    const accepted = await host.app.inject({
      method: "POST",
      url: "/v1/workspaces/prepare",
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: {
        workspaceProtocol: 1,
        command: { id: prepareId, kind: "workspace.prepare", issuedAt: new Date().toISOString() },
        owner,
        payload: commit
          ? {
              mode: usesWorktree ? "ownWorktree" : "readOnlyCheckout",
              repositoryId: "fixture", commit, inputDigest: "a".repeat(64),
              ...(ownedBranchRef && { branch: { ref: ownedBranchRef, exclusive: true } }),
            }
          : { mode: "emptyDirectory", inputDigest: "a".repeat(64) },
      },
    });
    assert.equal(accepted.statusCode, 202, accepted.body);
    await waitFor(() => state.getReceipt(prepareId)?.phase !== "accepted", 5000);
    const prepared = state.getReceipt(prepareId);
    assert.equal(prepared?.phase, "completed", JSON.stringify(prepared?.body));
    const { handle, generation } = (prepared.body as { result: { workspace: { handle: string; generation: number } } }).result.workspace;
    const workspace = state.getWorkspace(handle);
    assert.ok(workspace);
    if (workspaceMode !== "none") {
      assert.ok(workspace.repoPath);
      assert.equal(state.workspacePreparationBaseline(handle, generation), commit);
      assert.equal(await readFile(join(workspace.realPath, offlineEditPath), "utf8"), "original\n");
    } else {
      assert.equal(workspace.repoPath, null);
      assert.deepEqual(await readdir(workspace.realPath), []);
    }
    const limitsBase = {
      maxSizeMiB: 128,
      maxDurationSeconds: 60,
      maxEntries: 10_000,
      worktreeConfigBytes: 1_048_576,
      provenance: { maxSizeMiB: "default", maxDurationSeconds: "default", maxEntries: "default" },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } as const;
    const limits = { ...limitsBase, digest: computeIntegrityLimitsDigest(limitsBase) };
    const currentHost = host;
    async function integrity(
      stage: "capture" | "advance" | "verify",
      payload: object,
      verdict: "clean" | "changed" = "clean",
    ) {
      const id = randomUUID();
      const accepted = await currentHost.app.inject({
        method: "POST",
        url: `/v1/workspaces/${handle}/integrity/${stage}`,
        headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
        payload: {
          workspaceProtocol: 1,
          command: { id, kind: `workspace.integrity.${stage}`, issuedAt: new Date().toISOString() },
          owner,
          payload: { workspaceGeneration: generation, stage, attempt: 1, limits, ...payload },
        },
      });
      assert.equal(accepted.statusCode, 202, accepted.body);
      await waitFor(() => state.getReceipt(id)?.phase !== "accepted", 5000);
      const receipt = state.getReceipt(id);
      assert.equal(receipt?.phase, "completed", JSON.stringify(receipt?.body));
      const result = parseWorkspaceIntegrityResult((receipt.body as { result: unknown }).result);
      assert.equal(result.verdict, verdict, JSON.stringify(result));
      return result;
    }
    const baseline = await integrity("capture", { expectedHead: commit, ownedBranchRef });
    assert.equal(baseline.generation, 0);
    const { manifestDigest } = await materializeEmptyInputs(host, owner, handle);
    const advanced = drift === "missing V3 advance" ? baseline : await integrity("advance", {
      expectedBaselineGeneration: 0,
      expectedBaselineDigest: baseline.baselineDigest,
      materializationDigest: manifestDigest,
      contextMounts: [],
    });
    assert.equal(advanced.generation, drift === "missing V3 advance" ? 0 : 1);
    const verification = {
      expectedBaselineGeneration: 1,
      expectedBaselineDigest: advanced.baselineDigest,
      expectedHead: commit,
      ownedBranchRef,
      materializationDigest: manifestDigest,
      contextVectorDigest: advanced.contextVectorDigest,
      contextMounts: [],
    };
    if (drift !== "missing V3 advance")
      await integrity("verify", { ...verification, verifyPhase: "pre_create" });

    const resolved = resolveIsolationPolicy({
      platform: { required: true, workspace: workspaceMode, network: "none" },
      restrictions: [],
      assignedGrants: {},
      demand: { required: true, workspace: workspaceMode, network: "none" },
    });
    assert.ok(resolved.allowed);
    const commandId = randomUUID();
    const intent = parseIsolationIntent({
      version: 1,
      owner: { kind: "acp_session", commandId, runId: fence.runId,
        assignmentId: fence.assignmentId, assignmentEpoch: 1, slot: "default" },
      target: { hostKey: state.hostKey, storeId: state.storeId, bootId: state.bootId,
        workspace: { id: handle, generation }, capabilityDigest: isolationCapabilityDigest(capability) },
      policy: resolved.policy,
      policyDigest: resolved.policyDigest,
      authorityDigest: "b".repeat(64),
      expiresAt: new Date(Date.now() + 10_000).toISOString(),
    });
    const request = {
      executionWorkspaceId: handle,
      readOnlySession,
      agentKind: "operational",
      sessionName: "default",
      stepId: "fixture",
      executor: { agent: "codex", model: "fixture" },
      runner: { version: 1, runnerId: "codex-default", adapter: "codex", capabilityAgent: "codex",
        model: "fixture", provider: { kind: "openai" }, permissionPolicy: "default" },
      isolationIntent: intent,
    } as const;
    if (repoRead) {
      const refusedId = randomUUID();
      const refusedIntent = parseIsolationIntent({
        ...intent, owner: { ...intent.owner, commandId: refusedId },
      });
      const refused = await postJson(host.url + "/sessions", envelope("session.create", fence, {
        ...request,
        readOnlySession: false,
        isolationIntent: refusedIntent,
      }, refusedId));
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.match(JSON.stringify(refused.body), /isolation_unavailable/u);
      await verifyPreLaunchRefusal(host, refusedIntent);
      assert.equal(launches, 0);
    }
    if (drift) {
      const git = (...args: string[]) => executeWorkspaceGit([
        ...repositoryGitPolicy(), "-C", workspace.realPath, ...args,
      ]);
      mutateCheckout = async () => {
        if (drift === "missing V3 advance") return;
        assert.ok(commit);
        assert.ok(ownedBranchRef);
        if (drift.startsWith("detached")) {
          await git("update-ref", "--no-deref", "HEAD", commit);
          assert.equal(await git("rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
          assert.equal(await git("rev-parse", "--verify", "HEAD^{commit}"), commit);
          return;
        }
        if (drift.startsWith("branch")) {
          const other = "refs/heads/other-operational-branch";
          await git("update-ref", other, commit);
          await git("symbolic-ref", "HEAD", other);
        } else {
          await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
            "commit", "--allow-empty", "-m", "unapproved commit");
        }
        assert.equal(await git("symbolic-ref", "HEAD"),
          drift.startsWith("branch") ? "refs/heads/other-operational-branch" : ownedBranchRef);
        assert.equal((await git("rev-parse", "--verify", "HEAD^{commit}")) === commit, drift.startsWith("branch"));
      };
      const duringGate = drift.endsWith("gate release");
      if (!duringGate) await mutateCheckout();
      const refused = await postJson(host.url + "/sessions", envelope("session.create", fence, request, commandId));
      if (duringGate && refused.status === 503) {
        assert.equal(refused.body.details?.reason, "session_create_exit_unconfirmed");
        const obligation = state.sessionProcessesForRun(fence.runId)
          .find((process) => process.commandId === commandId);
        assert.ok(obligation?.hostSessionId);
        assert.equal(refused.body.details?.sessionId, obligation.hostSessionId);
        const stopped = await postJson(
          `${host.url}/sessions/${obligation.hostSessionId}`,
          envelope("session.delete", fence),
          "DELETE",
        );
        assert.equal(stopped.status, 204, JSON.stringify(stopped.body));
      } else {
        assert.equal(refused.status, 409, JSON.stringify(refused.body));
        assert.match(JSON.stringify(refused.body), /isolation_unavailable/u);
      }
      assert.equal(launches, duringGate ? 1 : 0);
      await waitFor(() => state.getReceipt(commandId)?.phase === "rejected", 5000);
      assert.equal(state.isolation.getCommand(commandId)?.applied_digest, null);
      assert.equal(state.runtimeEventsAfter(state.getRuntimeEventStreamId(), null)
        .some(({ envelope }) => envelope.eventType === "session.created"), false);
      await verifyRetiredCreate(host, commandId, duringGate ? "scope_empty" : "no_start");
      assert.equal(await readFile(join(workspace.realPath, offlineEditPath), "utf8"), "original\n");
      return;
    }
    const created = await postJson(host.url + "/sessions", envelope("session.create", fence, request, commandId));
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(launches, 1);
    const result = ProtectedSessionCreateResultSchema.parse(created.body);
    assert.equal(state.isolation.get(result.isolationApplied.executionId)?.phase, "applied");
    await integrity("verify", { ...verification, verifyPhase: "pre_prompt" });
    const reply = await completePrompt(host, result.sessionId, envelope("session.prompt", fence, {
      stepId: "fixture",
      prompt: repoRead ? "verify-pinned-repository" :
        usesWorktree ? "verify-operational-worktree" : "verify-repository-free",
      isolationBinding: { version: 1, createCommandId: commandId,
        executionId: result.isolationApplied.executionId, policyDigest: intent.policyDigest },
    }));
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    if (repoRead)
      assert.equal(await readFile(join(workspace.realPath, offlineEditPath), "utf8"), "original\n");
    else if (!usesWorktree)
      assert.deepEqual(await readdir(workspace.realPath), []);
    const stopped = await postJson(`${host.url}/sessions/${result.sessionId}`, envelope("session.delete", fence), "DELETE");
    assert.equal(stopped.status, 204, JSON.stringify(stopped.body));
    assert.equal(state.isolation.get(result.isolationApplied.executionId)?.retirement_kind, "scope_empty");
    const terminal = await integrity(
      "verify", { ...verification, verifyPhase: "terminal" }, usesWorktree ? "changed" : "clean",
    );
    if (usesWorktree) assert.ok(terminal.reasonCodes.includes("operational_source_changed"));
  } finally {
    if (originalRepositories === undefined) delete process.env.MAISTER_WORKSPACE_REPOSITORIES;
    else process.env.MAISTER_WORKSPACE_REPOSITORIES = originalRepositories;
    await host?.stop();
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});


test("T19 project MCP refuses non-agent owners and alternative descriptors before admission and retires a cold facade on Stop", { timeout: 20_000 }, async () => {
  const root = await realpath(await mkdtemp("/tmp/ms-mcp-refuse."));
  const homeRoot = join(root, "homes");
  const state = openHostState({ stateDir: join(root, "db") });
  let host: BootedHost | undefined;

  try {
    await mkdir(homeRoot, { mode: 0o700 });
    const [checkout, fixture, installedRelease, homeParent, node] = await Promise.all([
      createDarwinOfflineWorktree(root),
      createDarwinOfflineAcpFixture(root),
      fixtureSupervisorRelease(root),
      assertCanonicalDirectoryNoFollow(homeRoot),
      captureDarwinExecutableIdentity(process.execPath),
    ]);
    const workspace = await assertCanonicalDirectoryNoFollow(checkout.checkout);
    const capability = {
      ...fixtureIsolationCapability(state),
      profiles: [{
        workloadClass: "acp_session", workspace: "worktree", network: "none",
        hardLimits: [], projectRunMcp: true,
      }] as const,
    };
    const webOrigin = "https://web.example.invalid";
    const [shim, entry, gate] = await Promise.all([
      captureDarwinMcpShim(fileURLToPath(new URL("../../src/protected-mcp-stdio.cjs", import.meta.url))),
      captureDarwinMcpShim(fileURLToPath(new URL("./darwin-paired-mcp-facade-probe.mjs", import.meta.url))),
      compileColdDarwinGate(join(root, "cold-gate")).then(captureDarwinExecutableIdentity),
    ]);
    const profilePath = join(root, "facade.sb");
    const facadeProfile = "(version 1) (allow default) (deny network*)";

    await writeFile(profilePath, facadeProfile, { flag: "wx", mode: 0o600 });
    let runnerChecks = 0;
    let adapterStarts = 0;
    let facadeStarts = 0;
    host = await bootHost({
      runtimeRoot: root,
      hostState: state,
      installedRelease,
      killGraceMs: DEFAULT_KILL_GRACE_MS,
      verifiedIsolation: () => capability,
      offlineIsolation: {
        homeParent,
        assertRunnerReady() { runnerChecks++; },
        async start({ owner, intent, launch, signal, mcp }) {
          adapterStarts++;
          assert.ok(mcp);
          const protectedEnvironment = { intent, launch, mcp: mcp.service };
          const profile = await prepareDarwinProtectedSessionProfile(
            fixture.executable, workspace.realPath, protectedEnvironment,
          );
          const path = join(root, "parent.sb");

          await writeFile(path, profile.source, { flag: "wx", mode: 0o600 });
          return startOwnedDarwinSessionProbe({
            fixtureRoot: root, workingDirectory: workspace.realPath,
            gatePath: fixture.gatePath, gateIdentity: fixture.gateIdentity,
            gatePeerVerifier: fixture.verifierIdentity,
            executable: fixture.executable, executableIdentity: fixture.executableIdentity,
            profilePath: path, profileSha256: profile.sha256,
            owner, signal, protectedEnvironment, scopeServices: [mcp.service],
            mode: { kind: "developer" }, timeoutMs: 15_000,
          });
        },
        mcp: {
          webOrigin, privateRoot: homeParent,
          shim, node, verifier: fixture.verifierIdentity,
          installedFacade: { command: node.path, entry: entry.path },
          startFacade(parent) {
            facadeStarts++;
            return createNativeDeveloperFacadeStarter({
              parent, gate, node, entry, verifier: fixture.verifierIdentity,
              fixtureRoot: root, profilePath,
              profileSha256: createHash("sha256").update(facadeProfile).digest("hex"),
            });
          },
        },
      },
    });
    const fence = {
      hostKey: state.hostKey, runId: randomUUID(), assignmentId: randomUUID(), assignmentEpoch: 1,
    };
    const handle = `ws_${randomUUID().replaceAll("-", "")}`;
    state.setFence(fence.runId, fence.assignmentId, fence.assignmentEpoch);
    state.insertWorkspace({
      id: handle, runId: fence.runId, projectSlug: "fixture", kind: "git_worktree",
      path: checkout.checkout, realPath: workspace.realPath, fileRoots: { workspace },
      repoPath: checkout.repo, runDir: join(root, ".maister", "fixture", "runs", fence.runId),
      adoptedAt: new Date().toISOString(), releasedAt: null, contextMounts: null,
    });
    const { inputDigest } = await materializeEmptyInputs(host, { kind: "assignment", ...fence }, handle);
    state.applyProjectBinding({
      kind: "install", projectId: "fixture", repositoryId: "fixture",
      revision: "1", sourceRevision: "1", digest: "a".repeat(64),
      locator: "https://repository.example.invalid/fixture.git", ref: "refs/heads/main",
    });
    const binding = state.getActiveProjectBinding("fixture");

    assert.ok(binding);
    state.putReceipt({
      commandId: randomUUID(), runId: fence.runId, assignmentId: fence.assignmentId,
      epoch: 1, kind: "workspace.prepare", hostKey: state.hostKey,
      requestDigest: "d".repeat(64), hostSessionId: null, eventId: null,
      phase: "completed", httpStatus: 200,
      body: {
        projectBindingDigest: workspaceProjectBindingDigest("fixture", binding),
        result: { workspace: { handle, mode: "ownWorktree", generation: 1 }, inputDigest },
      },
      receivedAt: new Date().toISOString(), completedAt: new Date().toISOString(),
    });
    const resolved = resolveIsolationPolicy({
      platform: { required: true, workspace: "worktree", network: "none", mcpIds: ["maister"] },
      restrictions: [],
      assignedGrants: { mcpIds: ["maister"] },
      demand: { required: true, workspace: "worktree", network: "none", requiredGrants: { mcpIds: ["maister"] } },
    });
    assert.ok(resolved.allowed);
    const projectFacade = {
      transport: "stdio", name: "maister", platformOrigin: "maister_facade",
      env: {
        MAISTER_MCP_TOOLSET: "project-run",
        MAISTER_API_BASE_URL: webOrigin,
        MAISTER_PROJECT_TOKEN: "mai_" + "z".repeat(43),
      },
    } as const;
    const refusedCases = [
      ["Flow attempt with the project descriptor", { nodeAttemptId: randomUUID() }],
      ["Flow step with the project descriptor", { stepId: "author" }],
      ["non-code-delivery owner with the project descriptor", { agentKind: "operational" }],
      ["Flow toolset", { mcpServers: [{
        ...projectFacade, env: { ...projectFacade.env, MAISTER_MCP_TOOLSET: "flow-node" },
      }] }],
      ["company toolset", { mcpServers: [{
        ...projectFacade, env: { ...projectFacade.env, MAISTER_MCP_TOOLSET: "company" },
      }] }],
      ["arbitrary HTTP MCP", { mcpServers: [{
        name: "maister", transport: "http", url: "https://mcp.example.invalid/mcp",
      }] }],
    ] as const;
    const { app } = host;
    const create = (override?: (typeof refusedCases)[number][1]) => {
      const commandId = randomUUID();
      const intent = parseIsolationIntent({
        version: 1,
        owner: { kind: "acp_session", commandId, runId: fence.runId,
          assignmentId: fence.assignmentId, assignmentEpoch: 1, slot: "default" },
        target: { hostKey: state.hostKey, storeId: state.storeId, bootId: state.bootId,
          workspace: { id: handle, generation: 1 }, capabilityDigest: isolationCapabilityDigest(capability) },
        policy: resolved.policy, policyDigest: resolved.policyDigest,
        authorityDigest: "b".repeat(64), expiresAt: new Date(Date.now() + 10_000).toISOString(),
      });
      const creating = Promise.resolve(app.inject({
        method: "POST",
        url: "/sessions",
        headers: { [WORKLOAD_WEB_ORIGIN_HEADER]: webOrigin },
        payload: envelope("session.create", fence, {
          executionWorkspaceId: handle, sessionName: "default", stepId: "agent",
          agentKind: "code_delivery",
          executor: { agent: "codex", model: "fixture" },
          runner: { version: 1, runnerId: "codex-default", adapter: "codex", capabilityAgent: "codex",
            model: "fixture", provider: { kind: "openai" }, permissionPolicy: "default" },
          mcpServers: [projectFacade], isolationIntent: intent,
          ...override,
        }, commandId),
      }));

      return { commandId, intent, creating };
    };

    for (const [name, override] of refusedCases) {
      const { intent, creating } = create(override);
      const refused = await creating;
      assert.equal(refused.statusCode, 409, `${name}: ${refused.body}`);
      assert.equal(refused.json().details.reason, "isolation_unavailable", name);
      assert.equal(runnerChecks, 0, name);
      await verifyPreLaunchRefusal(host, intent);
      assert.equal(adapterStarts, 0, name);
      assert.equal(facadeStarts, 0, name);
    }

    const { commandId, creating } = create();
    await waitFor(() => {
      const scope = state.isolation.getCommand(commandId);
      const child = scope && state.isolationMcpFacades.get(scope.execution_id);

      return !!child && existsSync(join(root, `owned.${child.execution_id}`, "launch.err"));
    }, 8_000);
    const scope = state.isolation.getCommand(commandId);

    assert.equal(scope?.phase, "registered");
    const child = state.isolationMcpFacades.get(scope.execution_id);
    const { pendingCreate } = await readReceipt(host, commandId);

    assert.equal(child?.phase, "pending");
    assert.equal(pendingCreate?.hostSessionId, child.host_session_id);
    const stopped = await postJson(
      `${host.url}/sessions/${pendingCreate.hostSessionId}`,
      envelope("session.delete", fence),
      "DELETE",
    );
    const response = await creating;

    assert.equal(stopped.status, 204, JSON.stringify(stopped.body));
    assert.notEqual(response.statusCode, 201);
    const retired = state.isolationMcpFacades.get(scope.execution_id);

    assert.equal(retired?.execution_id, child.execution_id);
    assert.equal(retired?.registered_at, null);
    assert.equal(retired?.retirement_kind, "no_start");
    assert.equal(state.isolation.getCommand(commandId)?.applied_digest, null);
    assert.equal(state.sessionProcessesForRun(fence.runId)[0]?.phase, "released");
    assert.equal(state.isolation.hasCommandHold(commandId), false);
    await verifyRetiredCreate(host, commandId, "scope_empty");
    assert.equal((await readdir(root)).some((path) => path.startsWith("owned.")), false);
  } finally {
    await host?.stop();
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});
