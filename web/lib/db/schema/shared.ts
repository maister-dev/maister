import { sql } from "drizzle-orm";
import { type AnyPgColumn, customType } from "drizzle-orm/pg-core";

// Renders `<col> in ('a', 'b')` for a CHECK from a shared constant array so the
// DB constraint aliases the TypeScript vocabulary instead of hand-mirroring it.
export function inLiteralList(
  column: AnyPgColumn,
  values: readonly string[],
): ReturnType<typeof sql> {
  return sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`;
}

export const executionTransferBytes = customType<{
  data: Buffer;
  driverData: Buffer;
}>({
  dataType: () => "bytea",
});

export function humanAnswerAttributionShape(column: AnyPgColumn) {
  return sql`(${column} IS NULL OR (
    jsonb_typeof(${column})='object' AND ${column}->'version'='1'::jsonb
    AND jsonb_typeof(${column}->'ownerUserId')='string'
    AND length(${column}->>'ownerUserId') BETWEEN 1 AND 192
    AND (
      (${column}->>'answeredVia'='session'
        AND ${column}-ARRAY['version','answeredVia','ownerUserId']='{}'::jsonb)
      OR (${column}->>'answeredVia'='personal_token'
        AND jsonb_typeof(${column}->'tokenId')='string' AND length(${column}->>'tokenId') BETWEEN 1 AND 192
        AND jsonb_typeof(${column}->'tokenLabel')='string' AND length(${column}->>'tokenLabel') BETWEEN 1 AND 256
        AND ${column}-ARRAY['version','answeredVia','ownerUserId','tokenId','tokenLabel']='{}'::jsonb)
    )
  )) IS TRUE`;
}

export function humanAnswerNoteShape(column: AnyPgColumn) {
  return sql`(${column} IS NULL OR (length(${column}) BETWEEN 1 AND 2000 AND ${column} ~ '[^[:space:]]')) IS TRUE`;
}

// Domain-event outbox (ADR-086): append-only fact log + per-consumer cursor
// rows — the shared trigger bus. Emission rides the domain write's transaction
// (`emitDomainEvent`, CAS-winner path only). Dispatch reads are PK-range scans
// gated by the xid8 commit horizon (`tx_id < pg_snapshot_xmin(...)`) so a
// late-committing lower id is never skipped. No UPDATE/DELETE app paths; no
// pruning in this stage (a future prune must honor min(cursor_event_id)).
export const xid8 = customType<{ data: string }>({
  dataType() {
    return "xid8";
  },
});

// ADR-185 / ADR-190 (migration 0184): the personal librarian's durable
// conversation. One conversation per user; the ACP session is only a cache of
// what these rows hold.
export const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

export const dialogueAttachmentBytes = customType<{
  data: Buffer;
  driverData: Buffer;
}>({
  dataType: () => "bytea",
});
