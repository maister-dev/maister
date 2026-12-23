import type { DatabaseSync } from "node:sqlite";
import type { Logger } from "pino";
import type { OutboxBudgetSnapshot } from "../outbox-budget";
import type { RuntimeLimits } from "../runtime-limits";
import type { HostProcessContext } from "../session-process-context";
import type { createSqliteStorage } from "../sqlite-storage";
import type { AppendRuntimeEventInput, HostRuntimeEventRow } from "./types";

import {
  outboxBudgetSnapshot,
  outboxPressureEpisode,
  refreshOutboxBudget,
  retainedAtThreshold,
} from "../outbox-budget";
import { assertStoredOutboxFits } from "../outbox-budget";
import {
  refreshRuntimeFileBudget,
  runtimeFileBudgetSnapshot,
} from "../runtime-file-budget";
import { sqliteControlHeadroomBytes } from "../runtime-limits";

import {
  HOST_KEY_PATTERN,
  HostKeyConflictError,
  HostRuntimeEventError,
  mintHostKey,
} from "./types";

export type SqliteStorageHandle = ReturnType<typeof createSqliteStorage>;

export type HostStateContext = Readonly<{
  db: DatabaseSync;
  storage: SqliteStorageHandle;
  limits: RuntimeLimits;
  hostKey: string;
  bootId: string;
  storeId: string;
  stateDirReal: string | null;
  processContext: HostProcessContext;
  log: Logger | undefined;
  now: () => Date;
  physicalReservationBytes: (
    budget: OutboxBudgetSnapshot,
    additionalBytes: number,
  ) => number;
  physicalCapacityAvailable: (
    budget: OutboxBudgetSnapshot,
    additionalBytes: number,
  ) => boolean;
  canAdmitPhysical: (additionalBytes?: number) => boolean;
  assertPhysicalAdmission: () => void;
  constrained: (budget: OutboxBudgetSnapshot, filePressure: boolean) => boolean;
  observeCapacity: () => OutboxBudgetSnapshot;
  notifyCapacity: () => void;
  subscribeRuntimeCapacity: (
    listener: (snapshot: OutboxBudgetSnapshot) => void,
  ) => () => void;
  notifyRuntimeEventListeners: (event: HostRuntimeEventRow) => void;
  subscribeRuntimeEvents: (
    listener: (event: HostRuntimeEventRow) => void,
  ) => () => void;
}>;

export function withImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();

    db.exec("COMMIT");

    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function withRuntimeFileWrite<T>(
  ctx: HostStateContext,
  operation: () => T,
): T {
  return ctx.storage.write(() => {
    const result = withImmediateTransaction(ctx.db, operation);

    ctx.notifyCapacity();

    return result;
  });
}

export function sumBudgetPartitions(budget: OutboxBudgetSnapshot): {
  unacknowledgedCount: number;
  unacknowledgedBytes: number;
  retainedCount: number;
  retainedBytes: number;
} {
  const partitions = [budget.regular, budget.control, budget.emergency];

  return {
    unacknowledgedCount: partitions.reduce(
      (sum, item) => sum + item.unacknowledgedCount,
      0,
    ),
    unacknowledgedBytes: partitions.reduce(
      (sum, item) => sum + item.unacknowledgedBytes,
      0,
    ),
    retainedCount: partitions.reduce(
      (sum, item) => sum + item.retainedCount,
      0,
    ),
    retainedBytes: partitions.reduce(
      (sum, item) => sum + item.retainedBytes,
      0,
    ),
  };
}

function estimatePayloadBytes(value: unknown, depth = 0): number {
  if (depth > 16 || value === null || value === undefined) return 8;
  if (typeof value === "string") return value.length * 2 + 2;
  if (typeof value === "number" || typeof value === "boolean") return 16;
  if (Array.isArray(value)) {
    let total = 2;

    for (let i = 0; i < value.length && i < 256; i += 1) {
      total += estimatePayloadBytes(value[i], depth + 1) + 1;
    }

    return total;
  }
  if (typeof value === "object") {
    let total = 2;
    let count = 0;

    for (const [k, v] of Object.entries(value)) {
      if (count >= 256) break;
      count += 1;
      total += k.length + 4 + estimatePayloadBytes(v, depth + 1);
    }

    return total;
  }

  return 16;
}

export function estimateRuntimeEventBytes(
  inputs: readonly AppendRuntimeEventInput[],
): number {
  let total = 0;

  for (const item of inputs) {
    total += 512 + estimatePayloadBytes(item.draft.payload);
  }

  return total;
}

export function createHostStateContext(input: {
  db: DatabaseSync;
  storage: SqliteStorageHandle;
  limits: RuntimeLimits;
  hostKey: string;
  bootId: string;
  storeId: string;
  stateDirReal: string | null;
  processContext: HostProcessContext;
  log: Logger | undefined;
  now: () => Date;
}): HostStateContext {
  const { db, storage, limits, log, now } = input;
  const physicalControlReserve = sqliteControlHeadroomBytes(limits);

  const physicalReservationBytes = (
    budget: OutboxBudgetSnapshot,
    additionalBytes: number,
  ): number =>
    physicalControlReserve +
    budget.reservedRegularBytes * 2 +
    budget.reservedRegularRows * 16 * 1024 +
    additionalBytes;

  const physicalCapacityAvailable = (
    budget: OutboxBudgetSnapshot,
    additionalBytes: number,
  ): boolean =>
    storage.canAdmit(physicalReservationBytes(budget, additionalBytes));

  const canAdmitPhysical = (additionalBytes = 0): boolean =>
    physicalCapacityAvailable(outboxBudgetSnapshot(db), additionalBytes);

  const assertPhysicalAdmission = (): void => {
    if (!storage.available())
      throw new HostRuntimeEventError(
        "runtime_storage_unavailable",
        "runtime storage requires repair before admission resumes",
      );
    if (!canAdmitPhysical())
      throw new HostRuntimeEventError(
        "event_outbox_physical_limit",
        "physical runtime state capacity is reserved for admitted producer work",
      );
  };

  // The OR'd "constrained" bit funds completions and teardown from producer
  // wallets and drains output on teardown. It is NOT the manager-facing
  // pressure (`stream.pressured`, unACKed only — ADR-183): retained rows at
  // soft, file pressure and physical headroom constrain funding too.
  const constrained = (
    budget: OutboxBudgetSnapshot,
    filePressure: boolean,
  ): boolean =>
    budget.pressured ||
    retainedAtThreshold(
      budget.regular,
      limits.eventSoftBytes,
      limits.eventSoftRows,
    ) ||
    filePressure ||
    !physicalCapacityAvailable(budget, 0);

  const capacityListeners = new Set<(snapshot: OutboxBudgetSnapshot) => void>();
  const runtimeEventListeners = new Set<(event: HostRuntimeEventRow) => void>();
  // A flip can commit inside any admission transaction (or roll back with a
  // refused one), so the change is logged from the durable row after each
  // commit rather than at the write.
  let observedPressure = outboxPressureEpisode(db);
  let observedFilePressure = runtimeFileBudgetSnapshot(db).pressured;

  // Refreshes and logs the pressure state after a commit; wakes nobody.
  const observeCapacity = (): OutboxBudgetSnapshot => {
    const logical = refreshOutboxBudget(db, limits, now().getTime());
    const fileBudget = refreshRuntimeFileBudget(db, limits);

    if (observedFilePressure !== fileBudget.pressured)
      log?.info(fileBudget, "runtime-file-pressure-changed");
    observedFilePressure = fileBudget.pressured;
    const snapshot = {
      ...logical,
      pressured: constrained(logical, fileBudget.pressured),
    };
    const episode = outboxPressureEpisode(db);

    if (
      episode.pressured !== observedPressure.pressured ||
      episode.episodes !== observedPressure.episodes
    ) {
      const totals = sumBudgetPartitions(logical);

      log?.info(
        {
          pressured: episode.pressured,
          unacknowledgedCount: totals.unacknowledgedCount,
          unacknowledgedBytes: totals.unacknowledgedBytes,
          retainedCount: totals.retainedCount,
          episodes: episode.episodes,
        },
        "outbox-pressure-changed",
      );
    }
    observedPressure = episode;

    return snapshot;
  };

  const notifyCapacity = (): void => {
    const snapshot = observeCapacity();

    for (const listener of capacityListeners) {
      try {
        listener(snapshot);
      } catch (error) {
        log?.warn({ err: error }, "runtime-event-capacity-listener-failed");
      }
    }
  };

  const notifyRuntimeEventListeners = (event: HostRuntimeEventRow): void => {
    for (const listener of runtimeEventListeners) {
      try {
        listener(event);
      } catch (error) {
        log?.warn(
          { eventId: event.eventId, sequence: event.sequence, err: error },
          "runtime-event-listener-failed",
        );
      }
    }
  };

  return {
    ...input,
    physicalReservationBytes,
    physicalCapacityAvailable,
    canAdmitPhysical,
    assertPhysicalAdmission,
    constrained,
    observeCapacity,
    notifyCapacity,
    subscribeRuntimeCapacity(listener) {
      capacityListeners.add(listener);

      return () => capacityListeners.delete(listener);
    },
    notifyRuntimeEventListeners,
    subscribeRuntimeEvents(listener) {
      runtimeEventListeners.add(listener);

      return () => runtimeEventListeners.delete(listener);
    },
  };
}

export function resolveOrMintHostKey(
  db: DatabaseSync,
  pinnedKey: string | undefined,
  now: () => Date,
): string {
  const identityRow = db
    .prepare("SELECT host_key FROM host_identity WHERE id = 1")
    .get() as { host_key: string } | undefined;
  const pinned = pinnedKey?.trim() || undefined;

  if (pinned && !HOST_KEY_PATTERN.test(pinned)) {
    db.close();
    throw new Error(
      "MAISTER_EXECUTION_HOST_KEY must match ^[A-Za-z0-9_-]{8,64}$",
    );
  }
  if (identityRow) {
    if (pinned && pinned !== identityRow.host_key) {
      db.close();
      throw new HostKeyConflictError(identityRow.host_key, pinned);
    }

    return identityRow.host_key;
  }
  const hostKey = pinned ?? mintHostKey();

  db.prepare(
    "INSERT INTO host_identity (id, host_key, created_at) VALUES (1, ?, ?)",
  ).run(hostKey, now().toISOString());

  return hostKey;
}

export function runStartupAudits(
  db: DatabaseSync,
  limits: RuntimeLimits,
  auditRuntimeEventState: (db: DatabaseSync) => void,
  auditRuntimeFileBudget: (db: DatabaseSync, limits: RuntimeLimits) => void,
): void {
  try {
    auditRuntimeEventState(db);
    assertStoredOutboxFits(db, limits);
    auditRuntimeFileBudget(db, limits);
  } catch (error) {
    db.close();
    if (error instanceof HostRuntimeEventError) throw error;
    throw new HostRuntimeEventError(
      "stream_corrupt",
      `runtime event outbox startup audit failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
