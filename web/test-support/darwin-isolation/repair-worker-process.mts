import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { vi } from "vitest";

type Traffic =
  | { kind: "verification"; path: string; body: string; response: unknown }
  | { kind: "prompt"; path: string; body: string };

export async function withRepairWorkerProcesses(
  observe: (traffic: Traffic, workerPid: number) => void,
  verify: () => Promise<void>,
): Promise<void> {
  const workers = [0, 1].map(() => {
    const child = fork(
      fileURLToPath(new URL("./repair-worker.mts", import.meta.url)),
      { execArgv: ["--import", "tsx", "--conditions", "react-server"] },
    );
    let backendPid: number | undefined;
    const exit = once(child, "exit");
    child.on("message", (message: Traffic | { kind: "ready"; backendPid: number }) => {
      if (message.kind === "ready") backendPid = message.backendPid;
      else if (child.pid !== undefined) observe(message, child.pid);
    });
    return { child, exit, backendPid: () => backendPid };
  });

  try {
    await vi.waitUntil(() => workers.every(({ backendPid }) => backendPid()), {
      timeout: 10_000,
    });
    const pids = workers.map(({ child }) => child.pid);
    if (
      !pids.every((pid) => pid && pid !== process.pid) ||
      new Set(pids).size !== 2
    )
      throw new Error("Expected two distinct continuation worker processes");
    if (new Set(workers.map(({ backendPid }) => backendPid())).size !== 2)
      throw new Error("Expected two independent PostgreSQL worker connections");
    for (const { child } of workers) child.send("start");
    await verify();
  } finally {
    const stopped = await Promise.allSettled(workers.map(async ({ child, exit }) => {
      if (child.connected) child.disconnect();
      const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
      try {
        const [code, signal] = await exit;
        if (code !== 0 || signal)
          throw new Error(`Continuation worker ${child.pid} exited with ${code ?? signal}`);
      } finally {
        clearTimeout(kill);
      }
    }));
    const failures = stopped.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length)
      throw new AggregateError(failures, "Continuation worker cleanup failed");
  }
}
