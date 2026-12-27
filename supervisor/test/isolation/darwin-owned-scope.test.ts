import type {
  DarwinOwnedScopeOwner,
  DarwinOwnedScopeRegistration,
} from "../../src/darwin-owned-scope";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import pino from "pino";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import {
  isolationPolicyDigest,
  parseEffectiveIsolationPolicy,
} from "../../../runtime/isolation-access-policy";
import {
  captureDarwinExecutableIdentity,
  startDarwinIsolationProbe,
  startOwnedDarwinIsolationProbe,
  startOwnedDarwinSessionProbe,
  type DarwinIsolationProbe,
  type DarwinOwnedSessionTransport,
} from "../../scripts/isolation/darwin-launch";
import {
  protectedMcpFacadeReservation,
  retireUnstartedProtectedMcpFacade,
} from "../../src/darwin-durable-mcp-facade";
import { openDarwinOwnedEgress } from "../../src/darwin-owned-egress";
import { workspaceIsolationKey } from "../../src/isolation-store";
import { openHostState } from "../../src/host-state";
import { createDurableDarwinScopeOwner } from "../../src/isolation-darwin-bridge";
import { terminateSessionProcess } from "../../src/execution-fence";
import { attachHeartbeat } from "../../src/heartbeat";
import { SessionRegistry } from "../../src/registry";
import { prepareSeatbeltProfile } from "../../src/seatbelt-profile";
import { createOwnedDarwinSessionProcess } from "../../src/session-process";
import { reconcileRunSessionProcesses } from "../../src/session-process-ownership";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root";
import { compileColdDarwinGate, compileDarwinBinary } from "./darwin-test-binaries";

const execute = promisify(execFile);

function assertWorkerRetired(pid: number | undefined): void {
  assert.ok(pid);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });

  return { promise, resolve, reject };
}

test(
  "IT-ISO-05 Darwin owned scope waits for durable registration before the first effect",
  { timeout: 20_000 },
  async (t) => {
    assert.equal(process.platform, "darwin");
    const root = await realpath(await mkdtemp("/tmp/ms-owned."));

    try {
      const gatePath = join(root, "gate");
      const verifierPath = join(root, "verifier");
      const executable = join(root, "effect");

      await Promise.all([
        compileDarwinBinary({
          source: new URL("../../native/maister-seatbelt-exec.c", import.meta.url),
          output: gatePath,
        }),
        compileDarwinBinary({
          source: new URL(
            "../../native/maister-darwin-egress-peer.c",
            import.meta.url,
          ),
          output: verifierPath,
          flags: ["-Wall", "-Wextra", "-Werror", "-Wno-unused-function", "-lbsm"],
        }),
        compileDarwinBinary({
          source: new URL("../fixtures/seatbelt-retirement.c", import.meta.url),
          output: executable,
        }),
      ]);
      const executableIdentity =
        await captureDarwinExecutableIdentity(executable);
      const gateIdentity = await captureDarwinExecutableIdentity(gatePath);
      const gatePeerVerifier =
        await captureDarwinExecutableIdentity(verifierPath);

      async function fixture(name: string) {
        const workingDirectory = join(root, name);

        await mkdir(workingDirectory, { mode: 0o700 });
        const workspace =
          await assertCanonicalDirectoryNoFollow(workingDirectory);
        const profile = await prepareSeatbeltProfile({
          executables: [executable],
          readFiles: [],
          readOnlyRoots: [],
          writableRoots: [workingDirectory],
        });
        const profilePath = join(root, name + ".sb");

        await writeFile(profilePath, profile.source, { mode: 0o600 });
        const reservation: DarwinOwnedScopeOwner["reservation"] = {
          driver: "darwin_seatbelt",
          executionId: randomUUID(),
          owner: {
            kind: "acp_session",
            commandId: randomUUID(),
            runId: randomUUID(),
            assignmentId: randomUUID(),
            epoch: 2,
          },
          workspace: { handle: "ws_" + "a".repeat(32), generation: 7 },
          physical: {
            key: workspaceIsolationKey(workspace.realPath),
            generation: 7,
          },
          capabilityDigest: "a".repeat(64),
          policyDigest: "b".repeat(64),
          authorityDigest: "c".repeat(64),
          requestDigest: "d".repeat(64),
          nextRetryAt: new Date().toISOString(),
        };

        return {
          reservation,
          target: {
            hostKey: "fixture-host",
            storeId: randomUUID(),
            bootId: randomUUID(),
          },
          workspace,
          effect: join(workingDirectory, "owned-effect"),
          input: {
            gatePath,
            gateIdentity,
            gatePeerVerifier,
            workingDirectory,
            fixtureRoot: root,
            executable,
            executableIdentity,
            profilePath,
            profileSha256: profile.sha256,
            args: ["owned-effect"],
            mode: { kind: "developer" } as const,
            timeoutMs: 5000,
          },
        };
      }

      await t.test(
        "a cold launchd gate connects within its owned deadline before the first effect",
        async () => {
          const control = await fixture("cold");
          const coldGate = await compileColdDarwinGate(join(root, "cold-gate"));
          const probe = await startOwnedDarwinIsolationProbe({
            ...control.input,
            timeoutMs: 10_000,
            gatePath: coldGate,
            gateIdentity: await captureDarwinExecutableIdentity(coldGate),
            signal: AbortSignal.timeout(10_000),
            owner: {
              reservation: control.reservation,
              target: control.target,
              workspace: control.workspace,
              async registerScope() {
                await assert.rejects(stat(control.effect), { code: "ENOENT" });
              },
              async assertCurrent() {},
            },
          });

          try {
            assert.equal((await probe.waitForRetirement()).exitCode, 0);
            assert.equal(await readFile(control.effect, "utf8"), "owned\n");
          } finally {
            await probe.dispose();
          }
        },
      );

      await t.test(
        "legacy gate permits the same effect without a registration barrier",
        async () => {
          const control = await fixture("legacy");
          const probe = await startDarwinIsolationProbe({
            ...control.input,
            args: ["owned-effect", "legacy-env"],
          });

          try {
            assert.equal((await probe.waitForRetirement()).exitCode, 0);
            assert.equal(await readFile(control.effect, "utf8"), "owned\n");
          } finally {
            await probe.dispose();
          }
        },
      );

      await t.test(
        "first effect follows an observed and persisted native scope",
        async () => {
          const control = await fixture("authorized");
          const registered = deferred<DarwinOwnedScopeRegistration>();
          const permitCommit = deferred<void>();
          const stop = new AbortController();
          const receipt = join(root, "registered");
          let probe: DarwinIsolationProbe | undefined;
          let bound = false;
          let revoked = false;
          let closures = 0;
          const scopeServices = [
            {
              async bindScope(
                scope: DarwinOwnedScopeRegistration,
                inspectMonitor: () => Promise<number | null>,
              ) {
                assert.ok((await stat(receipt)).isFile());
                await assert.rejects(stat(control.effect), { code: "ENOENT" });
                assert.equal(
                  await inspectMonitor(),
                  scope.registration.witness.monitorPid,
                );
                bound = true;
              },
              revoke() {
                revoked = true;
              },
              async close() {
                closures++;
              },
            },
          ];
          const pending = startOwnedDarwinIsolationProbe({
            ...control.input,
            signal: stop.signal,
            scopeServices,
            owner: {
              reservation: control.reservation,
              target: control.target,
              workspace: control.workspace,
              async registerScope(scope) {
                registered.resolve(scope);
                await permitCommit.promise;
                const file = await open(receipt, "wx", 0o600);

                try {
                  await file.writeFile(JSON.stringify(scope.registration));
                  await file.sync();
                } finally {
                  await file.close();
                }
              },
              async assertCurrent() {
                assert.ok((await stat(receipt)).isFile());
              },
            },
          });

          void pending.catch(registered.reject);
          try {
            const scope = await registered.promise;

            assert.equal(
              scope.registration.executionId,
              control.reservation.executionId,
            );
            assert.deepEqual(scope.reservation, control.reservation);
            assert.notEqual(
              scope.registration.witness.monitorPid,
              scope.workerPid,
            );
            process.kill(scope.workerPid, 0);
            const members = [
              scope.registration.witness.monitorPid,
              scope.workerPid,
            ];
            const observed = await Promise.all(
              members.map(async (pid) =>
                (
                  await execute(executable, ["coalition-id", String(pid)])
                ).stdout.trim(),
              ),
            );

            assert.deepEqual(observed, [
              scope.registration.witness.scopeKey,
              scope.registration.witness.scopeKey,
            ]);
            const service = [
              "service",
              scope.registration.witness.scopeKey,
              `dev.maister.isolation.fixture.${scope.registration.executionId}`,
            ];

            await execute(verifierPath, service);
            await assert.rejects(
              execute(verifierPath, [...service.slice(0, 2), "dev.maister.isolation.fixture.other"]),
              { code: 1 },
            );
            await assert.rejects(stat(control.effect), { code: "ENOENT" });
            await assert.rejects(stat(receipt), { code: "ENOENT" });
            assert.equal(bound, false);
            permitCommit.resolve();
            probe = await pending;
            assert.deepEqual(probe.registration, scope);
            assert.equal((await probe.waitForRetirement()).exitCode, 0);
            assert.equal(bound, true);
            assert.equal(await readFile(control.effect, "utf8"), "owned\n");
            assert.equal(revoked, true);
            assert.equal(
              closures,
              1,
              "A companion must finish retirement before the parent can settle",
            );
            await probe.dispose();
            assert.equal(
              closures,
              1,
              "Disposal cannot repeat the companion retirement",
            );
          } finally {
            stop.abort();
            permitCommit.resolve();
            await pending.catch(() => {});
            await probe?.dispose();
          }
        },
      );

      await t.test(
        "only a live registered Darwin scope can use its owned CONNECT route",
        async () => {
          const control = await fixture("owned-route");
          const peerPath = join(root, "egress-verifier");

          await compileDarwinBinary({
            source: new URL(
              "../../native/maister-darwin-egress-peer.c",
              import.meta.url,
            ),
            output: peerPath,
            flags: [
              "-std=c11",
              "-Wall",
              "-Wextra",
              "-Werror",
              "-Wno-unused-function",
              "-lbsm",
            ],
          });
          const verifier = await captureDarwinExecutableIdentity(peerPath);
          const upstreamClosed = deferred<void>();
          let upstream: Socket | undefined;
          const server = createServer((socket) => {
            upstream = socket;
            socket.once("close", () => upstreamClosed.resolve());
            socket.pipe(socket);
          });
          const signal = new AbortController();
          let route:
            Awaited<ReturnType<typeof openDarwinOwnedEgress>> | undefined;
          let probe: DarwinIsolationProbe | undefined;

          try {
            server.listen(0, "127.0.0.1");
            await once(server, "listening");
            const address = server.address();

            assert.ok(address && typeof address === "object");
            const originPort = address.port;
            const policy = parseEffectiveIsolationPolicy({
              version: 1,
              workspace: "worktree",
              network: "allowlist",
              destinationIds: [],
              serviceIds: ["owned"],
              toolIds: [],
              mcpIds: [],
              readOnlyRootIds: [],
              writableRootIds: [],
              hardLimits: [],
              limits: {
                timeoutMs: 5000,
                memoryBytes: 1073741824,
                processes: 16,
                cpuMillicores: 1000,
              },
            });
            const admitted = control.reservation.owner;
            const workspace = control.reservation.workspace;

            assert.ok(
              admitted.kind === "acp_session" &&
                "commandId" in admitted &&
                workspace,
            );
            const reservation = {
              ...control.reservation,
              policyDigest: isolationPolicyDigest(policy),
            };
            const target = {
              ...control.target,
              hostKey: "eh_" + "a".repeat(32),
            };
            const intent = parseIsolationIntent({
              version: 1,
              owner: {
                kind: admitted.kind,
                commandId: admitted.commandId,
                runId: admitted.runId,
                assignmentId: admitted.assignmentId,
                assignmentEpoch: admitted.epoch,
                slot: "default",
              },
              target: {
                ...target,
                capabilityDigest: reservation.capabilityDigest,
                workspace: {
                  id: workspace.handle,
                  generation: workspace.generation,
                },
              },
              policy,
              policyDigest: reservation.policyDigest,
              authorityDigest: reservation.authorityDigest,
              expiresAt: new Date(Date.now() + 5000).toISOString(),
            });

            route = await openDarwinOwnedEgress({
              owner: { executionId: reservation.executionId, intent },
              ownerSignal: signal.signal,
              reservation,
              verifier,
              isCurrent: () => !signal.signal.aborted,
              catalogue: {
                services: [
                  {
                    id: "owned",
                    authority: `owned.lease.invalid:${originPort}`,
                    address: "127.0.0.1",
                  },
                ],
                destinations: [],
                protectedEndpoints: [{ address: "127.0.0.1", port: 1 }],
                protectedAuthorities: [],
                reservedLocalPorts: [1],
              },
              async resolve() {
                throw new Error("Reviewed loopback service must bypass DNS");
              },
            });
            const profile =
              (await readFile(control.input.profilePath, "utf8")) +
              "\n" +
              route.seatbeltRule;

            await writeFile(control.input.profilePath, profile);
            probe = await startOwnedDarwinIsolationProbe({
              ...control.input,
              args: ["owned-connect", String(route.port), String(originPort)],
              profileSha256: createHash("sha256").update(profile).digest("hex"),
              scopeServices: [route],
              signal: signal.signal,
              owner: {
                reservation,
                target,
                workspace: control.workspace,
                async registerScope(scope) {
                  assert.deepEqual(scope.reservation, reservation);
                },
                async assertCurrent() {
                  signal.signal.throwIfAborted();
                },
              },
            });

            await probe.waitForOutput(/^routed$/m);
            assert.deepEqual(route.counts(), [
              { kind: "service", destinationId: "owned", count: 1 },
            ]);
            probe.stop();
            assert.equal(route.signal.aborted, true);
            assert.equal((await probe.waitForRetirement()).exitCode, 137);
            await upstreamClosed.promise;
          } finally {
            signal.abort();
            upstream?.destroy();
            await probe?.dispose();
            await route?.close();
            await new Promise<void>((done) => server.close(() => done()));
          }
        },
      );

      await t.test(
        "authorization loss while registration is pending produces no effect",
        async () => {
          const control = await fixture("aborted");
          const stop = new AbortController();
          const neverCommit = deferred<void>();
          let workerPid: number | undefined;

          try {
            await assert.rejects(
              startOwnedDarwinIsolationProbe({
                ...control.input,
                signal: stop.signal,
                owner: {
                  reservation: control.reservation,
                  target: control.target,
                  workspace: control.workspace,
                  async registerScope(scope) {
                    workerPid = scope.workerPid;
                    stop.abort(new Error("fixture authorization revoked"));
                    await neverCommit.promise;
                  },
                  async assertCurrent() {
                    assert.fail(
                      "Revoked fixture must never re-enter authorization",
                    );
                  },
                },
              }),
              /fixture authorization revoked/u,
            );
            assertWorkerRetired(workerPid);
            await assert.rejects(stat(control.effect), { code: "ENOENT" });
          } finally {
            neverCommit.resolve();
          }
        },
      );
      await t.test(
        "workspace replacement during registration cannot receive the first effect",
        async () => {
          const control = await fixture("replaced");
          const oldWorkspace = join(root, "old-workspace");
          let workerPid: number | undefined;

          await assert.rejects(
            startOwnedDarwinIsolationProbe({
              ...control.input,
              signal: t.signal,
              owner: {
                reservation: control.reservation,
                target: control.target,
                workspace: control.workspace,
                async registerScope(scope) {
                  workerPid = scope.workerPid;
                  await rename(control.input.workingDirectory, oldWorkspace);
                  await mkdir(control.input.workingDirectory, { mode: 0o700 });
                },
                async assertCurrent() {},
              },
            }),
            /workspace file is invalid or unavailable/u,
          );
          assertWorkerRetired(workerPid);
          await assert.rejects(stat(control.effect), { code: "ENOENT" });
          await assert.rejects(stat(join(oldWorkspace, "owned-effect")), {
            code: "ENOENT",
          });
        },
      );

      await t.test(
        "same-path native gate replacement refuses before scope allocation",
        async () => {
          const control = await fixture("gate-swap");
          const pinned = join(root, "pinned-gate");
          const replacement = join(root, "replacement-gate");

          await Promise.all([
            copyFile(gatePath, pinned),
            copyFile(gatePath, replacement),
          ]);
          const identity = await captureDarwinExecutableIdentity(pinned);

          await rename(replacement, pinned);
          await assert.rejects(
            startOwnedDarwinIsolationProbe({
              ...control.input,
              gatePath: pinned,
              gateIdentity: identity,
              signal: t.signal,
              owner: {
                reservation: control.reservation,
                target: control.target,
                workspace: control.workspace,
                async registerScope() {
                  assert.fail("Replaced gate must never register a scope");
                },
                async assertCurrent() {
                  assert.fail("Replaced gate must never seek authorization");
                },
              },
            }),
            /executable identity changed before launch/u,
          );
          await assert.rejects(stat(control.effect), { code: "ENOENT" });
        },
      );
      await t.test(
        "replaced profile bytes are refused before native scope allocation",
        async () => {
          const control = await fixture("profile-swap");

          await writeFile(
            control.input.profilePath,
            "(version 1) (allow default)",
            { mode: 0o600 },
          );
          await assert.rejects(
            startOwnedDarwinIsolationProbe({
              ...control.input,
              signal: t.signal,
              owner: {
                reservation: control.reservation,
                target: control.target,
                workspace: control.workspace,
                async registerScope() {
                  assert.fail("Replaced profile must never register");
                },
                async assertCurrent() {
                  assert.fail("Replaced profile must never authorize");
                },
              },
            }),
            /profile digest changed before launch/u,
          );
          await assert.rejects(stat(control.effect), { code: "ENOENT" });
        },
      );

      for (const outcome of [
        "verified",
        "ambiguous",
        "session-preflight",
        "session-natural",
        "session-stop",
        "session-dispose",
        "session-deadline",
        "session-ambiguous",
      ] as const) {
        await t.test(
          `${outcome} native retirement preserves the durable workspace owner`,
          async () => {
            const control = await fixture(outcome);
            const owner = control.reservation.owner;

            assert.ok("commandId" in owner && owner.kind === "acp_session");
            const hostSessionId = randomUUID();
            const stateDir = await mkdtemp(join(root, "db."));
            const state = openHostState({ stateDir });
            let probe: DarwinIsolationProbe | undefined;
            let session: DarwinOwnedSessionTransport | undefined;

            try {
              const { workspace, physical } = control.reservation;

              assert.ok(workspace && physical);
              const reservation = {
                ...control.reservation,
                workspace: { ...workspace, generation: 1 },
                physical: { ...physical, generation: 1 },
              };
              const stamp = new Date().toISOString();
              const companion = outcome === "session-preflight"
                ? protectedMcpFacadeReservation({
                    parentExecutionId: reservation.executionId,
                    authorityDigest: reservation.authorityDigest,
                    hostSessionId,
                    expiresAt: new Date(Date.now() + 10_000).toISOString(),
                  })
                : undefined;

              state.setFence(owner.runId, owner.assignmentId, owner.epoch);
              state.insertWorkspace({
                id: workspace.handle,
                runId: owner.runId,
                projectSlug: "fixture",
                kind: "directory",
                path: control.workspace.path,
                realPath: control.workspace.realPath,
                runDir: control.workspace.realPath,
                repoPath: null,
                adoptedAt: stamp,
                releasedAt: null,
                contextMounts: null,
              });
              state.putReceipt(
                {
                  commandId: owner.commandId,
                  runId: owner.runId,
                  assignmentId: owner.assignmentId,
                  epoch: owner.epoch,
                  kind: "session.create",
                  requestDigest: reservation.requestDigest,
                  hostSessionId: null,
                  hostKey: state.hostKey,
                  eventId: null,
                  phase: "accepted",
                  httpStatus: 202,
                  body: {},
                  receivedAt: stamp,
                  completedAt: null,
                },
                { kind: "producer", outputBindingCount: 0 },
                reservation,
                companion,
              );
              const durable = createDurableDarwinScopeOwner(state, {
                reservation,
                workspace: control.workspace,
                hostSessionId,
                async assertCurrent() {
                  assert.equal(
                    state.isolation.get(reservation.executionId)?.phase,
                    "registered",
                  );
                  assert.equal(
                    state.sessionProcessesForRun(owner.runId)[0]?.phase,
                    "registered",
                  );
                  assert.equal(
                    state.releaseWorkspace(workspace.handle, stamp),
                    false,
                  );
                },
              });

              if (companion) {
                const stopped = AbortSignal.abort();
                const start = (
                  candidate: DarwinOwnedScopeOwner,
                  close: () => Promise<void>,
                ) =>
                  startOwnedDarwinSessionProbe({
                    ...control.input,
                    owner: candidate,
                    signal: stopped,
                    scopeServices: [
                      {
                        async bindScope() {
                          assert.fail("No binding before bootstrap");
                        },
                        revoke() {},
                        close,
                      },
                    ],
                  });
                const parent = () => state.isolation.get(reservation.executionId);
                const child = () => state.isolationMcpFacades.get(reservation.executionId);
                const close = async () => retireUnstartedProtectedMcpFacade(state, companion);
                const assertPending = () => {
                  assert.equal(parent()?.phase, "pending");
                  assert.equal(parent()?.retirement_kind, null);
                };

                await assert.rejects(start(durable, async () => {}), AggregateError);
                assertPending();
                assert.equal(child()?.phase, "pending");

                await assert.rejects(
                  start({ ...durable, hostSessionId: randomUUID() }, close),
                  AggregateError,
                );
                assertPending();
                assert.equal(child()?.retirement_kind, "no_start");
                await assert.rejects(
                  start(durable, async () => {
                    throw new Error("cleanup failed");
                  }),
                  /scope service cleanup failed/u,
                );
                assertPending();
                await assert.rejects(start(durable, close), (error) => error === stopped.reason);
                assert.equal(parent()?.retirement_kind, "no_start");
                assert.deepEqual(state.sessionProcessesForRun(owner.runId), []);
                await assert.rejects(stat(control.effect), { code: "ENOENT" });

                return;
              }

              if (outcome !== "verified" && outcome !== "ambiguous") {
                const stream = await startOwnedDarwinSessionProbe({
                  ...control.input,
                  args: ["session-stdio"],
                  signal: t.signal,
                  owner: durable,
                  timeoutMs: outcome === "session-deadline" ? 1200 : 5000,
                });

                session = stream;
                assert.equal(stream.io.readableFlowing, false);
                assert.equal(stream.stderr.readableFlowing, false);
                assert.equal(stream.io.listenerCount("data"), 0);
                assert.equal(stream.stderr.listenerCount("data"), 0);
                assert.equal(
                  stream.registration.reservation.executionId,
                  reservation.executionId,
                );
                const logger = pino({ level: "silent" });
                const registry = new SessionRegistry(logger);
                const child =
                  outcome === "session-natural" ||
                  outcome === "session-stop" ||
                  outcome === "session-ambiguous"
                    ? createOwnedDarwinSessionProcess(
                        stream,
                        hostSessionId,
                        logger,
                      )
                    : undefined;
                const drained = deferred<void>();
                const exited = deferred<number | null>();

                if (child) {
                  registry.register(
                    {
                      sessionId: hostSessionId,
                      runId: owner.runId,
                      assignmentId: owner.assignmentId,
                      assignmentEpoch: owner.epoch,
                      createdByCommandId: owner.commandId,
                      executionWorkspaceId: workspace.handle,
                      workspaceGeneration: 1,
                      isolationExpiresAt: new Date(
                        Date.now() + 5000,
                      ).toISOString(),
                      adapter: "codex",
                      projectSlug: "fixture",
                      stepId: "step",
                      sessionName: "default",
                      status: "live",
                      startedAt: stamp,
                      pid: child.pid,
                      logPath: join(root, "unused.log"),
                      worktreePath: control.workspace.realPath,
                      monotonicId: 0,
                      outputDrained: drained.promise,
                    },
                    child,
                    new EventEmitter(),
                  );
                  attachHeartbeat({
                    sessionId: hostSessionId,
                    child,
                    registry,
                    logger,
                    hostState: state,
                  });
                  child.once("exit", (code) => exited.resolve(code));
                  await reconcileRunSessionProcesses(
                    state,
                    registry,
                    owner.runId,
                  );
                }
                const outputStream = child?.stdout ?? stream.io;
                const errorStream = child?.stderr ?? stream.stderr;
                const readOptions = {
                  signal: AbortSignal.timeout(1500),
                };
                const output = once(outputStream, "data", readOptions);
                const errors = once(errorStream, "data", readOptions);

                outputStream.resume();
                errorStream.resume();
                const [[stdout], [stderr]] = await Promise.all([
                  output,
                  errors,
                ]);

                assert.equal(String(stdout), "stdout\n");
                assert.equal(String(stderr), "stderr\n");

                const retired = stream.waitForRetirement();
                const entry = registry.get(hostSessionId);
                let stopping:
                  ReturnType<typeof terminateSessionProcess> | undefined;

                assert.equal(stream.waitForRetirement(), retired);
                if (outcome === "session-stop") {
                  assert.ok(entry && child);
                  child.stdin.destroy();
                  assert.equal(child.stdout.destroyed, false);
                  registry.markIntentionalShutdown(hostSessionId);
                  stopping = terminateSessionProcess(entry, 3500, logger);
                  assert.equal(
                    state.isolation.get(reservation.executionId)?.phase,
                    "retiring",
                  );
                }
                if (outcome === "session-natural") {
                  assert.ok(child);
                  child.stdin.write("N");
                }
                if (outcome === "session-dispose") {
                  // A stopped consumer can race disposal with an observation already in progress.
                  stream.io.pause();
                  stream.stderr.pause();
                  await stream.dispose();
                }
                if (outcome === "session-ambiguous") {
                  assert.ok(entry && child);
                  child.stdin.write("Q");
                  await assert.rejects(retired, /125/u);
                  assert.equal(await exited.promise, null);
                  assert.equal(child.exitCode, null);
                  drained.resolve();
                  await entry.record.outputTerminal;
                  assert.equal(entry.record.status, "crashed");
                  assert.deepEqual(
                    registry.snapshotEvents(hostSessionId).map((evt) => ({
                      type: evt.type,
                      exitCode: "exitCode" in evt ? evt.exitCode : undefined,
                      signal: "signal" in evt ? evt.signal : undefined,
                    })),
                    [{ type: "session.crashed", exitCode: null, signal: null }],
                  );
                  assert.equal(
                    state.isolation.get(reservation.executionId)?.phase,
                    "held",
                  );
                  assert.equal(
                    state.sessionProcessesForRun(owner.runId)[0]?.phase,
                    "registered",
                  );
                  assert.equal(
                    state.releaseWorkspace(workspace.handle, stamp),
                    false,
                  );
                  await assert.rejects(stream.dispose(), /125/u);
                  const channelRoot = join(
                    root,
                    `owned.${reservation.executionId}`,
                  );

                  assert.equal(
                    await readFile(join(channelRoot, "retired"), "utf8"),
                    "C",
                  );
                  assert.throws(
                    () => process.kill(stream.registration.workerPid, 0),
                    { code: "ESRCH" },
                  );
                  await rm(channelRoot, { recursive: true });
                  session = undefined;

                  return;
                }
                assert.deepEqual(await retired, {
                  exitCode: outcome === "session-natural" ? 0 : 137,
                  signal: null,
                });
                if (entry && child) {
                  assert.equal(
                    await exited.promise,
                    outcome === "session-natural" ? 0 : 137,
                  );
                  assert.equal(
                    state.isolation.get(reservation.executionId)?.phase,
                    "retired",
                  );
                  assert.equal(entry.record.terminalPublished, undefined);
                  drained.resolve();
                  await entry.record.outputTerminal;
                  assert.equal(entry.record.status, "exited");
                  assert.equal(
                    registry
                      .snapshotEvents(hostSessionId)
                      .filter(({ type }) => type === "session.exited").length,
                    1,
                  );
                  assert.equal(child.killed, outcome === "session-stop");
                  child.requestStop();
                  assert.equal(child.killed, outcome === "session-stop");
                  if (stopping) assert.equal(await stopping, "confirmed");
                }
                stream.stop();
                assert.equal(
                  state.isolation.get(reservation.executionId)?.phase,
                  "retired",
                );
                assert.equal(
                  state.sessionProcessesForRun(owner.runId)[0]?.phase,
                  "released",
                );
                assert.equal(
                  state.releaseWorkspace(workspace.handle, stamp),
                  true,
                );

                return;
              }
              probe = await startOwnedDarwinIsolationProbe({
                ...control.input,
                args: [outcome === "verified" ? "hold" : "refuse"],
                signal: t.signal,
                owner: durable,
              });
              if (outcome === "verified") {
                await probe.waitForOutput(/ready [0-9]+ [0-9]+\n/u);
                probe.stop();
                assert.equal(
                  state.isolation.get(reservation.executionId)?.phase,
                  "retiring",
                );
                await probe.waitForRetirement();
                assert.equal(
                  state.isolation.get(reservation.executionId)?.phase,
                  "retired",
                );
                assert.equal(
                  state.sessionProcessesForRun(owner.runId)[0]?.phase,
                  "released",
                );
                assert.equal(
                  state.releaseWorkspace(workspace.handle, stamp),
                  true,
                );
              } else {
                const output = await probe.waitForOutput(/refusal [0-9]+\n/u);
                const pid = Number(/refusal ([0-9]+)/u.exec(output)?.[1]);

                assert.ok(Number.isInteger(pid) && pid > 1);
                probe.io.write("Q");
                await assert.rejects(probe.waitForRetirement(), /125/u);
                assert.equal(
                  state.isolation.get(reservation.executionId)?.phase,
                  "held",
                );
                assert.equal(
                  state.sessionProcessesForRun(owner.runId)[0]?.phase,
                  "registered",
                );
                assert.equal(
                  state.releaseWorkspace(workspace.handle, stamp),
                  false,
                );
                await assert.rejects(
                  probe.dispose(),
                  /No positive retirement proof/u,
                );
                assert.equal(
                  await readFile(join(probe.channelRoot, "retired"), "utf8"),
                  "C",
                );
                assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
                // Remove only the synthetic channel after checking its actual PID.
                await rm(probe.channelRoot, { recursive: true, force: true });
                probe = undefined;
              }
            } finally {
              try {
                await session?.dispose();
                await probe?.dispose();
              } finally {
                state.close();
              }
            }
            const reopened = openHostState({ stateDir });

            try {
              const scope = reopened.isolation.get(
                control.reservation.executionId,
              );
              const workspace = control.reservation.workspace;

              assert.ok(workspace);
              if (outcome === "ambiguous") {
                assert.equal(scope?.hold_reason, "scope_unverified");
                assert.equal(
                  reopened.releaseWorkspace(
                    workspace.handle,
                    new Date().toISOString(),
                  ),
                  false,
                );
              } else {
                assert.equal(scope?.retirement_kind, "scope_empty");
                assert.ok(reopened.getWorkspace(workspace.handle)?.releasedAt);
              }
            } finally {
              reopened.close();
            }
          },
        );
      }
    } finally {
      const owned = (await readdir(root)).filter((name) =>
        /^(scope|owned)\./u.test(name),
      );

      if (owned.length)
        throw new Error(
          `Unconfirmed Darwin qualification scope retained at ${root}`,
        );
      await rm(root, { recursive: true, force: true });
    }
  },
);
