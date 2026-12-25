import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

const mockState = vi.hoisted(() => ({
  socketPath: "",
  closedCount: 0,
}));

vi.mock("../live-preview-container", () => ({
  openLivePreviewRelay: vi.fn(async () => ({
    socketPath: mockState.socketPath,
    close: () => {
      mockState.closedCount += 1;
    },
  })),
}));

import { createLivePreviewSockets } from "../live-preview-sockets";

const tempDirs: string[] = [];

afterEach(async () => {
  mockState.socketPath = "";
  mockState.closedCount = 0;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();

    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("createLivePreviewSockets over Unix domain socket", () => {
  it("upgrades WebSocket over relay.socketPath, exchanges text and binary frames, and closes the relay", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lp-sock-"));

    tempDirs.push(dir);
    mockState.socketPath = join(dir, "relay.sock");

    const httpServer = createServer();
    const wss = new WebSocketServer({ noServer: true });
    let seenUrl: string | undefined;

    httpServer.on("upgrade", (req, socket, head) => {
      seenUrl = req.url;
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (data, isBinary) => {
          ws.send(data, { binary: isBinary });
        });
      });
    });

    await new Promise<void>((resolve) =>
      httpServer.listen(mockState.socketPath, resolve),
    );

    const sockets = createLivePreviewSockets();

    try {
      const socketId = await sockets.connect(
        {
          leaseId: "lease-1",
          containerId: "a".repeat(64),
          port: 3000,
          path: "/ws/preview?token=ok",
          protocols: [],
        },
        AbortSignal.timeout(3_000),
      );

      expect(seenUrl).toBe("/ws/preview?token=ok");

      sockets.send("lease-1", socketId, { type: "text", value: "hello" });
      const textBatch = await sockets.receive(
        "lease-1",
        socketId,
        0,
        AbortSignal.timeout(3_000),
      );

      expect(textBatch.closed).toBe(false);
      expect(textBatch.frames).toEqual([
        { seq: 1, type: "text", value: "hello" },
      ]);

      const binaryPayload = Buffer.from([1, 2, 3, 4]).toString("base64");

      sockets.send("lease-1", socketId, {
        type: "binary",
        value: binaryPayload,
      });
      const binBatch = await sockets.receive(
        "lease-1",
        socketId,
        1,
        AbortSignal.timeout(3_000),
      );

      expect(binBatch.frames).toEqual([
        { seq: 2, type: "binary", value: binaryPayload },
      ]);

      sockets.close("lease-1", socketId);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(mockState.closedCount).toBe(1);
    } finally {
      sockets.shutdown();
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("closes the relay cleanly if connect aborts before handshake completes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lp-sock-abort-"));

    tempDirs.push(dir);
    mockState.socketPath = join(dir, "missing.sock");

    const sockets = createLivePreviewSockets();

    await expect(
      sockets.connect(
        {
          leaseId: "lease-2",
          containerId: "b".repeat(64),
          port: 3000,
          path: "/ws",
          protocols: [],
        },
        AbortSignal.timeout(1_000),
      ),
    ).rejects.toThrow();

    expect(mockState.closedCount).toBeGreaterThanOrEqual(1);
  });

  it("R4-16: disables permessage-deflate and rejects oversized text and binary frames at the WebSocket boundary with close 1009", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lp-sock-r416-"));

    tempDirs.push(dir);
    mockState.socketPath = join(dir, "relay.sock");

    const httpServer = createServer();
    const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true });
    let seenExtensions: string | undefined = "sentinel";
    const closeCodes: number[] = [];

    httpServer.on("upgrade", (req, socket, head) => {
      seenExtensions = req.headers["sec-websocket-extensions"];
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("close", (code) => {
          closeCodes.push(code);
        });
        ws.on("message", (data) => {
          const cmd = data.toString();

          if (cmd === "send-oversized-text") {
            ws.send("x".repeat(64 * 1024 + 1));
          } else if (cmd === "send-oversized-binary") {
            // 48 KiB + 1 byte exceeds 64 KiB once base64-encoded.
            ws.send(Buffer.alloc(48 * 1024 + 1, 0x41), { binary: true });
          }
        });
      });
    });

    await new Promise<void>((resolve) =>
      httpServer.listen(mockState.socketPath, resolve),
    );

    const sockets = createLivePreviewSockets();

    try {
      // 1. Oversized text frame (> 64 KiB) rejected by ws Receiver maxPayload before buffering.
      const socketId1 = await sockets.connect(
        {
          leaseId: "lease-r416",
          containerId: "c".repeat(64),
          port: 3000,
          path: "/ws",
          protocols: [],
        },
        AbortSignal.timeout(3_000),
      );

      expect(seenExtensions).toBeUndefined();
      sockets.send("lease-r416", socketId1, {
        type: "text",
        value: "send-oversized-text",
      });
      await expect
        .poll(async () => {
          const batch = await sockets.receive(
            "lease-r416",
            socketId1,
            0,
            AbortSignal.timeout(3_000),
          );

          return { closed: batch.closed, count: batch.frames.length };
        })
        .toEqual({ closed: true, count: 0 });
      await expect.poll(() => closeCodes.length).toBeGreaterThanOrEqual(1);
      expect(closeCodes[0]).toBe(1009);
      expect(mockState.closedCount).toBeGreaterThanOrEqual(1);

      // 2. Binary frame > 48 KiB (base64 > 64 KiB) rejected without queuing.
      const socketId2 = await sockets.connect(
        {
          leaseId: "lease-r416",
          containerId: "c".repeat(64),
          port: 3000,
          path: "/ws",
          protocols: [],
        },
        AbortSignal.timeout(3_000),
      );

      sockets.send("lease-r416", socketId2, {
        type: "text",
        value: "send-oversized-binary",
      });
      await expect
        .poll(async () => {
          const batch = await sockets.receive(
            "lease-r416",
            socketId2,
            0,
            AbortSignal.timeout(3_000),
          );

          return { closed: batch.closed, count: batch.frames.length };
        })
        .toEqual({ closed: true, count: 0 });
      await expect.poll(() => closeCodes.length).toBeGreaterThanOrEqual(2);
      expect(closeCodes[1]).toBe(1009);
    } finally {
      sockets.shutdown();
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
