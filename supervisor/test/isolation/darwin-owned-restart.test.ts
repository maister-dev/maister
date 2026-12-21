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
  captureDarwinExecutableIdentity,
  recoverOwnedDeveloperDarwinRetirement,
} from "../../scripts/isolation/darwin-launch";
import { HOST_STATE_FILE, openHostState } from "../../src/host-state";
import { bootHost } from "../../src/__tests__/_fixtures/boot-host";
import { ProtectedSessionCreateResultSchema } from "../../src/runtime-events";

const execute = promisify(execFile);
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
      const worker = join(root, "worker");
      const observer = join(root, "observer");

      async function compile(
        source: string,
        executable: string,
      ): Promise<void> {
        await execute("/usr/bin/clang", [
          "-Wall",
          "-Wextra",
          "-Werror",
          fileURLToPath(new URL(source, import.meta.url)),
          "-o",
          executable,
        ]);
      }

      await Promise.all([
        ...(phase === "accepted"
          ? [
              compile("../../native/maister-seatbelt-exec.c", gate),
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
        await recoverOwnedDeveloperDarwinRetirement(recovery);
        const retired = state.isolation.get(witness.executionId);

        assert.equal(retired?.phase, "retired");
        assert.deepEqual(state.getReceipt(receipt.commandId), receipt);
        assert.equal(
          state.sessionProcessesForRun(witness.runId)[0]?.phase,
          "released",
        );
        const dispose = await recoverOwnedDeveloperDarwinRetirement(recovery);

        assert.deepEqual(state.isolation.get(witness.executionId), retired);
        await dispose();
        disposed = true;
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
