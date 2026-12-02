import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { get } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

const entry = new URL("../main.ts", import.meta.url).href;

function startWorkload(root: string, listener?: Server): ChildProcess {
  const descriptor = (
    listener as (Server & { _handle: { fd: number } }) | undefined
  )?._handle.fd;
  const startup = `
    process.argv = [process.execPath, ${JSON.stringify(entry)}, "--workload-socket"];
    if (${descriptor !== undefined}) {
      process.env.LISTEN_PID = String(process.pid);
      process.env.LISTEN_FDS = "1";
      process.env.LISTEN_FDNAMES = "maister-workload";
    }
    await import(${JSON.stringify(entry)});
  `;
  return spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      "--input-type=module",
      "--eval",
      startup,
    ],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        MAISTER_RUNTIME_ROOT: root,
        NODE_ENV: "production",
      },
      stdio: ["ignore", "pipe", "pipe", descriptor ?? "ignore"],
    },
  );
}

function health(socketPath: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const request = get(
      { path: "/health", socketPath, agent: false, timeout: 2_000 },
      (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode));
      },
    );
    request.once("error", reject);
    request.once("timeout", () =>
      request.destroy(new Error("Workload health request timed out")),
    );
  });
}

it("starts and drains the real workload daemon on its inherited private socket", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-ipc-"));
  const socketPath = join(root, "workload.sock");
  const server = createServer();
  let child: ChildProcess | undefined;
  let closed: Promise<unknown[]> | undefined;
  try {
    server.listen(socketPath);
    await once(server, "listening");
    child = startWorkload(root, server);
    closed = once(child, "close");
    const workload = child;
    const ready = new Promise<void>((resolve, reject) => {
      let lines = "";
      const deadline = setTimeout(() => workload.kill("SIGKILL"), 6_000);
      workload.stdout!.setEncoding("utf8").on("data", (output: string) => {
        lines += output;
        if (lines.includes('"msg":"supervisor-workload-listening"')) resolve();
      });
      let errors = "";
      workload.stderr!.setEncoding("utf8").on("data", (output: string) => {
        errors += output;
      });
      workload.once("close", (code) => {
        clearTimeout(deadline);
        reject(new Error(`Workload exited (${code}): ${errors || lines}`));
      });
    });
    await ready;
    expect(await health(socketPath)).toBe(200);
    child.kill("SIGTERM");
    expect(await closed).toEqual([0, null]);
  } finally {
    child?.kill("SIGKILL");
    await closed;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

it("refuses to start a workload daemon without activation instead of opening the direct port", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-ipc-"));
  const child = startWorkload(root);
  const closed = once(child, "close");
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", (output: string) => {
    stderr += output;
  });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 4_000);
  try {
    expect(await closed).toEqual([1, null]);
    expect(stderr).toContain("requires one inherited maister-workload socket");
  } finally {
    clearTimeout(deadline);
    await rm(root, { recursive: true, force: true });
  }
});
