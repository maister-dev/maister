import "server-only";

import type { ExecutionCommand, ExecutionHost } from "@/lib/db/schema";
import type { Db, ExecutionDbTransaction } from "./db";
import type { SQL } from "drizzle-orm";

import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  boundClaimedIsolationRetirementLocks,
  readIsolationReceiptStore,
} from "./isolation-retirement";
import {
  EXECUTION_HOST_PERMANENTLY_LOST,
  TERMINAL_COMMAND_STATES,
} from "./types";

import { pgErrorOf } from "@/lib/db/pg-error";
import {
  executionAssignments as assignments,
  executionCommands as commands,
  executionHosts as hosts,
  executionIsolationBindings as bindings,
  operationalCleanupProgress as progress,
  runs,
  runSessionIncarnations as incarnations,
} from "@/lib/db/schema";

const logger = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "isolation-retirement-claims" });

const DISCOVERY_PAGE_SIZE = 64;
const HOST_PAGE_SIZE = 4;
const STORE_LOOKUP_CONCURRENCY = 8;
const RECEIPT_BATCH_SIZE = 32;
const CLAIM_LEASE_MS = 60_000;
const CURSOR_NAMESPACE = "execution-isolation-retirement:";
const unresolvedCommandBinding = sql`${bindings.commandId} IS NOT NULL AND ${bindings.state} <> 'retired'`;

const bindingCursor = z.object({
  runId: z.string(),
  assignmentId: z.string(),
  id: z.string(),
});
const dueCursor = z.object({
  storeId: z.string(),
  at: z.string(),
  id: z.string(),
});

type CursorPage<Row> = Readonly<{ rows: readonly Row[]; next: string | null }>;
type TerminalIsolationCandidate = Readonly<{
  bindingId: string;
  hostKey: string;
  hostStoreId: string;
  nextRetryAt: Date | null;
  command: ExecutionCommand;
}>;
export type TerminalIsolationClaim = TerminalIsolationCandidate &
  Readonly<{ claimToken: string }>;
type ReceiptStore = Readonly<{
  hostId: string;
  hostKey: string;
  storeId: string;
}>;

async function withCursor<Row>(
  db: Db,
  key: string,
  page: (
    tx: ExecutionDbTransaction,
    after: string | null,
  ) => Promise<CursorPage<Row>>,
): Promise<readonly Row[]> {
  const id = `${CURSOR_NAMESPACE}${key}`;

  try {
    return await db.transaction(async (tx) => {
      // Initializing a cursor may encounter another transaction's first insert.
      await boundClaimedIsolationRetirementLocks(tx);
      await tx.insert(progress).values({ id }).onConflictDoNothing();
      const [cursor] = await tx
        .select({ after: progress.cursorId })
        .from(progress)
        .where(eq(progress.id, id))
        .for("update", { skipLocked: true });

      if (!cursor) return [];

      const result = await page(tx, cursor.after);

      if (result.next !== cursor.after) {
        await tx
          .update(progress)
          .set({ cursorId: result.next, updatedAt: sql`clock_timestamp()` })
          .where(eq(progress.id, id));
      }

      return result.rows;
    });
  } catch (error) {
    if (pgErrorOf(error)?.code !== "55P03") throw error;

    logger.warn(
      { cursor: id },
      "session-isolation-retirement-cursor-lock-timeout",
    );

    return [];
  }
}

async function lockEligibleBindings(
  tx: ExecutionDbTransaction,
  ids: readonly string[],
  timing: SQL,
): Promise<readonly TerminalIsolationCandidate[]> {
  if (ids.length === 0) return [];

  return tx
    .select({
      bindingId: bindings.id,
      hostKey: bindings.hostKey,
      hostStoreId: bindings.hostStoreId,
      nextRetryAt: bindings.nextRetryAt,
      command: commands,
    })
    .from(bindings)
    .innerJoin(commands, eq(commands.id, bindings.commandId))
    .innerJoin(hosts, eq(hosts.id, bindings.executionHostId))
    .innerJoin(runs, eq(runs.id, bindings.runId))
    .innerJoin(assignments, eq(assignments.id, bindings.assignmentId))
    .leftJoin(incarnations, eq(incarnations.id, bindings.incarnationId))
    .where(
      and(
        inArray(bindings.id, ids),
        eq(bindings.ownerKind, "acp_session"),
        eq(commands.kind, "session.create"),
        inArray(commands.state, [...TERMINAL_COMMAND_STATES]),
        sql`${bindings.state} <> 'retired'
        AND (${bindings.claimToken} IS NULL OR ${bindings.claimExpiresAt} <= clock_timestamp())
        AND ${hosts.readinessReason} IS DISTINCT FROM ${EXECUTION_HOST_PERMANENTLY_LOST}`,
        timing,
      ),
    )
    .for("update", { of: bindings, skipLocked: true });
}

async function discoverTerminalIsolationDue(
  db: Db,
  now: Date,
): Promise<readonly TerminalIsolationCandidate[]> {
  const at = sql`${now.toISOString()}::timestamptz`;

  return withCursor(db, "discovery", async (tx, after) => {
    const cursor =
      after === null ? null : bindingCursor.parse(JSON.parse(after));
    // Cap raw index entries before owner joins or lock filtering. Advance over
    // contended rows and revisit them on wrap, even if this page yields no work.
    const raw = await tx
      .select({
        id: bindings.id,
        runId: bindings.runId,
        assignmentId: bindings.assignmentId,
      })
      .from(bindings)
      .where(
        and(
          unresolvedCommandBinding,
          cursor === null
            ? undefined
            : sql`(${bindings.runId}, ${bindings.assignmentId}, ${bindings.id})
          > (${cursor.runId}, ${cursor.assignmentId}, ${cursor.id})`,
        ),
      )
      .orderBy(bindings.runId, bindings.assignmentId, bindings.id)
      .limit(DISCOVERY_PAGE_SIZE);
    const candidates = await lockEligibleBindings(
      tx,
      raw.map(({ id }) => id),
      sql`(
      ${bindings.nextRetryAt} <= ${at}
      OR (
        ${bindings.nextRetryAt} IS NULL AND ${bindings.state} <> 'held'
        AND (
          ${bindings.state} = 'retiring'
          OR ${bindings.stopRequestedAt} IS NOT NULL
          OR ${bindings.retryDeadlineAt} <= ${at}
          OR ${assignments.addressedStopRequestedAt} IS NOT NULL
          OR ${assignments.state} <> 'active'
          OR ${commands.state} IN ('failed', 'fenced')
          OR ${runs.status} IN ('Done', 'Failed', 'Crashed', 'Abandoned')
          OR ${incarnations.state} IN ('checkpointed', 'exited', 'crashed', 'lost', 'deleted')
          OR ${hosts.lastBootId} <> ${bindings.hostBootId}
        )
      )
    )`,
    );
    const firstDue = candidates
      .filter((row) => row.nextRetryAt === null)
      .map((row) => row.bindingId);

    if (firstDue.length > 0) {
      await tx
        .update(bindings)
        .set({ nextRetryAt: now })
        .where(
          and(inArray(bindings.id, firstDue), isNull(bindings.nextRetryAt)),
        );
    }

    return {
      rows: candidates,
      next:
        raw.length === DISCOVERY_PAGE_SIZE ? JSON.stringify(raw.at(-1)) : null,
    };
  });
}

async function nextHostPage(db: Db): Promise<readonly ExecutionHost[]> {
  return withCursor(db, "hosts", async (tx, after) => {
    const rows = await tx
      .select()
      .from(hosts)
      .where(after === null ? undefined : gt(hosts.id, after))
      .orderBy(hosts.id)
      .limit(HOST_PAGE_SIZE);

    return {
      rows,
      next: rows.length === HOST_PAGE_SIZE ? rows.at(-1)!.id : null,
    };
  });
}

async function currentReceiptStores(
  db: Db,
  hostPage: readonly ExecutionHost[],
  discovered: readonly TerminalIsolationCandidate[],
): Promise<ReadonlyMap<string, ReceiptStore>> {
  const known = new Set(hostPage.map(({ id }) => id));
  const remaining = [
    ...new Set(discovered.map(({ command }) => command.executionHostId)),
  ].filter((id) => !known.has(id));
  const additional =
    remaining.length > 0
      ? await db.select().from(hosts).where(inArray(hosts.id, remaining))
      : [];
  const active = [...hostPage, ...additional].filter(
    (host) =>
      !host.retiredAt &&
      host.readinessReason !== EXECUTION_HOST_PERMANENTLY_LOST,
  );
  const observed = new Map<string, ReceiptStore>();

  for (
    let start = 0;
    start < active.length;
    start += STORE_LOOKUP_CONCURRENCY
  ) {
    await Promise.all(
      active
        .slice(start, start + STORE_LOOKUP_CONCURRENCY)
        .map(async (host) => {
          const storeId = await readIsolationReceiptStore(db, host);

          if (storeId !== null)
            observed.set(host.id, {
              hostId: host.id,
              hostKey: host.hostKey,
              storeId,
            });
        }),
    );
  }

  return observed;
}

async function leaseBindings(
  tx: ExecutionDbTransaction,
  due: readonly TerminalIsolationCandidate[],
): Promise<readonly TerminalIsolationClaim[]> {
  if (due.length === 0) return [];
  const claimed = await tx
    .update(bindings)
    .set({
      claimToken: sql`gen_random_uuid()`,
      claimExpiresAt: sql`clock_timestamp() + ${CLAIM_LEASE_MS} * interval '1 millisecond'`,
    })
    .where(
      inArray(
        bindings.id,
        due.map(({ bindingId }) => bindingId),
      ),
    )
    .returning({ bindingId: bindings.id, claimToken: bindings.claimToken });
  const tokens = new Map(
    claimed.map(({ bindingId, claimToken }) => [bindingId, claimToken]),
  );

  return due.map((row) => {
    const claimToken = tokens.get(row.bindingId);

    if (!claimToken)
      throw new Error("The terminal isolation binding has no recovery claim");

    return { ...row, claimToken };
  });
}

async function claimTerminalIsolationDue(
  db: Db,
  store: ReceiptStore,
  now: Date,
  limit: number,
): Promise<readonly TerminalIsolationClaim[]> {
  const dueAt = sql`${bindings.nextRetryAt} <= ${now.toISOString()}::timestamptz`;

  return withCursor(db, `due:${store.hostId}`, async (tx, after) => {
    const cursor = after === null ? null : dueCursor.parse(JSON.parse(after));
    const raw = await tx
      .select({
        id: bindings.id,
        at: sql<string>`${bindings.nextRetryAt}::text`,
      })
      .from(bindings)
      .where(
        and(
          eq(bindings.ownerKind, "acp_session"),
          eq(bindings.executionHostId, store.hostId),
          eq(bindings.hostStoreId, store.storeId),
          sql`${bindings.state} <> 'retired' AND ${bindings.nextRetryAt} IS NOT NULL`,
          dueAt,
          cursor?.storeId === store.storeId
            ? sql`(${bindings.nextRetryAt}, ${bindings.id})
          > (${cursor.at}::timestamptz, ${cursor.id})`
            : undefined,
        ),
      )
      .orderBy(bindings.nextRetryAt, bindings.id)
      .limit(limit);
    const due = await lockEligibleBindings(
      tx,
      raw.map(({ id }) => id),
      sql`${dueAt}
      AND ${bindings.executionHostId} = ${store.hostId}
      AND ${bindings.hostStoreId} = ${store.storeId}
      AND ${bindings.hostKey} = ${store.hostKey}`,
    );
    const last = raw.at(-1);

    return {
      rows: await leaseBindings(tx, due),
      next:
        raw.length === limit && last
          ? JSON.stringify({ storeId: store.storeId, ...last })
          : null,
    };
  });
}

function matchesStore(
  row: TerminalIsolationCandidate,
  store: ReceiptStore | undefined,
): boolean {
  return store?.hostKey === row.hostKey && store.storeId === row.hostStoreId;
}

export async function claimTerminalIsolationRetirements(
  db: Db,
  now: Date,
): Promise<
  Readonly<{
    receiptClaims: readonly TerminalIsolationClaim[];
    unavailableClaims: readonly TerminalIsolationClaim[];
  }>
> {
  const [unresolved] = await db
    .select({ id: bindings.id })
    .from(bindings)
    .where(unresolvedCommandBinding)
    .orderBy(bindings.runId, bindings.assignmentId, bindings.id)
    .limit(1);

  if (!unresolved) return { receiptClaims: [], unavailableClaims: [] };

  const discovered = await discoverTerminalIsolationDue(db, now);
  const hostPage = await nextHostPage(db);
  const stores = await currentReceiptStores(db, hostPage, discovered);
  const selected = new Map<string, ReceiptStore>();

  for (const { id } of hostPage) {
    const store = stores.get(id);

    if (store) selected.set(id, store);
  }
  // Newly armed rows can use their exact pair in this sweep even if the
  // rotating registry page has yet to visit that host.
  for (const row of discovered) {
    if (selected.size >= HOST_PAGE_SIZE * 2) break;
    const id = row.command.executionHostId;
    const store = stores.get(id);

    if (row.nextRetryAt === null && store && matchesStore(row, store))
      selected.set(id, store);
  }
  const quota = Math.floor(RECEIPT_BATCH_SIZE / Math.max(1, selected.size));
  const receiptClaims: TerminalIsolationClaim[] = [];

  for (const store of selected.values()) {
    receiptClaims.push(
      ...(await claimTerminalIsolationDue(db, store, now, quota)),
    );
  }

  const unavailable = discovered.filter(
    (row) => !matchesStore(row, stores.get(row.command.executionHostId)),
  );
  const unavailableClaims =
    unavailable.length === 0
      ? []
      : await db.transaction(async (tx) => {
          const due = await lockEligibleBindings(
            tx,
            unavailable.map(({ bindingId }) => bindingId),
            sql`${bindings.nextRetryAt} <= ${now.toISOString()}::timestamptz`,
          );

          return leaseBindings(tx, due);
        });

  return { receiptClaims, unavailableClaims };
}

async function lockEligibleWorkspaceBindings(
  tx: ExecutionDbTransaction,
  ids: readonly string[],
  timing: SQL,
): Promise<readonly TerminalIsolationCandidate[]> {
  if (ids.length === 0) return [];

  return tx
    .select({
      bindingId: bindings.id,
      hostKey: bindings.hostKey,
      hostStoreId: bindings.hostStoreId,
      nextRetryAt: bindings.nextRetryAt,
      command: commands,
    })
    .from(bindings)
    .innerJoin(commands, eq(commands.id, bindings.commandId))
    .innerJoin(hosts, eq(hosts.id, bindings.executionHostId))
    .innerJoin(runs, eq(runs.id, bindings.runId))
    .innerJoin(assignments, eq(assignments.id, bindings.assignmentId))
    .where(
      and(
        inArray(bindings.id, ids),
        eq(bindings.ownerKind, "workspace_command"),
        eq(commands.kind, "workspace.run"),
        sql`NOT (${commands.state} = 'queued' AND ${commands.attempts} = 0)`,
        sql`${bindings.state} <> 'retired'
        AND (${bindings.claimToken} IS NULL OR ${bindings.claimExpiresAt} <= clock_timestamp())
        AND ${hosts.readinessReason} IS DISTINCT FROM ${EXECUTION_HOST_PERMANENTLY_LOST}`,
        timing,
      ),
    )
    .for("update", { of: bindings, skipLocked: true });
}

async function discoverWorkspaceIsolationDue(
  db: Db,
  now: Date,
): Promise<readonly TerminalIsolationCandidate[]> {
  const at = sql`${now.toISOString()}::timestamptz`;

  return withCursor(db, "workspace:discovery", async (tx, after) => {
    const cursor =
      after === null ? null : bindingCursor.parse(JSON.parse(after));
    const raw = await tx
      .select({
        id: bindings.id,
        runId: bindings.runId,
        assignmentId: bindings.assignmentId,
      })
      .from(bindings)
      .where(
        and(
          eq(bindings.ownerKind, "workspace_command"),
          unresolvedCommandBinding,
          cursor === null
            ? undefined
            : sql`(${bindings.runId}, ${bindings.assignmentId}, ${bindings.id})
          > (${cursor.runId}, ${cursor.assignmentId}, ${cursor.id})`,
        ),
      )
      .orderBy(bindings.runId, bindings.assignmentId, bindings.id)
      .limit(DISCOVERY_PAGE_SIZE);
    const candidates = await lockEligibleWorkspaceBindings(
      tx,
      raw.map(({ id }) => id),
      sql`(
      ${bindings.nextRetryAt} <= ${at}
      OR (
        ${bindings.nextRetryAt} IS NULL AND ${bindings.state} <> 'held'
        AND (
          ${bindings.state} = 'retiring'
          OR ${bindings.stopRequestedAt} IS NOT NULL
          OR ${bindings.retryDeadlineAt} <= ${at}
          OR ${commands.transportState} = 'reconciliation_required'
          OR ${assignments.addressedStopRequestedAt} IS NOT NULL
          OR ${assignments.state} <> 'active'
          OR ${commands.state} IN ('succeeded', 'failed', 'fenced')
          OR ${runs.status} IN ('Done', 'Failed', 'Crashed', 'Abandoned')
          OR ${hosts.lastBootId} <> ${bindings.hostBootId}
        )
      )
    )`,
    );
    const firstDue = candidates
      .filter((row) => row.nextRetryAt === null)
      .map((row) => row.bindingId);

    if (firstDue.length > 0) {
      await tx
        .update(bindings)
        .set({ nextRetryAt: now })
        .where(
          and(inArray(bindings.id, firstDue), isNull(bindings.nextRetryAt)),
        );
    }

    return {
      rows: candidates,
      next:
        raw.length === DISCOVERY_PAGE_SIZE ? JSON.stringify(raw.at(-1)) : null,
    };
  });
}

async function claimWorkspaceIsolationDue(
  db: Db,
  store: ReceiptStore,
  now: Date,
  limit: number,
): Promise<readonly TerminalIsolationClaim[]> {
  const dueAt = sql`${bindings.nextRetryAt} <= ${now.toISOString()}::timestamptz`;

  return withCursor(db, `workspace:due:${store.hostId}`, async (tx, after) => {
    const cursor = after === null ? null : dueCursor.parse(JSON.parse(after));
    const raw = await tx
      .select({
        id: bindings.id,
        at: sql<string>`${bindings.nextRetryAt}::text`,
      })
      .from(bindings)
      .where(
        and(
          eq(bindings.ownerKind, "workspace_command"),
          eq(bindings.executionHostId, store.hostId),
          eq(bindings.hostStoreId, store.storeId),
          sql`${bindings.state} <> 'retired' AND ${bindings.nextRetryAt} IS NOT NULL`,
          dueAt,
          cursor?.storeId === store.storeId
            ? sql`(${bindings.nextRetryAt}, ${bindings.id})
          > (${cursor.at}::timestamptz, ${cursor.id})`
            : undefined,
        ),
      )
      .orderBy(bindings.nextRetryAt, bindings.id)
      .limit(limit);
    const due = await lockEligibleWorkspaceBindings(
      tx,
      raw.map(({ id }) => id),
      sql`${dueAt}
      AND ${bindings.executionHostId} = ${store.hostId}
      AND ${bindings.hostStoreId} = ${store.storeId}
      AND ${bindings.hostKey} = ${store.hostKey}`,
    );
    const last = raw.at(-1);

    return {
      rows: await leaseBindings(tx, due),
      next:
        raw.length === limit && last
          ? JSON.stringify({ storeId: store.storeId, ...last })
          : null,
    };
  });
}

export async function claimWorkspaceIsolationRetirements(
  db: Db,
  now: Date,
): Promise<
  Readonly<{
    receiptClaims: readonly TerminalIsolationClaim[];
    unavailableClaims: readonly TerminalIsolationClaim[];
  }>
> {
  const [unresolved] = await db
    .select({ id: bindings.id })
    .from(bindings)
    .where(and(eq(bindings.ownerKind, "workspace_command"), unresolvedCommandBinding))
    .orderBy(bindings.runId, bindings.assignmentId, bindings.id)
    .limit(1);

  if (!unresolved) return { receiptClaims: [], unavailableClaims: [] };

  const discovered = await discoverWorkspaceIsolationDue(db, now);
  const hostPage = await withCursor(db, "workspace:hosts", async (tx, after) => {
    const rows = await tx
      .select()
      .from(hosts)
      .where(after === null ? undefined : gt(hosts.id, after))
      .orderBy(hosts.id)
      .limit(HOST_PAGE_SIZE);

    return {
      rows,
      next: rows.length === HOST_PAGE_SIZE ? rows.at(-1)!.id : null,
    };
  });
  const stores = await currentReceiptStores(db, hostPage, discovered);
  const selected = new Map<string, ReceiptStore>();

  for (const { id } of hostPage) {
    const store = stores.get(id);

    if (store) selected.set(id, store);
  }
  for (const row of discovered) {
    if (selected.size >= HOST_PAGE_SIZE * 2) break;
    const id = row.command.executionHostId;
    const store = stores.get(id);

    if (row.nextRetryAt === null && store && matchesStore(row, store))
      selected.set(id, store);
  }
  const quota = Math.floor(RECEIPT_BATCH_SIZE / Math.max(1, selected.size));
  const receiptClaims: TerminalIsolationClaim[] = [];

  for (const store of selected.values()) {
    receiptClaims.push(
      ...(await claimWorkspaceIsolationDue(db, store, now, quota)),
    );
  }

  const unavailable = discovered.filter(
    (row) => !matchesStore(row, stores.get(row.command.executionHostId)),
  );
  const unavailableClaims =
    unavailable.length === 0
      ? []
      : await db.transaction(async (tx) => {
          const due = await lockEligibleWorkspaceBindings(
            tx,
            unavailable.map(({ bindingId }) => bindingId),
            sql`${bindings.nextRetryAt} <= ${now.toISOString()}::timestamptz`,
          );

          return leaseBindings(tx, due);
        });

  return { receiptClaims, unavailableClaims };
}
