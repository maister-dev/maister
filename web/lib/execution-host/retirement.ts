import "server-only";

import type { ExecutionCommand, ExecutionHost } from "@/lib/db/schema";
import type { Db } from "./db";
import type { ExecutionHosts } from "./client";
import {
  readWorkspaceCommandRetirementReceipt,
  type CommandReceipt,
  type CommandRetirementAck,
  type CommandRetirementRequest,
} from "./contracts";
import type {
  WorkspaceCommandReceipt,
  WorkspaceWorkloadRetirementReceipt,
} from "../../../runtime/workspace-prepare";

import { and, asc, eq, getTableColumns, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import pino, { type Logger } from "pino";
import { z } from "zod";

import { parseIsolationRetirement } from "../../../runtime/execution-isolation";
import {
  WORKSPACE_RUN_OPERATION,
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
} from "../../../runtime/workspace-prepare";

import { executionHosts as defaultExecutionHosts } from "./client";
import { transportForExecutionHost } from "./default-transport";
import {
  promptReceiptAcceptance,
  settledPromptReceiptReceivedAt,
} from "./prompt-receipt-acceptance";
import { commandReceiptFamily } from "./command-authority";
import { createReceiptRequestDigest } from "./command-receipt";
import { readCreateIntent } from "./create-intent";
import {
  matchesStoredIsolationRetirement,
  matchSessionIsolationRetirement,
  readIsolationReceiptStore,
} from "./isolation-retirement";
import { wasProvenUnsent } from "./outbound-command-continuity";
import { TERMINAL_COMMAND_STATES } from "./types";
import { hostForAssignment } from "./resolver";
import { retainedWorkspaceWorkloadRequest } from "./workspace-prepare-delivery";

import {
  executionCommands,
  executionEventStreams,
  executionEvents,
  executionIsolationBindings,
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
  | "isolation_retirement_unconfirmed"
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
  targetSessionId: ExecutionCommand["targetSessionId"];
  payload: ExecutionCommand["payload"];
  createIntent: ExecutionCommand["createIntent"];
  createdAt: Date;
  isolation: typeof executionIsolationBindings.$inferSelect | null;
  ownerKind: string | null;
  assignmentEpoch: number;
  state: ExecutionCommand["state"];
  attempts: number;
  transportState: ExecutionCommand["transportState"];
  acceptedAt: Date | null;
  lastError: ExecutionCommand["lastError"];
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

type RetirementRow = Candidate & { privateTurn: boolean };

function retirementCandidates(db: Db) {
  return db
    .select({
      id: executionCommands.id,
      runId: executionCommands.runId,
      executionHostId: executionCommands.executionHostId,
      executionAssignmentId: executionCommands.executionAssignmentId,
      kind: executionCommands.kind,
      targetSessionId: executionCommands.targetSessionId,
      payload: executionCommands.payload,
      createIntent: executionCommands.createIntent,
      createdAt: executionCommands.createdAt,
      isolation: getTableColumns(executionIsolationBindings),
      ownerKind: executionCommands.ownerKind,
      assignmentEpoch: executionCommands.assignmentEpoch,
      state: executionCommands.state,
      attempts: executionCommands.attempts,
      transportState: executionCommands.transportState,
      acceptedAt: executionCommands.acceptedAt,
      lastError: executionCommands.lastError,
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
      privateTurn: sql<boolean>`${runs.agentConversationId} IS NOT NULL`,
    })
    .from(executionCommands)
    .innerJoin(runs, eq(runs.id, executionCommands.runId))
    .leftJoin(
      executionIsolationBindings,
      eq(executionIsolationBindings.commandId, executionCommands.id),
    )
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
): Promise<RetirementRow[]> {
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

  return rows as RetirementRow[];
}

function isProtectedWorkspaceRun(row: Candidate): boolean {
  return (
    row.kind === "workspace.run" &&
    (row.isolation !== null || row.payload.isolationIntent !== undefined)
  );
}

function workspaceRunRequestSha256(row: Candidate): string | null {
  if (!isProtectedWorkspaceRun(row) || !row.isolation || !row.targetSessionId)
    return null;
  try {
    const request = retainedWorkspaceWorkloadRequest(
      row as unknown as ExecutionCommand,
      row.isolation.hostKey,
    );

    return workspaceCommandRequestDigest(request, {
      operationId: WORKSPACE_RUN_OPERATION,
      target: {
        kind: "workspace",
        handle: row.targetSessionId,
        generation: request.payload.generation,
      },
    });
  } catch {
    return null;
  }
}

/**
 * R4-10(b): Manager-proven unsent terminal failures/fences never reached the
 * supervisor, so no supervisor receipt exists to retire. Only terminal
 * `failed`/`fenced` commands proven unsent (`transportState='not_sent'`,
 * `acceptedAt IS NULL`, `terminalEventId IS NULL`, `wasProvenUnsent`) qualify,
 * and protected bindings must match their cryptographic manager-minted
 * `no_start` proof (never matching supervisor pre-launch rejections).
 */
function isManagerProvenUnsentTerminal(row: Candidate): boolean {
  if (row.state !== "failed" && row.state !== "fenced") return false;
  if (
    row.transportState !== "not_sent" ||
    row.acceptedAt !== null ||
    row.terminalEventId !== null
  )
    return false;
  if (
    !wasProvenUnsent({
      attempts: row.attempts,
      transportState: row.transportState,
      acceptedAt: row.acceptedAt,
      lastError: row.lastError,
    } as ExecutionCommand)
  )
    return false;
  if (!row.isolation) return true;
  if (
    row.isolation.state !== "retired" ||
    row.isolation.retirementKind !== "no_start" ||
    row.isolation.executionId !== null ||
    row.isolation.appliedAt !== null ||
    row.isolation.physicalRetiredAt === null ||
    row.isolation.retirementDigest === null
  )
    return false;
  const protocol =
    row.kind === "workspace.run"
      ? "web-workspace-no-start.v1"
      : row.kind === "session.create"
        ? "web-session-no-start.v1"
        : null;

  if (!protocol) return false;
  const expectedDigest = workspaceEvidenceDigest({
    protocol,
    bindingId: row.isolation.id,
    requestDigest: row.isolation.requestDigest,
    attempts: row.attempts,
    observedAt: row.isolation.physicalRetiredAt.toISOString(),
  });

  return row.isolation.retirementDigest === expectedDigest;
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
  if (
    commandReceiptFamily(row) === "workspace" &&
    !isProtectedWorkspaceRun(row)
  )
    return "workspace_lifecycle_evidence";
  if (row.completedAt.getTime() + opts.graceMs > opts.now.getTime()) {
    return "replay_grace";
  }
  if (
    row.kind === "session.create" &&
    (row.isolation || row.createIntent?.isolationIntent)
  ) {
    if (
      row.isolation?.state !== "retired" ||
      row.isolation.compactedAt ||
      !row.isolation.retirementDigest ||
      !row.isolation.physicalRetiredAt ||
      row.createIntent?.requestSha256 !== row.isolation.requestDigest
    )
      return "isolation_retirement_unconfirmed";
  }
  if (isProtectedWorkspaceRun(row)) {
    if (
      row.isolation?.ownerKind !== "workspace_command" ||
      row.isolation.state !== "retired" ||
      row.isolation.compactedAt ||
      !row.isolation.retirementDigest ||
      !row.isolation.physicalRetiredAt ||
      !row.targetSessionId ||
      row.payload.isolationIntent === undefined ||
      workspaceRunRequestSha256(row) !== row.isolation.requestDigest
    )
      return "isolation_retirement_unconfirmed";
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

function retirementRequest(row: Candidate): CommandRetirementRequest {
  const requestSha256 =
    row.kind === "session.create" && row.isolation
      ? createReceiptRequestDigest(
          readCreateIntent(row, row.isolation.hostKey).envelope,
        )
      : isProtectedWorkspaceRun(row) && row.isolation
        ? workspaceRunRequestSha256(row)
        : row.requestSha256;

  return {
    expectedRequestSha256: requestSha256,
    expectedPhase: retirementPhase(row.state),
    assignmentEpoch: row.assignmentEpoch,
  };
}

async function assertIsolationReceiptStore(
  db: Db,
  host: ExecutionHost,
  isolation: NonNullable<Candidate["isolation"]>,
): Promise<void> {
  const storeId = await readIsolationReceiptStore(db, host);

  if (host.hostKey !== isolation.hostKey || storeId !== isolation.hostStoreId)
    throw new MaisterError(
      "CONFLICT",
      "The original isolation receipt store is unavailable",
      {
        details: { reason: "retirement_evidence_missing" },
      },
    );
}

function assertIsolationReceiptRetired(
  row: Candidate,
  request: CommandRetirementRequest,
  receipt: CommandReceipt | null,
): void {
  if (!receipt?.evidenceV2?.isolationRetirement)
    throw new MaisterError(
      "CONFLICT",
      "The original command receipt has no verified physical retirement",
      { details: { reason: "retirement_evidence_missing", commandId: row.id } },
    );

  const binding = row.isolation;
  const proof = binding && matchSessionIsolationRetirement(row, binding, receipt);
  if (
    !binding || !proof ||
    receipt.evidenceV2.phase !== request.expectedPhase ||
    !matchesStoredIsolationRetirement(binding, proof)
  )
    throw new MaisterError(
      "CONFLICT",
      "The original command receipt differs from its retained isolation retirement",
      { details: { reason: "invalid_retirement_reply", commandId: row.id } },
    );
}

function assertWorkspaceIsolationReceiptRetired(
  row: Candidate,
  request: CommandRetirementRequest,
  receipt: WorkspaceCommandReceipt | WorkspaceWorkloadRetirementReceipt | null,
): void {
  const binding = row.isolation;

  if (
    !receipt ||
    receipt.operationId !== WORKSPACE_RUN_OPERATION ||
    (receipt.phase !== "completed" && receipt.phase !== "rejected") ||
    !receipt.isolationRetirement
  )
    throw new MaisterError(
      "CONFLICT",
      "The original workspace command receipt has no verified physical retirement",
      { details: { reason: "retirement_evidence_missing", commandId: row.id } },
    );

  let proof;

  try {
    proof = parseIsolationRetirement(receipt.isolationRetirement);
  } catch {
    throw new MaisterError(
      "CONFLICT",
      "The original workspace command receipt differs from its retained isolation retirement",
      { details: { reason: "invalid_retirement_reply", commandId: row.id } },
    );
  }
  const intent = binding?.isolationIntent;

  if (
    !binding ||
    !intent ||
    receipt.commandId !== row.id ||
    receipt.requestSha256 !== request.expectedRequestSha256 ||
    receipt.phase !== request.expectedPhase ||
    receipt.owner.kind !== "assignment" ||
    receipt.owner.hostKey !== binding.hostKey ||
    receipt.owner.runId !== row.runId ||
    receipt.owner.assignmentId !== row.executionAssignmentId ||
    receipt.owner.assignmentEpoch !== row.assignmentEpoch ||
    receipt.target.kind !== "workspace" ||
    receipt.target.handle !== binding.workspaceHandle ||
    receipt.target.generation !== binding.workspaceGeneration ||
    workspaceEvidenceDigest(proof.owner) !== workspaceEvidenceDigest(intent.owner) ||
    workspaceEvidenceDigest(proof.target) !== workspaceEvidenceDigest(intent.target) ||
    proof.policyDigest !== intent.policyDigest ||
    !matchesStoredIsolationRetirement(binding, proof)
  )
    throw new MaisterError(
      "CONFLICT",
      "The original workspace command receipt differs from its retained isolation retirement",
      { details: { reason: "invalid_retirement_reply", commandId: row.id } },
    );
}

const RetirementTimeSchema = z.iso.datetime({ offset: true });

function assertIsolationRetirementAck(
  row: Candidate,
  proof: CommandRetirementRequest,
  ack: CommandRetirementAck,
): void {
  if (
    ack?.commandId !== row.id ||
    ack.requestSha256 !== proof.expectedRequestSha256 ||
    ack.phase !== proof.expectedPhase ||
    typeof ack.compacted !== "boolean" ||
    !RetirementTimeSchema.safeParse(ack.retiredAt).success
  )
    throw new MaisterError(
      "CONFLICT",
      "The host did not confirm the original isolation receipt retirement",
      {
        details: { reason: "invalid_retirement_reply", commandId: row.id },
      },
    );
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

  return retirementRequest({
    ...candidate,
    completedAt: candidate.completedAt,
  });
}

// The tombstone: identity, digests and outcome disposition survive; the
// executable request does not. A stale replay can still be recognised and
// fenced, but it can no longer be re-issued from this row.
async function compactCommand(
  db: Pick<Db, "update">,
  row: Candidate,
  retiredAt: Date,
): Promise<boolean> {
  const receiptAcceptance = promptReceiptAcceptance(row.receiptReceivedAt);

  // Timing must survive body compaction, including receipt-only settlements.
  // COALESCE preserves the acceptance already written by the ACK path.

  const [compacted] = await db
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
        row.isolation ? eq(executionCommands.state, row.state) : undefined,
      ),
    )
    .returning({ id: executionCommands.id });

  return Boolean(compacted);
}

function compact(
  db: Db,
  row: Candidate,
  retiredAt: Date,
  ack: CommandRetirementAck,
  receipt: CommandReceipt | null,
  workspaceReceipt:
    | WorkspaceCommandReceipt
    | WorkspaceWorkloadRetirementReceipt
    | null,
): Promise<boolean> {
  const isolation = row.isolation;

  if (!isolation) return compactCommand(db, row, retiredAt);

  return db.transaction(async (tx) => {
    // Reacquire Run → command → binding after the host calls. A changed Run
    // status or command disposition must not authorize clearing their history.
    await tx.select({ id: runs.id }).from(runs)
      .where(eq(runs.id, row.runId)).for("no key update");
    const [locked] = await retirementCandidates(tx).where(and(
      eq(executionCommands.id, row.id),
      eq(executionCommands.runId, row.runId),
      isNull(executionCommands.retiredAt),
      inArray(executionCommands.state, [...TERMINAL_COMMAND_STATES]),
    )).for("update", { of: executionCommands });
    if (!locked?.completedAt) return false;
    const [binding] = await tx.select().from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, isolation.id)).for("update");
    if (!binding || binding.commandId !== row.id) return false;

    const current = { ...locked, completedAt: locked.completedAt, isolation: binding };
    if (classifyCommandRetirement(current, { now: retiredAt, graceMs: COMMAND_REPLAY_GRACE_MS }))
      return false;

    const request = retirementRequest(current);
    if (isProtectedWorkspaceRun(current)) {
      assertWorkspaceIsolationReceiptRetired(current, request, workspaceReceipt);
    } else {
      assertIsolationReceiptRetired(current, request, receipt);
    }
    assertIsolationRetirementAck(current, request, ack);
    if (!(await compactCommand(tx, current, retiredAt))) return false;

    const [compacted] = await tx
      .update(executionIsolationBindings)
      .set({ isolationIntent: null, compactedAt: retiredAt })
      .where(
        and(
          eq(executionIsolationBindings.id, isolation.id),
          eq(executionIsolationBindings.commandId, row.id),
          eq(executionIsolationBindings.state, "retired"),
          isNull(executionIsolationBindings.compactedAt),
        ),
      )
      .returning({ id: executionIsolationBindings.id });

    if (!compacted)
      throw new MaisterError(
        "CONFLICT",
        "The original isolation binding could not be compacted",
        {
          details: { commandId: row.id },
        },
      );

    return true;
  });
}

function compactManagerProvenUnsent(
  db: Db,
  row: Candidate,
  retiredAt: Date,
): Promise<boolean> {
  const isolation = row.isolation;

  return db.transaction(async (tx) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, row.runId))
      .for("no key update");
    const [locked] = await retirementCandidates(tx)
      .where(
        and(
          eq(executionCommands.id, row.id),
          eq(executionCommands.runId, row.runId),
          isNull(executionCommands.retiredAt),
          inArray(executionCommands.state, [...TERMINAL_COMMAND_STATES]),
        ),
      )
      .for("update", { of: executionCommands });

    if (!locked?.completedAt) return false;
    let binding: typeof executionIsolationBindings.$inferSelect | null = null;

    if (isolation) {
      const [lockedBinding] = await tx
        .select()
        .from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.id, isolation.id))
        .for("update");

      if (!lockedBinding || lockedBinding.commandId !== row.id) return false;
      binding = lockedBinding;
    }

    const current: Candidate = {
      ...locked,
      completedAt: locked.completedAt,
      isolation: binding,
    };

    if (
      classifyCommandRetirement(current, {
        now: retiredAt,
        graceMs: COMMAND_REPLAY_GRACE_MS,
      }) ||
      !isManagerProvenUnsentTerminal(current)
    )
      return false;

    if (!(await compactCommand(tx, current, retiredAt))) return false;
    if (binding) {
      const [compacted] = await tx
        .update(executionIsolationBindings)
        .set({ isolationIntent: null, compactedAt: retiredAt })
        .where(
          and(
            eq(executionIsolationBindings.id, binding.id),
            eq(executionIsolationBindings.commandId, row.id),
            eq(executionIsolationBindings.state, "retired"),
            isNull(executionIsolationBindings.compactedAt),
          ),
        )
        .returning({ id: executionIsolationBindings.id });

      if (!compacted)
        throw new MaisterError(
          "CONFLICT",
          "The original isolation binding could not be compacted",
          { details: { commandId: row.id } },
        );
    }

    return true;
  });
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

type RetirementCounts = Omit<CommandRetirementSummary, "cursor">;

function emptyRetirementCounts(): RetirementCounts {
  return { examined: 0, retired: 0, protected: 0, failed: 0, reasons: {} };
}

/** Keep the full scheduler accounting. Operator diagnostics cannot name private commands,
 * include their request or evidence digests, or expose row values through a driver error. */
function retirementObserver(
  row: RetirementRow,
  log: Logger,
  summary: RetirementCounts,
  visible: RetirementCounts,
) {
  const counters = row.privateTurn ? [summary] : [summary, visible];
  const fields = row.privateTurn
    ? { kind: row.kind }
    : { kind: row.kind, commandId: row.id, runId: row.runId };

  for (const counts of counters) counts.examined += 1;
  const protect = (reason: CommandProtectedReason) => {
    for (const counts of counters) {
      counts.protected += 1;
      counts.reasons[reason] = (counts.reasons[reason] ?? 0) + 1;
    }
    log.debug(
      {
        ...fields,
        reason,
        applicationState: row.applicationState,
        state: row.state,
      },
      "command-retirement-protected",
    );
  };

  return {
    protect,
    compactionFailed(error: unknown) {
      protect("manager_compaction_failed");
      for (const counts of counters) counts.failed += 1;
      const failure = row.privateTurn
        ? { code: pgErrorOf(error)?.code ?? "UNKNOWN" }
        : databaseFailure(error);

      log.error(
        { ...fields, ...failure },
        "command-retirement-compaction-failed",
      );
    },
    refused(reason: CommandProtectedReason, error: unknown) {
      protect(reason);
      for (const counts of counters) counts.failed += 1;
      log.warn(
        {
          ...fields,
          reason,
          code: isMaisterError(error) ? error.code : "UNKNOWN",
        },
        "command-retirement-refused",
      );
    },
    retired(ack?: CommandRetirementAck) {
      for (const counts of counters) counts.retired += 1;
      log.info(
        {
          ...fields,
          applicationState: row.applicationState,
          phase: ack ? ack.phase : retirementPhase(row.state),
          ...(row.privateTurn
            ? {}
            : {
                requestSha256: ack
                  ? ack.requestSha256
                  : retirementRequest(row).expectedRequestSha256,
                terminalEvidenceSha256: row.terminalEvidenceSha256,
              }),
          hostCompacted: ack?.compacted ?? false,
        },
        "command-retired",
      );
    },
  };
}

export async function retireEligibleCommands(
  opts: CommandRetirementOptions = {},
): Promise<CommandRetirementSummary> {
  const db = opts.db ?? getDb();
  const hosts = opts.hosts ?? defaultExecutionHosts;
  const now = opts.now ?? new Date();
  const log = opts.logger ?? defaultLog;
  const visible = emptyRetirementCounts();
  const summary: CommandRetirementSummary = {
    ...emptyRetirementCounts(),
    cursor: opts.after ?? null,
  };
  const candidates = await loadCandidates(db, {
    limit: opts.limit ?? RETIREMENT_BATCH_SIZE,
    ...(opts.after ? { after: opts.after } : {}),
  });

  for (const row of candidates) {
    if (isApplicationStopping()) break;
    const observe = retirementObserver(row, log, summary, visible);

    // The cursor advances past protected rows too: a permanently protected
    // command must never stall the rows behind it (D5 fairness).
    summary.cursor = { completedAt: row.completedAt, id: row.id };

    const local = classifyCommandRetirement(row, {
      now,
      graceMs: COMMAND_REPLAY_GRACE_MS,
    });

    if (local) {
      observe.protect(local);
      continue;
    }

    if (isManagerProvenUnsentTerminal(row)) {
      try {
        if (!(await compactManagerProvenUnsent(db, row, now))) continue;
      } catch (error) {
        observe.compactionFailed(error);
        continue;
      }
      observe.retired();
      continue;
    }

    let ack: CommandRetirementAck;
    let isolationReceipt: CommandReceipt | null = null;
    let workspaceIsolationReceipt:
      | WorkspaceCommandReceipt
      | WorkspaceWorkloadRetirementReceipt
      | null = null;
    const protectedWorkspace = isProtectedWorkspaceRun(row);

    try {
      const proof = retirementRequest(row);
      const host = await hostForAssignment(
        db,
        { id: row.executionAssignmentId, executionHostId: row.executionHostId },
        { logger: log, transport: hosts.transport },
      );

      const transport = transportForExecutionHost(host, hosts.transport);
      if (row.isolation) {
        await assertIsolationReceiptStore(db, host, row.isolation);
        if (protectedWorkspace) {
          workspaceIsolationReceipt =
            await readWorkspaceCommandRetirementReceipt(transport, row.id);
          assertWorkspaceIsolationReceiptRetired(
            row,
            proof,
            workspaceIsolationReceipt,
          );
        } else {
          isolationReceipt = await transport.getCommandReceipt(row.id);
          assertIsolationReceiptRetired(row, proof, isolationReceipt);
        }
      }
      ack = protectedWorkspace
        ? await transport.retireCommand(row.id, proof, { family: "workspace" })
        : await transport.retireCommand(row.id, proof);
      if (row.isolation) assertIsolationRetirementAck(row, proof, ack);
    } catch (error) {
      const reason: CommandProtectedReason = isMaisterError(error)
        ? error.details?.reason === "retirement_evidence_missing"
          ? "host_evidence_missing"
          : "host_refused"
        : "host_refused";

      observe.refused(reason, error);
      continue;
    }

    // The host half is already retired and idempotent. On a failed compaction
    // the manager keeps its evidence, and the next pass repeats both halves.
    try {
      if (
        !(await compact(
          db,
          row,
          now,
          ack,
          isolationReceipt,
          workspaceIsolationReceipt,
        ))
      )
        continue;
    } catch (error) {
      observe.compactionFailed(error);
      continue;
    }
    observe.retired(ack);
  }

  if (visible.examined > 0) log.info(visible, "command-retirement-pass");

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
    .innerJoin(runs, eq(runs.id, executionCommands.runId))
    .where(
      and(
        isNull(runs.agentConversationId),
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
