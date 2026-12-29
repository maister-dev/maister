import type { AddressInfo } from "node:net";
import type { Db } from "@/lib/execution-host/db";
import type { WssAttachment } from "@/lib/execution-host/enrollment/session-lease";
import type { createWssObjectDataGateway } from "../wss-object-data";
import type { WssReadRelayHandle } from "../wss-gateway/types";

import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { EXECUTION_HOST_CONTROL_PROTOCOL } from "../../../../../runtime/execution-host-control";
import { EXECUTION_HOST_WSS_PATH } from "@/lib/server-lifecycle";

const sessionLeaseMocks = vi.hoisted(() => ({
  attachWssOffer: vi.fn(),
  closeWssAttachment: vi.fn(),
  readActiveDeliveryLease: vi.fn(),
  renewWssAttachment: vi.fn(),
  wssAttachmentStatus: vi.fn(),
}));

vi.mock("@/lib/execution-host/enrollment/session-lease", () => sessionLeaseMocks);

import { createConnectionMonitor } from "../wss-gateway/connection-monitor";

async function startMonitorHarness(pingIntervalMs = 25) {
  const offerId = randomUUID();
  const attachment: WssAttachment = {
    attachmentId: randomUUID(),
    offerId,
    hostId: randomUUID(),
    gatewayId: "gw-test",
  };

  sessionLeaseMocks.attachWssOffer.mockResolvedValue(attachment);
  sessionLeaseMocks.closeWssAttachment.mockResolvedValue(undefined);
  sessionLeaseMocks.wssAttachmentStatus.mockResolvedValue("active");
  sessionLeaseMocks.readActiveDeliveryLease.mockResolvedValue(undefined);

  const objectData = {
    upgrade: vi.fn(),
    cancelAttachment: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as ReturnType<typeof createWssObjectDataGateway>;
  const relay = {
    shutdown: vi.fn().mockResolvedValue(undefined),
  } as unknown as WssReadRelayHandle;

  const monitor = createConnectionMonitor({
    db: {} as Db,
    gatewayId: attachment.gatewayId,
    objectData,
    pingIntervalMs,
    getHooks: () => ({
      forgetCapability: vi.fn(),
      triggerCapabilities: vi.fn(),
      reconcileBindings: vi.fn(),
      relay,
    }),
  });

  const server = createServer();

  server.on("upgrade", (request, socket, head) => {
    void monitor.upgrade(request, socket, head);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const pings: Buffer[] = [];
  const pingWaiters: Array<() => void> = [];

  const client = new WebSocket(
    `ws://127.0.0.1:${port}${EXECUTION_HOST_WSS_PATH}`,
    EXECUTION_HOST_CONTROL_PROTOCOL,
    {
      autoPong: false,
      headers: { authorization: `Bearer eho1.${offerId}` },
    },
  );

  client.on("ping", (payload: Buffer) => {
    pings.push(Buffer.from(payload));
    while (pingWaiters.length > 0) pingWaiters.shift()?.();
  });
  await once(client, "open");

  const waitForPings = async (count: number): Promise<void> => {
    while (pings.length < count) {
      await new Promise<void>((resolve) => {
        pingWaiters.push(resolve);
      });
    }
  };

  const cleanup = async (): Promise<void> => {
    client.terminate();
    await monitor.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return { attachment, client, pings, waitForPings, cleanup };
}

describe("createConnectionMonitor heartbeat lease renewal", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("queues a follow-up renewal when a valid pong arrives while an earlier renewal is in flight", async () => {
    const firstRenewal = Promise.withResolvers<boolean>();
    const secondRenewal = Promise.withResolvers<boolean>();
    let calls = 0;

    sessionLeaseMocks.renewWssAttachment.mockImplementation(() => {
      calls += 1;

      return calls === 1 ? firstRenewal.promise : secondRenewal.promise;
    });

    const harness = await startMonitorHarness(20);

    try {
      await harness.waitForPings(1);
      harness.client.pong(harness.pings[0]);
      await vi.waitFor(() => {
        expect(sessionLeaseMocks.renewWssAttachment).toHaveBeenCalledTimes(1);
      });

      await harness.waitForPings(2);
      harness.client.pong(harness.pings[1]);
      // Still only one DB update in flight while the first renewal is blocked.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(sessionLeaseMocks.renewWssAttachment).toHaveBeenCalledTimes(1);

      // Releasing the first renewal immediately runs the queued follow-up renewal.
      firstRenewal.resolve(true);
      await vi.waitFor(() => {
        expect(sessionLeaseMocks.renewWssAttachment).toHaveBeenCalledTimes(2);
      });
      secondRenewal.resolve(true);
    } finally {
      firstRenewal.resolve(true);
      secondRenewal.resolve(true);
      await harness.cleanup();
    }
  });

  it("accepts a delayed pong for the previous ping within the bounded two-ping window and ignores stale or bogus payloads", async () => {
    sessionLeaseMocks.renewWssAttachment.mockResolvedValue(true);

    const harness = await startMonitorHarness(150);

    try {
      await harness.waitForPings(3);
      const [staleFirst, second, third] = harness.pings;

      // Unrecognized payload and evicted ping #1 must not trigger renewal.
      harness.client.pong(randomBytes(16));
      harness.client.pong(staleFirst);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(sessionLeaseMocks.renewWssAttachment).not.toHaveBeenCalled();

      // Delayed pong for ping #2 (arriving after ping #3 was sent) still renews.
      harness.client.pong(second);
      await vi.waitFor(() => {
        expect(sessionLeaseMocks.renewWssAttachment).toHaveBeenCalledTimes(1);
      });

      // Ping #3 remains valid after ping #2 was consumed.
      harness.client.pong(third);
      await vi.waitFor(() => {
        expect(sessionLeaseMocks.renewWssAttachment).toHaveBeenCalledTimes(2);
      });
    } finally {
      await harness.cleanup();
    }
  });
});
