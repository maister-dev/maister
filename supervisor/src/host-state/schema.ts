import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import type { Logger } from "pino";
import type { HostProcessContext } from "../session-process-context";

import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  mkdirSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  ISOLATION_MCP_FACADE_GUARDS,
  ISOLATION_MCP_FACADE_INDEX,
  ISOLATION_MCP_FACADE_SCHEMA,
  ISOLATION_MCP_FACADE_TABLE,
  ISOLATION_MCP_FACADE_TABLE_SCHEMA,
  ISOLATION_MCP_FACADE_TRIGGERS_SCHEMA,
} from "../isolation-mcp-facade-store";
import {
  ISOLATION_SCOPE_TABLE,
  ISOLATION_SCOPE_TABLE_AND_INDEXES_SCHEMA,
  ISOLATION_SCOPE_TRIGGERS_SCHEMA,
  ISOLATION_STORE_SCHEMA,
} from "../isolation-store";
import {
  PROTECTED_SESSION_HOME_ALTER_AND_TABLE_SCHEMA,
  PROTECTED_SESSION_HOME_INSERT_GUARD_TRIGGER,
  PROTECTED_SESSION_HOME_SCHEMA,
  PROTECTED_SESSION_HOME_TRIGGERS_SCHEMA,
} from "../protected-session-home-store";
import { PROJECT_RECEIPTS_SCHEMA } from "../non-run-receipts";
import { OPERATIONAL_INTEGRITY_SCHEMA } from "../operational-integrity-store";
import { OUTBOX_ACK_SCHEMA } from "../outbox-ack";
import {
  ACTIVE_FRAME_SCHEMA,
  OUTBOX_BUDGET_SCHEMA,
  RUNTIME_EVENT_PRESSURE_EPISODE_COLUMNS,
} from "../outbox-budget";
import {
  ACTIVE_FILE_PROGRESS_SCHEMA,
  RUNTIME_FILE_BUDGET_SCHEMA,
} from "../runtime-file-budget";
import { reuseSqliteStatements } from "../sqlite-statements";

import {
  HOST_STATE_FILE,
  HOST_STATE_SCHEMA_VERSION,
  HostRuntimeEventError,
  HostStateUnwritableError,
} from "./types";

const WORKSPACES_COLUMNS = `
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  project_slug TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  real_path TEXT NOT NULL,
  repo_path TEXT,
  run_dir TEXT NOT NULL,
  context_mounts TEXT,
  adopted_at TEXT NOT NULL,
  released_at TEXT`;

// One ACTIVE handle per (run, realpath). Released rows stay as history, so the
// same path can be re-adopted after a release (an ADR-141 reopen re-creates
// the worktree at the same path).
const WORKSPACES_ACTIVE_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS workspaces_active_uq
  ON workspaces (run_id, real_path) WHERE released_at IS NULL`;

// Inventory probes paths across all runs; index only the exceptional corrupt rows.
const RUNTIME_OBJECTS_CORRUPT_PATH_INDEX = `
CREATE INDEX IF NOT EXISTS runtime_objects_corrupt_path_idx
  ON runtime_objects (private_path) WHERE state = 'corrupt';
`;

// IDX-12: `sessionProcessesForRun` reads all phases (including released) for one
// run ordered by (registered_at, command_id), so the partial pending index
// cannot serve it. Shared by the fresh schema and MIGRATE_V22_TO_V23.
const SESSION_PROCESS_RUN_INDEX = `
CREATE INDEX IF NOT EXISTS session_process_run_idx
  ON session_process_obligations(run_id, registered_at, command_id);
`;

const SESSION_PROCESS_SCHEMA = `
CREATE TABLE IF NOT EXISTS session_process_obligations (
  command_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK (typeof(epoch)='integer' AND epoch > 0),
  host_session_id TEXT UNIQUE,
  process_group INTEGER CHECK (process_group IS NULL OR typeof(process_group)='integer' AND process_group > 0),
  process_owner_kind TEXT NOT NULL DEFAULT 'posix_pgid' CHECK (process_owner_kind IN ('posix_pgid','win32_job')),
  process_owner_token TEXT CHECK ((process_owner_kind='posix_pgid' AND process_owner_token IS NULL)
    OR (process_owner_kind='win32_job' AND typeof(process_owner_token)='text' AND length(process_owner_token)=32 AND process_owner_token NOT GLOB '*[^0-9a-f]*')),
  os_boot_identity TEXT,
  pid_namespace TEXT,
  retired_os_boot_identity TEXT,
  phase TEXT NOT NULL CHECK (phase IN ('registered','unproven','released')),
  registered_at TEXT NOT NULL CHECK (datetime(registered_at) IS NOT NULL),
  retired_at TEXT CHECK (retired_at IS NULL OR datetime(retired_at) IS NOT NULL),
  CHECK (phase='released' OR retired_os_boot_identity IS NULL),
  CHECK ((phase = 'unproven' AND process_group IS NULL AND retired_at IS NULL)
    OR (phase = 'registered' AND process_group IS NOT NULL AND process_group > 0 AND host_session_id IS NOT NULL AND retired_at IS NULL AND os_boot_identity IS NOT NULL AND pid_namespace IS NOT NULL)
    OR (phase = 'released' AND retired_at IS NOT NULL AND (
      process_group IS NOT NULL AND host_session_id IS NOT NULL
      OR os_boot_identity IS NOT NULL AND retired_os_boot_identity IS NOT NULL AND os_boot_identity<>retired_os_boot_identity)))
);
CREATE INDEX IF NOT EXISTS session_process_pending_run_idx
  ON session_process_obligations(run_id, registered_at) WHERE phase <> 'released';
CREATE UNIQUE INDEX IF NOT EXISTS session_process_active_group_uq
  ON session_process_obligations(process_group) WHERE phase = 'registered';
${SESSION_PROCESS_RUN_INDEX}
`;

const WORKSPACE_WAIT_SCHEMA = `CREATE TABLE IF NOT EXISTS workspace_wait_witnesses (
  wait_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  head_sha TEXT NOT NULL
);`;

const WORKSPACE_EXECUTION_SCHEMA = `
CREATE TABLE workspace_execution_state (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL DEFAULT 1 CHECK (typeof(generation) = 'integer' AND generation > 0),
  input_digest TEXT CHECK (input_digest IS NULL OR
    (length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*')),
  materialization_generation INTEGER NOT NULL DEFAULT 0 CHECK (typeof(materialization_generation) = 'integer' AND materialization_generation >= 0),
  materialization_digest TEXT,
  operation_fence INTEGER NOT NULL DEFAULT 0 CHECK (typeof(operation_fence) = 'integer' AND operation_fence >= 0),
  operation_claim_id TEXT,
  CHECK ((materialization_generation = 0 AND materialization_digest IS NULL)
    OR (materialization_generation > 0 AND materialization_digest IS NOT NULL
      AND length(materialization_digest) = 64 AND materialization_digest NOT GLOB '*[^0-9a-f]*')),
  CHECK (operation_claim_id IS NULL OR (operation_fence > 0 AND length(operation_claim_id) = 36))
);
INSERT INTO workspace_execution_state(workspace_id) SELECT id FROM workspaces;
CREATE TRIGGER seed_workspace_execution_state AFTER INSERT ON workspaces
  BEGIN INSERT INTO workspace_execution_state(workspace_id) VALUES (NEW.id); END;
`;

const WORKSPACE_PREPARATION_MODE_SCHEMA = `
ALTER TABLE workspace_execution_state ADD COLUMN preparation_mode TEXT CHECK (
  preparation_mode IN ('ownWorktree', 'sharedWorktree', 'readOnlyCheckout', 'directory', 'emptyDirectory'));
WITH verified AS (
  SELECT w.id, min(json_extract(r.body_json, '$.result.workspace.mode')) AS mode
  FROM command_receipts r
  JOIN workspaces w ON w.run_id = r.run_id AND w.id = json_extract(r.body_json, '$.result.workspace.handle')
  JOIN workspace_execution_state x ON x.workspace_id = w.id
  JOIN host_identity h ON h.host_key = r.host_key
  WHERE r.kind = 'workspace.prepare' AND r.phase = 'completed' AND r.retired_at IS NULL
    AND r.request_schema = 'maister.workspace.command.request.v1'
    AND json_extract(r.body_json, '$.result.workspace.generation') = x.generation
    AND json_extract(r.body_json, '$.result.inputDigest') = x.input_digest
    AND ((w.kind = 'git_worktree' AND json_extract(r.body_json, '$.result.workspace.mode') IN
      ('ownWorktree', 'sharedWorktree', 'readOnlyCheckout'))
      OR (w.kind = 'directory' AND json_extract(r.body_json, '$.result.workspace.mode') IN
      ('directory', 'emptyDirectory')))
  GROUP BY w.id HAVING count(DISTINCT json_extract(r.body_json, '$.result.workspace.mode')) = 1
)
UPDATE workspace_execution_state AS x SET preparation_mode = verified.mode
  FROM verified WHERE verified.id = x.workspace_id;
`;

const WORKSPACE_CANCEL_FENCE_SCHEMA = `
CREATE TABLE IF NOT EXISTS workspace_workload_cancel_fences (
  target_command_id TEXT PRIMARY KEY,
  cancellation_command_id TEXT NOT NULL UNIQUE REFERENCES command_receipts(command_id),
  run_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  assignment_epoch INTEGER NOT NULL CHECK (assignment_epoch > 0),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  generation INTEGER NOT NULL CHECK (generation > 0)
);
`;

const WORKSPACE_PUBLICATION_FENCE_SCHEMA = `
ALTER TABLE workspace_execution_state ADD COLUMN publication_fence INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(publication_fence) = 'integer' AND publication_fence >= 0);
`;

const HOST_CHANNEL_SCHEMA = `
CREATE TABLE IF NOT EXISTS host_channel_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  store_id TEXT NOT NULL CHECK (length(store_id) = 36),
  instance_id TEXT,
  credential_id TEXT,
  credential_generation INTEGER,
  CHECK ((instance_id IS NULL AND credential_id IS NULL AND credential_generation IS NULL)
      OR (instance_id IS NOT NULL AND credential_id IS NOT NULL AND credential_generation IS NOT NULL
          AND credential_generation > 0))
) STRICT;
`;

const HOST_PROJECT_BINDING_SCHEMA = `
CREATE TABLE IF NOT EXISTS host_project_bindings (
  repository_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  digest TEXT NOT NULL CHECK (length(digest) = 64),
  source_revision TEXT,
  locator TEXT,
  ref TEXT,
  CHECK ((source_revision IS NULL AND locator IS NULL AND ref IS NULL)
      OR (source_revision IS NOT NULL AND locator IS NOT NULL AND ref IS NOT NULL))
) STRICT;
`;

const HOST_COMPANY_BINDING_SCHEMA = `
CREATE TABLE IF NOT EXISTS host_company_bindings (
  company_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision > 0),
  digest TEXT NOT NULL CHECK (length(digest) = 64),
  applied_at TEXT NOT NULL,
  removed_at TEXT
) STRICT;
`;

const SCHEMA = `
${HOST_CHANNEL_SCHEMA}
${HOST_PROJECT_BINDING_SCHEMA}
${HOST_COMPANY_BINDING_SCHEMA}
${PROJECT_RECEIPTS_SCHEMA}
${OPERATIONAL_INTEGRITY_SCHEMA}
CREATE TABLE IF NOT EXISTS host_identity (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  host_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS run_fences (
  run_id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspaces (${WORKSPACES_COLUMNS},file_roots TEXT,company_id TEXT CHECK ((company_id IS NULL AND project_slug <> '_company') OR (company_id IS NOT NULL AND length(company_id) BETWEEN 1 AND 128 AND project_slug='_company' AND kind='directory' AND repo_path IS NULL AND context_mounts IS NULL)));
${WORKSPACES_ACTIVE_INDEX};
${WORKSPACE_WAIT_SCHEMA}
${WORKSPACE_EXECUTION_SCHEMA}
CREATE TABLE IF NOT EXISTS command_receipts (
  command_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  assignment_id TEXT,
  epoch INTEGER NOT NULL,
  host_session_id TEXT,
  request_digest TEXT,
  request_schema TEXT,
  request_version INTEGER NOT NULL DEFAULT 1 CHECK (request_version IN (1, 2)),
  host_key TEXT,
  accepted_sequence TEXT,
  terminal_stream_id TEXT,
  terminal_sequence TEXT,
  event_id TEXT,
  phase TEXT NOT NULL,
  http_status INTEGER NOT NULL,
  body_json TEXT NOT NULL,
  received_at TEXT NOT NULL,
  completed_at TEXT,
  retired_at TEXT
);
CREATE INDEX IF NOT EXISTS command_receipts_received_idx ON command_receipts (received_at);
CREATE INDEX IF NOT EXISTS command_receipts_event_idx ON command_receipts (event_id) WHERE event_id IS NOT NULL;
${WORKSPACE_PREPARATION_MODE_SCHEMA}
${WORKSPACE_CANCEL_FENCE_SCHEMA}
${WORKSPACE_PUBLICATION_FENCE_SCHEMA}
${SESSION_PROCESS_SCHEMA}
CREATE TABLE IF NOT EXISTS runtime_objects (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  assignment_epoch INTEGER NOT NULL,
  host_session_id TEXT,
  kind TEXT NOT NULL,
  logical_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER,
  sha256 TEXT,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  retention_class TEXT NOT NULL,
  state TEXT NOT NULL,
  private_path TEXT NOT NULL,
  producer_path TEXT,
  sealed_device TEXT,
  sealed_inode TEXT,
  created_at TEXT NOT NULL,
  sealed_at TEXT,
  expires_at TEXT,
  deleted_at TEXT,
  last_error_json TEXT
);
CREATE INDEX IF NOT EXISTS runtime_objects_run_state_idx ON runtime_objects (run_id, state, created_at);
CREATE INDEX IF NOT EXISTS runtime_objects_expiry_idx ON runtime_objects (expires_at) WHERE expires_at IS NOT NULL;
${RUNTIME_OBJECTS_CORRUPT_PATH_INDEX}
CREATE TABLE IF NOT EXISTS runtime_event_streams (
  stream_id TEXT PRIMARY KEY,
  next_sequence TEXT NOT NULL,
  acknowledged_through TEXT,
  acknowledged_sort_key TEXT,
  replay_floor_sequence TEXT,
  replay_floor_sort_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runtime_event_outbox (
  stream_id TEXT NOT NULL,
  sequence TEXT NOT NULL,
  sequence_sort_key TEXT NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  envelope_json TEXT NOT NULL,
  encoded_bytes INTEGER NOT NULL CHECK (encoded_bytes >= 0),
  budget_partition TEXT NOT NULL DEFAULT 'regular' CHECK (budget_partition IN ('regular', 'control', 'emergency')),
  occurred_at TEXT NOT NULL,
  acknowledged_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (stream_id, sequence),
  FOREIGN KEY (stream_id) REFERENCES runtime_event_streams (stream_id)
);
CREATE INDEX IF NOT EXISTS runtime_event_outbox_stream_replay_idx
  ON runtime_event_outbox (stream_id, sequence_sort_key);
CREATE INDEX IF NOT EXISTS runtime_event_outbox_stream_pending_idx
  ON runtime_event_outbox (stream_id, acknowledged_at, sequence_sort_key);
${OUTBOX_BUDGET_SCHEMA}
${RUNTIME_EVENT_PRESSURE_EPISODE_COLUMNS}
${OUTBOX_ACK_SCHEMA}
${RUNTIME_FILE_BUDGET_SCHEMA}
`;

// user_version 0 stores carry an inline UNIQUE (run_id, real_path) on
// `workspaces`, which CREATE TABLE IF NOT EXISTS cannot drop: rebuild the
// table under the partial unique index, keeping every row.
const MIGRATE_V0_TO_V1 = `
BEGIN;
CREATE TABLE workspaces_v1 (${WORKSPACES_COLUMNS});
INSERT INTO workspaces_v1
  SELECT id, run_id, project_slug, kind, path, real_path, repo_path, run_dir, context_mounts, adopted_at, released_at
  FROM workspaces;
DROP TABLE workspaces;
ALTER TABLE workspaces_v1 RENAME TO workspaces;
${WORKSPACES_ACTIVE_INDEX};
PRAGMA user_version = 1;
COMMIT;
`;

// Event sequences are decimal strings rather than SQLite INTEGER values: the
// public event envelope promises precision beyond JavaScript's safe integer
// range, while lexical sort keys retain an indexed, deterministic replay
// order through the signed 64-bit host counter limit.
const MIGRATE_V1_TO_V2 = `
BEGIN;
CREATE TABLE runtime_event_streams (
  stream_id TEXT PRIMARY KEY,
  next_sequence TEXT NOT NULL,
  acknowledged_through TEXT,
  acknowledged_sort_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE runtime_event_outbox (
  stream_id TEXT NOT NULL,
  sequence TEXT NOT NULL,
  sequence_sort_key TEXT NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  envelope_json TEXT NOT NULL,
  encoded_bytes INTEGER NOT NULL CHECK (encoded_bytes >= 0),
  occurred_at TEXT NOT NULL,
  acknowledged_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (stream_id, sequence),
  FOREIGN KEY (stream_id) REFERENCES runtime_event_streams (stream_id)
);
CREATE INDEX runtime_event_outbox_stream_replay_idx
  ON runtime_event_outbox (stream_id, sequence_sort_key);
CREATE INDEX runtime_event_outbox_stream_pending_idx
  ON runtime_event_outbox (stream_id, acknowledged_at, sequence_sort_key);
PRAGMA user_version = 2;
COMMIT;
`;

const MIGRATE_V2_TO_V3 = `
BEGIN;
ALTER TABLE runtime_event_streams ADD COLUMN replay_floor_sequence TEXT;
ALTER TABLE runtime_event_streams ADD COLUMN replay_floor_sort_key TEXT;
PRAGMA user_version = 3;
COMMIT;
`;

// Stage A receipt rows predate request identity and canonical event linkage.
// They remain readable as legacy rows (NULL columns); every Stage B write
// supplies both values when it atomically emits a session command event.
const MIGRATE_V3_TO_V4 = `
BEGIN;
ALTER TABLE command_receipts ADD COLUMN request_digest TEXT;
ALTER TABLE command_receipts ADD COLUMN event_id TEXT;
PRAGMA user_version = 4;
COMMIT;
`;

// The Stage B async prompt recovery boundary needs the assignment fence and
// host session that accepted the turn. Earlier Stage A rows remain readable
// with NULL provenance and continue through the bounded legacy path.
const MIGRATE_V4_TO_V5 = `
BEGIN;
ALTER TABLE command_receipts ADD COLUMN assignment_id TEXT;
ALTER TABLE command_receipts ADD COLUMN host_session_id TEXT;
PRAGMA user_version = 5;
COMMIT;
`;

const MIGRATE_V5_TO_V6 = `
BEGIN;
CREATE TABLE runtime_objects (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  assignment_epoch INTEGER NOT NULL,
  host_session_id TEXT,
  kind TEXT NOT NULL,
  logical_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER,
  sha256 TEXT,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  retention_class TEXT NOT NULL,
  state TEXT NOT NULL,
  private_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  sealed_at TEXT,
  expires_at TEXT,
  deleted_at TEXT,
  last_error_json TEXT
);
CREATE INDEX runtime_objects_run_state_idx ON runtime_objects (run_id, state, created_at);
CREATE INDEX runtime_objects_expiry_idx ON runtime_objects (expires_at) WHERE expires_at IS NOT NULL;
PRAGMA user_version = 6;
COMMIT;
`;

const MIGRATE_V6_TO_V7 = `
BEGIN IMMEDIATE;
ALTER TABLE runtime_event_outbox ADD COLUMN budget_partition TEXT NOT NULL DEFAULT 'regular'
  CHECK (budget_partition IN ('regular', 'control', 'emergency'));
${OUTBOX_BUDGET_SCHEMA}
UPDATE runtime_event_budget SET
  retained_count = (SELECT COUNT(*) FROM runtime_event_outbox),
  retained_bytes = (SELECT COALESCE(SUM(encoded_bytes), 0) FROM runtime_event_outbox),
  unacknowledged_count = (SELECT COUNT(*) FROM runtime_event_outbox WHERE acknowledged_at IS NULL),
  unacknowledged_bytes = (SELECT COALESCE(SUM(encoded_bytes), 0) FROM runtime_event_outbox WHERE acknowledged_at IS NULL)
WHERE partition = 'regular';
PRAGMA user_version = 7;
COMMIT;
`;

const MIGRATE_V7_TO_V8 = `
BEGIN IMMEDIATE;
${OUTBOX_ACK_SCHEMA}
PRAGMA user_version = 8;
COMMIT;
`;

const MIGRATE_V8_TO_V9 = `
BEGIN IMMEDIATE;
${RUNTIME_FILE_BUDGET_SCHEMA}
INSERT OR IGNORE INTO runtime_files (file_id, private_path, temporary_path, kind, wallet_id, capacity_bytes, written_bytes, sealed)
SELECT 'object:' || id, private_path, private_path || '.' || generation || '.partial', 'object', NULL,
  CASE WHEN state IN ('deleted', 'expired') THEN 0 WHEN state = 'pending' THEN 2 * COALESCE(size_bytes, 26214400) ELSE COALESCE(size_bytes, 26214400) END,
  CASE WHEN state IN ('available', 'deleting', 'corrupt') THEN COALESCE(size_bytes, 0) ELSE 0 END,
  CASE WHEN state = 'pending' THEN 0 ELSE 1 END FROM runtime_objects;
INSERT OR IGNORE INTO runtime_file_wallets (wallet_id, remaining_bytes)
SELECT wallet_id, 8388608 FROM runtime_event_wallets WHERE closed = 0;
PRAGMA user_version = 9;
COMMIT;
`;

const MIGRATE_V9_TO_V10 = `
BEGIN IMMEDIATE;
ALTER TABLE command_receipts ADD COLUMN request_schema TEXT;
ALTER TABLE command_receipts ADD COLUMN host_key TEXT;
ALTER TABLE command_receipts ADD COLUMN accepted_sequence TEXT;
ALTER TABLE command_receipts ADD COLUMN terminal_stream_id TEXT;
ALTER TABLE command_receipts ADD COLUMN terminal_sequence TEXT;
PRAGMA user_version = 10;
COMMIT;
`;

const MIGRATE_V10_TO_V11 = `
BEGIN IMMEDIATE;
ALTER TABLE command_receipts ADD COLUMN request_version INTEGER NOT NULL DEFAULT 1 CHECK (request_version IN (1, 2));
PRAGMA user_version = 11;
COMMIT;
`;

const MIGRATE_V11_TO_V12 = `
BEGIN IMMEDIATE;
ALTER TABLE command_receipts ADD COLUMN retired_at TEXT;
PRAGMA user_version = 12;
COMMIT;
`;

const MIGRATE_V12_TO_V13 = `
BEGIN IMMEDIATE;
ALTER TABLE runtime_objects ADD COLUMN producer_path TEXT;
ALTER TABLE runtime_objects ADD COLUMN sealed_device TEXT;
ALTER TABLE runtime_objects ADD COLUMN sealed_inode TEXT;
PRAGMA user_version = 13;
COMMIT;
`;

// Idempotent: a store reconstructed from the current schema may already carry
// the columns. The v13 bit also counted retained rows, so it is cleared and
// recomputed at open under the unACKed-only predicate (ADR-183).
function migrateV13ToV14(db: DatabaseSyncType): void {
  const columns = new Set(
    (
      db.prepare("PRAGMA table_info(runtime_event_pressure)").all() as Array<{
        name: string;
      }>
    ).map((column) => column.name),
  );

  db.exec("BEGIN IMMEDIATE");
  try {
    if (columns.has("since_ms")) {
      db.exec(`UPDATE runtime_event_pressure SET pressured = 0, since_ms = NULL,
        unacknowledged_count_at_start = NULL, unacknowledged_bytes_at_start = NULL`);
    } else {
      db.exec("UPDATE runtime_event_pressure SET pressured = 0");
      db.exec(RUNTIME_EVENT_PRESSURE_EPISODE_COLUMNS);
    }
    db.exec("PRAGMA user_version = 14");
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

const MIGRATE_V14_TO_V15 = `
BEGIN IMMEDIATE;
${RUNTIME_OBJECTS_CORRUPT_PATH_INDEX}
PRAGMA user_version = 15;
COMMIT;
`;

/** Wallet closure and absent history cannot prove physical retirement; preserve unknown owners independently. */
function seedMissingSessionProcesses(
  db: DatabaseSyncType,
  context: HostProcessContext,
  observedAt: string,
): void {
  const corrupt = db
    .prepare(
      `SELECT 1 FROM runtime_event_wallets wallet
      LEFT JOIN command_receipts receipt ON receipt.command_id=wallet.wallet_id
      WHERE (wallet.closed=0 AND receipt.command_id IS NULL)
        OR receipt.command_id IS NOT NULL AND (receipt.kind<>'session.create'
          OR receipt.run_id IS NOT wallet.run_id OR receipt.assignment_id IS NOT wallet.assignment_id
          OR receipt.epoch IS NOT wallet.assignment_epoch) LIMIT 1`,
    )
    .get();

  if (corrupt)
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "A legacy producer wallet has missing or conflicting create identity; preserve the store for diagnosis",
    );
  const isolationOwner = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
    .get(ISOLATION_SCOPE_TABLE)
    ? "AND NOT EXISTS (SELECT 1 FROM isolation_process_scopes s WHERE s.command_id=w.wallet_id)"
    : "";

  db.prepare(
    `INSERT INTO session_process_obligations
      (command_id,run_id,assignment_id,epoch,host_session_id,process_group,phase,registered_at,retired_at,os_boot_identity,pid_namespace)
      SELECT w.wallet_id,w.run_id,w.assignment_id,w.assignment_epoch,w.host_session_id,NULL,'unproven',?,NULL,?,?
      FROM runtime_event_wallets w LEFT JOIN command_receipts r ON r.command_id=w.wallet_id
      WHERE NOT EXISTS(SELECT 1 FROM session_process_obligations p WHERE p.command_id=w.wallet_id)
        ${isolationOwner}
        AND (r.phase='rejected' AND r.http_status BETWEEN 400 AND 599 AND r.completed_at IS NOT NULL
          AND w.host_session_id IS NULL AND r.host_session_id IS NULL
          AND json_type(r.body_json,'$.details.sessionCreateQuiescence')='object'
          AND json_type(r.body_json,'$.details.sessionCreateQuiescence.version')='integer'
          AND json_extract(r.body_json,'$.details.sessionCreateQuiescence.version')=1
          AND json_extract(r.body_json,'$.details.sessionCreateQuiescence.process')='not_started'
          AND (SELECT count(*) FROM json_each(r.body_json,'$.details.sessionCreateQuiescence'))=2
          AND NOT EXISTS(SELECT 1 FROM runtime_event_outbox e
            WHERE json_extract(e.envelope_json,'$.eventType')='session.created'
              AND json_extract(e.envelope_json,'$.payload.createdByCommandId')=w.wallet_id)) IS NOT TRUE`,
  ).run(observedAt, context.osBootIdentity, context.pidNamespace);
}

function migrateV15ToV16(
  db: DatabaseSyncType,
  context: HostProcessContext,
  observedAt: string,
): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(SESSION_PROCESS_SCHEMA);
    seedMissingSessionProcesses(db, context, observedAt);
    db.exec("PRAGMA user_version=16");
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

const MIGRATE_V16_TO_V17 = `
BEGIN IMMEDIATE;
ALTER TABLE workspaces ADD COLUMN company_id TEXT CHECK ((company_id IS NULL AND project_slug <> '_company') OR (company_id IS NOT NULL AND length(company_id) BETWEEN 1 AND 128 AND project_slug='_company' AND kind='directory' AND repo_path IS NULL AND context_mounts IS NULL));
PRAGMA user_version = 17;
COMMIT;
`;

const MIGRATE_V22_TO_V23 = `
BEGIN IMMEDIATE;
${SESSION_PROCESS_RUN_INDEX}
PRAGMA user_version = 23;
COMMIT;
`;

function migrateBeforeV26(db: DatabaseSyncType): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_info('session_process_obligations') WHERE name='process_owner_kind'",
        )
        .get()
    ) {
      db.exec(`ALTER TABLE session_process_obligations ADD COLUMN process_owner_kind TEXT NOT NULL DEFAULT 'posix_pgid'
        CHECK (process_owner_kind IN ('posix_pgid','win32_job'));
        ALTER TABLE session_process_obligations ADD COLUMN process_owner_token TEXT
        CHECK ((process_owner_kind='posix_pgid' AND process_owner_token IS NULL)
          OR (process_owner_kind='win32_job' AND typeof(process_owner_token)='text' AND length(process_owner_token)=32 AND process_owner_token NOT GLOB '*[^0-9a-f]*'));`);
    }
    db.exec("PRAGMA user_version = 27; COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function migrateV26ToV27(db: DatabaseSyncType): void {
  // v26 allowed a NULL Windows token through SQL three-valued logic. Never invent a witness.
  const columns = `command_id,run_id,assignment_id,epoch,host_session_id,process_group,
    process_owner_kind,process_owner_token,os_boot_identity,pid_namespace,retired_os_boot_identity,
    phase,registered_at,retired_at`;

  try {
    db.exec(`BEGIN IMMEDIATE;
      ALTER TABLE session_process_obligations RENAME TO prior_process_obligations;
      DROP INDEX session_process_pending_run_idx;
      DROP INDEX session_process_active_group_uq;
      DROP INDEX session_process_run_idx;
      ${SESSION_PROCESS_SCHEMA}
      INSERT INTO session_process_obligations (${columns}) SELECT ${columns} FROM prior_process_obligations;
      DROP TABLE prior_process_obligations;
      PRAGMA user_version = 27;
      COMMIT;`);
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function migrateToV29(db: DatabaseSyncType): void {
  // Both v28 lineages exist. Install missing receipt tables and leave old root identities unknown.
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(PROJECT_RECEIPTS_SCHEMA);
    // A pre-upgrade directory may already have changed. Never backfill a
    // witness from a later observation of an untrusted filesystem path.
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_info('workspaces') WHERE name='file_roots'",
        )
        .get()
    )
      db.exec("ALTER TABLE workspaces ADD COLUMN file_roots TEXT");
    db.exec("PRAGMA user_version = 29; COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function assertSupportedHostStore(
  db: DatabaseSync,
  version: number,
  strictTarget = false,
): void {
  // The isolation pilot used overlapping user_version values for unrelated
  // tables. Keep its bytes and identity intact until an explicit migration.
  const objects = db
    .prepare(
      `
    SELECT name FROM sqlite_schema WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%'
  `,
    )
    .all() as Array<{ name: string }>;
  const names = new Set(objects.map(({ name }) => name));

  if (names.size === 0 && version === 0) return;

  const required = [
    "host_identity",
    "run_fences",
    "command_receipts",
    "workspaces",
  ];

  if (version >= 22)
    required.push(
      "workspace_execution_state",
      "workspace_workload_cancel_fences",
    );
  if (version >= 23) required.push("session_process_run_idx");
  if (version >= 24) required.push("host_channel_state");
  if (version >= 25) required.push("host_project_bindings");
  const receipts = [
    "non_run_command_receipts",
    "managed_project_checkouts",
    "managed_project_current",
  ];
  const hasRoots =
    db
      .prepare(
        "SELECT 1 FROM pragma_table_info('workspaces') WHERE name='file_roots'",
      )
      .get() !== undefined;

  if (
    version >= 29 ||
    (version === 28 && (!hasRoots || receipts.some((name) => names.has(name))))
  )
    required.push(...receipts);
  if (version >= 29 && !hasRoots)
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "missing workspace root identity column",
    );
  if (version >= 30)
    required.push(
      "operational_integrity_snapshots",
      "operational_integrity_commands",
      "operational_worktree_branches",
    );
  if (version >= 31) required.push("host_company_bindings");
  if (version >= 32)
    required.push(
      ISOLATION_SCOPE_TABLE,
      "isolation_active_native_scope_uq",
      "isolation_scope_recovery_idx",
      "isolation_scope_workspace_hold_idx",
    );
  if (strictTarget)
    required.push(
      "isolation_scope_active_run_idx",
      "isolation_scope_active_workspace_idx",
    );
  if (version >= 33) required.push("protected_session_homes");
  const divergences = objects.filter(
    ({ name }) =>
      name.startsWith("operation_") ||
      name === "session_isolation_scopes" ||
      name === "workspace_root_identities",
  );
  const missing = required.filter((name) => !names.has(name));

  // The overlapping pilot and manager-local formats are also distinguishable
  // by the published workspace fence and the session-process Run index.
  const workspaceFence =
    version < 22 ||
    db
      .prepare(
        "SELECT name FROM pragma_table_info('workspace_execution_state') WHERE name = 'publication_fence'",
      )
      .get() !== undefined;
  const sessionRunIndex =
    version < 23 ||
    (
      db
        .prepare(
          "SELECT name FROM pragma_index_info('session_process_run_idx') ORDER BY seqno",
        )
        .all() as Array<{ name: string }>
    )
      .map(({ name }) => name)
      .join(",") === "run_id,registered_at,command_id";

  const scopeColumns =
    version < 32 ||
    db
      .prepare(
        `
    SELECT COUNT(*) AS count FROM pragma_table_info('isolation_process_scopes')
    WHERE name IN ('execution_id','command_id','operation_id','session_process_command_id',
      'host_key','store_id','capability_digest','physical_key','physical_generation','native_witness_json',
      'retirement_digest','compacted_at')
  `,
      )
      .get()?.count === 12;
  const scopeOwnerKeys =
    version < 32 ||
    db
      .prepare(
        `
    SELECT COUNT(*) AS count FROM pragma_foreign_key_list('isolation_process_scopes')
    WHERE on_delete='RESTRICT' AND
      (("table"='command_receipts' AND "from"='command_id' AND "to"='command_id')
      OR ("table"='session_process_obligations' AND "from"='session_process_command_id' AND "to"='command_id')
      OR ("table"='non_run_command_receipts' AND "from"='operation_id' AND "to"='operation_id'))
  `,
      )
      .get()?.count === 3;
  const scopeGuards =
    version < 32 ||
    db
      .prepare(
        `
    SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='trigger' AND name IN (
      'isolation_scope_insert_guard','isolation_scope_update_guard','isolation_scope_delete_guard',
      'isolation_scope_command_success','isolation_scope_operation_success','isolation_scope_acp_release',
      'isolation_scope_command_retirement','isolation_scope_operation_retirement',
      'isolation_scope_command_compaction','isolation_scope_operation_compaction',
      'isolation_scope_workspace_release','isolation_scope_workspace_reuse',
      'isolation_scope_workspace_delete','isolation_scope_managed_checkout_release')
  `,
      )
      .get()?.count === 14;
  const unexpectedScopeTable = version < 32 && names.has(ISOLATION_SCOPE_TABLE);
  const protectedHomeGuards =
    version < 33
      ? !names.has("protected_session_homes") &&
        !db
          .prepare(
            "SELECT 1 FROM pragma_table_info('isolation_process_scopes') WHERE name='acp_slot'",
          )
          .get()
      : db
          .prepare(
            `
      SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='trigger' AND name IN (
        'protected_session_home_slot_guard',
        'protected_session_home_insert_guard','protected_session_home_update_guard',
        'protected_session_home_delete_guard','protected_session_home_create_receipt',
        'protected_session_home_checkpoint_event')
    `,
          )
          .get()?.count === 6 &&
        db
          .prepare(
            "SELECT 1 FROM pragma_table_info('isolation_process_scopes') WHERE name='acp_slot' AND type='TEXT'",
          )
          .get() !== undefined &&
        db
          .prepare(
            `
      SELECT COUNT(*) AS count FROM pragma_foreign_key_list('protected_session_homes')
      WHERE on_delete='RESTRICT' AND "to"='command_id'
        AND (("from"='command_id' AND "table"='isolation_process_scopes') OR
             ("from" IN ('origin_command_id','checkpoint_command_id') AND "table"='protected_session_homes'))
    `,
          )
          .get()?.count === 3;

  const facadeGuards = db
    .prepare(
      `
    SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='trigger'
      AND name IN (${ISOLATION_MCP_FACADE_GUARDS.map(() => "?").join(",")})
  `,
    )
    .get(...ISOLATION_MCP_FACADE_GUARDS)?.count;
  const facadeSchema =
    version < 34
      ? facadeGuards === 0 &&
        !names.has(ISOLATION_MCP_FACADE_TABLE) &&
        !names.has(ISOLATION_MCP_FACADE_INDEX)
      : facadeGuards === ISOLATION_MCP_FACADE_GUARDS.length &&
        names.has(ISOLATION_MCP_FACADE_TABLE) &&
        names.has(ISOLATION_MCP_FACADE_INDEX) &&
        db
          .prepare("SELECT 1 FROM pragma_table_list WHERE name=? AND strict=1")
          .get(ISOLATION_MCP_FACADE_TABLE) !== undefined &&
        db
          .prepare(
            "SELECT 1 FROM pragma_index_list(?) WHERE name=? AND partial=1",
          )
          .get(ISOLATION_MCP_FACADE_TABLE, ISOLATION_MCP_FACADE_INDEX) !==
          undefined &&
        db
          .prepare(
            "SELECT 1 FROM pragma_index_info(?) WHERE seqno=0 AND name='native_scope_key'",
          )
          .get(ISOLATION_MCP_FACADE_INDEX) !== undefined &&
        db
          .prepare(
            `
        SELECT COUNT(*) AS count FROM pragma_table_info('isolation_mcp_facades')
        WHERE name IN ('parent_execution_id','execution_id','authority_digest','host_session_id','expires_at',
          'phase','native_scope_key','native_witness_json','worker_pid','registered_at','retirement_kind',
          'retirement_digest','retired_at','retired_os_boot_identity','compacted_at')
      `,
          )
          .get()?.count === 15 &&
        db
          .prepare(
            `
        SELECT 1 FROM pragma_foreign_key_list('isolation_mcp_facades')
        WHERE "table"='isolation_process_scopes' AND "from"='parent_execution_id' AND "to"='execution_id'
          AND on_delete='RESTRICT'
      `,
          )
          .get() !== undefined;

  const targetChecks =
    !strictTarget ||
    (db
      .prepare(
        "SELECT 1 FROM pragma_table_list WHERE name='protected_session_homes' AND strict=1",
      )
      .get() !== undefined &&
      db
        .prepare(
          "SELECT 1 FROM pragma_index_list('isolation_process_scopes') WHERE name='isolation_scope_active_run_idx' AND partial=1",
        )
        .get() !== undefined &&
      db
        .prepare(
          "SELECT 1 FROM pragma_index_list('isolation_process_scopes') WHERE name='isolation_scope_active_workspace_idx' AND partial=1",
        )
        .get() !== undefined &&
      hasCurrentSlotChecks(db) &&
      hasCoalesceHoldParentTrigger(db) &&
      hasSuccessorResumeHomeTrigger(db));

  if (
    divergences.length ||
    missing.length ||
    !workspaceFence ||
    !sessionRunIndex ||
    !scopeColumns ||
    !scopeOwnerKeys ||
    !scopeGuards ||
    unexpectedScopeTable ||
    !protectedHomeGuards ||
    !facadeSchema ||
    !targetChecks
  ) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "unsupported host state schema fingerprint",
    );
  }
}

function hasCurrentSlotChecks(db: DatabaseSync): boolean {
  const scopeSql = (
    db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name='isolation_process_scopes'",
      )
      .get() as { sql?: string } | undefined
  )?.sql;
  const homeSql = (
    db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name='protected_session_homes'",
      )
      .get() as { sql?: string } | undefined
  )?.sql;

  return Boolean(
    scopeSql?.includes("*[^A-Za-z0-9._:-]*") &&
    scopeSql.includes("BETWEEN 1 AND 256") &&
    homeSql?.includes("*[^A-Za-z0-9._:-]*") &&
    homeSql.includes("BETWEEN 1 AND 256"),
  );
}

function hasCoalesceHoldParentTrigger(db: DatabaseSync): boolean {
  const triggerSql = (
    db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='isolation_mcp_facade_hold_parent'",
      )
      .get() as { sql?: string } | undefined
  )?.sql;

  return Boolean(
    triggerSql?.includes("COALESCE(hold_reason,'scope_unverified')"),
  );
}

function hasSuccessorResumeHomeTrigger(db: DatabaseSync): boolean {
  const triggerSql = (
    db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='protected_session_home_insert_guard'",
      )
      .get() as { sql?: string } | undefined
  )?.sql;

  return Boolean(triggerSql?.includes("next_scope.epoch>prior_scope.epoch"));
}

export function applySchema(
  db: DatabaseSyncType,
  userVersion: number,
  context: HostProcessContext,
  observedAt: string,
): void {
  const fresh =
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'host_identity'",
      )
      .get() === undefined;

  if (fresh) {
    installIsolationSchema(db, SCHEMA);
    installIsolationMcpFacadeSchema(db);

    return;
  }

  if (userVersion < 1) db.exec(MIGRATE_V0_TO_V1);
  if (userVersion < 2) db.exec(MIGRATE_V1_TO_V2);
  if (userVersion < 3) db.exec(MIGRATE_V2_TO_V3);
  if (userVersion < 4) db.exec(MIGRATE_V3_TO_V4);
  if (userVersion < 5) db.exec(MIGRATE_V4_TO_V5);
  if (userVersion < 6) db.exec(MIGRATE_V5_TO_V6);
  if (userVersion < 7) db.exec(MIGRATE_V6_TO_V7);
  if (userVersion < 8) db.exec(MIGRATE_V7_TO_V8);
  if (userVersion < 9) db.exec(MIGRATE_V8_TO_V9);
  if (userVersion < 10) db.exec(MIGRATE_V9_TO_V10);
  if (userVersion < 11) db.exec(MIGRATE_V10_TO_V11);
  if (userVersion < 12) db.exec(MIGRATE_V11_TO_V12);
  if (userVersion < 13) db.exec(MIGRATE_V12_TO_V13);
  if (userVersion < 14) migrateV13ToV14(db);
  if (userVersion < 15) db.exec(MIGRATE_V14_TO_V15);
  if (userVersion < 16) migrateV15ToV16(db, context, observedAt);
  if (userVersion < 17) db.exec(MIGRATE_V16_TO_V17);
  if (userVersion < 18)
    db.exec(
      `BEGIN IMMEDIATE; ${WORKSPACE_WAIT_SCHEMA} PRAGMA user_version = 18; COMMIT;`,
    );
  if (userVersion < 19) {
    db.exec(
      `BEGIN IMMEDIATE; ${WORKSPACE_EXECUTION_SCHEMA} PRAGMA user_version = 19; COMMIT;`,
    );
  }
  if (userVersion < 20) {
    db.exec(
      `BEGIN IMMEDIATE; ${WORKSPACE_PREPARATION_MODE_SCHEMA} PRAGMA user_version = 20; COMMIT;`,
    );
  }
  if (userVersion < 21)
    db.exec(
      `BEGIN IMMEDIATE; ${WORKSPACE_CANCEL_FENCE_SCHEMA} PRAGMA user_version = 21; COMMIT;`,
    );
  if (userVersion < 22)
    db.exec(
      `BEGIN IMMEDIATE; ${WORKSPACE_PUBLICATION_FENCE_SCHEMA} PRAGMA user_version = 22; COMMIT;`,
    );
  if (userVersion < 23) db.exec(MIGRATE_V22_TO_V23);
  if (userVersion < 24) {
    db.exec(
      `BEGIN IMMEDIATE; ${HOST_CHANNEL_SCHEMA} PRAGMA user_version = 24; COMMIT;`,
    );
  }
  if (userVersion < 25) {
    db.exec(
      `BEGIN IMMEDIATE; ${HOST_PROJECT_BINDING_SCHEMA} PRAGMA user_version = 25; COMMIT;`,
    );
  }
  if (userVersion < 26) {
    migrateBeforeV26(db);
  } else if (userVersion === 26) {
    migrateV26ToV27(db);
  }
  if (userVersion < 29) {
    migrateToV29(db);
  }
  if (userVersion < 30) {
    db.exec(
      `BEGIN IMMEDIATE; ${OPERATIONAL_INTEGRITY_SCHEMA} PRAGMA user_version = 30; COMMIT;`,
    );
  }
  if (userVersion < 31) {
    db.exec(
      `BEGIN IMMEDIATE; ${HOST_COMPANY_BINDING_SCHEMA} PRAGMA user_version = 31; COMMIT;`,
    );
  }
  if (userVersion < 33) installIsolationSchema(db, "");
  else reconcileIsolationSchema(db, userVersion);
  if (userVersion < 34) installIsolationMcpFacadeSchema(db);
  assertSupportedHostStore(db, 34, true);
}

function tableColumns(db: DatabaseSync, tableName: string): string {
  return (
    db
      .prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`)
      .all(tableName) as Array<{
      name: string;
    }>
  )
    .map(({ name }) => name)
    .join(",");
}

function reconcileIsolationSchema(db: DatabaseSync, version: number): void {
  const needsRebuild =
    db
      .prepare(
        "SELECT 1 FROM pragma_table_list WHERE name='protected_session_homes' AND strict=1",
      )
      .get() === undefined || !hasCurrentSlotChecks(db);
  const needsIndexes =
    db
      .prepare(
        "SELECT 1 FROM pragma_index_list('isolation_process_scopes') WHERE name='isolation_scope_active_run_idx' AND partial=1",
      )
      .get() === undefined ||
    db
      .prepare(
        "SELECT 1 FROM pragma_index_list('isolation_process_scopes') WHERE name='isolation_scope_active_workspace_idx' AND partial=1",
      )
      .get() === undefined;
  const needsFacadeTrigger = version >= 34 && !hasCoalesceHoldParentTrigger(db);
  const needsHomeResumeTrigger =
    version >= 33 && !hasSuccessorResumeHomeTrigger(db);

  if (
    !needsRebuild &&
    !needsIndexes &&
    !needsFacadeTrigger &&
    !needsHomeResumeTrigger
  )
    return;

  if (!needsRebuild) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        CREATE INDEX IF NOT EXISTS isolation_scope_active_run_idx
          ON isolation_process_scopes(run_id)
          WHERE phase <> 'retired' AND run_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS isolation_scope_active_workspace_idx
          ON isolation_process_scopes(workspace_handle)
          WHERE phase <> 'retired' AND workspace_handle IS NOT NULL;
      `);
      if (needsFacadeTrigger) {
        db.exec(`
          DROP TRIGGER isolation_mcp_facade_hold_parent;
          CREATE TRIGGER isolation_mcp_facade_hold_parent AFTER UPDATE OF phase ON ${ISOLATION_MCP_FACADE_TABLE}
            WHEN NEW.phase='held'
            BEGIN UPDATE isolation_process_scopes SET phase='held',hold_reason=COALESCE(hold_reason,'scope_unverified')
              WHERE execution_id=NEW.parent_execution_id AND phase<>'retired'; END;
        `);
      }
      if (needsHomeResumeTrigger) {
        db.exec(`
          DROP TRIGGER protected_session_home_insert_guard;
          ${PROTECTED_SESSION_HOME_INSERT_GUARD_TRIGGER}
        `);
      }
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }

    return;
  }

  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const scopeCols = tableColumns(db, "isolation_process_scopes");
      const homeCols = tableColumns(db, "protected_session_homes");
      const facadeCols =
        version >= 34 ? tableColumns(db, ISOLATION_MCP_FACADE_TABLE) : null;

      db.exec(`
        CREATE TEMP TABLE _bak_isolation_process_scopes AS SELECT ${scopeCols} FROM isolation_process_scopes;
        CREATE TEMP TABLE _bak_protected_session_homes AS SELECT ${homeCols} FROM protected_session_homes;
      `);
      if (facadeCols) {
        db.exec(
          `CREATE TEMP TABLE _bak_isolation_mcp_facades AS SELECT ${facadeCols} FROM ${ISOLATION_MCP_FACADE_TABLE};`,
        );
      }
      const triggers = db
        .prepare(
          `SELECT name FROM sqlite_schema WHERE type='trigger'
            AND (name GLOB 'isolation_scope_*' OR name GLOB 'protected_session_home_*' OR name GLOB 'isolation_mcp_facade_*')`,
        )
        .all() as Array<{ name: string }>;

      for (const { name } of triggers) {
        db.exec(`DROP TRIGGER IF EXISTS ${name}`);
      }
      if (facadeCols) {
        db.exec(`DROP TABLE ${ISOLATION_MCP_FACADE_TABLE}`);
      }
      db.exec(
        "DROP TABLE protected_session_homes; DROP TABLE isolation_process_scopes;",
      );
      db.exec(ISOLATION_SCOPE_TABLE_AND_INDEXES_SCHEMA);
      db.exec(PROTECTED_SESSION_HOME_ALTER_AND_TABLE_SCHEMA);
      if (facadeCols) {
        db.exec(ISOLATION_MCP_FACADE_TABLE_SCHEMA);
      }
      db.exec(`
        INSERT INTO isolation_process_scopes (${scopeCols}) SELECT ${scopeCols} FROM _bak_isolation_process_scopes;
        INSERT INTO protected_session_homes (${homeCols}) SELECT ${homeCols} FROM _bak_protected_session_homes;
        DROP TABLE _bak_protected_session_homes;
        DROP TABLE _bak_isolation_process_scopes;
      `);
      if (facadeCols) {
        db.exec(`
          INSERT INTO ${ISOLATION_MCP_FACADE_TABLE} (${facadeCols}) SELECT ${facadeCols} FROM _bak_isolation_mcp_facades;
          DROP TABLE _bak_isolation_mcp_facades;
        `);
      }
      db.exec(ISOLATION_SCOPE_TRIGGERS_SCHEMA);
      db.exec(PROTECTED_SESSION_HOME_TRIGGERS_SCHEMA);
      if (facadeCols) {
        db.exec(ISOLATION_MCP_FACADE_TRIGGERS_SCHEMA);
      }
      if (db.prepare("PRAGMA foreign_key_check").get())
        throw new HostRuntimeEventError(
          "stream_corrupt",
          "Host store contains invalid isolation owner references",
        );
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

function installIsolationSchema(
  db: DatabaseSync,
  predecessorSchema: string,
): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(predecessorSchema);
    db.exec(ISOLATION_STORE_SCHEMA);
    db.exec(PROTECTED_SESSION_HOME_SCHEMA);
    if (db.prepare("PRAGMA foreign_key_check").get())
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "Host store contains invalid isolation owner references",
      );
    db.exec("PRAGMA user_version = 33; COMMIT;");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function installIsolationMcpFacadeSchema(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(ISOLATION_MCP_FACADE_SCHEMA);
    assertSupportedHostStore(db, 34, true);
    if (db.prepare("PRAGMA foreign_key_check").get())
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "Host store contains invalid MCP facade owner references",
      );
    db.exec("PRAGMA user_version = 34; COMMIT;");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function openAndMigrateHostDb(opts: {
  stateDir: string | null;
  processContext: HostProcessContext;
  log: Logger | undefined;
  now: () => Date;
}): { db: DatabaseSyncType; stateDirReal: string | null; storeId: string } {
  let openedDatabase: DatabaseSyncType | undefined;
  let stateDirReal: string | null = null;

  try {
    if (opts.stateDir) {
      mkdirSync(opts.stateDir, { recursive: true });
      accessSync(opts.stateDir, fsConstants.W_OK);
      stateDirReal = realpathSync(opts.stateDir);
    }
    let db = new DatabaseSync(
      opts.stateDir ? path.join(opts.stateDir, HOST_STATE_FILE) : ":memory:",
    );

    openedDatabase = db;
    const { user_version: userVersion } = db
      .prepare("PRAGMA user_version")
      .get() as { user_version: number };

    if (userVersion > HOST_STATE_SCHEMA_VERSION) {
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "host state schema is newer than this supervisor",
      );
    }
    assertSupportedHostStore(db, userVersion);
    db.exec("PRAGMA foreign_keys = ON");
    if (db.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 1)
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "SQLite host store requires foreign-key enforcement",
      );
    if (opts.stateDir) {
      db.exec("PRAGMA journal_mode = WAL");
      // Stage B chooses durability over local write latency for receipts + outbox.
      db.exec("PRAGMA synchronous = FULL");
    }
    db.exec("PRAGMA cache_size = -65536");
    db.exec("PRAGMA temp_store = MEMORY");
    applySchema(db, userVersion, opts.processContext, opts.now().toISOString());
    if (userVersion > 0 && userVersion < HOST_STATE_SCHEMA_VERSION) {
      opts.log?.info(
        { from: userVersion, to: HOST_STATE_SCHEMA_VERSION },
        "host state schema upgraded",
      );
    }
    db.exec("BEGIN IMMEDIATE");
    let storeId: string;

    try {
      db.prepare(
        "INSERT INTO host_channel_state (id, store_id) VALUES (1, ?) ON CONFLICT (id) DO NOTHING",
      ).run(randomUUID());
      const channel = db
        .prepare("SELECT store_id FROM host_channel_state WHERE id = 1")
        .get() as { store_id: string };

      storeId = channel.store_id;
      seedMissingSessionProcesses(
        db,
        opts.processContext,
        opts.now().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }

    db.exec(ACTIVE_FRAME_SCHEMA);
    db.exec(ACTIVE_FILE_PROGRESS_SCHEMA);
    db = reuseSqliteStatements(db, opts.log);

    return { db, stateDirReal, storeId };
  } catch (err) {
    openedDatabase?.close();
    throw new HostStateUnwritableError(opts.stateDir ?? ":memory:", err);
  }
}
