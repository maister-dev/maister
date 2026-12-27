import type { DatabaseSync } from "node:sqlite";
import type { SqliteStorage } from "./sqlite-storage";

export const ACP_SLOT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;

export function sqliteDigestCheck(column: string): string {
  return `length(${column}) = 64 AND ${column} NOT GLOB '*[^a-f0-9]*'`;
}

export function sqliteSlotCheck(column: string): string {
  return `length(${column}) BETWEEN 1 AND 256 AND substr(${column}, 1, 1) GLOB '[A-Za-z0-9]' AND ${column} NOT GLOB '*[^A-Za-z0-9._:-]*'`;
}

export function writeTx<Result>(
  storage: Pick<SqliteStorage, "write">,
  db: DatabaseSync,
  fn: () => Result,
): Result {
  return storage.write(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();

      db.exec("COMMIT");

      return result;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  });
}
