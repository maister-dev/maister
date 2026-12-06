import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { Client } from "pg";
import { it, vi } from "vitest";

import { EXECUTION_HOST_READ_WAKE_CHANNEL } from "@/lib/execution-host/enrollment/session-lease";
import { createWssReadRelay } from "@/lib/execution-host/transports/wss-read-relay";
import { startMainPostgresTestDb } from "@/test-support/pg-container";

it("scans again when Postgres wakes the WSS relay after its in-flight scan read the queue", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "wss_relay_wake",
  });
  const db = database.db;
  const gatewayId = randomUUID();
  const scanCommitted = Promise.withResolvers<void>();
  const followUpScan = Promise.withResolvers<void>();
  const releaseScan = Promise.withResolvers<void>();
  const receivedWake = Promise.withResolvers<void>();
  const transaction = db.transaction.bind(db);
  let scans = 0;
  const scan = vi
    .spyOn(db, "transaction")
    .mockImplementation(async (...args) => {
      const result = await transaction(...args);

      if (++scans === 1) {
        scanCommitted.resolve();
        await releaseScan.promise;
      }
      if (scans === 2) followUpScan.resolve();

      return result;
    });
  const unexpected = async (): Promise<never> => {
    throw new Error("The empty relay queue must not dispatch a command");
  };

  // Start LISTEN and the first scan, then leave the periodic backstop stopped.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const relay = createWssReadRelay({
    db,
    gatewayId,
    createListener: () =>
      new Client({
        connectionString: database.databaseUrl,
        application_name: gatewayId,
      }),
    readLocal: unexpected,
    dispatchLedgerCommandLocal: unexpected,
    dispatchBindingLocal: unexpected,
    dispatchObjectReadLocal: unexpected,
    dispatchObjectUploadLocal: unexpected,
  });
  const unsubscribe = relay.subscribeReceive(gatewayId, receivedWake.resolve);

  async function waitFor(phase: string, ready: Promise<void>): Promise<void> {
    const deadline = new AbortController();

    try {
      await Promise.race([
        ready,
        delay(3_000, undefined, { signal: deadline.signal }).then(() => {
          throw new Error(`WSS relay did not reach ${phase}`);
        }),
      ]);
    } finally {
      deadline.abort();
    }
  }

  async function waitForListener(): Promise<void> {
    const deadline = AbortSignal.timeout(3_000);

    while (!deadline.aborted) {
      const active = await database.pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND state='idle' AND query=$2",
        [gatewayId, `LISTEN ${EXECUTION_HOST_READ_WAKE_CHANNEL}`],
      );

      if (active.rowCount === 1) return;
      await delay(20);
    }
    throw new Error(
      "The WSS relay never subscribed to PostgreSQL notifications",
    );
  }

  try {
    await vi.advanceTimersByTimeAsync(1_000);
    await waitFor("the initial queue scan", scanCommitted.promise);
    await waitForListener();
    await database.pool.query("SELECT pg_notify($1, $2)", [
      EXECUTION_HOST_READ_WAKE_CHANNEL,
      gatewayId,
    ]);
    await waitFor("the PostgreSQL notification", receivedWake.promise);
    releaseScan.resolve();

    await waitFor("the follow-up queue scan", followUpScan.promise);
  } finally {
    releaseScan.resolve();
    unsubscribe();
    try {
      await relay.shutdown();
    } finally {
      scan.mockRestore();
      vi.useRealTimers();
      await database.stop();
    }
  }
});
