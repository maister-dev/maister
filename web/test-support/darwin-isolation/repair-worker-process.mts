import type { ChildProcess } from "node:child_process";
import type { Db } from "@/lib/execution-host/db";

import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { eq } from "drizzle-orm";
import { vi } from "vitest";

import { NATIVE_TRANSITION_MS } from "./native-timing.mts";
import { runs } from "@/lib/db/schema";
import { poll } from "@/test-support/durable-workers-ledger";

type Traffic =
  | { kind: "verification"; path: string; body: string; response: unknown; paused: boolean }
  | { kind: "prompt"; path: string; body: string };

export type RunRepairWorkers = (
  observe: (traffic: Traffic, workerPid: number) => void,
  verify: (controls: {
    killPaused: (pid: number) => Promise<void>;
    startSuccessor: () => void;
  }) => Promise<void>,
  options?: { suspendVerification: string },
) => Promise<void>;

type RepairWorker = Readonly<{
  child: ChildProcess;
  exit: Promise<unknown[]>;
  backendPid: () => number | undefined;
  killed: () => boolean;
}>;

// Do not restore a fetch fault or disconnect a worker while either driver is still active.
export async function awaitReviewAndRecovery<T>(
  review: Promise<string>,
  recovery: Promise<T>,
): Promise<readonly [string, T]> {
  const [reviewed, recovered] = await Promise.allSettled([review, recovery]);

  if (reviewed.status === "rejected" && recovered.status === "rejected")
    throw new AggregateError(
      [reviewed.reason, recovered.reason],
      "Run and verification recovery both failed",
    );
  if (reviewed.status === "rejected") throw reviewed.reason;
  if (recovered.status === "rejected") throw recovered.reason;

  return [reviewed.value, recovered.value];
}

// Review is committed before the continuation driver's finally block clears its claim.
export async function waitForRepairDriverRelease(db: Db, runId: string): Promise<void> {
  await poll(async () => {
    const [run] = await db
      .select({ status: runs.status, token: runs.flowDriverToken })
      .from(runs)
      .where(eq(runs.id, runId));

    if (run?.status === "Running") return null;
    if (run?.status !== "Review")
      throw new Error(`Unexpected repair Run ${runId} status: ${run?.status ?? "missing"}`);

    return run.token === null ? true : null;
  }, NATIVE_TRANSITION_MS, `repair driver release for Run ${runId}`, 100);
}

const REPAIR_WORKER_READY_MS = 120_000;

async function stopRepairWorker(
  { child, exit, killed }: RepairWorker,
  allowForcedStop = false,
): Promise<void> {
  if (child.connected) child.disconnect();
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);

  try {
    const [code, signal] = await exit;

    if (
      killed()
        ? code !== null || signal !== "SIGKILL"
        : !allowForcedStop && (code !== 0 || signal)
    )
      throw new Error(`Continuation worker ${child.pid} exited with ${code ?? signal}`);
  } finally {
    clearTimeout(timer);
  }
}

// Load the workers and establish their separate DB connections before the live ACP
// scope starts. They cannot claim a continuation until the parent sends its command.
export async function withReadyRepairWorkers<T>(
  workers: readonly RepairWorker[],
  run: () => Promise<T>,
): Promise<T> {
  const errors: unknown[] = [];

  try {
    // Two parallel cold tsx workers loading the Web module graph on loaded
    // Intel VMs can exceed NATIVE_TRANSITION_MS (60 s) before reporting ready.
    await vi.waitUntil(() => workers.every(({ child, backendPid }) => {
      if (!child.connected)
        throw new Error(`Continuation worker ${child.pid} disconnected before readiness`);
      return backendPid();
    }), { timeout: REPAIR_WORKER_READY_MS });
    const pids = workers.map(({ child }) => child.pid);
    if (
      !pids.every((pid) => pid && pid !== process.pid) ||
      new Set(pids).size !== 2
    )
      throw new Error("Expected two distinct continuation worker processes");
    if (new Set(workers.map(({ backendPid }) => backendPid())).size !== 2)
      throw new Error("Expected two independent PostgreSQL worker connections");

    return await run();
  } catch (error) {
    errors.push(error);
    throw error;
  } finally {
    const stopped = await Promise.allSettled(
      workers.map((worker) =>
        stopRepairWorker(worker, errors.length > 0 && worker.backendPid() === undefined),
      ),
    );
    const failures = stopped.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );

    if (failures.length)
      throw new AggregateError([...errors, ...failures], "Continuation worker cleanup failed");
  }
}

export async function withRepairWorkerProcesses<T>(
  run: (start: RunRepairWorkers) => Promise<T>,
): Promise<T> {
  let onTraffic: Parameters<RunRepairWorkers>[0] | undefined;
  const workers = [0, 1].map(() => {
    const child = fork(
      fileURLToPath(new URL("./repair-worker.mts", import.meta.url)),
      { execArgv: ["--import", "tsx", "--conditions", "react-server"] },
    );
    let backendPid: number | undefined;
    let paused = false;
    let killed = false;
    const exit = once(child, "exit");
    child.on("message", (message: Traffic | { kind: "ready"; backendPid: number }) => {
      if (message.kind === "ready") backendPid = message.backendPid;
      else if (child.pid !== undefined) {
        if (message.kind === "verification" && message.paused) paused = true;
        if (!onTraffic) throw new Error("Continuation worker ran before authorization");
        onTraffic(message, child.pid);
      }
    });
    return {
      child, exit, backendPid: () => backendPid, paused: () => paused,
      killed: () => killed,
      killConfirmedChild() {
        if (!paused || killed || !child.kill("SIGKILL"))
          throw new Error("Expected a live worker paused after host verification");
        killed = true;
      },
    };
  });

  const start: RunRepairWorkers = async (observe, verify, options) => {
    onTraffic = observe;
    if (options) workers[0].child.send(options);
    else for (const { child } of workers) child.send("start");

    await verify({
      async killPaused(pid) {
        const winner = workers[0];
        if (!options || winner.child.pid !== pid)
          throw new Error("Can only terminate the paused fixture winner");
        winner.killConfirmedChild();
        const [code, signal] = await winner.exit;
        if (code !== null || signal !== "SIGKILL")
          throw new Error(`Expected abrupt worker termination, got ${code ?? signal}`);
      },
      startSuccessor() {
        if (!options || !workers[0].killed())
          throw new Error("Expected a terminated winner before starting recovery");
        workers[1].child.send("start");
      },
    });
  };

  return withReadyRepairWorkers(workers, () => run(start));
}
