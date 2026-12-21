import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { expect } from "@playwright/test";

import type { StartedPostgresTestDb } from "../test-support/pg-container";
import type { prepareInstalledHost } from "./stage-d-installed-run";
import { validateRemoteOperationalProof } from "../../scripts/remote-operational-proof.mjs";

export { validateRemoteOperationalProof };

type NativeReceipt = {
  run_id: string; kind: string; assignment_id: string; epoch: number; received_at: string;
  terminal_stream_id: string; terminal_sequence: string;
};

type CommandFence = Readonly<{ runId: string; hostId: string; assignmentId: string; epoch: number; commandId: string }>;
type WorkspaceCommand = "workspace.prepare" | "workspace.run" | "workspace.checkpoint" | "workspace.restore";
type TerminalReceipt = Readonly<{
  commandId: string; assignmentId: string; epoch: number; acceptedAt: string; terminalSequence: string; terminalEventId: string;
}>;

export type StageDRunProof = Readonly<{
  requestId: string; runId: string; hostId: string; assignmentId: string; epoch: number; commandId: string;
  receipt: TerminalReceipt;
  result: { runId: string; status: string; terminalEventId: string };
}>;

function openReceiptLedger(host: Awaited<ReturnType<typeof prepareInstalledHost>>): DatabaseSync {
  const runtimeRoot = host.env.MAISTER_RUNTIME_ROOT;
  assert(runtimeRoot);
  return new DatabaseSync(join(runtimeRoot, ".maister", "execution-host", "state.sqlite"), { readOnly: true });
}

function terminalReceiptQuery(native: DatabaseSync): StatementSync {
  return native.prepare(`SELECT run_id,kind,assignment_id,epoch,received_at,terminal_stream_id,terminal_sequence
    FROM command_receipts WHERE command_id=? AND phase='completed' AND terminal_sequence IS NOT NULL`);
}

async function readTerminalReceipt(
  database: StartedPostgresTestDb, receiptFor: StatementSync, command: CommandFence,
  kind: WorkspaceCommand | "session.checkpoint",
): Promise<TerminalReceipt | null> {
  const receipt = receiptFor.get(command.commandId) as NativeReceipt | undefined;
  if (!receipt) return null;
  assert.equal(receipt.kind, kind, "The installed workload receipt belongs to another command kind");
  assert.equal(receipt.run_id, command.runId);
  assert.equal(receipt.assignment_id, command.assignmentId);
  assert.equal(receipt.epoch, command.epoch);
  const checkpoint = kind === "session.checkpoint";
  const { rows: events } = await database.pool.query<{ id: string }>(`SELECT event.id FROM execution_events event
    JOIN execution_event_streams stream ON stream.id=event.event_stream_id
    WHERE event.run_id=$1 AND event.source='host' AND event.execution_host_id=$2
      AND event.execution_assignment_id=$3 AND event.assignment_epoch=$4
      AND stream.stream_id=$5 AND event.host_sequence=$6 AND event.event_type=$7
      AND event.payload->>'commandId'=$8
      AND ($9 <> 'session.checkpoint' OR (event.payload->>'kind'=$9
        AND event.payload->>'phase'='completed'
        AND coalesce(event.payload->>'status', event.payload->'terminal'->>'status')='succeeded'))`,
  [command.runId, command.hostId, command.assignmentId, command.epoch, receipt.terminal_stream_id,
    receipt.terminal_sequence, checkpoint ? "session.command" : "workspace.command.terminal", command.commandId, kind]);
  if (events.length === 0) return null;
  assert.equal(events.length, 1);
  return { commandId: command.commandId, assignmentId: receipt.assignment_id, epoch: receipt.epoch,
    acceptedAt: receipt.received_at, terminalSequence: receipt.terminal_sequence, terminalEventId: events[0].id };
}

export async function observeInstalledCheckpoint(
  database: StartedPostgresTestDb, host: Awaited<ReturnType<typeof prepareInstalledHost>>, command: CommandFence,
): Promise<TerminalReceipt> {
  const native = openReceiptLedger(host);
  try {
    const receiptFor = terminalReceiptQuery(native);
    let receipt: TerminalReceipt | null = null;
    await expect.poll(async () => {
      receipt = await readTerminalReceipt(database, receiptFor, command, "session.checkpoint");
      return receipt;
    }, { timeout: 30_000, message: `Correlate the recovered checkpoint receipt for ${command.runId} on ${host.hostKey}` }).not.toBeNull();
    assert(receipt);
    return receipt;
  } finally {
    native.close();
  }
}

export async function observeInstalledRun(
  database: StartedPostgresTestDb,
  host: Awaited<ReturnType<typeof prepareInstalledHost>>,
  runId: string,
  kind: WorkspaceCommand = "workspace.run",
): Promise<StageDRunProof> {
  const native = openReceiptLedger(host);
  try {
    const receiptFor = terminalReceiptQuery(native);
    async function observe(): Promise<StageDRunProof | null> {
      const { rows } = await database.pool.query<{
        request_id: string; status: string; command_id: string; host_id: string; assignment_id: string; epoch: number;
      }>(`SELECT run.task_launch_intent_id AS request_id, run.status, command.id AS command_id,
           command.execution_host_id AS host_id, command.execution_assignment_id AS assignment_id, command.assignment_epoch AS epoch
         FROM runs run JOIN execution_commands command ON command.run_id=run.id
         JOIN execution_hosts host ON host.id=command.execution_host_id
         WHERE run.id=$1 AND command.kind=$2 AND host.host_key=$3 AND command.state='succeeded'
           AND run.status IN ('Review','Done','Failed','Crashed','Abandoned') ORDER BY command.assignment_epoch, command.created_at, command.id`,
      [runId, kind, host.hostKey]);
      const command = rows[0];
      if (!command) return null;
      const fence = { runId, hostId: command.host_id, assignmentId: command.assignment_id, epoch: command.epoch, commandId: command.command_id };
      const receipt = await readTerminalReceipt(database, receiptFor, fence, kind);
      if (!receipt) return null;
      return { ...fence, requestId: command.request_id, receipt,
        result: { runId, status: command.status, terminalEventId: receipt.terminalEventId } };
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

export type RemoteOperationalRunProof = Readonly<{
  runId: string;
  profile: "none" | "repo_read" | "worktree" | "company_none";
  transport: "wss" | "httpsPoll" | "direct";
  transportOrigin: string;
  hostId: string;
  storeId: string;
  receipt: Readonly<{
    source: "supervisor_sqlite";
    commandId: string;
    terminalSequence: string;
    terminalEventId: string;
  }>;
  integrityObservations: readonly Readonly<{
    stage: string;
    verdict: string;
    receiptDigest: string;
    baselineDigest: string;
  }>[];
  activeProcessObligations: number;
  survivingProcessCount: number;
}>;

/**
 * Correlate a remote operational run across supervisor SQLite (`command_receipts`,
 * `session_process_obligations`) and PostgreSQL (`execution_events`,
 * `operational_integrity_observations`), failing closed if any receipt is synthetic,
 * integrity observation is missing, or a process obligation survived teardown.
 */
export async function observeInstalledOperationalRun(
  database: StartedPostgresTestDb,
  host: Awaited<ReturnType<typeof prepareInstalledHost>>,
  input: Readonly<{
    runId: string;
    profile: RemoteOperationalRunProof["profile"];
    transport: RemoteOperationalRunProof["transport"];
    transportOrigin: string;
    hostId: string;
    storeId: string;
  }>,
): Promise<RemoteOperationalRunProof> {
  const native = openReceiptLedger(host);
  try {
    const receiptFor = terminalReceiptQuery(native);
    const activeObligations = native.prepare(
      `SELECT count(*) AS active FROM session_process_obligations WHERE run_id=? AND phase <> 'released'`,
    );
    const processGroups = native.prepare(
      `SELECT DISTINCT process_group FROM session_process_obligations WHERE run_id=? AND process_group IS NOT NULL AND process_owner_kind='posix_pgid'`,
    );
    const countSurvivingProcesses = (): number => {
      if (process.platform === "win32") {
        const obl = activeObligations.get(input.runId) as { active?: number } | undefined;
        return Number(obl?.active ?? 0);
      }
      const rows = processGroups.all(input.runId) as Array<{ process_group?: number }>;
      let alive = 0;
      for (const row of rows) {
        const pgid = Number(row.process_group ?? 0);
        if (!Number.isInteger(pgid) || pgid <= 0) continue;
        try {
          process.kill(-pgid, 0);
          alive += 1;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "EPERM") alive += 1;
        }
      }
      return alive;
    };
    async function observe(): Promise<RemoteOperationalRunProof | null> {
      const { rows: cmds } = await database.pool.query<{
        command_id: string;
        assignment_id: string;
        epoch: number;
      }>(
        `SELECT command.id AS command_id, command.execution_assignment_id AS assignment_id, command.assignment_epoch AS epoch
         FROM runs run
         JOIN execution_commands command ON command.run_id = run.id
         WHERE run.id = $1 AND run.status = 'Done'
           AND command.execution_host_id = $2
           AND command.kind = 'workspace.integrity.verify' AND command.state = 'succeeded'
           AND command.payload->>'verifyPhase' = 'terminal'
         ORDER BY command.created_at DESC LIMIT 1`,
        [input.runId, input.hostId],
      );
      const cmd = cmds[0];
      if (!cmd) return null;
      const nativeReceipt = receiptFor.get(cmd.command_id) as NativeReceipt | undefined;
      if (!nativeReceipt) return null;
      const { rows: evs } = await database.pool.query<{ id: string }>(
        `SELECT event.id FROM execution_events event
         JOIN execution_event_streams stream ON stream.id=event.event_stream_id
         WHERE event.run_id=$1 AND event.execution_host_id=$2
           AND stream.stream_id=$3 AND event.host_sequence=$4
           AND event.payload->>'commandId'=$5`,
        [
          input.runId,
          input.hostId,
          nativeReceipt.terminal_stream_id,
          nativeReceipt.terminal_sequence,
          cmd.command_id,
        ],
      );
      if (evs.length !== 1) return null;
      const { rows: obsRows } = await database.pool.query<{
        stage: string;
        verdict: string;
        receipt_digest: string;
        baseline_digest: string;
      }>(
        `SELECT stage, verdict, receipt_digest, baseline_digest
         FROM operational_integrity_observations
         WHERE run_id=$1 AND execution_host_id=$2
         ORDER BY outbox_sequence ASC`,
        [input.runId, input.hostId],
      );
      const stages = new Set(obsRows.map((o) => o.stage));
      if (!stages.has("capture") || !stages.has("advance") || !stages.has("verify")) {
        return null;
      }
      const oblRow = activeObligations.get(input.runId) as { active?: number } | undefined;
      const activeCount = Number(oblRow?.active ?? 0);
      if (activeCount > 0) return null;
      const survivingProcessCount = countSurvivingProcesses();
      return {
        runId: input.runId,
        profile: input.profile,
        transport: input.transport,
        transportOrigin: input.transportOrigin,
        hostId: input.hostId,
        storeId: input.storeId,
        receipt: {
          source: "supervisor_sqlite",
          commandId: cmd.command_id,
          terminalSequence: nativeReceipt.terminal_sequence,
          terminalEventId: evs[0].id,
        },
        integrityObservations: obsRows.map((o) => ({
          stage: o.stage,
          verdict: o.verdict,
          receiptDigest: o.receipt_digest,
          baselineDigest: o.baseline_digest,
        })),
        activeProcessObligations: activeCount,
        survivingProcessCount,
      };
    }
    let observed: RemoteOperationalRunProof | null = null;
    try {
      await expect.poll(
        async () => {
          observed = await observe();
          return observed;
        },
        {
          timeout: 45_000,
          message: `Correlate remote operational proof for ${input.runId} (${input.profile}/${input.transport})`,
        },
      ).not.toBeNull();
    } catch (error) {
      const [runRows, cmdRows, obsRows] = await Promise.all([
        database.pool.query(
          `SELECT status, execution_assignment_id, operational_terminal, operational_cleanup, operational_integrity_baseline FROM runs WHERE id = $1`,
          [input.runId],
        ),
        database.pool.query(
          `SELECT id, kind, state, transport_state, attempts, last_error, payload FROM execution_commands WHERE run_id = $1 ORDER BY created_at, id`,
          [input.runId],
        ),
        database.pool.query(
          `SELECT stage, verdict, receipt_digest FROM operational_integrity_observations WHERE run_id = $1 ORDER BY outbox_sequence ASC`,
          [input.runId],
        ),
      ]);
      const state = JSON.stringify({
        run: runRows.rows[0] ?? null,
        commands: cmdRows.rows,
        observations: obsRows.rows,
      });
      throw new Error(
        `Remote operational proof did not settle for ${input.runId} (${input.profile}/${input.transport}). ${state}`,
        { cause: error },
      );
    }
    assert(observed);
    return observed;
  } finally {
    native.close();
  }
}

/**
 * Inspect a predecessor supervisor's read-only SQLite store to verify it recorded
 * zero command receipts and zero prepared workspaces after refusing an unsupported
 * remote operational workload.
 */
export function countPredecessorExecutedWorkloads(
  host: Awaited<ReturnType<typeof prepareInstalledHost>>,
): number {
  const native = openReceiptLedger(host);
  try {
    const receipts = native
      .prepare(`SELECT count(*) AS c FROM command_receipts`)
      .get() as { c?: number } | undefined;
    const ws = native
      .prepare(`SELECT count(*) AS c FROM workspaces`)
      .get() as { c?: number } | undefined;
    return Number(receipts?.c ?? 0) + Number(ws?.c ?? 0);
  } finally {
    native.close();
  }
}
