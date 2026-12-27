import type { DatabaseSync } from "node:sqlite";
import type { Logger } from "pino";
import type { RuntimeLimits } from "../runtime-limits";
import type { HostStateContext } from "./context";
import type {
  AppendRuntimeEventInput,
  HostRuntimeEventRow,
  HostState,
  OutboxEventInput,
  RuntimeEventHealthSnapshot,
  RuntimeEventHealthSnapshotDbRow,
  RuntimeEventOutboxStats,
  RuntimeEventPressureEpisode,
  RuntimeEventPruneMode,
} from "./types";

import { randomUUID } from "node:crypto";

import {
  recordRuntimeEventAck,
  RUNTIME_EVENT_ACK_TIMESTAMP_SQL,
} from "../outbox-ack";
import {
  FRAME_EVENT_ROWS,
  markProducerEnded,
  outboxBudgetSnapshot,
  outboxRefusesFrames,
  outboxRefusesNewWork,
  reserveFrameCapacity,
  spendEventCapacity,
} from "../outbox-budget";
import {
  producerIsStarting,
  reserveRuntimeFrameFiles,
  runtimeFileBudgetSnapshot,
} from "../runtime-file-budget";
import {
  buildRuntimeEventEnvelope,
  deterministicRuntimeEventId,
  MAX_RUNTIME_EVENT_BYTES,
  RuntimeEventWireEnvelopeSchema,
} from "../runtime-events";

import {
  estimateRuntimeEventBytes,
  sumBudgetPartitions,
  withImmediateTransaction,
} from "./context";
import {
  HostRuntimeEventError,
  RUNTIME_EVENT_HEALTH_SNAPSHOT_SQL,
} from "./types";

const MAX_HOST_EVENT_SEQUENCE = (1n << 63n) - 1n;
const HOST_EVENT_SEQUENCE_SORT_WIDTH = 20;

type RuntimeEventStreamDbRow = {
  stream_id: string;
  next_sequence: string;
  acknowledged_through: string | null;
  acknowledged_sort_key: string | null;
  replay_floor_sequence: string | null;
  replay_floor_sort_key: string | null;
};

type RuntimeEventOutboxDbRow = {
  stream_id: string;
  sequence: string;
  event_id: string;
  envelope_json: string;
  encoded_bytes: number;
  occurred_at: string;
  acknowledged_at: string | null;
  created_at: string;
};

function parseHostEventSequence(value: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(
      `runtime event sequence must be a canonical decimal integer: ${value}`,
    );
  }

  const sequence = BigInt(value);

  if (sequence > MAX_HOST_EVENT_SEQUENCE) {
    throw new Error(
      `runtime event sequence exceeds the host counter limit: ${value}`,
    );
  }

  return sequence;
}

function hostEventSequenceSortKey(sequence: bigint): string {
  // The only internal negative value is the pre-first-event acknowledgement
  // sentinel. '-' sorts before the decimal digits under SQLite BINARY collation.
  if (sequence === -1n) return "-".padEnd(HOST_EVENT_SEQUENCE_SORT_WIDTH, "0");
  if (sequence < 0n || sequence > MAX_HOST_EVENT_SEQUENCE) {
    throw new Error(
      `runtime event sequence cannot be sorted: ${sequence.toString()}`,
    );
  }

  return sequence.toString().padStart(HOST_EVENT_SEQUENCE_SORT_WIDTH, "0");
}

function validateRuntimeEventLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50_000) {
    throw new Error(
      "runtime event replay limit must be an integer between 1 and 50000",
    );
  }

  return limit;
}

function toHostRuntimeEventRow(
  row: RuntimeEventOutboxDbRow,
): HostRuntimeEventRow {
  return {
    streamId: row.stream_id,
    sequence: row.sequence,
    eventId: row.event_id,
    envelope: JSON.parse(row.envelope_json) as Record<string, unknown>,
    encodedBytes: Number(row.encoded_bytes),
    occurredAt: row.occurred_at,
    acknowledgedAt: row.acknowledged_at,
    createdAt: row.created_at,
  };
}

export function runtimeEventPage(
  db: DatabaseSync,
  streamId: string,
  afterSortKey: string | null,
  limit: number,
  throughSortKey: string | null = null,
): HostRuntimeEventRow[] {
  // Sort keys are fixed-width decimals, so "~" bounds every real key.
  const candidates = db
    .prepare(
      `SELECT sequence_sort_key, encoded_bytes FROM runtime_event_outbox
    WHERE stream_id = ? AND sequence_sort_key > ? AND sequence_sort_key <= ?
    ORDER BY sequence_sort_key ASC LIMIT ?`,
    )
    .all(
      streamId,
      afterSortKey ?? "",
      throughSortKey ?? "~",
      Math.min(limit, 500),
    ) as Array<{
    sequence_sort_key: string;
    encoded_bytes: number;
  }>;
  let bytes = 0;
  let through: string | null = null;

  for (const row of candidates) {
    if (row.encoded_bytes > MAX_RUNTIME_EVENT_BYTES || row.encoded_bytes < 1) {
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "runtime event replay length is invalid",
      );
    }
    if (bytes + row.encoded_bytes > MAX_RUNTIME_EVENT_BYTES) break;
    bytes += row.encoded_bytes;
    through = row.sequence_sort_key;
  }
  if (through === null) return [];
  const rows = db
    .prepare(
      `SELECT stream_id, sequence, event_id, envelope_json, encoded_bytes, occurred_at,
      ${RUNTIME_EVENT_ACK_TIMESTAMP_SQL} AS acknowledged_at, created_at FROM runtime_event_outbox e
    WHERE stream_id = ? AND sequence_sort_key > ? AND sequence_sort_key <= ? ORDER BY sequence_sort_key ASC`,
    )
    .all(streamId, afterSortKey ?? "", through) as RuntimeEventOutboxDbRow[];

  return rows.map(toHostRuntimeEventRow);
}

function runtimeEventStreams(db: DatabaseSync): RuntimeEventStreamDbRow[] {
  return db
    .prepare(
      `SELECT stream_id, next_sequence, acknowledged_through, acknowledged_sort_key,
              replay_floor_sequence, replay_floor_sort_key
       FROM runtime_event_streams ORDER BY created_at ASC`,
    )
    .all() as RuntimeEventStreamDbRow[];
}

function getRuntimeEventStream(
  db: DatabaseSync,
  streamId: string,
): RuntimeEventStreamDbRow {
  const streams = runtimeEventStreams(db);

  if (streams.length !== 1 || streams[0]?.stream_id !== streamId) {
    throw new HostRuntimeEventError(
      "stream_identity_conflict",
      `runtime event stream ${streamId} is not the current host stream`,
    );
  }

  return streams[0];
}

function findRuntimeEventStream(
  db: DatabaseSync,
): RuntimeEventStreamDbRow | undefined {
  const existing = runtimeEventStreams(db);

  if (existing.length > 1) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "execution host has more than one runtime event stream",
    );
  }

  return existing[0];
}

export function ensureRuntimeEventStreamInTransaction(
  db: DatabaseSync,
  now: () => Date,
): RuntimeEventStreamDbRow {
  const existing = findRuntimeEventStream(db);

  if (existing) return existing;

  const streamId = randomUUID();
  const createdAt = now().toISOString();

  db.prepare(
    `INSERT INTO runtime_event_streams
       (stream_id, next_sequence, acknowledged_through, acknowledged_sort_key,
        replay_floor_sequence, replay_floor_sort_key, created_at, updated_at)
     VALUES (?, '0', NULL, NULL, NULL, NULL, ?, ?)`,
  ).run(streamId, createdAt, createdAt);

  return getRuntimeEventStream(db, streamId);
}

function ensureRuntimeEventStream(
  ctx: HostStateContext,
): RuntimeEventStreamDbRow {
  const { db, storage, now } = ctx;

  // Existing streams remain readable after a storage failure. Only a missing
  // identity needs write headroom and a second lookup under the writer lock.
  return (
    findRuntimeEventStream(db) ??
    storage.write(() =>
      withImmediateTransaction(db, () =>
        ensureRuntimeEventStreamInTransaction(db, now),
      ),
    )
  );
}

export function runtimeEventOutboxStats(
  db: DatabaseSync,
  streamId: string,
): RuntimeEventOutboxStats {
  const stream = getRuntimeEventStream(db, streamId);
  const budget = outboxBudgetSnapshot(db);
  const totals = sumBudgetPartitions(budget);

  return {
    budget,
    streamId,
    acknowledgedThrough: stream.acknowledged_through,
    replayFloor: stream.replay_floor_sequence,
    ...totals,
  };
}

function runtimeEventPressureEpisode(
  row: RuntimeEventHealthSnapshotDbRow,
  streamId: string,
): RuntimeEventPressureEpisode | null {
  if (row.pressured !== 1) return null;
  if (
    row.since_ms === null ||
    row.unacknowledged_count_at_start === null ||
    row.unacknowledged_bytes_at_start === null ||
    !Number.isSafeInteger(row.since_ms)
  ) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      `runtime event pressure episode is incomplete for stream ${streamId}`,
    );
  }

  return {
    since: new Date(row.since_ms).toISOString(),
    unacknowledgedCountAtStart: row.unacknowledged_count_at_start,
    unacknowledgedBytesAtStart: row.unacknowledged_bytes_at_start,
    episodes: row.episodes,
  };
}

export function runtimeEventHealthSnapshot(
  db: DatabaseSync,
  streamId: string,
  observedAt: Date,
  log: Logger | undefined,
): Omit<RuntimeEventHealthSnapshot, "newWorkRefusedBy"> {
  getRuntimeEventStream(db, streamId);
  const row = db.prepare(RUNTIME_EVENT_HEALTH_SNAPSHOT_SQL).get() as
    RuntimeEventHealthSnapshotDbRow | undefined;

  if (row === undefined || row.stream_id !== streamId) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      `runtime event health snapshot did not resolve current stream ${streamId}`,
    );
  }
  if (
    !Number.isSafeInteger(row.unacknowledged_count) ||
    row.unacknowledged_count < 0 ||
    !Number.isSafeInteger(row.retained_count) ||
    row.retained_count < 0 ||
    row.unacknowledged_count > row.retained_count ||
    ![0, 1].includes(row.pressured)
  ) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      `runtime event health counters are inconsistent for stream ${streamId}`,
    );
  }

  const nextSequence = parseHostEventSequence(row.next_sequence);
  const headSequence =
    nextSequence === 0n ? null : (nextSequence - 1n).toString();
  const oldestCreatedAt = row.oldest_unacknowledged_created_at;

  if (
    (row.unacknowledged_count === 0 && oldestCreatedAt !== null) ||
    (row.unacknowledged_count > 0 && oldestCreatedAt === null)
  ) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      `runtime event health age is inconsistent for stream ${streamId}`,
    );
  }

  let oldestUnacknowledgedAgeMs: number | null = null;

  if (oldestCreatedAt !== null) {
    const createdAtMs = Date.parse(oldestCreatedAt);
    const observedAtMs = observedAt.getTime();

    if (!Number.isFinite(createdAtMs) || !Number.isFinite(observedAtMs)) {
      throw new HostRuntimeEventError(
        "stream_corrupt",
        `runtime event health timestamp is invalid for stream ${streamId}`,
      );
    }
    const ageMs = observedAtMs - createdAtMs;

    if (ageMs < 0) {
      log?.warn(
        { streamId, observedAt: observedAt.toISOString(), oldestCreatedAt },
        "runtime-event-health-clock-regressed",
      );
    }
    oldestUnacknowledgedAgeMs = Math.max(0, ageMs);
  }

  return {
    streamId,
    headSequence,
    unacknowledgedCount: row.unacknowledged_count,
    retainedCount: row.retained_count,
    pressured: row.pressured === 1,
    oldestUnacknowledgedAgeMs,
    pressure: runtimeEventPressureEpisode(row, streamId),
  };
}

export function hasIsolationApplication(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    Object.hasOwn(body, "isolationApplied")
  );
}

export function appendRuntimeEventInTransaction(
  db: DatabaseSync,
  args: {
    hostKey: string;
    bootId: string;
    now: () => Date;
    input: OutboxEventInput;
    limits: RuntimeLimits;
    protectedCreateCommandId?: string;
  },
): HostRuntimeEventRow {
  const { draft } = args.input;

  if (draft.eventType === "session.created") {
    const creator =
      "createdByCommandId" in draft.payload &&
      typeof draft.payload.createdByCommandId === "string"
        ? draft.payload.createdByCommandId
        : null;

    if (
      creator !== args.protectedCreateCommandId &&
      (hasIsolationApplication(draft.payload) ||
        db
          .prepare(
            `
          SELECT 1 FROM isolation_process_scopes WHERE owner_kind='acp_session' AND command_id=?
          UNION ALL
          SELECT 1 FROM session_process_obligations p
          JOIN isolation_process_scopes s ON s.session_process_command_id=p.command_id
          WHERE p.host_session_id=? LIMIT 1
        `,
          )
          .get(creator, draft.hostSessionId))
    )
      throw new HostRuntimeEventError(
        "command_invariant_conflict",
        "Protected ACP creation requires its completed receipt",
      );
  }

  const stream = ensureRuntimeEventStreamInTransaction(db, args.now);
  const sequence = parseHostEventSequence(stream.next_sequence);

  if (sequence > MAX_HOST_EVENT_SEQUENCE) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      `runtime event stream ${stream.stream_id} exhausted its sequence space`,
    );
  }

  const sequenceText = sequence.toString();
  const identity = {
    hostKey: args.hostKey,
    hostBootId: args.bootId,
    streamId: stream.stream_id,
    sequence: sequenceText,
  };
  const envelope =
    draft.eventType === "workspace.command.terminal"
      ? {
          ...identity,
          envelopeVersion: 2,
          eventId: deterministicRuntimeEventId(identity),
          eventType: draft.eventType,
          occurredAt: draft.occurredAt,
          payloadSchema: "maister.workspace.command.terminal.v1",
          payload: draft.payload,
        }
      : buildRuntimeEventEnvelope({ ...identity, draft });
  const envelopeJson = JSON.stringify(envelope);
  const encodedBytes = Buffer.byteLength(envelopeJson, "utf8");
  const partition = spendEventCapacity(db, args.limits, {
    funding: args.input.funding ?? { partition: "regular" },
    encodedBytes,
    runId: args.input.draft.runId,
    assignmentId: args.input.draft.assignmentId,
    assignmentEpoch: args.input.draft.assignmentEpoch,
  });
  const createdAt = args.now().toISOString();

  db.prepare(
    `INSERT INTO runtime_event_outbox
       (stream_id, sequence, sequence_sort_key, event_id, envelope_json, encoded_bytes,
        occurred_at, acknowledged_at, created_at, budget_partition)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
  ).run(
    stream.stream_id,
    sequenceText,
    hostEventSequenceSortKey(sequence),
    envelope.eventId,
    envelopeJson,
    encodedBytes,
    envelope.occurredAt,
    createdAt,
    partition,
  );
  db.prepare(
    "UPDATE runtime_event_streams SET next_sequence = ?, updated_at = ? WHERE stream_id = ?",
  ).run((sequence + 1n).toString(), createdAt, stream.stream_id);

  if (
    args.input.funding?.partition === "control" &&
    args.input.draft.hostSessionId &&
    ["session.exited", "session.crashed"].includes(args.input.draft.eventType)
  ) {
    markProducerEnded(
      db,
      args.input.funding.walletId,
      args.input.draft.hostSessionId,
    );
  }

  return {
    streamId: stream.stream_id,
    sequence: sequenceText,
    eventId: envelope.eventId,
    envelope,
    encodedBytes,
    occurredAt: envelope.occurredAt,
    acknowledgedAt: null,
    createdAt,
  };
}

export function auditRuntimeEventState(db: DatabaseSync): void {
  for (const partition of ["regular", "control", "emergency"] as const) {
    const actual = db
      .prepare(
        `SELECT COUNT(*) AS count, COALESCE(SUM(encoded_bytes), 0) AS bytes,
      COALESCE(SUM(e.sequence_sort_key > COALESCE(s.acknowledged_sort_key, '')), 0) AS pending_count,
      COALESCE(SUM(CASE WHEN e.sequence_sort_key > COALESCE(s.acknowledged_sort_key, '') THEN encoded_bytes ELSE 0 END), 0) AS pending_bytes
      FROM runtime_event_outbox e JOIN runtime_event_streams s ON s.stream_id = e.stream_id WHERE budget_partition = ?`,
      )
      .get(partition) as {
      count: number;
      bytes: number;
      pending_count: number;
      pending_bytes: number;
    };
    const stored = outboxBudgetSnapshot(db)[partition];

    if (
      actual.count !== stored.retainedCount ||
      actual.bytes !== stored.retainedBytes ||
      actual.pending_count !== stored.unacknowledgedCount ||
      actual.pending_bytes !== stored.unacknowledgedBytes
    ) {
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "runtime event budget does not match its retained rows",
      );
    }
  }
  const stream = findRuntimeEventStream(db);

  if (!stream) return;

  const next = parseHostEventSequence(stream.next_sequence);
  const acknowledged = stream.acknowledged_through
    ? parseHostEventSequence(stream.acknowledged_through)
    : -1n;
  const replayFloor = stream.replay_floor_sequence
    ? parseHostEventSequence(stream.replay_floor_sequence)
    : -1n;

  if (replayFloor > acknowledged || acknowledged >= next) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "runtime event stream watermark relation is invalid",
    );
  }

  const invalid = db
    .prepare(
      `SELECT 1 FROM runtime_event_outbox
    WHERE encoded_bytes > ? OR length(CAST(envelope_json AS BLOB)) <> encoded_bytes LIMIT 1`,
    )
    .get(MAX_RUNTIME_EVENT_BYTES);

  if (invalid)
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "runtime event encoded length is invalid",
    );
  const rows = db
    .prepare(
      `SELECT stream_id, sequence, event_id, envelope_json, encoded_bytes, occurred_at,
              ${RUNTIME_EVENT_ACK_TIMESTAMP_SQL} AS acknowledged_at, created_at
       FROM runtime_event_outbox e WHERE stream_id = ? ORDER BY sequence_sort_key ASC`,
    )
    .iterate(stream.stream_id) as IterableIterator<RuntimeEventOutboxDbRow>;
  let expected = replayFloor + 1n;

  for (const row of rows) {
    const sequence = parseHostEventSequence(row.sequence);

    if (sequence !== expected || sequence >= next) {
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "runtime event outbox sequences are not contiguous",
      );
    }
    const envelope = RuntimeEventWireEnvelopeSchema.parse(
      JSON.parse(row.envelope_json),
    );

    if (
      envelope.streamId !== stream.stream_id ||
      envelope.sequence !== row.sequence ||
      envelope.eventId !== row.event_id ||
      envelope.occurredAt !== row.occurred_at ||
      Buffer.byteLength(row.envelope_json, "utf8") !== Number(row.encoded_bytes)
    ) {
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "runtime event outbox envelope does not match its indexed fields",
      );
    }
    if (sequence <= acknowledged !== (row.acknowledged_at !== null)) {
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "runtime event acknowledgement markers are inconsistent",
      );
    }
    expected += 1n;
  }

  if (expected !== next) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "runtime event stream next sequence has an unrecoverable gap",
    );
  }
}

function appendRuntimeEventsInStore(
  ctx: HostStateContext,
  inputs: readonly AppendRuntimeEventInput[],
): HostRuntimeEventRow[] {
  const { db, storage, limits, hostKey, bootId, now } = ctx;

  return storage.write(() => {
    if (inputs.length < 1 || inputs.length > 32)
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "runtime event transaction must contain between 1 and 32 frame events",
      );
    if (
      inputs.some(
        (input) =>
          !input.funding ||
          (input.funding.partition === "regular" &&
            !input.funding.reservationId),
      )
    )
      ctx.assertPhysicalAdmission();
    const events = withImmediateTransaction(db, () =>
      inputs.map((input) =>
        appendRuntimeEventInTransaction(db, {
          limits,
          hostKey,
          bootId,
          now,
          input,
        }),
      ),
    );

    ctx.notifyCapacity();
    for (const event of events) ctx.notifyRuntimeEventListeners(event);

    return events;
  }, estimateRuntimeEventBytes(inputs));
}

function ackRuntimeEventsInStore(
  ctx: HostStateContext,
  streamId: string,
  throughSequence: string,
  onOperationalAckReclaim: () => void,
): string {
  const { db, storage, now } = ctx;

  return storage.write(() => {
    const through = parseHostEventSequence(throughSequence);
    const nowIso = now().toISOString();
    const result = withImmediateTransaction(db, () => {
      const stream = getRuntimeEventStream(db, streamId);
      const next = parseHostEventSequence(stream.next_sequence);
      const acknowledged = stream.acknowledged_through
        ? parseHostEventSequence(stream.acknowledged_through)
        : -1n;

      if (through <= acknowledged) {
        return { text: acknowledged.toString(), advanced: false };
      }
      if (through >= next) {
        throw new HostRuntimeEventError(
          "ack_beyond_emitted",
          `runtime event acknowledgement ${through.toString()} is not a contiguous emitted prefix for ${streamId}`,
        );
      }

      const rows = db
        .prepare(
          `SELECT sequence FROM runtime_event_outbox
         WHERE stream_id = ? AND sequence_sort_key > ? AND sequence_sort_key <= ?
         ORDER BY sequence_sort_key ASC`,
        )
        .iterate(
          streamId,
          hostEventSequenceSortKey(acknowledged),
          hostEventSequenceSortKey(through),
        ) as IterableIterator<{ sequence: string }>;
      let expected = acknowledged + 1n;

      for (const row of rows) {
        if (parseHostEventSequence(row.sequence) !== expected) {
          throw new HostRuntimeEventError(
            "ack_not_contiguous",
            `runtime event acknowledgement ${through.toString()} is not contiguous for ${streamId}`,
          );
        }
        expected += 1n;
      }
      if (expected !== through + 1n) {
        throw new HostRuntimeEventError(
          "ack_not_contiguous",
          `runtime event acknowledgement ${through.toString()} is not contiguous for ${streamId}`,
        );
      }

      const throughText = through.toString();
      const throughSortKey = hostEventSequenceSortKey(through);
      const firstSortKey = hostEventSequenceSortKey(acknowledged + 1n);

      db.prepare(
        `UPDATE runtime_event_streams
       SET acknowledged_through = ?, acknowledged_sort_key = ?, updated_at = ?
       WHERE stream_id = ?`,
      ).run(throughText, throughSortKey, nowIso, streamId);
      recordRuntimeEventAck(db, {
        streamId,
        firstSortKey,
        throughSortKey,
        acknowledgedAt: nowIso,
      });
      // Mark private operational integrity snapshots acknowledged ONLY after Web
      // has durably committed the corresponding outbox events and sent /runtime-events/ack.
      db.prepare(
        `UPDATE operational_integrity_snapshots
         SET acked_at = COALESCE(acked_at, ?)
         WHERE deleted_at IS NULL
           AND acked_at IS NULL
           AND (
             id IN (
               SELECT oic.snapshot_id
               FROM runtime_event_outbox e
               JOIN command_receipts r ON r.event_id = e.event_id
               JOIN operational_integrity_commands oic ON oic.command_id = r.command_id
               WHERE e.stream_id = ?
                 AND e.sequence_sort_key >= ?
                 AND e.sequence_sort_key <= ?
                 AND oic.snapshot_id IS NOT NULL
             )
             OR EXISTS (
               SELECT 1
               FROM operational_integrity_snapshots primary_snap
               JOIN operational_integrity_commands oic ON oic.snapshot_id = primary_snap.id
               JOIN command_receipts r ON r.command_id = oic.command_id
               JOIN runtime_event_outbox e ON e.event_id = r.event_id
               WHERE e.stream_id = ?
                 AND e.sequence_sort_key >= ?
                 AND e.sequence_sort_key <= ?
                 AND primary_snap.workspace_id = operational_integrity_snapshots.workspace_id
                 AND primary_snap.workspace_generation = operational_integrity_snapshots.workspace_generation
                 AND primary_snap.generation = operational_integrity_snapshots.generation
             )
           )`,
      ).run(
        nowIso,
        streamId,
        firstSortKey,
        throughSortKey,
        streamId,
        firstSortKey,
        throughSortKey,
      );

      return { text: throughText, advanced: true };
    });

    if (result.advanced) {
      ctx.notifyCapacity();
      onOperationalAckReclaim();
    }

    return result.text;
  });
}

function pruneAcknowledgedRuntimeEventsInStore(
  ctx: HostStateContext,
  olderThan: Date,
  mode: RuntimeEventPruneMode,
): number {
  const { db, storage, limits, now } = ctx;

  return storage.write(() => {
    // Retained-pressure mode has no age cutoff: any confirmed-ACKed row is
    // eligible (ADR-183 D3), inside an open prompt's span too — the manager
    // reads a span's ACKed prefix from its own canonical events (ADR-184).
    const cutoff =
      mode === "retained_pressure"
        ? null
        : new Date(
            Math.min(
              olderThan.getTime(),
              now().getTime() - limits.eventAckGraceMs,
            ),
          ).toISOString();
    const count = withImmediateTransaction(db, () => {
      const stream = ensureRuntimeEventStreamInTransaction(db, now);
      const candidates = db
        .prepare(
          `SELECT e.sequence, e.sequence_sort_key, e.encoded_bytes,
        ${RUNTIME_EVENT_ACK_TIMESTAMP_SQL} AS acknowledged_at
      FROM runtime_event_outbox e WHERE e.stream_id = ? ORDER BY e.sequence_sort_key ASC LIMIT 100`,
        )
        .all(stream.stream_id) as Array<{
        sequence: string;
        sequence_sort_key: string;
        encoded_bytes: number;
        acknowledged_at: string | null;
      }>;
      let bytes = 0;
      let pruned = 0;
      let last: { sequence: string; sequence_sort_key: string } | undefined;

      // The floor stays a contiguous prefix: the walk stops at the first
      // row it may not delete, and the floor is the last row it did.
      for (const row of candidates) {
        if (
          row.acknowledged_at === null ||
          (cutoff !== null && row.acknowledged_at >= cutoff) ||
          bytes + row.encoded_bytes > MAX_RUNTIME_EVENT_BYTES
        )
          break;
        bytes += row.encoded_bytes;
        pruned += 1;
        last = row;
      }
      if (!last) return 0;

      db.prepare(
        `UPDATE runtime_event_streams SET replay_floor_sequence = ?, replay_floor_sort_key = ?, updated_at = ?
      WHERE stream_id = ?`,
      ).run(
        last.sequence,
        last.sequence_sort_key,
        now().toISOString(),
        stream.stream_id,
      );
      const result = db
        .prepare(
          "DELETE FROM runtime_event_outbox WHERE stream_id = ? AND sequence_sort_key <= ?",
        )
        .run(stream.stream_id, last.sequence_sort_key);

      if (Number(result.changes) !== pruned)
        throw new HostRuntimeEventError(
          "stream_corrupt",
          "pruned runtime event prefix did not match its bounded page",
        );
      db.prepare(
        "DELETE FROM runtime_event_ack_ranges WHERE stream_id = ? AND through_sort_key <= ?",
      ).run(stream.stream_id, last.sequence_sort_key);

      return pruned;
    });

    if (count > 0) ctx.notifyCapacity();

    return count;
  });
}

export type OutboxStore = Pick<
  HostState,
  | "runtimeEventOutboxRefusesFrames"
  | "tryReserveRuntimeFrame"
  | "releaseRuntimeFrame"
  | "subscribeRuntimeCapacity"
  | "appendRuntimeEvent"
  | "appendRuntimeFrameEvents"
  | "nextRuntimeEventPosition"
  | "getRuntimeEventStreamId"
  | "runtimeEventsAfter"
  | "runtimeEventsInRange"
  | "pendingRuntimeEvents"
  | "hasRuntimeEventsAfter"
  | "ackRuntimeEvents"
  | "runtimeEventOutboxStats"
  | "maxReservableFrameCount"
  | "runtimeEventHealthSnapshot"
  | "pruneAcknowledgedRuntimeEvents"
  | "runtimeEventPruneState"
  | "subscribeRuntimeEvents"
>;

function tryReserveRuntimeFrameInStore(
  ctx: HostStateContext,
  walletId: string,
  frameBytes: number,
  rowCount: number | undefined,
): string | null {
  const { db, storage, limits, bootId, now } = ctx;
  const reservedBytes = ctx.physicalReservationBytes(
    outboxBudgetSnapshot(db),
    8 * 1024 * 1024 + 4 * 16 * 1024,
  );

  return storage.admit(reservedBytes, (physical) => {
    const reservationId = randomUUID();

    db.exec("BEGIN IMMEDIATE");
    try {
      const reserved = reserveFrameCapacity(db, limits, {
        reservationId,
        bootId,
        walletId,
        nowMs: now().getTime(),
        rowCount,
      });

      if (reserved)
        reserveRuntimeFrameFiles(db, limits, {
          reservationId,
          walletId,
          frameBytes,
          freeBytes: physical.filesystemFreeBytes,
        });
      db.exec("COMMIT");
      // A reservation — granted or refused — frees no capacity, so it
      // wakes no waiter: when a refusal did, each paused producer's
      // refusal made every other one retry (a cascade factorial in the
      // number of waiters that pegged the host), and a grant re-woke
      // every paused producer into a refusal once per frame.
      ctx.observeCapacity();

      return reserved ? reservationId : null;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      if (
        error instanceof HostRuntimeEventError &&
        error.reason === "runtime_storage_pressure" &&
        !producerIsStarting(db, walletId)
      )
        return null;
      throw error;
    }
  });
}

function runtimeEventsInRangeFromDb(
  db: DatabaseSync,
  stream: RuntimeEventStreamDbRow,
  streamId: string,
  after: string,
  through: string,
  limit: number,
): ReturnType<HostState["runtimeEventsInRange"]> {
  if (stream.stream_id !== streamId)
    return { state: "unavailable", reason: "stream_identity_changed" };
  const lower = parseHostEventSequence(after);
  const upper = parseHostEventSequence(through);

  // The caller may name a terminal the host has not emitted; answering
  // with whatever exists would read as a complete span.
  if (upper >= parseHostEventSequence(stream.next_sequence))
    return { state: "unavailable", reason: "beyond_emitted" };
  if (
    stream.replay_floor_sequence !== null &&
    lower < parseHostEventSequence(stream.replay_floor_sequence)
  )
    return { state: "unavailable", reason: "replay_floor_lost" };
  const events = runtimeEventPage(
    db,
    streamId,
    hostEventSequenceSortKey(lower),
    validateRuntimeEventLimit(limit),
    hostEventSequenceSortKey(upper),
  );
  const last = events.at(-1)?.sequence;

  // Rows above the floor and below the head are never deleted, so an empty
  // page here means the outbox lost rows it still promises to retain.
  if (last === undefined)
    throw new HostRuntimeEventError(
      "stream_corrupt",
      `runtime event span (${after}, ${through}] has no retained rows on stream ${streamId}`,
    );

  return last === through
    ? { state: "complete", nextAfter: null, events }
    : { state: "partial", nextAfter: last, events };
}

export function createOutboxStore(
  ctx: HostStateContext,
  onOperationalAckReclaim: () => void,
): OutboxStore {
  const { db, storage, limits, bootId, log, now } = ctx;

  return {
    runtimeEventOutboxRefusesFrames() {
      return outboxRefusesFrames(db, limits);
    },
    tryReserveRuntimeFrame(walletId, frameBytes = 1048576, rowCount) {
      return tryReserveRuntimeFrameInStore(ctx, walletId, frameBytes, rowCount);
    },
    releaseRuntimeFrame(reservationId) {
      return storage.writeTemporary(() => {
        // The TEMP foreign key releases file credits in the same statement.
        db.prepare(
          "DELETE FROM active_runtime_event_frames WHERE reservation_id = ? AND boot_id = ?",
        ).run(reservationId, bootId);
        ctx.notifyCapacity();
      });
    },
    subscribeRuntimeCapacity: ctx.subscribeRuntimeCapacity,
    appendRuntimeEvent(input) {
      return appendRuntimeEventsInStore(ctx, [input])[0]!;
    },
    appendRuntimeFrameEvents(inputs) {
      return appendRuntimeEventsInStore(ctx, inputs);
    },
    nextRuntimeEventPosition() {
      const stream = ensureRuntimeEventStream(ctx);

      return { streamId: stream.stream_id, sequence: stream.next_sequence };
    },
    getRuntimeEventStreamId() {
      return ensureRuntimeEventStream(ctx).stream_id;
    },
    runtimeEventsAfter(streamId, afterSequence, limit = 500) {
      const stream = getRuntimeEventStream(db, streamId);
      const afterSortKey = afterSequence
        ? hostEventSequenceSortKey(parseHostEventSequence(afterSequence))
        : null;

      // An ABSENT cursor is not a lost cursor. The contract is explicit —
      // "Omission starts at the replay floor" — and every row at or below the
      // floor was deleted, so the retained page already IS the floor-forward
      // replay. Refusing omission wedged a manager with no durable watermark
      // against any host that had ever pruned, permanently and undiagnosably.
      if (
        stream.replay_floor_sequence !== null &&
        afterSequence !== null &&
        parseHostEventSequence(afterSequence) <
          parseHostEventSequence(stream.replay_floor_sequence)
      ) {
        throw new HostRuntimeEventError(
          "replay_floor_exceeded",
          `runtime event replay cursor ${afterSequence} is below the retained floor ${stream.replay_floor_sequence} on stream ${stream.stream_id}`,
        );
      }

      return runtimeEventPage(
        db,
        streamId,
        afterSortKey,
        validateRuntimeEventLimit(limit),
      );
    },
    runtimeEventsInRange(streamId, after, through, limit = 500) {
      return runtimeEventsInRangeFromDb(
        db,
        ensureRuntimeEventStream(ctx),
        streamId,
        after,
        through,
        limit,
      );
    },
    pendingRuntimeEvents(streamId, limit = 500) {
      const stream = getRuntimeEventStream(db, streamId);

      return runtimeEventPage(
        db,
        streamId,
        stream.acknowledged_sort_key,
        validateRuntimeEventLimit(limit),
      );
    },
    hasRuntimeEventsAfter(streamId, sequence) {
      getRuntimeEventStream(db, streamId);

      return (
        db
          .prepare(
            "SELECT 1 FROM runtime_event_outbox WHERE stream_id = ? AND sequence_sort_key > ? LIMIT 1",
          )
          .get(
            streamId,
            hostEventSequenceSortKey(parseHostEventSequence(sequence)),
          ) !== undefined
      );
    },
    ackRuntimeEvents(streamId, throughSequence) {
      return ackRuntimeEventsInStore(
        ctx,
        streamId,
        throughSequence,
        onOperationalAckReclaim,
      );
    },
    runtimeEventOutboxStats() {
      const stats = runtimeEventOutboxStats(
        db,
        ensureRuntimeEventStream(ctx).stream_id,
      );

      return {
        ...stats,
        budget: {
          ...stats.budget,
          pressured: ctx.constrained(
            stats.budget,
            runtimeFileBudgetSnapshot(db).pressured,
          ),
        },
      };
    },
    maxReservableFrameCount() {
      const budget = outboxBudgetSnapshot(db);

      if (budget.pressured) return 1;
      const remainingHard =
        limits.eventHardRows -
        budget.regular.retainedCount -
        budget.reservedRegularRows;
      const remainingSoft =
        limits.eventSoftRows -
        budget.regular.unacknowledgedCount -
        budget.reservedRegularRows;
      const availableRows = Math.min(remainingHard, remainingSoft);

      return Math.max(1, Math.floor(availableRows / FRAME_EVENT_ROWS));
    },
    runtimeEventHealthSnapshot() {
      const streamId = ensureRuntimeEventStream(ctx).stream_id;

      return {
        ...runtimeEventHealthSnapshot(db, streamId, now(), log),
        // Recomputed on read, physical first as in admission: a cached answer
        // could keep a healed host fenced forever, since a fenced manager
        // sends nothing that would re-evaluate it.
        newWorkRefusedBy: ctx.canAdmitPhysical()
          ? outboxRefusesNewWork(db, limits)
          : "physical",
      };
    },
    pruneAcknowledgedRuntimeEvents(olderThan, options) {
      return pruneAcknowledgedRuntimeEventsInStore(
        ctx,
        olderThan,
        options?.mode ?? "grace",
      );
    },
    runtimeEventPruneState() {
      const stream = ensureRuntimeEventStream(ctx);
      const regular = outboxBudgetSnapshot(db).regular;
      const oldest = db
        .prepare(
          `SELECT created_at FROM runtime_event_outbox WHERE stream_id = ?
          ORDER BY sequence_sort_key ASC LIMIT 1`,
        )
        .get(stream.stream_id) as { created_at: string } | undefined;

      return {
        retainedCount: regular.retainedCount,
        retainedBytes: regular.retainedBytes,
        unacknowledgedCount: regular.unacknowledgedCount,
        acknowledgedThrough: stream.acknowledged_through,
        oldestRetainedCreatedAt: oldest?.created_at ?? null,
      };
    },
    subscribeRuntimeEvents: ctx.subscribeRuntimeEvents,
  };
}
