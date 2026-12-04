import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "@playwright/test";

import type { StartedPostgresTestDb } from "../test-support/pg-container";
import type { prepareInstalledHost } from "./stage-d-installed-run";

type NativeReceipt = {
  run_id: string; assignment_id: string; epoch: number; received_at: string;
  terminal_stream_id: string; terminal_sequence: string;
};

export type StageDRunProof = Readonly<{
  requestId: string; runId: string; hostId: string; assignmentId: string; epoch: number; commandId: string;
  receipt: { commandId: string; assignmentId: string; epoch: number; acceptedAt: string; terminalSequence: string; terminalEventId: string };
  result: { runId: string; status: string; terminalEventId: string };
}>;

export async function observeInstalledRun(
  database: StartedPostgresTestDb,
  host: Awaited<ReturnType<typeof prepareInstalledHost>>,
  runId: string,
  kind: "workspace.prepare" | "workspace.run" = "workspace.run",
): Promise<StageDRunProof> {
  const runtimeRoot = host.env.MAISTER_RUNTIME_ROOT;
  assert(runtimeRoot);
  const native = new DatabaseSync(join(runtimeRoot, ".maister", "execution-host", "state.sqlite"), { readOnly: true });
  try {
    const receiptFor = native.prepare(`SELECT run_id,assignment_id,epoch,received_at,terminal_stream_id,terminal_sequence
      FROM command_receipts WHERE command_id=? AND terminal_sequence IS NOT NULL`);
    async function observe(): Promise<StageDRunProof | null> {
      const { rows } = await database.pool.query<{
        request_id: string; status: string; command_id: string; host_id: string; assignment_id: string; epoch: number;
      }>(`SELECT run.task_launch_intent_id AS request_id, run.status, command.id AS command_id,
           command.execution_host_id AS host_id, command.execution_assignment_id AS assignment_id, command.assignment_epoch AS epoch
         FROM runs run JOIN execution_commands command ON command.run_id=run.id
         JOIN execution_hosts host ON host.id=command.execution_host_id
         WHERE run.id=$1 AND command.kind=$2 AND host.host_key=$3 AND command.state='succeeded'
           AND run.status IN ('Review','Done','Failed','Crashed','Abandoned') ORDER BY command.assignment_epoch`,
      [runId, kind, host.hostKey]);
      const command = rows[0];
      if (!command) return null;
      const receipt = receiptFor.get(command.command_id) as NativeReceipt | undefined;
      if (!receipt) return null;
      assert.equal(receipt.run_id, runId);
      assert.equal(receipt.assignment_id, command.assignment_id);
      assert.equal(receipt.epoch, command.epoch);
      const { rows: events } = await database.pool.query<{ id: string }>(`SELECT event.id FROM execution_events event
        JOIN execution_event_streams stream ON stream.id=event.event_stream_id
        WHERE event.run_id=$1 AND event.source='host' AND event.execution_host_id=$2
          AND event.execution_assignment_id=$3 AND event.assignment_epoch=$4
          AND stream.stream_id=$5 AND event.host_sequence=$6 AND event.event_type='workspace.command.terminal'
          AND event.payload->>'commandId'=$7`,
      [runId, command.host_id, command.assignment_id, command.epoch, receipt.terminal_stream_id,
        receipt.terminal_sequence, command.command_id]);
      if (!events.length) return null;
      assert.equal(events.length, 1);
      return { requestId: command.request_id, runId, hostId: command.host_id, assignmentId: command.assignment_id,
        epoch: command.epoch, commandId: command.command_id,
        receipt: { commandId: command.command_id, assignmentId: receipt.assignment_id, epoch: receipt.epoch,
          acceptedAt: receipt.received_at, terminalSequence: receipt.terminal_sequence, terminalEventId: events[0].id },
        result: { runId, status: command.status, terminalEventId: events[0].id } };
    }
    let observed: StageDRunProof | null = null;
    await expect.poll(async () => { observed = await observe(); return observed; }, {
      timeout: 30_000, message: `Correlate the terminal ${kind} receipt for ${runId} on ${host.hostKey}`,
    }).not.toBeNull();
    assert(observed);
    return observed;
  } finally {
    native.close();
  }
}
