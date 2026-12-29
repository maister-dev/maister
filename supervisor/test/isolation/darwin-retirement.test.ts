import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  captureDarwinExecutableIdentity,
  recoverDeveloperDarwinRetirement,
  startDarwinIsolationProbe,
  type DarwinIsolationProbe,
} from "../../scripts/isolation/darwin-launch.ts";
import { prepareSeatbeltProfile } from "../../src/seatbelt-profile.ts";
import { compileDarwinBinary } from "./darwin-test-binaries.ts";

const exec = promisify(execFile);
const gate = new URL("../../native/maister-seatbelt-exec.c", import.meta.url);
const witness = new URL("../fixtures/seatbelt-retirement.c", import.meta.url);

test(
  "IT-EDGE-ISO-13 retires only the owned Darwin scope",
  { timeout: 45_000 },
  async (t) => {
    assert.equal(process.platform, "darwin");
    const root = await realpath(await mkdtemp("/tmp/ms-retire."));
    const probes: DarwinIsolationProbe[] = [];
    let restartRecoveryRequired = false;

    try {
      const gatePath = join(root, "gate");
      const executable = join(root, "witness");

      await Promise.all([
        compileDarwinBinary({ source: gate, output: gatePath }),
        compileDarwinBinary({ source: witness, output: executable }),
      ]);
      const executableIdentity =
        await captureDarwinExecutableIdentity(executable);
      const profilePath = join(root, "witness.sb");
      const profile = await prepareSeatbeltProfile({
        executables: [executable],
        readFiles: [],
        readOnlyRoots: [],
        writableRoots: [],
      });

      await writeFile(profilePath, profile.source, { mode: 0o600 });

      async function start(
        name: string,
        timeoutMs = 15_000,
        command = "hold",
      ): Promise<DarwinIsolationProbe> {
        const workingDirectory = join(root, name);

        await mkdir(workingDirectory, { mode: 0o700 });
        const probe = await startDarwinIsolationProbe({
          gatePath,
          fixtureRoot: root,
          workingDirectory,
          profilePath,
          executable,
          executableIdentity,
          args: [command],
          mode: { kind: "developer" },
          timeoutMs,
        });

        probes.push(probe);

        return probe;
      }

      await t.test(
        "refuses a retirement marker paired with status 125",
        async () => {
          const probe = await start("refusal", 15000, "refuse");
          const output = await probe.waitForOutput(/refusal [0-9]+\n/u);
          const pid = Number(/refusal ([0-9]+)/u.exec(output)?.[1]);

          assert.ok(Number.isInteger(pid) && pid > 1);
          try {
            probe.io.write("Q");
            await waitForAbsence(pid);
            await assert.rejects(probe.waitForRetirement(), /125/u);
            await assert.rejects(
              recoverDeveloperDarwinRetirement(
                root,
                probe.channelRoot,
                probe.label,
                async () => {
                  assert.fail(
                    "Reopened refusal must be rejected before verifying process absence",
                  );
                },
              ),
              /125/u,
            );
          } finally {
            await assert.rejects(
              probe.dispose(),
              /No positive retirement proof/u,
            );
            assert.equal(
              await readFile(join(probe.channelRoot, "retired"), "utf8"),
              "C",
            );
            await waitForAbsence(pid);
            // The synthetic single-process refusal has independently ended.
            await rm(probe.channelRoot, { recursive: true, force: true });
            probes.splice(probes.indexOf(probe), 1);
          }
        },
      );

      await t.test(
        "refuses a same-path executable replacement before launch",
        async () => {
          const approved = join(root, "approved");
          const replacement = join(root, "replacement");
          const workingDirectory = join(root, "replacement-work");

          await Promise.all([
            copyFile(executable, approved),
            copyFile(executable, replacement),
            mkdir(workingDirectory, { mode: 0o700 }),
          ]);
          const pinned = await captureDarwinExecutableIdentity(approved);
          const replacementProfile = await prepareSeatbeltProfile({
            executables: [approved],
            readFiles: [],
            readOnlyRoots: [],
            writableRoots: [],
          });
          const replacementProfilePath = join(root, "replacement.sb");

          await writeFile(replacementProfilePath, replacementProfile.source, {
            mode: 0o600,
          });
          await rename(replacement, approved);
          const before = await readdir(root);

          await assert.rejects(
            startDarwinIsolationProbe({
              gatePath,
              fixtureRoot: root,
              workingDirectory,
              profilePath: replacementProfilePath,
              executable: approved,
              executableIdentity: pinned,
              args: ["hold"],
              mode: { kind: "developer" },
              timeoutMs: 2000,
            }),
            /executable identity changed before launch/u,
          );
          assert.deepEqual(await readdir(root), before);
        },
      );

      const sibling = await start("sibling");
      const siblingPids = processIds(
        await sibling.waitForOutput(/ready [0-9]+ [0-9]+\n/u),
      );

      assert.ok(sibling.gatePid);
      const siblingScope = await coalitionId(executable, siblingPids[0]);
      const scenarios: ReadonlyArray<
        Readonly<{
          name: string;
          timeoutMs?: number;
          trigger: (probe: DarwinIsolationProbe, gatePid: number) => void;
        }>
      > = [
        { name: "control-loss", trigger: (probe) => probe.loseControl() },
        { name: "explicit-stop", trigger: (probe) => probe.stop() },
        {
          name: "leader-exit",
          trigger: (probe) => {
            probe.io.write("Q");
          },
        },
        {
          name: "monitor-loss",
          trigger: (_probe, gatePid) => {
            process.kill(gatePid, "SIGKILL");
          },
        },
        { name: "deadline", timeoutMs: 2000, trigger: () => {} },
      ];

      for (const scenario of scenarios) {
        await t.test(scenario.name, async () => {
          const target = await start(scenario.name, scenario.timeoutMs);

          try {
            const targetPids = processIds(
              await target.waitForOutput(/ready [0-9]+ [0-9]+\n/u),
            );

            assert.ok(target.gatePid);
            assert.notEqual(sibling.gatePid, target.gatePid);
            const scopes = await Promise.all(
              [targetPids[0], targetPids[1], target.gatePid].map((pid) =>
                coalitionId(executable, pid),
              ),
            );

            assert.deepEqual(scopes, [scopes[0], scopes[0], scopes[0]]);
            assert.notEqual(scopes[0], siblingScope);
            const [originalGroup, detachedGroup] = await Promise.all(
              targetPids.map(processGroup),
            );

            assert.equal(originalGroup, String(targetPids[0]));
            assert.equal(detachedGroup, String(targetPids[1]));
            assert.notEqual(originalGroup, detachedGroup);

            scenario.trigger(target, target.gatePid);
            const retired =
              scenario.name === "monitor-loss"
                ? await target.waitForKilledMonitorRetirement(async () => {
                    await Promise.all(targetPids.map(waitForAbsence));
                  })
                : await target.waitForRetirement(
                    scenario.name === "deadline" ? 137 : undefined,
                  );

            assert.equal(retired.retired, true);
            if (scenario.name === "leader-exit")
              assert.equal(retired.exitCode, 0);
            if (scenario.name === "deadline")
              assert.equal(retired.exitCode, 137);
            await Promise.all(targetPids.map(waitForAbsence));
            assert.equal(
              await coalitionId(executable, siblingPids[0]),
              siblingScope,
            );
            for (const pid of siblingPids) process.kill(pid, 0);
          } finally {
            await target.dispose();
          }
        });
      }
      await t.test(
        "concurrent stop during waitForRetirement confirms positive retirement",
        async () => {
          const target = await start("concurrent-stop");

          try {
            const targetPids = processIds(
              await target.waitForOutput(/ready [0-9]+ [0-9]+\n/u),
            );
            const waiting = target.waitForRetirement();

            target.stop();
            const retired = await waiting;

            assert.equal(retired.retired, true);
            assert.equal(retired.exitCode, 137);
            await Promise.all(targetPids.map(waitForAbsence));
          } finally {
            await target.dispose();
          }
        },
      );
      await t.test(
        "controller restart reopens the original retirement witness",
        async () => {
          const workingDirectory = join(root, "restart");

          await mkdir(workingDirectory, { mode: 0o700 });
          const controller = fork(
            fileURLToPath(
              new URL("./darwin-retirement-controller.ts", import.meta.url),
            ),
            [
              gatePath,
              root,
              workingDirectory,
              profilePath,
              executable,
              String(executableIdentity.device),
              String(executableIdentity.inode),
              String(executableIdentity.size),
              String(executableIdentity.changeNs),
            ],
            {
              execArgv: ["--import", "tsx"],
              stdio: ["ignore", "ignore", "inherit", "ipc"],
            },
          );

          restartRecoveryRequired = true;
          const exited = once(controller, "exit", {
            signal: AbortSignal.timeout(5000),
          });

          void exited.catch(() => {});
          let locator:
            | Readonly<{
                label: string;
                channelRoot: string;
                pids: readonly number[];
              }>
            | undefined;

          try {
            const [witness]: unknown[] = await Promise.race([
              once(controller, "message", {
                signal: AbortSignal.timeout(5000),
              }),
              exited.then(([code, signal]) =>
                Promise.reject(
                  new Error(
                    `Controller exited before its witness: ${code ?? signal}`,
                  ),
                ),
              ),
            ]);

            assert.ok(witness && typeof witness === "object");
            assert.ok("label" in witness && typeof witness.label === "string");
            assert.ok(
              "channelRoot" in witness &&
                typeof witness.channelRoot === "string",
            );
            assert.ok(
              "output" in witness && typeof witness.output === "string",
            );
            const targetPids = processIds(witness.output);

            locator = {
              label: witness.label,
              channelRoot: witness.channelRoot,
              pids: targetPids,
            };

            assert.notEqual(
              await coalitionId(executable, targetPids[0]),
              siblingScope,
            );
            assert.equal(controller.kill("SIGKILL"), true);
            const [, signal] = await exited;

            assert.equal(signal, "SIGKILL");
            const dispose = await recoverDeveloperDarwinRetirement(
              root,
              locator.channelRoot,
              locator.label,
              async () => {
                await Promise.all(targetPids.map(waitForAbsence));
              },
            );

            await Promise.all(targetPids.map(waitForAbsence));
            assert.equal(
              await coalitionId(executable, siblingPids[0]),
              siblingScope,
            );
            await dispose();
            restartRecoveryRequired = false;
            locator = undefined;
          } finally {
            if (controller.exitCode === null && controller.signalCode === null)
              controller.kill("SIGKILL");
            await exited;
            if (locator) {
              const { channelRoot, label, pids } = locator;
              const dispose = await recoverDeveloperDarwinRetirement(
                root,
                channelRoot,
                label,
                async () => {
                  await Promise.all(pids.map(waitForAbsence));
                },
              );

              await dispose();
              restartRecoveryRequired = false;
            }
          }
        },
      );
      sibling.stop();
      await sibling.waitForRetirement();
      await Promise.all(siblingPids.map(waitForAbsence));
    } finally {
      const failures = (
        await Promise.allSettled(probes.map((probe) => probe.dispose()))
      ).filter((result) => result.status === "rejected");

      if (failures.length)
        throw new AggregateError(failures.map((failure) => failure.reason));
      if (restartRecoveryRequired)
        throw new Error(
          `Unconfirmed controller retirement; retained fixture at ${root}`,
        );
      await rm(root, { recursive: true, force: true });
    }
  },
);

async function coalitionId(executable: string, pid: number): Promise<string> {
  const { stdout } = await exec(executable, ["coalition-id", String(pid)]);
  const scope = stdout.trim();

  assert.match(scope, /^[1-9][0-9]*$/u);

  return scope;
}

function processIds(output: string): readonly [number, number] {
  const ready = /ready ([0-9]+) ([0-9]+)\n/u.exec(output);

  assert.ok(ready, output);
  const ids = [Number(ready[1]), Number(ready[2])] as const;

  assert.ok(ids.every((pid) => Number.isInteger(pid) && pid > 1));

  return ids;
}

async function processGroup(pid: number): Promise<string> {
  const { stdout } = await exec("/bin/ps", ["-p", String(pid), "-o", "pgid="]);
  const group = stdout.trim();

  assert.match(group, /^[1-9][0-9]*$/u);

  return group;
}

async function waitForAbsence(pid: number): Promise<void> {
  const deadline = performance.now() + 2000;

  do {
    try {
      process.kill(pid, 0);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  } while (performance.now() < deadline);
  assert.fail(`Workload PID ${pid} survived the witnessed retirement`);
}
