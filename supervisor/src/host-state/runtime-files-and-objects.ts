import type { DatabaseSync } from "node:sqlite";
import type { HostStateContext } from "./context";
import type { HostRuntimeObjectRow, HostState } from "./types";

import {
  claimRuntimeFileWriter,
  getRuntimeFile,
  growRuntimeFile,
  recordProducerFileBytes,
  recordRuntimeFileBytes,
  releaseRuntimeFile,
  releaseRuntimeFileWriter,
  reserveRuntimeFile,
  runtimeFileBudgetSnapshot,
  sealRuntimeFile,
} from "../runtime-file-budget";

import { withRuntimeFileWrite } from "./context";
import { appendRuntimeEventInTransaction } from "./outbox";
import { HostRuntimeEventError } from "./types";

function toHostRuntimeObjectRow(
  row: Record<string, unknown>,
): HostRuntimeObjectRow {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    assignmentId: String(row.assignment_id),
    assignmentEpoch: Number(row.assignment_epoch),
    hostSessionId:
      row.host_session_id === null || row.host_session_id === undefined
        ? null
        : String(row.host_session_id),
    kind: String(row.kind),
    logicalName: String(row.logical_name),
    mimeType: String(row.mime_type),
    sizeBytes:
      row.size_bytes === null || row.size_bytes === undefined
        ? null
        : Number(row.size_bytes),
    sha256:
      row.sha256 === null || row.sha256 === undefined
        ? null
        : String(row.sha256),
    generation: Number(row.generation),
    retentionClass: String(row.retention_class),
    state: String(row.state) as HostRuntimeObjectRow["state"],
    privatePath: String(row.private_path),
    producerPath: row.producer_path == null ? null : String(row.producer_path),
    sealedDevice: row.sealed_device == null ? null : String(row.sealed_device),
    sealedInode: row.sealed_inode == null ? null : String(row.sealed_inode),
    createdAt: String(row.created_at),
    sealedAt: row.sealed_at === null ? null : String(row.sealed_at),
    expiresAt: row.expires_at === null ? null : String(row.expires_at),
    deletedAt: row.deleted_at === null ? null : String(row.deleted_at),
    lastError:
      row.last_error_json === null || row.last_error_json === undefined
        ? null
        : (JSON.parse(String(row.last_error_json)) as Record<string, unknown>),
  };
}

function insertRuntimeObjectRow(
  db: DatabaseSync,
  row: HostRuntimeObjectRow,
): void {
  db.prepare(
    `INSERT INTO runtime_objects
       (id, run_id, assignment_id, assignment_epoch, host_session_id, kind,
        logical_name, mime_type, size_bytes, sha256, generation,
        retention_class, state, private_path, created_at, sealed_at,
        expires_at, deleted_at, last_error_json, producer_path, sealed_device, sealed_inode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.runId,
    row.assignmentId,
    row.assignmentEpoch,
    row.hostSessionId,
    row.kind,
    row.logicalName,
    row.mimeType,
    row.sizeBytes,
    row.sha256,
    row.generation,
    row.retentionClass,
    row.state,
    row.privatePath,
    row.createdAt,
    row.sealedAt,
    row.expiresAt,
    row.deletedAt,
    row.lastError ? JSON.stringify(row.lastError) : null,
    row.producerPath,
    row.sealedDevice,
    row.sealedInode,
  );
}

function applyRuntimeObjectUpdate(
  db: DatabaseSync,
  id: string,
  patch: Pick<
    HostRuntimeObjectRow,
    "state" | "sizeBytes" | "sha256" | "sealedAt" | "deletedAt" | "lastError"
  > &
    Partial<Pick<HostRuntimeObjectRow, "sealedDevice" | "sealedInode">>,
): HostRuntimeObjectRow {
  const existing = db
    .prepare("SELECT * FROM runtime_objects WHERE id = ?")
    .get(id);

  if (!existing)
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "runtime object update has no intent",
    );
  db.prepare(
    `UPDATE runtime_objects
       SET state = ?, size_bytes = ?, sha256 = ?, sealed_at = ?,
           deleted_at = ?, last_error_json = ?, sealed_device = ?, sealed_inode = ?
       WHERE id = ?`,
  ).run(
    patch.state,
    patch.sizeBytes,
    patch.sha256,
    patch.sealedAt,
    patch.deletedAt,
    patch.lastError ? JSON.stringify(patch.lastError) : null,
    patch.sealedDevice === undefined
      ? existing.sealed_device
      : patch.sealedDevice,
    patch.sealedInode === undefined ? existing.sealed_inode : patch.sealedInode,
    id,
  );
  const updated = db
    .prepare("SELECT * FROM runtime_objects WHERE id = ?")
    .get(id);

  if (!updated)
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "runtime object vanished during update",
    );

  return toHostRuntimeObjectRow(updated);
}

export type RuntimeFilesAndObjectsStore = Pick<
  HostState,
  | "runtimeFileBudget"
  | "claimRuntimeFileWriter"
  | "releaseRuntimeFileWriter"
  | "getRuntimeFile"
  | "reserveRuntimeFile"
  | "growRuntimeFile"
  | "recordRuntimeFileBytes"
  | "recordProducerFileBytes"
  | "sealRuntimeFile"
  | "releaseRuntimeFile"
  | "releaseRuntimeSpool"
  | "releaseRuntimeSpoolsByPrefix"
  | "getRuntimeObject"
  | "runtimeObjectsByState"
  | "reserveRuntimeObject"
  | "insertRuntimeObject"
  | "sealCapturedRuntimeObject"
  | "sealRuntimeObject"
  | "deleteRuntimeObject"
  | "updateRuntimeObject"
  | "failRuntimeObject"
>;

function failRuntimeObjectInStore(
  ctx: HostStateContext,
  getRuntimeObject: HostState["getRuntimeObject"],
  id: string,
  nextState: "missing" | "corrupt",
): HostRuntimeObjectRow {
  const { db, storage, limits, hostKey, bootId, log, now } = ctx;
  let result: HostRuntimeObjectRow | null;

  try {
    result = storage.write(() => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const object = getRuntimeObject(id);

        if (object?.state !== "available") {
          db.exec("COMMIT");

          return object;
        }
        const reason =
          nextState === "missing"
            ? "runtime_object_missing"
            : "runtime_object_integrity_mismatch";
        const updated = applyRuntimeObjectUpdate(db, id, {
          ...object,
          state: nextState,
          lastError: { reason },
        });
        const event = appendRuntimeEventInTransaction(db, {
          limits,
          hostKey,
          bootId,
          now,
          input: {
            terminal: true,
            draft: {
              runId: object.runId,
              assignmentId: object.assignmentId,
              assignmentEpoch: object.assignmentEpoch,
              hostSessionId: null,
              eventType: "runtime_object.state",
              occurredAt: now().toISOString(),
              payload: {
                objectId: id,
                generation: object.generation,
                state: nextState,
                deletedAt: object.deletedAt,
              },
            },
          },
        });

        db.exec("COMMIT");
        ctx.notifyCapacity();
        ctx.notifyRuntimeEventListeners(event);
        log?.warn(
          { objectId: id, generation: object.generation, reason },
          "runtime-object-read-failed",
        );

        return updated;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    });
  } catch (error) {
    const failure = new HostRuntimeEventError(
      "runtime_storage_unavailable",
      "runtime object failure evidence could not be persisted",
      { cause: error },
    );

    storage.reportFailure(failure);
    throw failure;
  }
  // Only a missing intent is a read refusal. Corruption during the outbox
  // append means the host could not persist failure evidence.
  if (!result)
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "runtime object failure has no intent",
    );

  return result;
}

export function createRuntimeFilesAndObjectsStore(
  ctx: HostStateContext,
): RuntimeFilesAndObjectsStore {
  const { db, storage, limits, bootId } = ctx;

  const getRuntimeObject = (id: string): HostRuntimeObjectRow | null => {
    const row = db
      .prepare("SELECT * FROM runtime_objects WHERE id = ?")
      .get(id);

    return row ? toHostRuntimeObjectRow(row) : null;
  };

  const updateRuntimeObject: HostState["updateRuntimeObject"] = (id, patch) =>
    storage.write(() => applyRuntimeObjectUpdate(db, id, patch));

  return {
    runtimeFileBudget() {
      return runtimeFileBudgetSnapshot(db);
    },
    claimRuntimeFileWriter(fileId, token) {
      return withRuntimeFileWrite(ctx, () =>
        claimRuntimeFileWriter(db, fileId, bootId, token),
      );
    },
    releaseRuntimeFileWriter(fileId, token) {
      return withRuntimeFileWrite(ctx, () =>
        releaseRuntimeFileWriter(db, fileId, bootId, token),
      );
    },
    getRuntimeFile(fileId) {
      return getRuntimeFile(db, fileId);
    },
    reserveRuntimeFile(file, funding) {
      return withRuntimeFileWrite(ctx, () =>
        reserveRuntimeFile(db, limits, file, funding),
      );
    },
    growRuntimeFile(fileId, bytes, funding) {
      return withRuntimeFileWrite(ctx, () =>
        growRuntimeFile(db, limits, fileId, bytes, funding),
      );
    },
    recordRuntimeFileBytes(fileId, writtenBytes) {
      return withRuntimeFileWrite(ctx, () =>
        recordRuntimeFileBytes(db, fileId, writtenBytes),
      );
    },
    recordProducerFileBytes(fileId, writtenBytes) {
      // Progress changes no reservation; waking waiters would make every
      // already-funded capture retry every blocked producer's admission.
      return storage.writeTemporary(() =>
        recordProducerFileBytes(db, fileId, writtenBytes),
      );
    },
    sealRuntimeFile(fileId, writtenBytes) {
      return withRuntimeFileWrite(ctx, () =>
        sealRuntimeFile(db, limits, fileId, writtenBytes),
      );
    },
    releaseRuntimeFile(fileId) {
      return withRuntimeFileWrite(ctx, () =>
        releaseRuntimeFile(db, limits, fileId),
      );
    },
    releaseRuntimeSpool(fileId) {
      return withRuntimeFileWrite(ctx, () => {
        const file = getRuntimeFile(db, fileId);

        if (!file || file.kind !== "spool")
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "runtime response spool reservation is missing",
          );
        releaseRuntimeFile(db, limits, fileId);
        db.prepare(
          "DELETE FROM runtime_files WHERE file_id = ? AND kind = 'spool' AND capacity_bytes = 0",
        ).run(fileId);
      });
    },
    releaseRuntimeSpoolsByPrefix(prefix) {
      if (prefix.length === 0) return 0;

      return withRuntimeFileWrite(ctx, () => {
        const rows = db
          .prepare(
            "SELECT file_id FROM runtime_files WHERE kind = 'spool' AND substr(file_id, 1, ?) = ?",
          )
          .all(prefix.length, prefix) as Array<{ file_id: string }>;
        let released = 0;

        for (const row of rows) {
          releaseRuntimeFile(db, limits, row.file_id);
          db.prepare(
            "DELETE FROM runtime_files WHERE file_id = ? AND kind = 'spool' AND capacity_bytes = 0",
          ).run(row.file_id);
          released += 1;
        }

        return released;
      });
    },
    getRuntimeObject,
    runtimeObjectsByState(state, afterId, limit) {
      return (
        db
          .prepare(
            "SELECT * FROM runtime_objects WHERE state = ? AND id > ? ORDER BY id LIMIT ?",
          )
          .all(state, afterId, limit) as Record<string, unknown>[]
      ).map(toHostRuntimeObjectRow);
    },
    reserveRuntimeObject(row, capacityBytes, funding) {
      return withRuntimeFileWrite(ctx, () => {
        reserveRuntimeFile(
          db,
          limits,
          {
            fileId: `object:${row.id}`,
            privatePath: row.privatePath,
            temporaryPath:
              row.producerPath ??
              `${row.privatePath}.${row.generation}.partial`,
            kind: "object",
            walletId: funding.kind === "regular" ? null : funding.walletId,
            capacityBytes,
            writtenBytes: 0,
            sealed: false,
          },
          funding,
        );
        insertRuntimeObjectRow(db, row);
      });
    },
    insertRuntimeObject(row) {
      return storage.write(() => {
        insertRuntimeObjectRow(db, row);
      });
    },
    sealCapturedRuntimeObject(row, fileId, writtenBytes) {
      return withRuntimeFileWrite(ctx, () => {
        insertRuntimeObjectRow(db, row);
        sealRuntimeFile(db, limits, fileId, writtenBytes);
      });
    },
    sealRuntimeObject(id, patch, fileId, writtenBytes) {
      return withRuntimeFileWrite(ctx, () => {
        const updated = applyRuntimeObjectUpdate(db, id, patch);

        sealRuntimeFile(db, limits, fileId, writtenBytes);

        return updated;
      });
    },
    deleteRuntimeObject(id) {
      return storage.write(() => {
        const result = db
          .prepare("DELETE FROM runtime_objects WHERE id = ?")
          .run(id);

        return Number(result.changes) > 0;
      });
    },
    updateRuntimeObject,
    failRuntimeObject(id, nextState) {
      return failRuntimeObjectInStore(ctx, getRuntimeObject, id, nextState);
    },
  };
}
