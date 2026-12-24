import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { requestUnixHttp } from "../live-preview-container";

const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function listenUnix(handler: RequestListener): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "maister-lp-http-"));

  tempDirs.push(dir);
  const socketPath = join(dir, "relay.sock");
  const server = createServer(handler);

  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });

  return socketPath;
}

describe("requestUnixHttp (F15 live preview readiness & buffering)", () => {
  it("resolves headersOnly readiness probes immediately on streaming responses without waiting for EOF", async () => {
    let serverClosedResolve!: () => void;
    const serverClosed = new Promise<void>((resolve) => {
      serverClosedResolve = resolve;
    });

    const socketPath = await listenUnix((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "transfer-encoding": "chunked",
      });
      res.write("<!doctype html><html><body>streaming...");
      // Deliberately never call res.end() to model SSR streaming / SSE / slow body
      res.once("close", () => serverClosedResolve());
    });

    const started = performance.now();
    const response = await requestUnixHttp({
      socketPath,
      path: "/",
      method: "GET",
      headersOnly: true,
      signal: AbortSignal.timeout(400),
    });
    const elapsedMs = performance.now() - started;

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.body.byteLength).toBe(0);
    expect(elapsedMs).toBeLessThan(350);
    await expect(
      Promise.race([
        serverClosed,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("server socket did not close")), 500),
        ),
      ]),
    ).resolves.toBeUndefined();
  });

  it("buffers full bodies, enforces maxResponseBytes, and rejects prematurely truncated responses", async () => {
    const socketPath = await listenUnix((req, res) => {
      if (req.url === "/ok") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("hello-preview");

        return;
      }
      if (req.url === "/oversize") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("x".repeat(256));

        return;
      }
      // /truncated: claim 100 bytes then destroy the connection early
      res.writeHead(200, {
        "content-type": "text/plain",
        "content-length": "100",
      });
      res.write("partial");
      setTimeout(() => res.socket?.destroy(), 10);
    });

    const ok = await requestUnixHttp({
      socketPath,
      path: "/ok",
      method: "GET",
      maxResponseBytes: 64,
      signal: AbortSignal.timeout(1_000),
    });

    expect(ok.status).toBe(200);
    expect(Buffer.from(ok.body).toString("utf8")).toBe("hello-preview");

    await expect(
      requestUnixHttp({
        socketPath,
        path: "/oversize",
        method: "GET",
        maxResponseBytes: 64,
        signal: AbortSignal.timeout(1_000),
      }),
    ).rejects.toThrow(/exceeded its budget/);

    await expect(
      requestUnixHttp({
        socketPath,
        path: "/truncated",
        method: "GET",
        maxResponseBytes: 256,
        signal: AbortSignal.timeout(1_000),
      }),
    ).rejects.toThrow(/prematurely|socket hang up|aborted/i);
  });
});
