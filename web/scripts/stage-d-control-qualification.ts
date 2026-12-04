import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import { expect, type Page } from "@playwright/test";

import { MAX_OBJECT_RESPONSE_BYTES } from "../../runtime/object-integrity";
import type { StartedPostgresTestDb } from "../test-support/pg-container";
import { TASK_LAUNCH_V2_MEDIA_TYPE, taskLaunchV2ReceiptSchema } from "@/lib/tasks/launch-v2-receipt";

type Mode = "wss" | "httpsPoll";
type Operation = "dispatch" | "humanInput" | "cancel";
type BulkWitness = Readonly<{ kind: "range"; bytes: number; activeAtAcceptance: true }>;
export type ControlSample = Readonly<{
  mode: Mode;
  operation: Operation;
  commandId: string;
  runId: string;
  outcome: "accepted";
  rttMs: number;
  elapsedMs: number;
  settledMs: number;
  bulk?: BulkWitness;
}>;

type BulkHold = Readonly<{ started: Promise<void>; release: () => void }>;

/** Holds one real data-lane transfer while its independent control lane stays live. */
export function createQualificationBulkGate() {
  let pending: { take: (source: Readable) => void } | undefined;
  return {
    hold(): BulkHold {
      assert(!pending, "A bulk qualification sample is already armed");
      const started = Promise.withResolvers<void>();
      let held: Readable | undefined;
      let released = false;
      pending = { take: (source) => {
        if (released) return;
        held = source;
        source.pause();
        started.resolve();
      } };
      return {
        started: started.promise,
        release: () => {
          if (released) return;
          released = true;
          pending = undefined;
          held?.resume();
        },
      };
    },
    observe(source: Readable): void {
      const claim = pending;
      if (!claim) return;
      pending = undefined;
      source.prependOnceListener("data", () => claim.take(source));
    },
  };
}

async function submitProbe(page: Page, taskId: string, origin: string): Promise<string> {
  const headers = { accept: TASK_LAUNCH_V2_MEDIA_TYPE, origin };
  const options = await page.request.get(`/api/task-launch-intents/options?taskId=${taskId}&placement=anyEligible`, { headers });
  assert.equal(options.status(), 200, await options.text());
  const preview: { taskRevision: number; settingsToken: string } = await options.json();
  const response = await page.request.post("/api/task-launch-intents", {
    headers: { ...headers, "content-type": TASK_LAUNCH_V2_MEDIA_TYPE, "idempotency-key": taskId },
    data: { taskId, placement: { kind: "anyEligible" },
      expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken },
  });
  assert.equal(response.status(), 202, await response.text());
  return taskLaunchV2ReceiptSchema.parse(await response.json()).requestId;
}

type ObservedCommand = Readonly<{ id: string; run_id: string; execution_host_id: string }>;

async function waitForCommand(
  database: StartedPostgresTestDb, runId: string, kind: string,
): Promise<ObservedCommand> {
  const read = async () => (await database.pool.query<ObservedCommand>(
    `SELECT id,run_id,execution_host_id FROM execution_commands
      WHERE run_id=$1 AND kind=$2 AND state='succeeded' ORDER BY created_at LIMIT 1`, [runId, kind],
  )).rows[0];
  await expect.poll(read, { timeout: 15_000, intervals: [25, 50, 100] }).toBeDefined();
  const result = await read();
  assert(result);
  return result;
}

export async function measureInstalledControl(options: Readonly<{
  page: Page;
  database: StartedPostgresTestDb;
  mode: Mode;
  origin: string;
  object: { runId: string; objectId: string; sha256: string };
  hostId: string;
  nativeStatePath: string;
  taskIds: readonly string[];
  bulk: ReturnType<typeof createQualificationBulkGate>;
  rtt: () => Promise<number>;
}>): Promise<ControlSample[]> {
  const { page, database, mode, origin, object, hostId } = options;
  const sqlite = new DatabaseSync(options.nativeStatePath, { readOnly: true });
  const receipt = sqlite.prepare("SELECT run_id,phase,received_at,completed_at FROM command_receipts WHERE command_id=?");
  const checkout = sqlite.prepare("SELECT path FROM workspaces WHERE run_id=? AND released_at IS NULL");
  const samples: ControlSample[] = [];

  async function observe(command: ObservedCommand, operation: Operation, since: number, rttMs: number): Promise<ControlSample> {
    const identity = receipt.get(command.id);
    assert.equal(command.execution_host_id, hostId);
    assert(identity && identity.run_id === command.run_id && identity.phase === "completed", "Expected the durable native receipt");
    const elapsedMs = Date.parse(String(identity.received_at)) - since;
    const settledMs = Date.parse(String(identity.completed_at)) - since;
    assert(elapsedMs >= 0 && settledMs >= elapsedMs, "Native receipt clock must follow the originating action");
    return { mode, operation, commandId: command.id, runId: command.run_id, outcome: "accepted", rttMs, elapsedMs, settledMs };
  }

  async function withRange<T>(run: () => Promise<T>): Promise<T> {
    const hold = options.bulk.hold();
    const download = page.request.get(`/api/runs/${object.runId}/runtime-objects/${object.objectId}/content`, {
      headers: { range: `bytes=0-${MAX_OBJECT_RESPONSE_BYTES - 1}` }, timeout: 18_000,
    });
    void download.catch(() => undefined);
    try {
      await Promise.race([hold.started, download.then(() => { throw new Error("Expected traffic on the authenticated data lane"); }),
        delay(10_000, undefined, { ref: false }).then(() => { throw new Error("The authenticated range did not reach the proxy"); })]);
      return await run();
    } finally {
      hold.release();
      const received = await download;
      assert.equal(received.status(), 206, received.ok() ? undefined : await received.text());
      assert.equal(createHash("sha256").update(await received.body()).digest("hex"), object.sha256);
      await received.dispose();
    }
  }

  try {
    for (const taskId of options.taskIds) {
      const rttMs = await options.rtt();
      const requestId = await submitProbe(page, taskId, origin);
      const binding = async () => (await database.pool.query<{ run_id: string; accepted_at: Date }>(
        `SELECT run_id,accepted_at FROM task_launch_intents WHERE id=$1 AND run_id IS NOT NULL`, [requestId],
      )).rows[0];
      await expect.poll(binding, { timeout: 15_000, intervals: [25, 50, 100] }).toBeDefined();
      const admitted = await binding();
      assert(admitted);
      const runId = admitted.run_id;
      const prepare = await waitForCommand(database, runId, "workspace.prepare");
      samples.push(await observe(prepare, "dispatch", admitted.accepted_at.getTime(), rttMs));

      const permission = async () => (await database.pool.query<{ id: string }>(
        "SELECT id FROM hitl_requests WHERE run_id=$1 AND kind='permission' AND responded_at IS NULL", [runId],
      )).rows[0];
      await expect.poll(permission, { timeout: 20_000 }).toBeDefined();
      const input = await permission();
      assert(input);
      const humanInput = await withRange(async () => {
        const requestedAt = Date.now();
        const reply = await page.request.post(`/api/runs/${runId}/hitl/${input.id}/respond`, { headers: { origin }, data: { optionId: "allow_once" } });
        assert(reply.ok(), await reply.text());
        const command = await waitForCommand(database, runId, "session.input");
        return observe(command, "humanInput", requestedAt, rttMs);
      });
      const bulk = { kind: "range", bytes: MAX_OBJECT_RESPONSE_BYTES, activeAtAcceptance: true } as const;
      samples.push({ ...humanInput, bulk });
      await expect.poll(async () => {
        const workspace = checkout.get(runId);
        if (typeof workspace?.path !== "string") return false;
        const proof = await readFile(join(workspace.path, "stage-d-proof.txt"), "utf8");
        return proof.split("\n").filter((line) => line === "Control permission applied").length === 1;
      }, { timeout: 10_000 }).toBe(true);

      async function stop(): Promise<boolean> {
        const reply = await page.request.post(`/api/runs/${runId}/stop`, { headers: { origin } });
        if (reply.ok()) return true;
        const pending: { details?: { reason?: string } } = await reply.json();
        assert(reply.status() === 503 && pending.details?.reason === "agent_execution_quiescence_unproven",
          "Stop must succeed or report that the original session still needs verified teardown");
        return false;
      }
      let finalized = false;
      const { cancel, requestedAt } = await withRange(async () => {
        const requestedAt = Date.now();
        finalized = await stop();
        const command = await waitForCommand(database, runId, "session.delete");
        return { cancel: await observe(command, "cancel", requestedAt, rttMs), requestedAt };
      });
      await expect.poll(async () => (await database.pool.query(
        `SELECT 1 FROM execution_events WHERE run_id=$1 AND source='host'
          AND event_type='session.exited'`, [runId],
      )).rowCount, { timeout: 15_000 }).toBe(1);
      if (!finalized) await expect.poll(stop, { timeout: 15_000 }).toBe(true);
      const { rowCount } = await database.pool.query("SELECT id FROM execution_commands WHERE run_id=$1 AND kind='session.delete'", [runId]);
      assert.equal(rowCount, 1, "An addressed Stop must reconcile its original native retirement");
      samples.push({ ...cancel, settledMs: Date.now() - requestedAt, bulk });
      for (const sample of samples.slice(-3)) console.log(JSON.stringify({ event: "stage-d-control-sample", ...sample }));
    }
  } finally {
    sqlite.close();
  }
  return samples;
}
