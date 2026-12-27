import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { z } from "zod";

import { parseCommandReceiptV2 } from "../../../runtime/command-evidence";
import {
  parseIsolationRetirement,
  type IsolationRetirement,
} from "../../../runtime/execution-isolation";
import {
  captureDarwinExecutableIdentity,
  recoverOwnedDeveloperDarwinRetirement,
} from "../../scripts/isolation/darwin-launch";
import { HOST_STATE_FILE, openHostState } from "../../src/host-state";
import { bootHost } from "../../src/__tests__/_fixtures/boot-host";
import { ProtectedSessionCreateResultSchema } from "../../src/runtime-events";
import { compileDarwinBinary } from "./darwin-test-binaries";

const controllerWitness = z.strictObject({
  executionId: z.uuid(),
  supervisorBootId: z.uuid(),
  runId: z.uuid(),
  hostSessionId: z.uuid(),
  workerPid: z.number().int().min(2),
  descendantPid: z.number().int().min(2).nullable(),
});

for (const phase of ["accepted", "completed"] as const) {
  test(
    `same-boot Darwin recovery retains the original ${phase} create binding`,
    { timeout: 20_000 },
    async () => {
      assert.equal(process.platform, "darwin");
      const root = await realpath(await mkdtemp("/tmp/ms-recover."));
      const gate = join(root, "gate");
      const verifier = join(root, "verifier");
      const worker = join(root, "worker");
      const observer = join(root, "observer");

      async function compile(
        source: string,
        executable: string,
        extraFlags: readonly string[] = [],
      ): Promise<void> {
        await compileDarwinBinary({
          source: new URL(source, import.meta.url),
          output: executable,
          flags: ["-Wall", "-Wextra", "-Werror", ...extraFlags],
        });
      }

      await Promise.all([
        ...(phase === "accepted"
          ? [
              compile("../../native/maister-seatbelt-exec.c", gate),
              compile("../../native/maister-darwin-egress-peer.c", verifier, [
                "-lbsm",
                "-Wno-unused-function",
              ]),
              compile("../fixtures/seatbelt-retirement.c", worker),
              mkdir(join(root, "work"), { mode: 0o700 }),
            ]
          : []),
        compile("../fixtures/darwin-coalition-observe.c", observer),
      ]);
      const observerIdentity = await captureDarwinExecutableIdentity(observer);

      assert.equal(observerIdentity.path, observer);
      const controller = fork(
        fileURLToPath(
          new URL(
            "../fixtures/darwin-owned-restart-controller.ts",
            import.meta.url,
          ),
        ),
        [root, phase],
        {
          execArgv: ["--import", "tsx"],
          stdio: ["ignore", "ignore", "inherit", "ipc"],
        },
      );
      const exit = once(controller, "exit", {
        signal: AbortSignal.timeout(7000),
      });
      let witness: z.infer<typeof controllerWitness>;

      try {
        const [message] = await Promise.race([
          once(controller, "message", { signal: AbortSignal.timeout(6000) }),
          exit.then(() =>
            Promise.reject(
              new Error(
                "Original controller exited before native registration",
              ),
            ),
          ),
        ]);

        witness = controllerWitness.parse(message);
      } finally {
        if (controller.exitCode === null && controller.signalCode === null)
          controller.kill("SIGKILL");
        assert.deepEqual(await exit, [null, "SIGKILL"]);
      }
      const state = openHostState({ stateDir: join(root, "db") });
      const channel = join(root, `owned.${witness.executionId}`);
      const marker = join(channel, "retired");
      const record = join(root, `recovery.${witness.executionId}.json`);
      const recovery = {
        state,
        executionId: witness.executionId,
        fixtureRoot: root,
        coalitionObserver: observerIdentity,
      };
      let disposed = false;

      try {
        assert.notEqual(state.bootId, witness.supervisorBootId);
        const original = state.isolation.get(witness.executionId);

        assert.ok(original?.native_scope_key);
        assert.equal(original.supervisor_boot_id, witness.supervisorBootId);
        assert.equal(
          state.sessionProcessesForRun(witness.runId)[0]?.phase,
          "registered",
        );
        for (
          let check = 0;
          check < 50 && (await readFile(marker, "utf8")) === "";
          check++
        )
          await sleep(20);
        assert.equal(await readFile(marker, "utf8"), "C");
        const receipt =
          original.command_id && state.getReceipt(original.command_id);
        const processOwner = state.sessionProcessesForRun(witness.runId)[0];

        assert.ok(receipt && processOwner?.hostSessionId);
        assert.equal(receipt.phase, phase);
        assert.equal(processOwner.hostSessionId, witness.hostSessionId);
        let originalWireReceipt: Record<string, unknown> | undefined;

        if (phase === "completed") {
          assert.equal(receipt.httpStatus, 201);
          assert.equal(
            ProtectedSessionCreateResultSchema.parse(receipt.body).sessionId,
            witness.hostSessionId,
          );
          assert.equal(original.phase, "applied");
        }
        const sqlite = new DatabaseSync(join(root, "db", HOST_STATE_FILE));
        const trigger = sqlite
          .prepare(
            "SELECT sql FROM sqlite_master WHERE name='isolation_scope_command_success'",
          )
          .get()?.sql;

        try {
          // Model damaged persisted data independently of the normal immutable writer.
          assert.equal(typeof trigger, "string");
          sqlite.exec("DROP TRIGGER isolation_scope_command_success");
          const digest = sqlite.prepare(
            "UPDATE command_receipts SET request_digest=? WHERE command_id=?",
          );
          const hostSession = sqlite.prepare(
            "UPDATE session_process_obligations SET host_session_id=? WHERE command_id=?",
          );

          digest.run("f".repeat(64), receipt.commandId);
          try {
            await assert.rejects(
              recoverOwnedDeveloperDarwinRetirement(recovery),
              /recovery evidence/u,
            );
          } finally {
            digest.run(receipt.requestDigest, receipt.commandId);
          }
          hostSession.run(witness.executionId, receipt.commandId);
          try {
            await assert.rejects(
              recoverOwnedDeveloperDarwinRetirement(recovery),
              /recovery evidence/u,
            );
          } finally {
            hostSession.run(processOwner.hostSessionId, receipt.commandId);
          }
          if (phase === "completed") {
            const body = ProtectedSessionCreateResultSchema.parse(receipt.body);
            const receiptBody = sqlite.prepare(
              "UPDATE command_receipts SET body_json=? WHERE command_id=?",
            );

            receiptBody.run(
              JSON.stringify({
                ...body,
                isolationApplied: {
                  ...body.isolationApplied,
                  authorityDigest: "f".repeat(64),
                },
              }),
              receipt.commandId,
            );
            try {
              await assert.rejects(
                recoverOwnedDeveloperDarwinRetirement(recovery),
                /recovery evidence/u,
              );
            } finally {
              receiptBody.run(JSON.stringify(body), receipt.commandId);
            }
          }
        } finally {
          if (typeof trigger === "string") sqlite.exec(trigger);
          sqlite.close();
        }
        await rename(record, record + ".away");
        try {
          await assert.rejects(
            recoverOwnedDeveloperDarwinRetirement(recovery),
            {
              code: "ENOENT",
            },
          );
        } finally {
          await rename(record + ".away", record);
        }
        assert.equal(
          state.sessionProcessesForRun(witness.runId)[0]?.phase,
          "registered",
        );

        await assert.rejects(async () => {
          const displaced = marker + ".original";

          await rename(marker, displaced);
          try {
            await writeFile(marker, "C", { flag: "wx", mode: 0o600 });
            await recoverOwnedDeveloperDarwinRetirement(recovery);
          } finally {
            await rm(marker, { force: true });
            await rename(displaced, marker);
          }
        }, /recovery evidence/u);
        assert.equal(
          state.isolation.get(witness.executionId)?.phase,
          original.phase,
        );
        if (phase === "completed") {
          const reopened = await bootHost({
            hostState: state,
            runtimeRoot: root,
            spawnOverrides: {},
          });

          try {
            const late = await reopened.app.inject({
              url: `/commands/${receipt.commandId}`,
            });

            assert.equal(late.statusCode, 200);
            originalWireReceipt = late.json<Record<string, unknown>>();
            const ack = parseCommandReceiptV2(late.json());

            assert.equal(ack.httpStatus, 201);
            assert.equal(ack.terminal?.eventId, receipt.eventId);
            assert.deepEqual(ack.terminal?.result, receipt.body);
            assert.equal(
              state.isolation.get(witness.executionId)?.phase,
              "applied",
            );
          } finally {
            await reopened.stop();
          }
        }
        const companion = state.isolationMcpFacades.get(witness.executionId);

        if (phase === "accepted") {
          assert.ok(companion && companion.phase === "registered");
          assert.notEqual(
            companion.native_scope_key,
            original.native_scope_key,
          );
          const childRecord = join(
            root,
            `recovery.${companion.execution_id}.json`,
          );

          await rename(childRecord, childRecord + ".away");
          try {
            // Missing durable ownership must be detected even if native observation is unavailable.
            await assert.rejects(
              recoverOwnedDeveloperDarwinRetirement({
                ...recovery,
                coalitionObserver: {
                  ...observerIdentity,
                  path: join(root, "missing-observer"),
                },
              }),
              { code: "ENOENT", path: childRecord },
            );
            assert.equal(
              state.isolationMcpFacades.get(witness.executionId)?.phase,
              "held",
            );
            assert.equal(
              state.sessionProcessesForRun(witness.runId)[0]?.phase,
              "registered",
            );
            assert.notEqual(
              state.isolation.get(witness.executionId)?.phase,
              "retired",
            );
          } finally {
            await rename(childRecord + ".away", childRecord);
          }
        } else {
          assert.equal(companion, null);
        }
        // The original launchd service must still own the coalition after exit.
        await promisify(execFile)(observer, [
          "service",
          original.native_scope_key,
          `dev.maister.isolation.fixture.${witness.executionId}`,
        ]);
        await recoverOwnedDeveloperDarwinRetirement(recovery);
        const retired = state.isolation.get(witness.executionId);

        if (companion) {
          const observed = state.isolationMcpFacades.get(witness.executionId);

          assert.equal(observed?.phase, "retired");
          assert.equal(observed?.retirement_kind, "scope_empty");
          assert.notEqual(
            observed?.retirement_digest,
            retired?.retirement_digest,
          );
          assert.ok(companion.worker_pid);
          assert.throws(() => process.kill(companion.worker_pid!, 0), {
            code: "ESRCH",
          });
        }

        assert.equal(retired?.phase, "retired");
        assert.deepEqual(state.getReceipt(receipt.commandId), receipt);
        let expectedRetirement: IsolationRetirement | undefined;

        if (phase === "completed") {
          const reopened = await bootHost({
            hostState: state,
            runtimeRoot: root,
            spawnOverrides: {},
          });

          try {
            const late = await reopened.app.inject({
              url: `/commands/${receipt.commandId}`,
            });

            assert.equal(late.statusCode, 200);
            const { isolationRetirement, ...frozen } =
              late.json<Record<string, unknown>>();
            const proof = parseIsolationRetirement(isolationRetirement);
            const original = ProtectedSessionCreateResultSchema.parse(
              receipt.body,
            ).isolationApplied;

            assert.equal(
              JSON.stringify(frozen),
              JSON.stringify(originalWireReceipt),
            );
            assert.equal(proof.reason, "scope_empty");
            assert.equal(proof.executionId, original.executionId);
            assert.equal(proof.policyDigest, original.policyDigest);
            assert.equal(proof.evidenceDigest, retired.retirement_digest);
            assert.deepEqual(proof.owner, original.owner);
            assert.deepEqual(proof.target, original.target);
            expectedRetirement = proof;
            const sqlite = new DatabaseSync(join(root, "db", HOST_STATE_FILE));

            try {
              const rebound = sqlite.prepare(
                "UPDATE session_process_obligations SET host_session_id=? WHERE command_id=?",
              );

              rebound.run(witness.executionId, receipt.commandId);
              const stale = await reopened.app.inject({
                url: `/commands/${receipt.commandId}`,
              });

              assert.equal(stale.statusCode, 200);
              assert.deepEqual(stale.json(), originalWireReceipt);
            } finally {
              sqlite
                .prepare(
                  "UPDATE session_process_obligations SET host_session_id=? WHERE command_id=?",
                )
                .run(witness.hostSessionId, receipt.commandId);
              sqlite.close();
            }
          } finally {
            await reopened.stop();
          }
        }
        assert.equal(
          state.sessionProcessesForRun(witness.runId)[0]?.phase,
          "released",
        );
        const dispose = await recoverOwnedDeveloperDarwinRetirement(recovery);

        assert.deepEqual(state.isolation.get(witness.executionId), retired);
        await dispose();
        disposed = true;
        if (companion) {
          await assert.rejects(
            readFile(join(root, `recovery.${companion.execution_id}.json`)),
            { code: "ENOENT" },
          );
        }
        if (expectedRetirement) {
          assert.ok(receipt.terminalStreamId && receipt.terminalSequence);
          state.recoverReleasedSessionProcess(receipt.commandId);
          state.ackRuntimeEvents(
            receipt.terminalStreamId,
            receipt.terminalSequence,
          );
          const reopened = await bootHost({
            hostState: state,
            runtimeRoot: root,
            spawnOverrides: {},
          });

          try {
            const retired = await reopened.app.inject({
              method: "POST",
              url: `/commands/${receipt.commandId}/retirement`,
              payload: {
                expectedRequestSha256: receipt.requestDigest,
                expectedPhase: "completed",
                assignmentEpoch: receipt.epoch,
              },
            });

            assert.equal(retired.statusCode, 200, retired.body);
            assert.equal(
              retired.json<{ compacted: boolean }>().compacted,
              true,
            );
            assert.equal(
              state.isolation.get(witness.executionId)?.native_witness_json,
              null,
            );
            const compacted = await reopened.app.inject({
              url: `/commands/${receipt.commandId}`,
            });

            assert.equal(compacted.statusCode, 200, compacted.body);
            const read = parseCommandReceiptV2(compacted.json());

            assert.deepEqual(read.terminal?.result, { retired: true });
            assert.deepEqual(read.isolationRetirement, expectedRetirement);
            assert.equal(read.terminal?.eventId, receipt.eventId);
            assert.equal(read.requestSha256, receipt.requestDigest);
            const sqlite = new DatabaseSync(join(root, "db", HOST_STATE_FILE));

            try {
              const rebound = sqlite.prepare(
                "UPDATE session_process_obligations SET host_session_id=? WHERE command_id=?",
              );

              rebound.run(witness.executionId, receipt.commandId);
              try {
                const foreign = await reopened.app.inject({
                  url: `/commands/${receipt.commandId}`,
                });

                assert.equal(foreign.statusCode, 200, foreign.body);
                const { isolationRetirement, terminal } = parseCommandReceiptV2(
                  foreign.json(),
                );

                assert.equal(isolationRetirement, undefined);
                assert.deepEqual(terminal, read.terminal);
              } finally {
                rebound.run(witness.hostSessionId, receipt.commandId);
              }
            } finally {
              sqlite.close();
            }
          } finally {
            await reopened.stop();
          }
        }
      } finally {
        try {
          if (!disposed) {
            const dispose =
              await recoverOwnedDeveloperDarwinRetirement(recovery);

            await dispose();
          }
          assert.throws(() => process.kill(witness.workerPid, 0), {
            code: "ESRCH",
          });
          const { descendantPid } = witness;

          if (descendantPid !== null)
            assert.throws(() => process.kill(descendantPid, 0), {
              code: "ESRCH",
            });
        } finally {
          state.close();
        }
        await rm(root, { recursive: true });
      }
    },
  );
}
