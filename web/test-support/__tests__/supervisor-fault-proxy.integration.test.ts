import type { Socket } from "node:net";
import type { IncomingMessage, RequestListener } from "node:http";

import { once } from "node:events";
import { createServer, get, request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

import { expect, it } from "vitest";

import { startSupervisorFaultProxy } from "../supervisor-fault-proxy";

type LoopbackServer = Readonly<{
  url: string;
  close(): Promise<void>;
}>;

async function startLoopbackServer(
  handler: RequestListener,
): Promise<LoopbackServer> {
  const server = createServer(handler);
  const sockets = new Set<Socket>();

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();

  if (!address || typeof address === "string")
    throw new Error("fault proxy control has no loopback address");

  return {
    url: `http://127.0.0.1:${address.port}`,
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

async function closeFixtures(
  fixtures: readonly { close(): Promise<void> }[],
): Promise<void> {
  const results = await Promise.allSettled(
    fixtures.map((fixture) => fixture.close()),
  );
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason as unknown] : [],
  );

  if (failures.length)
    throw new AggregateError(failures, "fault proxy control cleanup failed");
}

it("HTTP forwarding: each hop owns its connection headers for ordinary, held and SSE responses", async () => {
  const requests: IncomingMessage["headers"][] = [];
  const frame = 'id: 1\ndata: {"payload":{}}\n\n';
  const upstream = await startLoopbackServer((incoming, response) => {
    requests.push(incoming.headers);
    response.writeHead(200, {
      Connection: "keep-alive, X-Upstream-Hop",
      "Keep-Alive": "timeout=72",
      "X-Upstream-Hop": "private",
      "X-End-To-End": "preserved",
      "Content-Type":
        incoming.url === "/runtime-events" ? "text/event-stream" : "text/plain",
    });
    response.end(incoming.url === "/runtime-events" ? frame : "healthy");
  });
  const proxy = await startSupervisorFaultProxy(upstream.url);

  try {
    for (const path of ["/ordinary", "/held", "/runtime-events"]) {
      const barrier =
        path === "/held"
          ? proxy.arm(
              { caseId: "held-headers", method: "GET", path: /^\/held$/ },
              "hold-response",
            )
          : undefined;
      const client = get(`${proxy.url}${path}`, {
        headers: {
          Connection: "keep-alive, X-Downstream-Hop",
          "Keep-Alive": "timeout=99",
          "X-Downstream-Hop": "private",
          "X-End-To-End": "preserved",
        },
      });
      const pending = once(client, "response") as Promise<[IncomingMessage]>;

      if (barrier) {
        await barrier.awaitReached();
        barrier.release();
      }
      const [response] = await pending;

      response.setEncoding("utf8");
      let body = "";

      for await (const chunk of response) body += String(chunk);

      expect(body).toBe(path === "/runtime-events" ? frame : "healthy");
      expect(response.headers["keep-alive"]).toBe("timeout=5");
      expect(response.headers["x-upstream-hop"]).toBeUndefined();
      expect(response.headers["x-end-to-end"]).toBe("preserved");
      expect(requests.at(-1)?.["keep-alive"]).toBeUndefined();
      expect(requests.at(-1)?.["x-downstream-hop"]).toBeUndefined();
      expect(requests.at(-1)?.["x-end-to-end"]).toBe("preserved");
    }
    expect(() => proxy.assertDrained()).not.toThrow();
  } finally {
    await closeFixtures([proxy, upstream]);
  }
});

it("shutdown owns idle and streaming connections and preserves a sibling proxy", async () => {
  const peers = new Set<Socket>();
  const upstream = await startLoopbackServer((incoming, response) => {
    const socket = incoming.socket;

    if (!peers.has(socket)) {
      peers.add(socket);
      socket.once("close", () => peers.delete(socket));
    }
    if (incoming.url === "/runtime-events") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write('id: 1\ndata: {"payload":{}}\n\n');

      return;
    }
    response.end("healthy");
  });
  const proxy = await startSupervisorFaultProxy(upstream.url);
  const sibling = await startSupervisorFaultProxy(upstream.url);

  try {
    const stream = get(`${proxy.url}/runtime-events`);
    const [response] = await once(stream, "response");
    const received = response as IncomingMessage;
    const closed = new Promise<void>((resolve) =>
      received.once("close", resolve),
    );

    await once(received, "data");
    expect(await (await fetch(proxy.url)).text()).toBe("healthy");
    expect(await (await fetch(sibling.url)).text()).toBe("healthy");
    expect(peers.size).toBe(3);
    await Promise.all([proxy.close(), proxy.close(), closed]);
    await expect.poll(() => peers.size).toBe(1);
    expect(await (await fetch(sibling.url)).text()).toBe("healthy");
    await sibling.close();
    await expect.poll(() => peers.size).toBe(0);
  } finally {
    await closeFixtures([proxy, sibling, upstream]);
  }
});

it("HTTP cancellation: an aborted upload drains and the proxy continues forwarding", async () => {
  const upstream = await startLoopbackServer((_incoming, response) => {
    response.end("healthy");
  });
  const proxy = await startSupervisorFaultProxy(upstream.url);

  try {
    const upload = request(proxy.url, {
      method: "POST",
      headers: { Expect: "100-continue", "Content-Length": "8" },
    });

    upload.flushHeaders();
    await once(upload, "continue");
    const closed = new Promise<void>((resolve, reject) => {
      upload.once("close", resolve);
      upload.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "ECONNRESET") reject(error);
      });
    });

    upload.write("x");
    upload.destroy();
    await closed;
    const response = await fetch(proxy.url);

    expect(await response.text()).toBe("healthy");
    await delay(20);
    expect(() => proxy.assertDrained()).not.toThrow();
  } finally {
    await closeFixtures([proxy, upstream]);
  }
});

it("SSE cancellation: closing a real client during frame delivery drains and permits reconnect", async () => {
  let closedStreams = 0;
  const frame = `id: 1\ndata: ${JSON.stringify({ payload: {}, body: "x".repeat(64 * 1024) })}\n\n`;
  const upstream = await startLoopbackServer((_incoming, response) => {
    response.once("close", () => {
      closedStreams += 1;
    });
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(frame.repeat(64));
  });
  const proxy = await startSupervisorFaultProxy(upstream.url);

  try {
    for (let index = 0; index < 16; index += 1) {
      const client = get(`${proxy.url}/runtime-events`);
      const [response] = await once(client, "response");
      const received = response as IncomingMessage;

      await once(received, "data");
      received.destroy();
      await expect.poll(() => closedStreams).toBe(index + 1);
      expect(() => proxy.assertDrained()).not.toThrow();
    }
    const response = await fetch(`${proxy.url}/runtime-events`);

    expect(await response.text()).toBe(frame.repeat(64));
    expect(() => proxy.assertDrained()).not.toThrow();
  } finally {
    await closeFixtures([proxy, upstream]);
  }
});

it("proxy refusal: malformed SSE and an unreleased barrier remain observable failures", async () => {
  const upstream = await startLoopbackServer((_incoming, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end("id: 1\ndata: {\n\n");
  });
  const proxy = await startSupervisorFaultProxy(upstream.url);

  proxy.arm(
    { caseId: "unreleased-control", method: "GET", path: /^\/unreached$/ },
    "hold-request",
  );
  try {
    await expect(
      fetch(`${proxy.url}/runtime-events`).then((response) => response.text()),
    ).rejects.toThrow();
    let failure: unknown;

    try {
      proxy.assertDrained();
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      errors: [
        expect.any(SyntaxError),
        expect.objectContaining({
          name: "FaultBarrierError",
          message: "unreleased-control:hold-request:unreached",
        }),
      ],
    });
  } finally {
    const closing = proxy.close();

    expect(proxy.close()).toBe(closing);
    await expect(closing).rejects.toThrow("fault proxy did not drain");
    await upstream.close();
  }

  const buffered = await startLoopbackServer((_incoming, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `id: 1\ndata: ${JSON.stringify({ body: "x".repeat(1024 * 1024) })}\n\nid: 2\ndata: {\n\n`,
    );
  });
  const cancelled = await startSupervisorFaultProxy(buffered.url);

  try {
    const client = get(`${cancelled.url}/runtime-events`);
    const [response] = await once(client, "response");
    const received = response as IncomingMessage;

    await once(received, "data");
    received.destroy();
    await expect
      .poll(() => {
        try {
          cancelled.assertDrained();
        } catch (error) {
          return error;
        }

        return null;
      })
      .toMatchObject({ errors: [expect.any(SyntaxError)] });
  } finally {
    await expect(cancelled.close()).rejects.toThrow(
      "fault proxy did not drain",
    );
    await buffered.close();
  }
});
