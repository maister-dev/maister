import "server-only";

import type {
  Db as ExecutionDb,
  ExecutionDbTransaction,
} from "@/lib/execution-host/db";

import { getDb } from "@/lib/db/client";

export type QueryDb = ExecutionDb | ExecutionDbTransaction;

export function db(): ExecutionDb {
  return getDb();
}
