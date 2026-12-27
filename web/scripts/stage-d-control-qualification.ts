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
import { DELIVERING_IN_FLIGHT_GRACE_MS } from "@/lib/execution-host/types";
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
  queuedToAcceptanceMs?: number;
  bulk?: BulkWitness;
}>;

type BulkHold = Readonly<{ started: Promise<void>; release: () => void }>;

/** Holds one real data-lane transfer while its independent control lane stays live. */
export function createQualificationBulkGate() {
  let pending: { take: (source: Readable) => void } | undefined;
  let maxBufferedBytes = 0;
  let heldTransfers = 0;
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
        heldTransfers++;
        maxBufferedBytes = Math.max(maxBufferedBytes, source.readableLength);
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
    observation(): Readonly<{ heldTransfers: number; maxBufferedBytes: number }> {
      return { heldTransfers, maxBufferedBytes };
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
      WHERE run_id=$1 AND kind=$2 AND attempts>0 ORDER BY created_at LIMIT 1`, [runId, kind],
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
  requestRecovery: () => Promise<void>;
}>): Promise<ControlSample[]> {
  const { page, database, mode, origin, object, hostId } = options;
  const sqlite = new DatabaseSync(options.nativeStatePath, { readOnly: true });
  const receipt = sqlite.prepare("SELECT run_id,phase,http_status,received_at,completed_at FROM command_receipts WHERE command_id=?");
  const checkout = sqlite.prepare("SELECT path FROM workspaces WHERE run_id=? AND released_at IS NULL");
  const samples: ControlSample[] = [];

  async function observe(command: ObservedCommand, operation: Operation, since: number, rttMs: number): Promise<ControlSample> {
    await expect.poll(() => receipt.get(command.id)?.phase, { timeout: 10_000, intervals: [25, 50, 100] }).toBe("completed");
    const identity = receipt.get(command.id);
    assert.equal(command.execution_host_id, hostId);
    assert(identity && identity.run_id === command.run_id && identity.phase === "completed", "Expected the durable native receipt");
    assert(typeof identity.http_status === "number" && identity.http_status >= 200 && identity.http_status < 300);
    const elapsedMs = Date.parse(String(identity.received_at)) - since;
    const settledMs = Date.parse(String(identity.completed_at)) - since;
    assert(elapsedMs >= 0 && settledMs >= elapsedMs, "Native receipt clock must follow the originating action");
    return { mode, operation, commandId: command.id, runId: command.run_id, outcome: "accepted", rttMs, elapsedMs, settledMs };
  }

  async function withRange<T>(run: () => Promise<T>): Promise<T> {
    const hold = options.bulk.hold();
    let holdStarted = false;
    const started = hold.started.then(() => {
      holdStarted = true;
    });
    const download = page.request.get(`/api/runs/${object.runId}/runtime-objects/${object.objectId}/content`, {
      headers: { range: `bytes=0-${MAX_OBJECT_RESPONSE_BYTES - 1}` }, timeout: 18_000,
    });
    void download.catch(() => undefined);
    try {
      await Promise.race([started, download.then(() => { throw new Error("Expected traffic on the authenticated data lane"); }),
        delay(10_000, undefined, { ref: false }).then(() => { throw new Error("The authenticated range did not reach the proxy"); })]);
      return await run();
    } finally {
      hold.release();
      const received = await download;
      if (received.status() !== 206) {
        const body = received.ok() ? undefined : await received.text();
        try {
          const { rows: leases } = await database.pool.query(
            `SELECT host_id, generation, mode, gateway_id, last_contact_at, expires_at,
               statement_timestamp() AS observed_at,
               closed_at IS NOT NULL AS closed,
               expires_at > statement_timestamp() AS live
             FROM execution_host_delivery WHERE host_id=$1`,
            [hostId],
          );
          const { rows: relays } = await database.pool.query(
            `SELECT request->>'operation' AS operation, state, transfer_claimed,
               created_at, expires_at, expires_at > statement_timestamp() AS still_current
             FROM execution_host_read_relays
             WHERE host_id=$1 ORDER BY created_at DESC LIMIT 16`,
            [hostId],
          );
          console.log(JSON.stringify({
            event: "stage-d-control-range-failed", mode, hostId,
            objectRunId: object.runId, objectId: object.objectId,
            status: received.status(), body, holdStarted, leases, relays,
          }));
        } catch {
          // Preserve the original HTTP status assertion if diagnostic queries fail.
        }
        assert.equal(received.status(), 206, body);
      }
      assert.equal(createHash("sha256").update(await received.body()).digest("hex"), object.sha256);
      await received.dispose();
    }
  }

  try {
    for (const taskId of options.taskIds) {
      const rttMs = await options.rtt();
      const requestId = await submitProbe(page, taskId, origin);
      const binding = async () => (await database.pool.query<{ run_id: string; accepted_at: Date; reserved_at: Date }>(
        `SELECT intent.run_id,intent.accepted_at,slot.reserved_at
           FROM task_launch_intents intent JOIN task_launch_host_reservations debit ON debit.intent_id=intent.id
           JOIN execution_host_slot_reservations slot ON slot.assignment_id=debit.assignment_id
           WHERE intent.id=$1 AND intent.run_id IS NOT NULL`, [requestId],
      )).rows[0];
      try {
        await expect.poll(binding, { timeout: 45_000, intervals: [25, 50, 100] }).toBeDefined();
      } catch (error) {
        const { rows: requests } = await database.pool.query(
          `SELECT id,state,state_version,policy_kind,policy_host_id,terminal_witness
           FROM task_launch_requests WHERE id=$1`, [requestId],
        );
        const { rows: intents } = await database.pool.query(
          `SELECT id,state,preparation_phase,run_id,reason,attempts,due_at,lease_expires_at
           FROM task_launch_intents WHERE id=$1`, [requestId],
        );
        const { rows: leases } = await database.pool.query(
          `SELECT host_id,generation,mode,closed_at IS NOT NULL AS closed
           FROM execution_host_delivery WHERE host_id=$1`, [hostId],
        );
        console.log(JSON.stringify({ event: "stage-d-control-binding-timeout", requestId, taskId, requests, intents, leases }));
        throw error;
      }
      const admitted = await binding();
      assert(admitted);
      const runId = admitted.run_id;
      const prepare = await waitForCommand(database, runId, "workspace.prepare");
      const dispatch = await observe(prepare, "dispatch", admitted.reserved_at.getTime(), rttMs);
      samples.push({ ...dispatch,
        queuedToAcceptanceMs: dispatch.elapsedMs + admitted.reserved_at.getTime() - admitted.accepted_at.getTime(),
      });

      const permission = async () => (await database.pool.query<{ id: string }>(
        "SELECT id FROM hitl_requests WHERE run_id=$1 AND kind='permission' AND responded_at IS NULL", [runId],
      )).rows[0];
      const permissionStarted = performance.now();
      let polls = 0;
      let recoveryRequests = 0;
      let recoveryReplies = 0;
      try {
        // A materialization reply can go missing before the timed HITL request even exists.
        await expect.poll(async () => {
          polls++;
          const input = await permission();
          if (input) return input;
          const { rowCount } = await database.pool.query(
            `SELECT id FROM execution_commands
             WHERE run_id=$1 AND kind='workspace.materialize'
               AND state IN ('delivering','accepted') AND transport_state='reconciliation_required'
               AND coalesce(delivering_since, updated_at)<=$2
               AND (next_attempt_at IS NULL OR next_attempt_at <= statement_timestamp())`,
            [runId, new Date(Date.now() - DELIVERING_IN_FLIGHT_GRACE_MS)],
          );
          if (rowCount) {
            recoveryRequests++;
            await options.requestRecovery();
            recoveryReplies++;
          }
          return undefined;
        }, { timeout: DELIVERING_IN_FLIGHT_GRACE_MS + 45_000, intervals: [250, 500, 1_000, 2_500, 5_000] }).toBeDefined();
      } catch (error) {
        const elapsedMs = Math.round(performance.now() - permissionStarted);
        try {
          const { rows: commands } = await database.pool.query<{ id: string }>(
            `SELECT c.id, c.delivering_since, c.updated_at, c.next_attempt_at,
              statement_timestamp() AS observed_at, c.kind,c.state,c.attempts,c.transport_state,c.application_state,
              coalesce(c.last_error->'details'->>'reason',c.last_error->>'reason') AS reason,
              lease.generation,lease.mode,lease.closed_at IS NOT NULL AS closed
             FROM execution_commands c LEFT JOIN execution_host_delivery lease ON lease.host_id=c.execution_host_id
             WHERE c.run_id=$1 ORDER BY c.created_at DESC, c.id DESC LIMIT 33`, [runId],
          );
          const { rows: relays } = await database.pool.query(
            `SELECT request->>'operation' AS operation,state,transfer_claimed,
               expires_at > statement_timestamp() AS still_current
             FROM execution_host_read_relays
             WHERE host_id=$1 ORDER BY created_at DESC LIMIT 16`, [hostId],
          );
          const observations = commands.slice(0, 32).reverse().map((command) => {
            const native = receipt.get(command.id);
            return {
              ...command,
              native: native ? {
                sameRun: native.run_id === runId, phase: native.phase, status: native.http_status,
                receivedAt: native.received_at, completedAt: native.completed_at,
              } : null,
            };
          });
          console.log(JSON.stringify({
            event: "stage-d-control-permission-timeout", runId, mode, hostId,
            elapsedMs, polls, recoveryRequests, recoveryReplies, graceMs: DELIVERING_IN_FLIGHT_GRACE_MS,
            commands: observations, commandsTruncated: commands.length > 32, relays,
          }));
        } catch (diagnosticError) {
          throw new AggregateError([error, diagnosticError], "Stage D permission wait and diagnostics failed");
        }
        throw error;
      }
      const input = await permission();
      assert(input);
      const { humanInput, reply: inputResponse } = await withRange(async () => {
        const requestedAt = Date.now();
        const reply = page.request.post(`/api/runs/${runId}/hitl/${input.id}/respond`, { headers: { origin }, data: { optionId: "allow_once" } });
        void reply.catch(() => undefined);
        const command = await waitForCommand(database, runId, "session.input");
        return { humanInput: await observe(command, "humanInput", requestedAt, rttMs), reply };
      });
      const answered = await inputResponse;
      assert(answered.ok(), await answered.text());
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
      const { cancel, requestedAt, finalized } = await withRange(async () => {
        const requestedAt = Date.now();
        const finalized = stop();
        void finalized.catch(() => undefined);
        const command = await waitForCommand(database, runId, "session.delete");
        return { cancel: await observe(command, "cancel", requestedAt, rttMs), requestedAt, finalized };
      });
      await expect.poll(async () => (await database.pool.query(
        `SELECT 1 FROM execution_events WHERE run_id=$1 AND source='host'
          AND event_type='session.exited'`, [runId],
      )).rowCount, { timeout: 15_000 }).toBe(1);
      if (!(await finalized)) await expect.poll(stop, { timeout: 15_000 }).toBe(true);
      const { rows } = await database.pool.query<{ id: string; target_session_id: string; state: string }>(
        "SELECT id,target_session_id,state FROM execution_commands WHERE run_id=$1 AND kind='session.delete'", [runId],
      );
      assert.equal(rows.length, 1, `An addressed Stop must reconcile its original native retirement for ${runId}: ${JSON.stringify(rows)}`);
      assert.equal(rows[0].id, cancel.commandId);
      samples.push({ ...cancel, settledMs: Date.now() - requestedAt, bulk });
      for (const sample of samples.slice(-3)) console.log(JSON.stringify({ event: "stage-d-control-sample", ...sample }));
    }
  } finally {
    sqlite.close();
  }
  return samples;
}
