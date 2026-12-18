import "server-only";

import type { ExecutionCommand } from "@/lib/db/schema";
import type { Db } from "./db";
import type { ExecutionHosts } from "./client";
import type { CommandRetirementRequest } from "./contracts";

import { and, asc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import pino, { type Logger } from "pino";

import { executionHosts as defaultExecutionHosts } from "./client";
import { transportForExecutionHost } from "./default-transport";
import {
  promptReceiptAcceptance,
  settledPromptReceiptReceivedAt,
} from "./prompt-receipt-acceptance";
import { commandReceiptFamily } from "./command-authority";
import { TERMINAL_COMMAND_STATES } from "./types";
import { hostForAssignment } from "./resolver";

import {
  executionCommands,
  executionEventStreams,
  executionEvents,
  runs,
} from "@/lib/db/schema";
import { getDb } from "@/lib/db/client";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isApplicationStopping } from "@/lib/server-lifecycle";
import { pgErrorOf } from "@/lib/db/pg-error";
import { isTerminalRunStatus } from "@/lib/runs/run-status-sets";

// Retirement is bounded by the SAME window the ledger already promises for a
// legal retry. Widening it silently would widen the idempotency claim too.
export const COMMAND_REPLAY_GRACE_DAYS = 7;
const COMMAND_REPLAY_GRACE_MS = COMMAND_REPLAY_GRACE_DAYS * 24 * 60 * 60 * 1_000;

const RETIREMENT_BATCH_SIZE = 100;

const defaultLog = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "command-retirement" });

export type CommandProtectedReason =
  | "pre_activation_unowned"
  | "owner_unapplied"
  | "terminal_evidence_missing"
  | "terminal_event_unacked"
  | "run_retained"
  | "workspace_lifecycle_evidence"
  | "replay_grace"
  | "host_evidence_missing"
  | "host_refused"
  | "manager_compaction_failed";

export type CommandRetirementSummary = {
  examined: number;
  retired: number;
  protected: number;
  failed: number;
  reasons: Partial<Record<CommandProtectedReason, number>>;
  cursor: RetirementCursor | null;
};

export type RetirementCursor = { completedAt: Date; id: string };

export type CommandRetirementOptions = {
  db?: Db;
  hosts?: ExecutionHosts;
  now?: Date;
  limit?: number;
  after?: RetirementCursor;
  logger?: Logger;
};

type Candidate = {
  id: string;
  runId: string;
  executionHostId: string;
  executionAssignmentId: string;
  kind: ExecutionCommand["kind"];
  payload: ExecutionCommand["payload"];
  ownerKind: string | null;
  assignmentEpoch: number;
  state: string;
  applicationState: string;
  requestSha256: string | null;
  terminalEvidenceSha256: string | null;
  receiptReceivedAt: string | null;
  completedAt: Date;
  terminalEventId: string | null;
  terminalHostSequence: bigint | null;
  ackConfirmedSequence: bigint | null;
  runStatus: string;
  runKind: string;
};

function retirementCandidates(db: Db) {
  return db
    .select({
      id: executionCommands.id,
      runId: executionCommands.runId,
      executionHostId: executionCommands.executionHostId,
      executionAssignmentId: executionCommands.executionAssignmentId,
      kind: executionCommands.kind,
      payload: executionCommands.payload,
      ownerKind: executionCommands.ownerKind,
      assignmentEpoch: executionCommands.assignmentEpoch,
      state: executionCommands.state,
      applicationState: executionCommands.applicationState,
      requestSha256: executionCommands.requestSha256,
      terminalEvidenceSha256: executionCommands.terminalEvidenceSha256,
      receiptReceivedAt: settledPromptReceiptReceivedAt,
      completedAt: executionCommands.completedAt,
      terminalEventId: executionCommands.terminalEventId,
      terminalHostSequence: executionEvents.hostSequence,
      ackConfirmedSequence: executionEventStreams.lastAckConfirmedSequence,
      runStatus: runs.status,
      runKind: runs.runKind,
    })
    .from(executionCommands)
    .innerJoin(runs, eq(runs.id, executionCommands.runId))
    .leftJoin(
      executionEvents,
      eq(executionEvents.id, executionCommands.terminalEventId),
    )
    .leftJoin(
      executionEventStreams,
      eq(executionEventStreams.id, executionEvents.eventStreamId),
    );
}

// Every disqualifying fact is read in ONE keyset page so the scan cost is a
// function of the page, not of how many rows happen to be protected.
async function loadCandidates(
  db: Db,
  opts: { limit: number; after?: RetirementCursor },
): Promise<Candidate[]> {
  const predicate = [
    isNull(executionCommands.retiredAt),
    inArray(executionCommands.state, [...TERMINAL_COMMAND_STATES]),
    sql`${executionCommands.completedAt} IS NOT NULL`,
  ];

  if (opts.after) {
    predicate.push(
      or(
        gt(executionCommands.completedAt, opts.after.completedAt),
        and(
          eq(executionCommands.completedAt, opts.after.completedAt),
          gt(executionCommands.id, opts.after.id),
        ),
      )!,
    );
  }

  const rows = await retirementCandidates(db)
    .where(and(...predicate))
    .orderBy(asc(executionCommands.completedAt), asc(executionCommands.id))
    .limit(opts.limit);

  return rows as Candidate[];
}

// Eligibility is derived, never asserted. Each branch names the concrete
// obligation still outstanding so a stuck row is diagnosable without
// re-deriving the predicate by hand. An owned prompt is the only kind carrying
// a continuation obligation and a canonical terminal event; an UNOWNED prompt
// is a pre-v2 row whose classification belongs to the staged activation, never
// to age.
export function classifyCommandRetirement(
  row: Candidate,
  opts: { now: Date; graceMs: number },
): CommandProtectedReason | null {
  // ADR-185 / ADR-167 amendment: a parked librarian run is its owner's idle
  // conversation, parked indefinitely between turns. Every command it holds
  // belongs to an ended turn — the next turn mints a new assignment and never
  // replays one — so parking does not retain them.
  const parkedLibrarian =
    row.runKind === "librarian" && row.runStatus === "NeedsInputIdle";

  // Every nonterminal lifecycle, including a slot-free parked coordinator,
  // may replay its commands. Unknown future statuses fail closed as retained.
  if (!parkedLibrarian && !isTerminalRunStatus(row.runStatus)) {
    return "run_retained";
  }
  if (commandReceiptFamily(row) === "workspace")
    return "workspace_lifecycle_evidence";
  if (row.completedAt.getTime() + opts.graceMs > opts.now.getTime()) {
    return "replay_grace";
  }
  if (row.kind === "session.prompt") {
    // S2.12 preserved these unreconstructed: no owner ever existed, so there is
    // no obligation to discharge and no proof to retire against. They are a
    // bounded historical set that stops growing at activation.
    if (!row.ownerKind) return "pre_activation_unowned";
    if (
      row.applicationState !== "applied" &&
      row.applicationState !== "superseded"
    ) {
      return "owner_unapplied";
    }
    if (!row.terminalEventId || row.terminalHostSequence === null) {
      return "terminal_evidence_missing";
    }
    if (
      row.ackConfirmedSequence === null ||
      row.ackConfirmedSequence < row.terminalHostSequence
    ) {
      return "terminal_event_unacked";
    }
  }

  return null;
}

function retirementPhase(state: string): "completed" | "rejected" {
  return state === "succeeded" ? "completed" : "rejected";
}

export async function readCommandRetirementProof(
  db: Db,
  hostId: string,
  commandId: string,
): Promise<CommandRetirementRequest> {
  const [candidate] = await retirementCandidates(db).where(
    and(
      eq(executionCommands.id, commandId),
      eq(executionCommands.executionHostId, hostId),
      gt(executionCommands.attempts, 0),
      inArray(executionCommands.state, [...TERMINAL_COMMAND_STATES]),
    ),
  );
  if (!candidate?.completedAt)
    throw new MaisterError(
      "CONFLICT",
      "The host has no terminal command retirement witness",
      {
        details: { reason: "retirement_evidence_missing", commandId },
      },
    );
  const held = classifyCommandRetirement(
    { ...candidate, completedAt: candidate.completedAt },
    {
      now: new Date(),
      graceMs: COMMAND_REPLAY_GRACE_MS,
    },
  );
  if (held)
    throw new MaisterError(
      "CONFLICT",
      "The command is still needed for replay or reconciliation",
      {
        details: { reason: held, commandId },
      },
    );
  return {
    expectedRequestSha256: candidate.requestSha256,
    expectedPhase: retirementPhase(candidate.state),
    assignmentEpoch: candidate.assignmentEpoch,
  };
}

// The tombstone: identity, digests and outcome disposition survive; the
// executable request does not. A stale replay can still be recognised and
// fenced, but it can no longer be re-issued from this row.
async function compact(db: Db, row: Candidate, retiredAt: Date) {
  const receiptAcceptance = promptReceiptAcceptance(row.receiptReceivedAt);

  // Timing must survive body compaction, including receipt-only settlements.
  // COALESCE preserves the acceptance already written by the ACK path.

  await db
    .update(executionCommands)
    .set({
      retiredAt,
      requestCanonicalJson: null,
      createIntent: null,
      ...(receiptAcceptance
        ? {
            acceptedAt: sql`coalesce(${executionCommands.acceptedAt}, ${receiptAcceptance.toISOString()}::timestamptz)`,
          }
        : {}),
      receiptEvidence: null,
      result: null,
      lastError: null,
      payload: sql`coalesce((
        SELECT jsonb_build_object('deliveredResourceDigests', jsonb_agg(DISTINCT encode(sha256(convert_to(value->>'objectId', 'UTF8')), 'hex')))
        FROM jsonb_array_elements(CASE
          WHEN ${executionCommands.state} = 'succeeded' AND ${executionCommands.kind} = 'session.prompt'
            AND ${executionCommands.ownerKind} = 'flow_node_attempt'
            THEN ${executionCommands.requestCanonicalJson}::jsonb #> '{payload,contentBlocks}'
          WHEN ${executionCommands.state} = 'succeeded' AND ${executionCommands.kind} = 'workspace.run'
            THEN ${executionCommands.payload}->'answerFiles'
        END) entry(value)
        WHERE jsonb_typeof(value->'objectId') = 'string'
        HAVING count(*) > 0
      ), '{}'::jsonb)`,
      updatedAt: retiredAt,
    })
    .where(
      and(
        eq(executionCommands.id, row.id),
        isNull(executionCommands.retiredAt),
      ),
    );
}

// A constraint error's DETAIL carries the failing row, which for a prompt holds
// the protected request text — only the identifying fields are logged.
function databaseFailure(error: unknown): {
  code: string;
  constraint?: string;
  message: string;
} {
  // The driver error, not drizzle's wrapper: the wrapper's message carries the
  // query parameters, i.e. the same protected values.
  const pg = pgErrorOf(error);

  return {
    code: pg?.code ?? "UNKNOWN",
    ...(typeof pg?.constraint === "string"
      ? { constraint: pg.constraint }
      : {}),
    message: pg
      ? String(pg.message)
      : error instanceof Error
        ? error.message
        : String(error),
  };
}

export async function retireEligibleCommands(
  opts: CommandRetirementOptions = {},
): Promise<CommandRetirementSummary> {
  const db = opts.db ?? getDb();
  const hosts = opts.hosts ?? defaultExecutionHosts;
  const now = opts.now ?? new Date();
  const log = opts.logger ?? defaultLog;
  const summary: CommandRetirementSummary = {
    examined: 0,
    retired: 0,
    protected: 0,
    failed: 0,
    reasons: {},
    cursor: opts.after ?? null,
  };
  const candidates = await loadCandidates(db, {
    limit: opts.limit ?? RETIREMENT_BATCH_SIZE,
    ...(opts.after ? { after: opts.after } : {}),
  });
  for (const row of candidates) {
    if (isApplicationStopping()) break;
    summary.examined += 1;
    // The cursor advances past protected rows too: a permanently protected
    // command must never stall the rows behind it (D5 fairness).
    summary.cursor = { completedAt: row.completedAt, id: row.id };

    const note = (reason: CommandProtectedReason) => {
      summary.protected += 1;
      summary.reasons[reason] = (summary.reasons[reason] ?? 0) + 1;
      log.debug(
        {
          commandId: row.id,
          runId: row.runId,
          kind: row.kind,
          reason,
          applicationState: row.applicationState,
          state: row.state,
        },
        "command-retirement-protected",
      );
    };
    const local = classifyCommandRetirement(row, { now, graceMs: COMMAND_REPLAY_GRACE_MS });

    if (local) {
      note(local);
      continue;
    }

    const phase = retirementPhase(row.state);
    let ack;

    try {
      const host = await hostForAssignment(
        db,
        { id: row.executionAssignmentId, executionHostId: row.executionHostId },
        { logger: log, transport: hosts.transport },
      );
      ack = await transportForExecutionHost(host, hosts.transport).retireCommand(row.id, {
        expectedRequestSha256: row.requestSha256,
        expectedPhase: phase,
        assignmentEpoch: row.assignmentEpoch,
      });
    } catch (error) {
      const reason: CommandProtectedReason = isMaisterError(error)
        ? error.details?.reason === "retirement_evidence_missing"
          ? "host_evidence_missing"
          : "host_refused"
        : "host_refused";

      note(reason);
      summary.failed += 1;
      log.warn(
        {
          commandId: row.id,
          runId: row.runId,
          kind: row.kind,
          reason,
          code: isMaisterError(error) ? error.code : "UNKNOWN",
        },
        "command-retirement-refused",
      );
      continue;
    }

    // The host half is already retired and idempotent, and the compaction is a
    // single UPDATE: on failure the manager row keeps all of its evidence and
    // the next pass repeats both halves. It must not abort the rows behind it.
    try {
      await compact(db, row, now);
    } catch (error) {
      note("manager_compaction_failed");
      summary.failed += 1;
      log.error(
        {
          commandId: row.id,
          runId: row.runId,
          kind: row.kind,
          ...databaseFailure(error),
        },
        "command-retirement-compaction-failed",
      );
      continue;
    }
    summary.retired += 1;
    log.info(
      {
        commandId: row.id,
        runId: row.runId,
        kind: row.kind,
        applicationState: row.applicationState,
        phase: ack.phase,
        requestSha256: ack.requestSha256,
        terminalEvidenceSha256: row.terminalEvidenceSha256,
        hostCompacted: ack.compacted,
      },
      "command-retired",
    );
  }

  if (summary.examined > 0) {
    log.info(
      {
        examined: summary.examined,
        retired: summary.retired,
        protected: summary.protected,
        failed: summary.failed,
        reasons: summary.reasons,
      },
      "command-retirement-pass",
    );
  }

  return summary;
}

// A terminal command whose host receipt vanished is reconciliation work, not a
// silent wait: it is reported on every pass until an operator resolves it.
export async function reportUnreconciledCommands(
  opts: { db?: Db; now?: Date; logger?: Logger; limit?: number } = {},
): Promise<number> {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date();
  const log = opts.logger ?? defaultLog;
  const rows = await db
    .select({
      id: executionCommands.id,
      runId: executionCommands.runId,
      kind: executionCommands.kind,
      state: executionCommands.state,
      applicationState: executionCommands.applicationState,
      completedAt: executionCommands.completedAt,
    })
    .from(executionCommands)
    .where(
      and(
        isNull(executionCommands.retiredAt),
        inArray(executionCommands.state, [...TERMINAL_COMMAND_STATES]),
        eq(executionCommands.kind, "session.prompt"),
        isNull(executionCommands.terminalEventId),
        lt(
          executionCommands.completedAt,
          new Date(
            now.getTime() - COMMAND_REPLAY_GRACE_MS,
          ),
        ),
      ),
    )
    .limit(opts.limit ?? RETIREMENT_BATCH_SIZE);

  for (const row of rows) {
    log.warn(
      {
        commandId: row.id,
        runId: row.runId,
        kind: row.kind,
        state: row.state,
        applicationState: row.applicationState,
        completedAt: row.completedAt?.toISOString(),
      },
      "command-terminal-evidence-missing",
    );
  }

  return rows.length;
}
