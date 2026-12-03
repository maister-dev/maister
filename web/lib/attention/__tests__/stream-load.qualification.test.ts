import type { AttentionTickEvent } from "@/app/api/attention/stream/route";

import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { afterAll, expect, it } from "vitest";

import { seedProjectRow } from "@/test-support/execution-host-seed";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const viewerCount = 30;
const participating = 24;
const users = Array.from({ length: viewerCount }, () => ({
  id: randomUUID(),
  cookie: `reader=${randomUUID()}`,
}));
let database: StartedPostgresTestDb;
const workers: ChildProcess[] = [];
const clients: StreamClient[] = [];

type Tick = { data: AttentionTickEvent; received: number };
type StreamClient = {
  ticks: Tick[];
  heartbeats: number;
  ended: boolean;
  abort: AbortController;
  drained: Promise<void>;
};

async function startWorker(): Promise<string> {
  const child = fork(
    fileURLToPath(
      new URL(
        "../../../test-support/fixtures/attention/http-worker.ts",
        import.meta.url,
      ),
    ),
    [],
    {
      execArgv: [
        "--experimental-test-module-mocks",
        "--import",
        "tsx",
        "--import",
        "./scripts/_register-shim.mjs",
      ],
      env: {
        ...process.env,
        DB_URL: database.databaseUrl,
        LOG_LEVEL: "warn",
        ATTENTION_TEST_SESSIONS: JSON.stringify(
          users.map(({ id, cookie }) => [cookie, id]),
        ),
      },
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    },
  );

  workers.push(child);
  const [port] = await Promise.race([
    once(child, "message", { signal: AbortSignal.timeout(30_000) }),
    once(child, "exit").then(([code, signal]) => {
      throw new Error(
        `Attention worker exited during startup (${code}, ${signal})`,
      );
    }),
  ]);

  if (typeof port !== "number")
    throw new Error("Attention worker returned no port");

  return `http://127.0.0.1:${port}`;
}

async function connect(
  origin: string,
  index: number,
  resume?: AttentionTickEvent,
): Promise<StreamClient> {
  const abort = new AbortController();
  const url = new URL(
    "/api/attention/stream?reviewProtocol=1&scopeProtocol=1",
    origin,
  );

  if (resume) {
    for (const key of [
      "decisions",
      "updates",
      "reviews",
      "reviewVersion",
    ] as const)
      url.searchParams.set(key, String(resume[key]));
  }
  const response = await fetch(url, {
    headers: {
      cookie: users[index].cookie,
      ...(resume ? { "last-event-id": resume.id } : {}),
    },
    signal: abort.signal,
  });

  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response
    .body!.pipeThrough(new TextDecoderStream())
    .getReader();
  const client: StreamClient = {
    ticks: [],
    heartbeats: 0,
    ended: false,
    abort,
    drained: Promise.resolve(),
  };

  clients.push(client);
  client.drained = (async () => {
    let buffer = "";

    try {
      for (;;) {
        const next = await reader.read();

        if (next.done) break;
        buffer += next.value;
        let boundary;

        while ((boundary = buffer.indexOf("\n\n")) !== -1) {
          const raw = buffer.slice(0, boundary);

          buffer = buffer.slice(boundary + 2);
          const data = raw
            .split("\n")
            .find((line) => line.startsWith("data: "));

          if (!data) continue;
          const frame = JSON.parse(data.slice(6)) as
            | AttentionTickEvent
            | { type: "attention.heartbeat" | "attention.stream_timeout" };

          if (frame.type === "attention.tick")
            client.ticks.push({ data: frame, received: performance.now() });
          if (frame.type === "attention.heartbeat") client.heartbeats++;
        }
      }
    } catch (err) {
      if (!abort.signal.aborted) throw err;
    } finally {
      client.ended = true;
      reader.releaseLock();
    }
  })();
  // Attach a handler while the test reads the live client; cleanup awaits all outcomes.
  void client.drained.catch(() => undefined);

  return client;
}

async function waitFor(
  condition: () => boolean,
  label: string,
  timeout = 25_000,
): Promise<void> {
  const until = Date.now() + timeout;

  while (!condition()) {
    if (Date.now() >= until) throw new Error(`Timed out waiting for ${label}`);
    await delay(10);
  }
}

async function statements(origins: string[]): Promise<number> {
  const counts = await Promise.all(
    origins.map(async (origin) => {
      const result = await fetch(`${origin}/metrics`);
      const data = (await result.json()) as { statements: number };

      return data.statements;
    }),
  );

  return counts.reduce((sum, n) => sum + n, 0);
}

async function stopWorker(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  const deadline = setTimeout(() => child.kill("SIGKILL"), 5_000);

  try {
    if (child.connected) child.disconnect();
    else child.kill("SIGTERM");
    await exited;
  } finally {
    clearTimeout(deadline);
  }
}

afterAll(async () => {
  for (const client of clients) client.abort.abort();
  try {
    await Promise.all(clients.map((client) => client.drained));
  } finally {
    try {
      await Promise.all(workers.map(stopWorker));
    } finally {
      await database?.stop();
    }
  }
});

it("delivers authorized badge counts across processes and issues no SQL on idle heartbeats", async () => {
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "attention_stream_load",
  });
  const project = await seedProjectRow(database.db);
  const otherProject = await seedProjectRow(database.db);
  const task = randomUUID();

  await database.pool.query(
    "INSERT INTO tasks(id,project_id,number,title,prompt) VALUES ($1,$2,1,'Load fixture','Observe counts')",
    [task, project.id],
  );
  for (const [i, user] of users.entries()) {
    await database.pool.query(
      "INSERT INTO users(id,email,account_status) VALUES ($1,$2,'active')",
      [user.id, `reader-${i}@test.local`],
    );
    await database.pool.query(
      "INSERT INTO project_members(id,user_id,project_id,role) VALUES ($1,$2,$3,'member')",
      [randomUUID(), user.id, i < participating ? project.id : otherProject.id],
    );
  }
  const origins = await Promise.all([startWorker(), startWorker()]);

  expect(workers[0].pid).not.toBe(workers[1].pid);
  const sockets = await Promise.all(
    users.map((_, i) => connect(origins[i % 2], i)),
  );

  await waitFor(
    () => sockets.every((s) => s.ticks[0]?.data.updates === 0),
    "all initial snapshots",
  );
  expect(sockets.every((s) => s.ticks[0].data.scope === undefined)).toBe(true);
  await delay(500);
  const initialSql = await statements(origins);

  expect(initialSql).toBeGreaterThan(viewerCount);
  const idleStart = performance.now();

  await waitFor(
    () => sockets.every((s) => s.heartbeats >= 2),
    "two heartbeats on every stream",
    45_000,
  );
  const idleMs = Math.round(performance.now() - idleStart);
  const idleEndSql = await statements(origins);
  const elapsed: number[] = [];
  const active = sockets.slice(0, participating);
  const outside = sockets.slice(participating);
  const batch = 12;
  let updates = 0;
  const commitActivity = async (count: number): Promise<number> => {
    // Acknowledgement of this single-statement transaction starts the latency clock.
    await database.pool.query(
      `INSERT INTO task_activity(id,task_id,project_id,actor_type,actor_id,event_kind,payload)
        SELECT gen_random_uuid()::text,$1,$2,'user',$3,'comment_added','{}'::jsonb FROM generate_series(1,$4)`,
      [task, project.id, users.at(-1)!.id, count],
    );
    updates += count;

    return performance.now();
  };

  const measuredWaves = 4;

  for (let round = 0; round < measuredWaves; round++) {
    const committed = await commitActivity(batch);

    await waitFor(
      () => active.every((s) => s.ticks.at(-1)?.data.updates === updates),
      "updated badge on all project readers",
    );
    for (const s of active)
      elapsed.push(
        Math.max(
          0,
          s.ticks.find((t) => t.data.updates === updates)!.received - committed,
        ),
      );
  }
  for (const socket of active) {
    const ticks = socket.ticks.slice(1);

    expect(ticks).toHaveLength(measuredWaves);
    for (const { data } of ticks) {
      expect(data.scope).toBe("projects");
      expect(data.projectIds).toEqual([project.id]);
    }
  }
  expect(
    outside.every((s) =>
      s.ticks.every(
        (t) => t.data.updates === 0 && !t.data.projectIds.includes(project.id),
      ),
    ),
  ).toBe(true);
  expect(outside.map((s) => s.ticks.length)).toEqual(
    Array(outside.length).fill(1),
  );
  const busySql = (await statements(origins)) - idleEndSql;
  const listeners = await database.pool.query<{ pid: number }>(
    "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'maister-attention-stream' ORDER BY pid",
  );
  const sorted = elapsed.toSorted((a, b) => a - b);

  const result = {
    processes: workers.map((child) => child.pid),
    streams: sockets.length,
    recipients: active.length,
    idleMs,
    idleSql: idleEndSql - initialSql,
    busySql,
    deliveries: sorted.length,
    commitAckP95Ms: Number(
      sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(1),
    ),
    listeners: listeners.rowCount,
  };

  process.stdout.write(`Attention qualification ${JSON.stringify(result)}\n`);
  expect(idleEndSql - initialSql).toBe(0);
  expect(listeners.rowCount).toBe(2);

  // Separate autocommit statements exercise application coalescing across commits.
  // PostgreSQL can collapse equal pg_notify calls only within a transaction.
  const burstCommits = 16;
  const beforeBurstSql = await statements(origins);
  const ticksBeforeBurst = active.map((s) => s.ticks.length);
  const burstStarted = performance.now();

  for (let i = 0; i < burstCommits; i++) await commitActivity(1);
  const commitWindowMs = Math.round(performance.now() - burstStarted);

  await waitFor(
    () => active.every((s) => s.ticks.at(-1)?.data.updates === updates),
    "final count after independent rapid commits",
  );
  const heartbeatsAfterBurst = active.map((s) => s.heartbeats);

  await waitFor(
    () => active.every((s, i) => s.heartbeats > heartbeatsAfterBurst[i]),
    "first quiet heartbeat after the burst",
  );
  const burstSql = (await statements(origins)) - beforeBurstSql;
  const burstFrames = active.reduce(
    (total, s, i) => total + s.ticks.length - ticksBeforeBurst[i],
    0,
  );
  const perCommitFrames = burstCommits * active.length;
  const perCommitSql = (busySql / measuredWaves) * burstCommits;

  process.stdout.write(
    `Attention burst ${JSON.stringify({ burstCommits, commitWindowMs, burstSql, perCommitSql, burstFrames, perCommitFrames })}\n`,
  );
  expect(burstFrames).toBeGreaterThanOrEqual(active.length);
  expect(burstFrames).toBeLessThan(perCommitFrames / 2);
  expect(
    active.every((s, i) =>
      s.ticks
        .slice(ticksBeforeBurst[i])
        .every((tick) => tick.data.scope === "projects"),
    ),
  ).toBe(true);
  expect(burstSql).toBeGreaterThan(0);
  expect(burstSql).toBeLessThan(perCommitSql / 2);
  expect(outside.every((s) => s.ticks.length === 1)).toBe(true);

  await database.pool.query(
    "DELETE FROM project_members WHERE user_id=$1 AND project_id=$2",
    [users[0].id, project.id],
  );
  await waitFor(
    () => sockets[0].ticks.at(-1)?.data.updates === 0,
    "revocation correction",
  );
  const revokedAt = sockets[0].ticks.length;

  expect(sockets[0].ticks.at(-1)!.data.scope).toBeUndefined();

  await commitActivity(batch);
  await waitFor(
    () =>
      active.slice(1).every((s) => s.ticks.at(-1)?.data.updates === updates),
    "fanout after revocation",
  );
  expect(
    sockets[0].ticks
      .slice(revokedAt)
      .every(
        (t) => t.data.updates === 0 && !t.data.projectIds.includes(project.id),
      ),
  ).toBe(true);

  await database.pool.query("SELECT pg_terminate_backend($1)", [
    listeners.rows[0].pid,
  ]);
  await waitFor(
    () => sockets.filter((s) => s.ended).length === viewerCount / 2,
    "one process's channels to close after LISTEN loss",
  );
  const reconnectAt = sockets.findIndex(
    (s, i) => s.ended && i > 0 && i < participating,
  );

  expect(reconnectAt).toBeGreaterThan(0);
  const baseline = sockets[reconnectAt].ticks.at(-1)!.data;

  await commitActivity(batch);
  const resumed = await connect(
    origins[reconnectAt % 2],
    reconnectAt,
    baseline,
  );

  await waitFor(
    () => resumed.ticks.at(-1)?.data.updates === updates,
    "missed committed badge on resume",
  );
  expect(resumed.ticks.at(-1)!.data.projectIds).not.toContain(otherProject.id);
  expect(resumed.ticks.at(-1)!.data.scope).toBeUndefined();
}, 150_000);
