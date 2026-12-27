import type { DatabaseSync } from "node:sqlite";
import type { SqliteStorage } from "./sqlite-storage";

import { z } from "zod";

import { canonicalCommandJson } from "../../runtime/command-json";

import { HostRuntimeEventError } from "./host-runtime-errors";
import { sqliteDigestCheck, writeTx } from "./isolation-sqlite-helpers";

export const ISOLATION_MCP_FACADE_TABLE = "isolation_mcp_facades";
const table = ISOLATION_MCP_FACADE_TABLE;
const digest = sqliteDigestCheck;
const uuid = (
  column: string,
) => `length(${column})=36 AND substr(${column},9,1)='-'
  AND substr(${column},14,1)='-' AND substr(${column},19,1)='-' AND substr(${column},24,1)='-'
  AND length(replace(${column},'-',''))=32 AND replace(${column},'-','') NOT GLOB '*[^0-9a-f]*'`;
const timestamp = (column: string) =>
  `datetime(${column}) IS NOT NULL AND ${column} GLOB '*Z'`;
const namespace = (
  left: string,
  right: string,
) => `${left}.store_id=${right}.store_id
  AND ${left}.os_boot_identity=${right}.os_boot_identity
  AND ${left}.pid_namespace=${right}.pid_namespace
  AND ${left}.driver=${right}.driver`;

export const ISOLATION_MCP_FACADE_GUARDS = [
  "isolation_mcp_facade_insert_guard",
  "isolation_mcp_facade_update_guard",
  "isolation_mcp_facade_delete_guard",
  "isolation_mcp_facade_parent_insert_guard",
  "isolation_mcp_facade_parent_update_guard",
  "isolation_mcp_facade_parent_compaction",
  "isolation_mcp_facade_hold_parent",
] as const;
export const ISOLATION_MCP_FACADE_INDEX =
  "isolation_mcp_facade_live_native_idx";

export const ISOLATION_MCP_FACADE_TABLE_SCHEMA = `
CREATE TABLE ${table} (
  parent_execution_id TEXT PRIMARY KEY NOT NULL REFERENCES isolation_process_scopes(execution_id) ON DELETE RESTRICT,
  execution_id TEXT NOT NULL UNIQUE CHECK (${uuid("execution_id")} AND execution_id<>parent_execution_id),
  authority_digest TEXT NOT NULL CHECK (${digest("authority_digest")}),
  host_session_id TEXT NOT NULL UNIQUE CHECK (${uuid("host_session_id")}),
  expires_at TEXT NOT NULL CHECK (${timestamp("expires_at")}),
  phase TEXT NOT NULL DEFAULT 'pending' CHECK (phase IN ('pending','registered','held','retired')),
  native_scope_key TEXT CHECK (length(native_scope_key) BETWEEN 1 AND 20 AND native_scope_key NOT GLOB '*[^0-9]*'
    AND substr(native_scope_key,1,1)<>'0' AND native_scope_key<>'1'
    AND (length(native_scope_key)<20 OR native_scope_key<='18446744073709551615')),
  worker_pid INTEGER CHECK (worker_pid BETWEEN 2 AND 2147483647),
  native_witness_json TEXT CHECK (native_witness_json IS NULL OR
    CASE WHEN json_valid(native_witness_json) THEN
      length(CAST(native_witness_json AS BLOB))<=256 AND json_type(native_witness_json)='object'
      AND json_type(native_witness_json,'$.scopeKey') IS 'text'
      AND json_extract(native_witness_json,'$.scopeKey') IS native_scope_key
      AND json_extract(native_witness_json,'$.driver') IS 'darwin_seatbelt'
      AND json_type(native_witness_json,'$.monitorPid') IS 'integer'
      AND json_extract(native_witness_json,'$.monitorPid') BETWEEN 2 AND 2147483647
      AND json_extract(native_witness_json,'$.monitorPid')<>worker_pid
    ELSE 0 END),
  registered_at TEXT CHECK (registered_at IS NULL OR (${timestamp("registered_at")} AND julianday(registered_at)<julianday(expires_at))),
  retirement_kind TEXT CHECK (retirement_kind IN ('no_start','scope_empty','os_boot_changed')),
  retirement_digest TEXT CHECK (${digest("retirement_digest")}),
  retired_at TEXT CHECK (retired_at IS NULL OR ${timestamp("retired_at")}),
  retired_os_boot_identity TEXT CHECK (retired_os_boot_identity IS NULL OR length(retired_os_boot_identity) BETWEEN 1 AND 256),
  compacted_at TEXT CHECK (compacted_at IS NULL OR (${timestamp("compacted_at")} AND phase='retired')),
  CHECK ((registered_at IS NULL)=(native_scope_key IS NULL)),
  CHECK ((registered_at IS NULL)=(worker_pid IS NULL)),
  CHECK ((native_witness_json IS NOT NULL)=(registered_at IS NOT NULL AND compacted_at IS NULL)),
  CHECK (phase<>'pending' OR registered_at IS NULL),
  CHECK (phase<>'registered' OR registered_at IS NOT NULL),
  CHECK ((phase='retired')=(retirement_kind IS NOT NULL) AND
    (retirement_kind IS NULL)=(retired_at IS NULL) AND (retired_at IS NULL)=(retirement_digest IS NULL)),
  CHECK (retirement_kind IS NOT 'scope_empty' OR registered_at IS NOT NULL),
  CHECK (retirement_kind IS NOT 'no_start' OR registered_at IS NULL),
  CHECK ((retirement_kind IS 'os_boot_changed')=(retired_os_boot_identity IS NOT NULL))
) STRICT;
CREATE INDEX ${ISOLATION_MCP_FACADE_INDEX} ON ${table}(native_scope_key)
  WHERE phase<>'retired' AND native_scope_key IS NOT NULL;
`;

export const ISOLATION_MCP_FACADE_TRIGGERS_SCHEMA = `
CREATE TRIGGER isolation_mcp_facade_insert_guard BEFORE INSERT ON ${table} BEGIN
  SELECT CASE WHEN NEW.phase<>'pending' OR NEW.native_scope_key IS NOT NULL
    OR EXISTS (SELECT 1 FROM isolation_process_scopes WHERE execution_id=NEW.execution_id)
    OR NOT EXISTS (
      SELECT 1 FROM isolation_process_scopes p
      JOIN command_receipts r ON r.command_id=p.command_id
      JOIN run_fences f ON f.run_id=p.run_id
      WHERE p.execution_id=NEW.parent_execution_id AND p.phase='pending'
        AND p.owner_kind='acp_session' AND p.driver='darwin_seatbelt'
        AND p.authority_digest=NEW.authority_digest
        AND r.phase='accepted' AND r.kind='session.create' AND r.retired_at IS NULL
        AND (r.host_session_id IS NULL OR r.host_session_id=NEW.host_session_id)
        AND f.assignment_id=p.assignment_id AND f.epoch=p.epoch
    ) THEN RAISE(ABORT,'MCP facade requires its current pending ACP owner') END;
END;
CREATE TRIGGER isolation_mcp_facade_update_guard BEFORE UPDATE ON ${table} BEGIN
  SELECT CASE WHEN NEW.parent_execution_id IS NOT OLD.parent_execution_id OR NEW.execution_id IS NOT OLD.execution_id
    OR NEW.host_session_id IS NOT OLD.host_session_id OR NEW.authority_digest IS NOT OLD.authority_digest
    OR NEW.expires_at IS NOT OLD.expires_at THEN RAISE(ABORT,'MCP facade owner is immutable') END;
  SELECT CASE WHEN NOT (
    OLD.phase=NEW.phase OR (OLD.phase='pending' AND NEW.phase IN ('registered','held','retired'))
      OR (OLD.phase='registered' AND NEW.phase IN ('held','retired'))
      OR (OLD.phase='held' AND NEW.phase='retired')
    ) THEN RAISE(ABORT,'Invalid MCP facade transition') END;
  SELECT CASE WHEN (OLD.registered_at IS NOT NULL AND (
       NEW.registered_at IS NOT OLD.registered_at OR NEW.native_scope_key IS NOT OLD.native_scope_key
       OR NEW.worker_pid IS NOT OLD.worker_pid
       OR (NEW.compacted_at IS NULL AND NEW.native_witness_json IS NOT OLD.native_witness_json)))
    OR (OLD.retired_at IS NOT NULL AND (
       NEW.retired_at IS NOT OLD.retired_at OR NEW.retirement_kind IS NOT OLD.retirement_kind
       OR NEW.retirement_digest IS NOT OLD.retirement_digest OR NEW.retired_os_boot_identity IS NOT OLD.retired_os_boot_identity))
    OR (OLD.compacted_at IS NOT NULL AND NEW.compacted_at IS NOT OLD.compacted_at)
    THEN RAISE(ABORT,'MCP facade proof is write-once') END;
  SELECT CASE WHEN OLD.registered_at IS NULL AND NEW.registered_at IS NOT NULL AND (
    NEW.phase<>'registered'
    OR (SELECT count(*) FROM json_each(NEW.native_witness_json))<>3
    OR NOT EXISTS (
      SELECT 1 FROM isolation_process_scopes p
      JOIN command_receipts r ON r.command_id=p.command_id JOIN run_fences f ON f.run_id=p.run_id
      WHERE p.execution_id=NEW.parent_execution_id AND p.phase IN ('pending','registered')
        AND r.phase='accepted' AND r.retired_at IS NULL AND f.assignment_id=p.assignment_id AND f.epoch=p.epoch
    )
    OR EXISTS (
      SELECT 1 FROM isolation_process_scopes p JOIN isolation_process_scopes s ON ${namespace("p", "s")}
      WHERE p.execution_id=NEW.parent_execution_id AND s.phase<>'retired' AND s.native_scope_key=NEW.native_scope_key
    )
    OR EXISTS (
      SELECT 1 FROM ${table} other
      JOIN isolation_process_scopes op ON op.execution_id=other.parent_execution_id
      JOIN isolation_process_scopes p ON ${namespace("p", "op")}
      WHERE p.execution_id=NEW.parent_execution_id AND other.phase<>'retired'
        AND other.native_scope_key=NEW.native_scope_key AND other.execution_id<>NEW.execution_id
    )
  ) THEN RAISE(ABORT,'MCP facade registration conflicts with its native owner') END;
  SELECT CASE WHEN NEW.retirement_kind='os_boot_changed' AND EXISTS (
    SELECT 1 FROM isolation_process_scopes p WHERE p.execution_id=NEW.parent_execution_id
      AND p.os_boot_identity=NEW.retired_os_boot_identity
  ) THEN RAISE(ABORT,'MCP facade retirement requires a changed OS boot') END;
  SELECT CASE WHEN NEW.compacted_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM isolation_process_scopes p WHERE p.execution_id=NEW.parent_execution_id
      AND p.compacted_at=NEW.compacted_at
  ) THEN RAISE(ABORT,'MCP facade compaction requires its retired ACP owner') END;
END;
CREATE TRIGGER isolation_mcp_facade_delete_guard BEFORE DELETE ON ${table}
  BEGIN SELECT RAISE(ABORT,'MCP facade retirement evidence is retained'); END;
CREATE TRIGGER isolation_mcp_facade_parent_insert_guard BEFORE INSERT ON isolation_process_scopes
  WHEN EXISTS (SELECT 1 FROM ${table} c WHERE c.execution_id=NEW.execution_id)
  BEGIN SELECT RAISE(ABORT,'Isolation execution ID already belongs to a companion'); END;
CREATE TRIGGER isolation_mcp_facade_parent_update_guard BEFORE UPDATE ON isolation_process_scopes BEGIN
  SELECT CASE WHEN NEW.phase<>'retired' AND NEW.native_scope_key IS NOT NULL AND EXISTS (
    SELECT 1 FROM ${table} c JOIN isolation_process_scopes p ON p.execution_id=c.parent_execution_id
    WHERE c.native_scope_key=NEW.native_scope_key AND c.phase<>'retired' AND ${namespace("p", "NEW")}
  ) THEN RAISE(ABORT,'Isolation native key already belongs to a companion') END;
  SELECT CASE WHEN OLD.registered_at IS NULL AND NEW.registered_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM ${table} c WHERE c.parent_execution_id=NEW.execution_id AND NOT EXISTS (
      SELECT 1 FROM session_process_obligations s WHERE s.command_id=NEW.session_process_command_id
        AND s.host_session_id=c.host_session_id AND s.phase='registered'
    )
  ) THEN RAISE(ABORT,'Isolation registration differs from its MCP facade host session') END;
  SELECT CASE WHEN OLD.applied_at IS NULL AND NEW.applied_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM ${table} c WHERE c.parent_execution_id=NEW.execution_id AND
      (c.phase<>'registered' OR julianday(c.expires_at)<=julianday(NEW.applied_at) OR NOT EXISTS (
        SELECT 1 FROM session_process_obligations s WHERE s.command_id=NEW.session_process_command_id
          AND s.host_session_id=c.host_session_id AND s.phase='registered'
      ))
  ) THEN RAISE(ABORT,'Isolation application requires its current registered MCP facade') END;
  SELECT CASE WHEN (NEW.phase='retired' OR NEW.compacted_at IS NOT NULL) AND EXISTS (
    SELECT 1 FROM ${table} c WHERE c.parent_execution_id=NEW.execution_id AND c.phase<>'retired'
  ) THEN RAISE(ABORT,'MCP facade retirement remains unconfirmed') END;
END;
CREATE TRIGGER isolation_mcp_facade_parent_compaction AFTER UPDATE OF compacted_at ON isolation_process_scopes
  WHEN OLD.compacted_at IS NULL AND NEW.compacted_at IS NOT NULL
  BEGIN UPDATE ${table} SET compacted_at=NEW.compacted_at,native_witness_json=NULL
    WHERE parent_execution_id=NEW.execution_id; END;
CREATE TRIGGER isolation_mcp_facade_hold_parent AFTER UPDATE OF phase ON ${table}
  WHEN NEW.phase='held'
  BEGIN UPDATE isolation_process_scopes SET phase='held',hold_reason=COALESCE(hold_reason,'scope_unverified')
    WHERE execution_id=NEW.parent_execution_id AND phase<>'retired'; END;
`;

export const ISOLATION_MCP_FACADE_SCHEMA = `${ISOLATION_MCP_FACADE_TABLE_SCHEMA}${ISOLATION_MCP_FACADE_TRIGGERS_SCHEMA}`;

const digestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const keySchema = z
  .string()
  .regex(/^[1-9][0-9]{0,19}$/u)
  .refine(
    (value) => BigInt(value) > 1n && BigInt(value) <= 18446744073709551615n,
  );
const proof = z.strictObject({
  parentExecutionId: z.uuid(),
  executionId: z.uuid(),
  authorityDigest: digestSchema,
});
const reservation = proof.extend({
  hostSessionId: z.uuid(),
  expiresAt: z.iso.datetime({ precision: 3 }),
});
const registration = proof
  .extend({
    workerPid: z.int().min(2).max(2147483647),
    witness: z.strictObject({
      driver: z.literal("darwin_seatbelt"),
      scopeKey: keySchema,
      monitorPid: z.int().min(2).max(2147483647),
    }),
  })
  .refine((value) => value.workerPid !== value.witness.monitorPid, {
    path: ["workerPid"],
  });
const retiring = proof.extend({ retirementDigest: digestSchema });
const retirement = z.discriminatedUnion("kind", [
  retiring.extend({ kind: z.literal("no_start") }),
  retiring.extend({
    kind: z.literal("scope_empty"),
    nativeScopeKey: keySchema,
  }),
  retiring.extend({
    kind: z.literal("os_boot_changed"),
    observedOsBootIdentity: z.string().min(1).max(256),
  }),
]);

export type IsolationMcpFacadeProof = z.infer<typeof proof>;
export type IsolationMcpFacadeReservation = z.infer<typeof reservation>;
export type IsolationMcpFacadeRegistration = z.infer<typeof registration>;
export type IsolationMcpFacadeRetirement = z.infer<typeof retirement>;
export type IsolationMcpFacade = Readonly<{
  parent_execution_id: string;
  execution_id: string;
  authority_digest: string;
  host_session_id: string;
  expires_at: string;
  host_key: string;
  store_id: string;
  supervisor_boot_id: string;
  os_boot_identity: string;
  pid_namespace: string;
  driver: "darwin_seatbelt";
  native_scope_key: string | null;
  native_witness_json: string | null;
  worker_pid: number | null;
  phase: "pending" | "registered" | "held" | "retired";
  registered_at: string | null;
  retirement_kind: IsolationMcpFacadeRetirement["kind"] | null;
  retirement_digest: string | null;
  retired_at: string | null;
  retired_os_boot_identity: string | null;
  compacted_at: string | null;
}>;

function conflict(message: string): never {
  throw new HostRuntimeEventError("command_invariant_conflict", message);
}

export function createIsolationMcpFacadeStore(
  input: Readonly<{
    db: DatabaseSync;
    storage: SqliteStorage;
    hostKey: string;
    storeId: string;
    bootId: string;
    osBootIdentity: string;
    pidNamespace: string;
    now: () => Date;
  }>,
) {
  const {
    db,
    storage,
    hostKey,
    storeId,
    bootId,
    osBootIdentity,
    pidNamespace,
    now,
  } = input;

  function get(parentExecutionId: string): IsolationMcpFacade | null {
    return (
      (db
        .prepare(
          `
      SELECT c.*,p.host_key,p.store_id,p.supervisor_boot_id,p.os_boot_identity,p.pid_namespace,p.driver
      FROM ${table} c JOIN isolation_process_scopes p ON p.execution_id=c.parent_execution_id
      WHERE c.parent_execution_id=? AND p.host_key=? AND p.store_id=?
    `,
        )
        .get(parentExecutionId, hostKey, storeId) as
        IsolationMcpFacade | undefined) ?? null
    );
  }

  function verify(claim: IsolationMcpFacadeProof): IsolationMcpFacade {
    const found = get(claim.parentExecutionId);

    if (
      !found ||
      found.execution_id !== claim.executionId ||
      found.authority_digest !== claim.authorityDigest
    )
      return conflict("MCP facade does not match its retained owner");

    return found;
  }

  function reserveInTransaction(input: IsolationMcpFacadeReservation): void {
    if (!db.isTransaction)
      conflict("MCP facade reservation requires the ACP receipt transaction");
    const claim = reservation.parse(input);
    const existing = get(claim.parentExecutionId);

    if (existing) {
      verify(claim);
      if (
        existing.host_session_id !== claim.hostSessionId ||
        existing.expires_at !== claim.expiresAt
      )
        conflict(
          "MCP facade reservation replay changed its original host session or expiry",
        );
      return;
    }
    if (Date.parse(claim.expiresAt) <= now().getTime())
      conflict("MCP facade reservation has expired");
    db.prepare(
      `INSERT INTO ${table} (parent_execution_id,execution_id,authority_digest,host_session_id,expires_at)
      VALUES(?,?,?,?,?)`,
    ).run(
      claim.parentExecutionId,
      claim.executionId,
      claim.authorityDigest,
      claim.hostSessionId,
      claim.expiresAt,
    );
  }

  function register(input: IsolationMcpFacadeRegistration): void {
    writeTx(storage, db, () => {
      const claim = registration.parse(input);
      const found = verify(claim);
      const encoded = canonicalCommandJson(claim.witness);
      const instant = now();

      if (
        found.supervisor_boot_id !== bootId ||
        found.os_boot_identity !== osBootIdentity ||
        found.pid_namespace !== pidNamespace ||
        Date.parse(found.expires_at) <= instant.getTime()
      )
        conflict(
          "MCP facade registration lost its original boot, namespace or deadline",
        );
      if (
        found.phase === "registered" &&
        found.native_witness_json === encoded &&
        found.worker_pid === claim.workerPid
      )
        return;
      if (found.phase !== "pending")
        conflict("MCP facade cannot register or replace its native scope");
      db.prepare(
        `UPDATE ${table} SET phase='registered',native_scope_key=?,native_witness_json=?,worker_pid=?,registered_at=?
        WHERE parent_execution_id=?`,
      ).run(
        claim.witness.scopeKey,
        encoded,
        claim.workerPid,
        instant.toISOString(),
        claim.parentExecutionId,
      );
    });
  }

  function hold(input: IsolationMcpFacadeProof): void {
    writeTx(storage, db, () => {
      const found = verify(proof.parse(input));

      if (found.phase === "retired")
        conflict("A retired MCP facade cannot be held");
      db.prepare(
        `UPDATE ${table} SET phase='held' WHERE parent_execution_id=?`,
      ).run(found.parent_execution_id);
    });
  }

  function retire(input: IsolationMcpFacadeRetirement): void {
    writeTx(storage, db, () => {
      const claim = retirement.parse(input);
      const found = verify(claim);
      const observedBoot =
        claim.kind === "os_boot_changed" ? claim.observedOsBootIdentity : null;

      if (
        claim.kind === "scope_empty" &&
        found.native_scope_key !== claim.nativeScopeKey
      )
        conflict("MCP facade retirement does not match the native scope");
      if (found.phase === "retired") {
        if (
          found.retirement_kind !== claim.kind ||
          found.retirement_digest !== claim.retirementDigest ||
          found.retired_os_boot_identity !== observedBoot
        )
          conflict(
            "MCP facade retirement replay differs from its original proof",
          );
        return;
      }
      if (
        claim.kind === "scope_empty" &&
        (found.os_boot_identity !== osBootIdentity ||
          found.pid_namespace !== pidNamespace)
      )
        conflict(
          "MCP facade retirement does not match the original native namespace",
        );
      if (
        claim.kind === "os_boot_changed" &&
        (observedBoot !== osBootIdentity ||
          observedBoot === found.os_boot_identity)
      )
        conflict("MCP facade retirement requires a verified changed OS boot");
      if (claim.kind === "no_start" && found.registered_at !== null)
        conflict("A registered MCP facade cannot retire as no-start");
      db.prepare(
        `UPDATE ${table} SET phase='retired',retirement_kind=?,retirement_digest=?,retired_at=?,retired_os_boot_identity=?
        WHERE parent_execution_id=?`,
      ).run(
        claim.kind,
        claim.retirementDigest,
        now().toISOString(),
        observedBoot,
        found.parent_execution_id,
      );
    });
  }

  return { get, reserveInTransaction, register, hold, retire };
}

export type IsolationMcpFacadeStore = Omit<
  ReturnType<typeof createIsolationMcpFacadeStore>,
  "reserveInTransaction"
>;
