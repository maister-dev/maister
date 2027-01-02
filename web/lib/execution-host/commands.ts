import type { Db } from "./db";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import type { CommandId, CommandKind, CommandState } from "./types";
import type { SessionCreateIntent } from "./create-intent";

import { randomUUID } from "node:crypto";

import { and, asc, eq, gt, inArray, or, sql, type SQL } from "drizzle-orm";
import pino, { type Logger } from "pino";

import { RetainedWorkspaceReleaseSchema } from "./workspace-prepare-schema";
import { lockConsensusDraftCommandHierarchy } from "./consensus-command-admission";
import { storePrivateRequest, type PrivateCommandKind } from "./private-command-request";
import { assertScopedCommand } from "./conversation-command-authority";
import { runLogger } from "./run-logger";
import { redactPrivateLogger } from "./private-logger";
import { redactPayload } from "./redact";
import {
  COMMAND_TRANSPORT_STATES,
  OPEN_COMMAND_STATES,
  TERMINAL_COMMAND_STATES,
} from "./types";

import {
  executionCommands,
  runs,
  type ExecutionCommand,
} from "@/lib/db/schema";
import { pgErrorOf } from "@/lib/db/pg-error";
import { MaisterError } from "@/lib/errors";

const defaultLog = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "ledger" });

export type InsertCommandInput = {
  id?: CommandId | string;
  runId: string;
  assignmentId: string;
  hostId: string;
  assignmentEpoch: number;
  // S2.12: a prompt row must carry an owner, so it cannot be minted on the
  // unowned path at all. The type mirrors
  // `execution_commands_prompt_owner_required` so the refusal is a compile
  // error rather than a constraint violation at runtime.
  kind: Exclude<CommandKind, "session.prompt">;
  targetSessionId?: string | null;
  payload: unknown;
  createIntent?: SessionCreateIntent;
  isolationRequestDigest?: string;
  maxAttempts: number;
  driverless?: boolean;
  now?: Date;
};

export type CommandTransportState = (typeof COMMAND_TRANSPORT_STATES)[number];

export type TransitionOptions = {
  logger?: Logger;
  now?: Date;
  transportState?: CommandTransportState;
  where?: SQL;
};

export type TransitionResult = {
  changed: boolean;
  row: ExecutionCommand | null;
};

export function isTerminalCommandState(state: CommandState): boolean {
  return (TERMINAL_COMMAND_STATES as readonly string[]).includes(state);
}

/** Translate only the durable company cancellation fence; preserve every unrelated error. */
export function rethrowCommandAdmissionError(error: unknown): never {
  if (
    pgErrorOf(error)?.constraint === "execution_commands_company_cancellation"
  )
    throw new MaisterError(
      "CONFLICT",
      "Company Run cancellation refuses new execution commands",
      { details: { reason: "company_cancellation_pending" } },
    );
  throw error;
}

export async function insertCommand(
  tx: Db,
  input: InsertCommandInput,
): Promise<ExecutionCommand> {
  const projection = redactPayload(input.kind, input.payload);

  return insertCommandRow(
    tx,
    input,
    input.isolationRequestDigest
      ? { ...projection, isolationRequestDigest: input.isolationRequestDigest }
      : projection,
  );
}

async function insertCommandRow(
  tx: Db,
  input: InsertCommandInput,
  projection: Record<string, unknown>,
): Promise<ExecutionCommand> {
  await assertScopedCommand(tx, input);
  // A partial disposition must never redact to the unclaimed release variant.
  const payload = input.payload;
  if (
    input.kind === "workspace.release" &&
    payload && typeof payload === "object" &&
    Object.keys(RetainedWorkspaceReleaseSchema.shape).some((key) => Object.hasOwn(payload, key)) &&
    !RetainedWorkspaceReleaseSchema.safeParse(payload).success
  )
    throw new MaisterError("ACP_PROTOCOL", "Invalid retained workspace.release command");
  const now = input.now ?? new Date();
  const [row] = await tx
    .insert(executionCommands)
    .values({
      id: input.id ?? randomUUID(),
      runId: input.runId,
      executionAssignmentId: input.assignmentId,
      executionHostId: input.hostId,
      assignmentEpoch: input.assignmentEpoch,
      kind: input.kind,
      targetSessionId: input.targetSessionId ?? null,
      payload: projection,
      createIntent: input.createIntent ?? null,
      state: "queued",
      attempts: 0,
      maxAttempts: input.maxAttempts,
      driverless: input.driverless ?? false,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .catch(rethrowCommandAdmissionError);

  return row;
}

export async function insertPrivateCommand(
  db: Db,
  input: InsertCommandInput & { kind: PrivateCommandKind },
): Promise<ExecutionCommand> {
  return db.transaction(async (tx) => {
    const row = await insertCommandRow(tx, input, {
      ...redactPayload(input.kind, input.payload),
      privateRequestVersion: 1,
    });

    await storePrivateRequest(tx, row, input.payload);

    return row;
  });
}

export async function getCommand(
  db: Db,
  id: string,
): Promise<ExecutionCommand | null> {
  const rows = await db
    .select()
    .from(executionCommands)
    .where(eq(executionCommands.id, id))
    .limit(1);

  return rows[0] ?? null;
}

// Every ledger transition is a CAS on (id, state IN from, attempts). A signal
// that arrives for a row that already moved on — a stale attempt number or a
// terminal row — changes nothing and is logged `command-late-signal`.
async function withOutboundCommandMutation<T>(
  db: Db,
  commandId: string,
  mutate: (tx: Db) => Promise<T>,
): Promise<T> {
  const current = await getCommand(db, commandId);

  if (!current || !["session.create", "session.prompt"].includes(current.kind))
    return mutate(db);
  const [owner] = await db
    .select({ admission: runs.taskAdmissionSnapshot })
    .from(runs)
    .where(eq(runs.id, current.runId));

  if (owner?.admission?.version !== 3) return mutate(db);

  return db.transaction(async (tx) => {
    await lockConsensusDraftCommandHierarchy(tx, current.runId);

    return mutate(tx);
  });
}

export async function casTransition(
  db: Db,
  id: string,
  from: readonly CommandState[],
  attempts: number | null,
  patch: PgUpdateSetSource<typeof executionCommands>,
  opts: TransitionOptions = {},
): Promise<TransitionResult> {
  const outbound =
    patch.state === "queued" ||
    patch.state === "delivering" ||
    typeof patch.state === "object" ||
    (patch.state === undefined &&
      (patch.attempts !== undefined || patch.maxAttempts !== undefined));

  return outbound
    ? withOutboundCommandMutation(db, id, (tx) =>
        applyCommandTransition(tx, id, from, attempts, patch, opts),
      )
    : applyCommandTransition(db, id, from, attempts, patch, opts);
}

async function applyCommandTransition(
  db: Db,
  id: string,
  from: readonly CommandState[],
  attempts: number | null,
  patch: PgUpdateSetSource<typeof executionCommands>,
  opts: TransitionOptions = {},
): Promise<TransitionResult> {
  const now = opts.now ?? new Date();
  const predicate = [
    eq(executionCommands.id, id),
    inArray(executionCommands.state, [...from]),
  ];

  if (attempts !== null)
    predicate.push(eq(executionCommands.attempts, attempts));
  if (opts.where) predicate.push(opts.where);

  const rows = await db
    .update(executionCommands)
    .set({
      ...patch,
      updatedAt: now,
    })
    .where(and(...predicate))
    .returning();

  const logger = opts.logger ?? defaultLog;
  if (rows.length > 0) {
    if (logger.isLevelEnabled?.("debug") !== false)
      (await runLogger(db, rows[0].runId, logger)).debug(
        {
          commandId: id,
          from,
          to: patch.state ?? rows[0].state,
          attempt: rows[0].attempts,
        },
        "command-transition",
      );

    return { changed: true, row: rows[0] };
  }

  const current = await getCommand(db, id);

  const lateLogger = current
    ? await runLogger(db, current.runId, logger)
    : redactPrivateLogger(logger);
  lateLogger.warn(
    {
      commandId: id,
      expectedFrom: from,
      expectedAttempts: attempts,
      state: current?.state ?? null,
      attempts: current?.attempts ?? null,
      terminal: current ? isTerminalCommandState(current.state) : null,
    },
    "command-late-signal",
  );

  return { changed: false, row: current };
}

export async function claimDelivering(
  db: Db,
  id: string,
  expectedAttempts: number,
  opts: TransitionOptions = {},
): Promise<TransitionResult> {
  const now = opts.now ?? new Date();

  return casTransition(
    db,
    id,
    ["queued"],
    expectedAttempts,
    {
      state: "delivering",
      attempts: expectedAttempts + 1,
      deliveringSince: now,
      nextAttemptAt: null,
      // Move `not_sent` to `dispatching` on claim so no in-flight attempt
      // can satisfy `wasProvenUnsent()` while a transport request may cross
      // the wire, while preserving `unknown` / `reconciliation_required`.
      transportState:
        opts.transportState ??
        sql`CASE WHEN ${executionCommands.transportState} = 'not_sent' THEN 'dispatching' ELSE ${executionCommands.transportState} END`,
    },
    { ...opts, now },
  );
}

/** Prompt transport has its own budget: exhaustion keeps the execution open.
 * The CASE expressions preserve independently acknowledged canonical evidence.
 */
export async function recordUnknownPromptAdmission(
  db: Db,
  id: string,
  attempts: number,
  nextAttemptAt: Date,
  transportState: "unknown" | "reconciliation_required",
  opts: TransitionOptions = {},
): Promise<TransitionResult> {
  return casTransition(
    db,
    id,
    [...OPEN_COMMAND_STATES],
    attempts,
    {
      state: sql`CASE WHEN ${executionCommands.state} = 'accepted' THEN 'accepted' ELSE 'queued' END`,
      transportState: sql`CASE WHEN ${executionCommands.transportState} = 'acknowledged' THEN 'acknowledged' ELSE ${transportState} END`,
      nextAttemptAt,
      deliveringSince: null,
    },
    opts,
  );
}

/** An authorized repair opens one additional outbound budget for the same
 * immutable operation. Attempts remain cumulative; concurrent/stale repair
 * requests cannot reset the budget or rearm acknowledged evidence.
 */
export async function rearmPromptAdmission(
  db: Db,
  input: {
    commandId: string;
    requestSha256: string;
    expectedAttempts: number;
    expectedMaxAttempts: number;
  },
  opts: TransitionOptions = {},
): Promise<TransitionResult> {
  if (
    !Number.isInteger(input.expectedAttempts) ||
    input.expectedAttempts < 0 ||
    !Number.isInteger(input.expectedMaxAttempts) ||
    input.expectedMaxAttempts < 1 ||
    input.expectedAttempts > input.expectedMaxAttempts ||
    input.expectedMaxAttempts > 2_147_483_644
  )
    throw new MaisterError(
      "PRECONDITION",
      "prompt rearm requires the observed delivery budget",
    );
  const at = opts.now ?? new Date();
  const [row] = await withOutboundCommandMutation(
    db,
    input.commandId,
    async (tx) =>
      tx
        .update(executionCommands)
        .set({
          state: "queued",
          transportState: "unknown",
          maxAttempts: input.expectedMaxAttempts + 3,
          nextAttemptAt: at,
          deliveringSince: null,
          updatedAt: at,
        })
        .where(
          and(
            eq(executionCommands.id, input.commandId),
            eq(executionCommands.kind, "session.prompt"),
            eq(executionCommands.requestSchema, "maister.command.request.v2"),
            eq(executionCommands.requestSha256, input.requestSha256),
            eq(executionCommands.attempts, input.expectedAttempts),
            eq(executionCommands.maxAttempts, input.expectedMaxAttempts),
            eq(executionCommands.transportState, "reconciliation_required"),
            eq(executionCommands.state, "queued"),
            sql`${executionCommands.receiptEvidence} IS NULL AND ${executionCommands.terminalEventId} IS NULL
      AND ${executionCommands.acceptedAt} IS NULL AND ${executionCommands.applicationError} IS NULL`,
          ),
        )
        .returning(),
  );

  const current = row ?? (await getCommand(db, input.commandId));
  const logger = opts.logger ?? defaultLog;
  const rowLogger = current
    ? await runLogger(db, current.runId, logger)
    : redactPrivateLogger(logger);
  rowLogger.info(
    {
      commandId: input.commandId,
      requestSha256: input.requestSha256,
      expectedAttempts: input.expectedAttempts,
      expectedMaxAttempts: input.expectedMaxAttempts,
      changed: Boolean(row),
      maxAttempts: row?.maxAttempts,
    },
    "prompt-admission-rearmed",
  );

  return {
    changed: Boolean(row),
    row: current,
  };
}

// Recovery preserves the attempt count. A proven admission miss may requeue;
// permission replay also may requeue after verifying the complete persisted
// selection, since the host deduplicates that exact request under its old ID.
export async function requeueDelivering(
  db: Db,
  id: string,
  opts: TransitionOptions = {},
): Promise<TransitionResult> {
  const now = opts.now ?? new Date();

  return casTransition(
    db,
    id,
    ["delivering"],
    null,
    {
      state: "queued",
      deliveringSince: null,
      nextAttemptAt: null,
      // Never leave an in-flight `dispatching` marker on a requeued row;
      // coerce unproved `dispatching` to `unknown` unless the caller supplies
      // explicit transport evidence (e.g. `not_sent` after reachable 404).
      transportState:
        opts.transportState ??
        sql`CASE WHEN ${executionCommands.transportState} = 'dispatching' THEN 'unknown' ELSE ${executionCommands.transportState} END`,
    },
    { ...opts, now },
  );
}

export async function markAccepted(
  db: Db,
  id: string,
  attempts: number | null,
  opts: TransitionOptions = {},
): Promise<TransitionResult> {
  const now = opts.now ?? new Date();

  return casTransition(
    db,
    id,
    ["delivering"],
    attempts,
    {
      state: "accepted",
      acceptedAt: now,
      transportState: "acknowledged",
      nextAttemptAt: null,
    },
    { ...opts, now },
  );
}

export async function markSucceeded(
  db: Db,
  id: string,
  attempts: number | null,
  result: Record<string, unknown> | null,
  opts: TransitionOptions = {},
): Promise<TransitionResult> {
  const now = opts.now ?? new Date();

  return casTransition(
    db,
    id,
    ["delivering", "accepted"],
    attempts,
    {
      state: "succeeded",
      completedAt: now,
      result,
      // Every command transitioning from delivering/accepted into succeeded
      // was acknowledged by the host; leaving `dispatching` would falsely
      // block fresh_qualification retries.
      transportState: opts.transportState ?? "acknowledged",
    },
    { ...opts, now },
  );
}

export async function markFailed(
  db: Db,
  id: string,
  attempts: number | null,
  error: Record<string, unknown>,
  opts: TransitionOptions = {},
): Promise<TransitionResult> {
  const now = opts.now ?? new Date();

  return casTransition(
    db,
    id,
    [...OPEN_COMMAND_STATES],
    attempts,
    {
      state: "failed",
      completedAt: now,
      lastError: error,
      // A terminal failed command must never retain in-flight `dispatching`.
      transportState:
        opts.transportState ??
        sql`CASE WHEN ${executionCommands.transportState} = 'dispatching' THEN 'reconciliation_required' ELSE ${executionCommands.transportState} END`,
    },
    { ...opts, now },
  );
}

export async function markFenced(
  db: Db,
  id: string,
  attempts: number | null,
  error: Record<string, unknown>,
  opts: TransitionOptions = {},
): Promise<TransitionResult> {
  const now = opts.now ?? new Date();

  return casTransition(
    db,
    id,
    [...OPEN_COMMAND_STATES],
    attempts,
    {
      state: "fenced",
      completedAt: now,
      lastError: error,
      // A terminal fenced command must never retain in-flight `dispatching`.
      transportState:
        opts.transportState ??
        sql`CASE WHEN ${executionCommands.transportState} = 'dispatching' THEN 'reconciliation_required' ELSE ${executionCommands.transportState} END`,
    },
    { ...opts, now },
  );
}

// Unknown-outcome failure: back to `queued` with a backoff stamp while the
// per-kind budget allows another attempt with the SAME command id; `failed`
// once it is exhausted.
export async function failRetryable(
  db: Db,
  id: string,
  attempts: number,
  error: Record<string, unknown>,
  backoff: { nextAttemptAt: Date },
  opts: TransitionOptions = {},
): Promise<TransitionResult & { exhausted: boolean }> {
  const current = await getCommand(db, id);

  if (!current) return { changed: false, row: null, exhausted: false };

  if (attempts >= current.maxAttempts) {
    const failed = await markFailed(db, id, attempts, error, {
      ...opts,
      transportState: opts.transportState ?? "reconciliation_required",
    });

    return { ...failed, exhausted: true };
  }

  const now = opts.now ?? new Date();
  const transportState =
    opts.transportState ??
    (current.transportState === "reconciliation_required"
      ? "reconciliation_required"
      : "unknown");
  const result = await casTransition(
    db,
    id,
    ["delivering"],
    attempts,
    {
      state: "queued",
      nextAttemptAt: backoff.nextAttemptAt,
      deliveringSince: null,
      lastError: error,
      transportState,
    },
    { ...opts, now },
  );

  return { ...result, exhausted: false };
}

export type OpenCommandsCursor = { createdAt: Date; id: string };

export const OPEN_COMMANDS_PAGE_SIZE = 500;

// One page of open rows in `(created_at, id)` order; `after` continues from the
// last row of the previous page so a recovery pass reaches every open row no
// matter how many stay open.
export async function loadOpenCommands(
  db: Db,
  opts: { limit?: number; after?: OpenCommandsCursor } = {},
): Promise<ExecutionCommand[]> {
  const predicate = [
    inArray(executionCommands.state, [...OPEN_COMMAND_STATES]),
  ];

  if (opts.after) {
    predicate.push(
      or(
        gt(executionCommands.createdAt, opts.after.createdAt),
        and(
          eq(executionCommands.createdAt, opts.after.createdAt),
          gt(executionCommands.id, opts.after.id),
        ),
      )!,
    );
  }

  return db
    .select()
    .from(executionCommands)
    .where(and(...predicate))
    .orderBy(asc(executionCommands.createdAt), asc(executionCommands.id))
    .limit(opts.limit ?? OPEN_COMMANDS_PAGE_SIZE);
}

export async function listCommandsForRun(
  db: Db,
  runId: string,
): Promise<ExecutionCommand[]> {
  return db
    .select()
    .from(executionCommands)
    .where(eq(executionCommands.runId, runId))
    .orderBy(asc(executionCommands.createdAt));
}
