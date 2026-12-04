import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WebSocket } from "ws";

import { startMainAndBrainPostgresTestDb } from "../test-support/pg-container";

async function unusedLoopbackPort(): Promise<number> {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  assert(address && typeof address !== "string");
  socket.close();
  await once(socket, "close");
  return address.port;
}

async function probeWss(port: number): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/api/execution-host/v1/channel`,
      "maister.execution-host.v1",
      {
        handshakeTimeout: 12_000,
      },
    );
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
    socket.once("open", () => {
      socket.terminate();
      reject(
        new Error(
          "Web accepted an unauthenticated execution socket",
        ),
      );
    });
    socket.once("error", reject);
  });
}

async function main(): Promise<void> {
  const production = process.argv.includes("--production");
  const label = production ? "Production Web" : "Development Web";
  const database = await startMainAndBrainPostgresTestDb({
    databaseName: "stage_d_web_startup",
  });
  const dataDir = await mkdtemp(join(tmpdir(), "maister-stage-d-startup-"));
  const webPort = await unusedLoopbackPort();
  const unusedSupervisorPort = await unusedLoopbackPort();
  const child = spawn(
    process.execPath,
    production
      ? ["--import", "tsx", "server.ts"]
      : [
          "scripts/dev.mjs",
          "--hostname",
          "127.0.0.1",
          "--port",
          String(webPort),
        ],
    {
      detached: true,
      env: {
        ...process.env,
        NODE_ENV: production ? "production" : "development",
        PORT: String(webPort),
        MAISTER_WEB_BIND_ADDRESS: "127.0.0.1",
        DB_URL: database.databaseUrl,
        AUTH_URL: `http://127.0.0.1:${webPort}`,
        AUTH_SECRET: randomBytes(32).toString("base64url"),
        MAISTER_DATA_DIR: dataDir,
        MAISTER_SUPERVISOR_URL: `http://127.0.0.1:${unusedSupervisorPort}`,
        MAISTER_DEFAULT_PACKAGE_SOURCES: "",
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const exited = once(child, "exit");
  const ready = Promise.withResolvers<void>();
  child.stdout.on("data", (chunk: Buffer) => {
    process.stdout.write(chunk);
    if (/web-listening|Ready in/u.test(chunk.toString())) ready.resolve();
  });
  child.stderr.pipe(process.stderr, { end: false });
  const timeout = setTimeout(
    () => ready.reject(new Error(`${label} startup timed out`)),
    150_000,
  );
  try {
    await Promise.race([
      ready.promise,
      exited.then(([status]) => {
        throw new Error(`${label} exited during startup (${status})`);
      }),
    ]);
    assert.equal(
      await probeWss(webPort),
      401,
      `${label} must route Upgrade to the authenticated execution gateway`,
    );
    process.stdout.write(
      `Stage D ${label} reached the authenticated execution gateway\n`,
    );
  } finally {
    clearTimeout(timeout);
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      process.kill(-child.pid, "SIGTERM");
      const forced = setTimeout(() => {
        if (child.pid && child.exitCode === null && child.signalCode === null)
          process.kill(-child.pid, "SIGKILL");
      }, 30_000);
      try {
        await exited;
      } finally {
        clearTimeout(forced);
      }
    }
    await database.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.stack : String(error)}\n`,
  );
  process.exitCode = 1;
});
