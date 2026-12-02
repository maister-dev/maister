import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import { createServer } from "node:http";
import { mock } from "node:test";

import { NextRequest } from "next/server";
import { Client } from "pg";

import * as authz from "@/lib/authz";
import { MaisterError } from "@/lib/errors";

// This process has no children. IPC closes even if the benchmark parent dies.
process.once("disconnect", () => process.exit(0));
if (!process.connected) process.exit(0);

// The load fixture admits only pre-issued opaque cookies on its loopback socket.
// Production database-backed authority and all attention queries remain in use.
const sessions = new Map<string, string>(
  JSON.parse(process.env.ATTENTION_TEST_SESSIONS!),
);
const session = new AsyncLocalStorage<string>();

mock.module(import.meta.resolve("@/lib/authz"), {
  exports: {
    ...authz,
    requireActiveSession: async () => {
      const user = session.getStore();

      if (!user)
        throw new MaisterError("UNAUTHENTICATED", "No fixture session");

      return authz.requireActiveUserById(user);
    },
  },
});
const { GET } = await import("@/app/api/attention/stream/route");
let statements = 0;

Client.prototype.query = new Proxy(Client.prototype.query, {
  apply(target, client, args) {
    statements++;

    return Reflect.apply(target, client, args);
  },
});

const server = createServer(async (req, res) => {
  if (req.url === "/metrics") {
    res.end(JSON.stringify({ pid: process.pid, statements }));

    return;
  }
  if (req.url?.split("?")[0] !== "/api/attention/stream") {
    res.writeHead(404).end();

    return;
  }
  const abort = new AbortController();

  res.once("close", () => abort.abort());
  try {
    const cursor = req.headers["last-event-id"];
    const request = new NextRequest(new URL(req.url!, "http://127.0.0.1"), {
      signal: abort.signal,
      headers: typeof cursor === "string" ? { "last-event-id": cursor } : {},
    });
    const response = await session.run(
      sessions.get(req.headers.cookie ?? "") ?? "",
      () => GET(request),
    );

    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.flushHeaders();
    const reader = response.body?.getReader();

    if (reader) {
      try {
        while (!abort.signal.aborted) {
          const { done, value } = await reader.read();

          if (done) break;
          if (!res.write(value))
            await once(res, "drain", { signal: abort.signal });
        }
      } finally {
        if (abort.signal.aborted) await reader.cancel();
        reader.releaseLock();
      }
    }
    res.end();
  } catch (err) {
    if (!abort.signal.aborted) {
      process.stderr.write(
        `${err instanceof Error ? err.stack : String(err)}\n`,
      );
      res.destroy(err instanceof Error ? err : new Error(String(err)));
    }
  }
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();

  if (!address || typeof address === "string")
    throw new Error("Missing loopback port");
  process.send?.(address.port);
});
