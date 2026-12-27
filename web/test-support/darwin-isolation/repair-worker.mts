import { once } from "node:events";
import { setDefaultAutoSelectFamily } from "node:net";

import { drizzle } from "drizzle-orm/node-postgres";

import { closePostgresPool, createPostgresPool } from "@/lib/db/pool-lifecycle";
import * as schema from "@/lib/db/schema";
import {
  declareWriterCapability,
  ISOLATION_WRITER_CAPABILITY,
  ISOLATION_WRITER_SETTING,
} from "@/lib/db/writer-capability";
import { startFlowContinuationWorker } from "@/lib/flows/graph/continuation-worker";

// Avoid Node's 250ms Happy Eyeballs timeout aborting localhost IPv4 connections
// through Colima port forwarding before connectionTimeoutMillis elapses.
setDefaultAutoSelectFamily(false);

const { DB_URL: connectionString, MAISTER_SUPERVISOR_URL: supervisorUrl } =
  process.env;

if (!connectionString || !supervisorUrl || !process.connected)
  throw new Error("Missing disposable database, supervisor, or parent");

const origin = new URL(supervisorUrl).origin;
const fetchOriginal = globalThis.fetch;
const disconnected = once(process, "disconnect");
const begin = once(process, "message");
let suspendVerification: string | undefined;

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const tracked = url.origin === origin && init?.method === "POST" &&
    typeof init.body === "string";
  if (tracked && url.pathname.endsWith("/prompts"))
    process.send?.({ kind: "prompt", path: url.pathname, body: init.body });

  const response = await fetchOriginal(input, init);
  if (tracked && response.ok && url.pathname.endsWith("/output-verifications")) {
    const paused = JSON.parse(init.body as string).commandId === suspendVerification &&
      suspendVerification !== undefined;
    process.send?.({
      kind: "verification",
      path: url.pathname,
      body: init.body,
      response: await response.clone().json(),
      paused,
    });
    if (paused) {
      await disconnected;
      throw new TypeError("Verification worker disconnected while paused");
    }
  }
  return response;
};

const pool = createPostgresPool({
  connectionString,
  connectionTimeoutMillis: 15_000,
  onConnect: declareWriterCapability,
});
pool.on("error", () => {});

try {
  const { rows: [connection] } = await pool.query<{
    backendPid: number;
    writerCapability: string | null;
  }>(
    'SELECT pg_backend_pid() AS "backendPid", current_setting($1, true) AS "writerCapability"',
    [ISOLATION_WRITER_SETTING],
  );

  if (connection?.writerCapability !== ISOLATION_WRITER_CAPABILITY)
    throw new Error("Continuation worker lacks the isolation writer capability");
  if (process.connected)
    process.send?.({ kind: "ready", backendPid: connection.backendPid });

  const command = await Promise.race([
    begin.then(([message]) => message),
    disconnected.then(() => null),
  ]);
  if (command !== null) {
    suspendVerification = command === "start" ? undefined : command.suspendVerification;
    const worker = startFlowContinuationWorker({ db: drizzle(pool, { schema }) });
    await disconnected;
    await worker.stop();
  }
} finally {
  await closePostgresPool(pool);
}
