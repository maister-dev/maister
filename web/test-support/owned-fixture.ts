import type { ChildProcess } from "node:child_process";
import type { LinuxApplicationOutcome } from "./linux-isolation-protocol";
import type { ProcessIdentity } from "./process-invocation";

import { closeSync, fstatSync, openSync } from "node:fs";

import pino from "pino";

import {
  assertInvocationGroupEmpty,
  fixtureLogTail,
  logInvocation,
  preserveFixtureLog,
  readLogTail,
  registerProcess,
  registerSpawnedProcess,
  signalInvocationGroup,
  signalInvocationProcess,
  type Invocation,
} from "./process-invocation";

const log = pino({
  name: "test-fixture",
  level: process.env.LOG_LEVEL ?? "info",
});

// Node duplicates the descriptor into the child during spawn. The parent
// also owns it if argument validation rejects the launch synchronously.
export function spawnWithFixtureLog(
  logFile: string,
  launch: (logFd: number) => ChildProcess,
): { child: ChildProcess; logStart: number } {
  const fd = openSync(logFile, "a");
  let result: { child: ChildProcess; logStart: number };

  try {
    const logStart = fstatSync(fd).size;

    result = { child: launch(fd), logStart };
  } catch (error) {
    try {
      closeSync(fd);
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        "Fixture launch and log release failed",
      );
    }
    throw error;
  }
  closeSync(fd);

  return result;
}

// Register the web or supervisor under its invocation before readiness.
// Bound graceful shutdown with verified group escalation, then prove the group is empty.

export type OwnedFixture = {
  pid: number;
  bootId: string;
  exited: Promise<number | null>;
  outcome: Promise<LinuxApplicationOutcome>;
  kill(signal?: NodeJS.Signals): Promise<void>;
  logTail(maxBytes: number): Promise<string>;
};

/** Only the current launch's log segment can attest a bind. */
export async function fixtureHasBound(
  listener: Readonly<{ logFile: string; offset: number }>,
  identity: Readonly<{ bootId: string } | { pid: number }>,
  port: number,
): Promise<boolean> {
  const marker = JSON.stringify({
    event: "fixture-loopback-listening",
    ...identity,
    port,
  });
  const tail = await readLogTail(listener.logFile, 16 * 1024, listener.offset);

  return tail.split("\n").includes(marker);
}

class RetiredBindFailure extends Error {}

export type OwnedFixtureInput = {
  logStart?: number;
  invocation: Invocation;
  child: ChildProcess;
  role: "supervisor" | "web";
  root: string;
  logFile: string;
  bootId: string;
  killGraceMs: number;
  outcome?: Promise<LinuxApplicationOutcome>;
  // Resolves when the process is serving. A returned string replaces the
  // provisional boot id and re-registers the process under it.
  ready(exited: Promise<number | null>): Promise<string | undefined>;
};

export async function startOwnedFixture(
  input: OwnedFixtureInput,
): Promise<OwnedFixture> {
  const { invocation, child, role, root, logFile } = input;
  const pid = child.pid ?? -1;
  const nativeOutcome = new Promise<LinuxApplicationOutcome>((resolve) => {
    child.once("close", (code, signal) =>
      resolve(
        code === null && signal === null
          ? { kind: "unobserved", reason: "status-unavailable" }
          : { kind: "observed", code, signal },
      ),
    );
  });
  const outcome = input.outcome ?? nativeOutcome;
  const exited = outcome.then((result) =>
    result.kind === "observed" ? result.code : null,
  );

  // Keep the public rejection observable without a pre-readiness unhandled rejection.
  void exited.catch(() => undefined);
  const leaderGone = () => child.exitCode !== null || child.signalCode !== null;
  const caseName = () => process.env.MAISTER_TEST_CASE_NAME ?? "fixture";
  const registration = (bootId: string) => ({
    role,
    caseName: caseName(),
    rootRole: role,
    root,
    bootId,
    logFile,
  });
  let bootId = input.bootId;
  let identity: ProcessIdentity | undefined;

  try {
    identity = (
      await registerSpawnedProcess(invocation, registration(bootId), child)
    ).identity;

    const confirmed = await input.ready(exited);

    if (confirmed !== undefined && confirmed !== bootId) {
      bootId = confirmed;
      await registerProcess(invocation, registration(bootId), pid);
    }
  } catch (error) {
    const failures: unknown[] = [error];

    try {
      if (pid > 0) {
        await signalInvocationGroup(invocation, pid, "SIGKILL");
        await nativeOutcome;
        await assertInvocationGroupEmpty(invocation, pid);
      }
    } catch (cleanupError) {
      failures.push(cleanupError);
    }
    // No handle reaches the caller on startup failure, so archive before it removes the root.
    try {
      await preserveFixtureLog(invocation, logFile);
    } catch (archiveError) {
      failures.push(archiveError);
    }
    let tail = "";

    try {
      tail = await readLogTail(logFile, 16 * 1024, input.logStart);
    } catch (diagnosticError) {
      failures.push(diagnosticError);
    }
    const Failure =
      failures.length === 1 && pid > 0 && /\bEADDRINUSE\b/.test(tail)
        ? RetiredBindFailure
        : Error;

    throw new Failure(`${role} startup failed\n${tail}`, {
      cause: new AggregateError(failures, `${role} startup/cleanup`),
    });
  }
  const capturedIdentity = identity;

  if (!capturedIdentity)
    throw new Error(
      "fixture startup completed without a registered process identity",
    );

  return {
    pid,
    get bootId() {
      return bootId;
    },
    exited,
    outcome,
    async kill(signal: NodeJS.Signals = "SIGKILL") {
      if (!leaderGone()) {
        // The watchdog's in-flight ownership inspector shares the service group.
        // Let the service drain its children before escalating to the whole group.
        if (signal === "SIGKILL")
          await signalInvocationGroup(invocation, pid, signal);
        else
          await signalInvocationProcess(invocation, capturedIdentity, signal);
        // Closure and namespace status are separate: a rejected status frame
        // must still contain the captured child and preserve its log.
        let grace: NodeJS.Timeout | undefined;

        try {
          await Promise.race([
            nativeOutcome,
            new Promise<void>((resolve) => {
              grace = setTimeout(resolve, input.killGraceMs).unref();
            }),
          ]);
        } finally {
          clearTimeout(grace);
        }
        if (!leaderGone()) {
          await signalInvocationGroup(invocation, pid, "SIGKILL");
          await nativeOutcome;
        }
      }
      const failures: unknown[] = [];

      try {
        await outcome;
      } catch (error) {
        failures.push(error);
      }
      try {
        await assertInvocationGroupEmpty(invocation, pid);
      } catch (error) {
        failures.push(error);
      }
      try {
        await preserveFixtureLog(invocation, logFile);
      } catch (error) {
        failures.push(error);
      }
      if (failures.length)
        throw new AggregateError(failures, `${role} status/cleanup failed`);
      logInvocation(
        invocation,
        signal === "SIGKILL" ? "fixture-kill" : "fixture-stop",
        {
          role,
          caseName: caseName(),
          pid,
          pgid: pid,
          rootRole: role,
          bootId,
          signal,
          outcome: "stopped",
        },
      );
    },
    async logTail(maxBytes: number) {
      try {
        return await fixtureLogTail(invocation, logFile, maxBytes);
      } catch (err) {
        return `<log unreadable: ${err instanceof Error ? err.message : String(err)}>`;
      }
    },
  };
}

// A restart binds the same port, and the kernel may hold it briefly after a
// SIGKILL, so the bind is retried rather than raced.
export async function retryFixtureStart<T>(
  start: () => Promise<T>,
): Promise<T> {
  return retryFixturePortAllocation(start);
}

/** Retry an allocated fixture port only after the failed owned start retires. */
export async function retryFixturePortAllocation<T>(
  start: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await start();
    } catch (error) {
      if (!(error instanceof RetiredBindFailure) || attempt === 3) throw error;
      log.warn(
        { err: error, attempt, maxAttempts: 3 },
        "fixture port allocation raced; retrying after owned cleanup",
      );
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error("Fixture port allocation exhausted");
}
