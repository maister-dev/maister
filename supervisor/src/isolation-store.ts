import type { DatabaseSync } from "node:sqlite";
import type { SqliteStorage } from "./sqlite-storage";

import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalCommandJson } from "../../runtime/command-json";
import { parseIsolationApplied } from "../../runtime/execution-isolation";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { HostRuntimeEventError } from "./host-runtime-errors";
import {
  ACP_SLOT_PATTERN,
  sqliteDigestCheck,
  writeTx,
} from "./isolation-sqlite-helpers";

export const ISOLATION_SCOPE_TABLE = "isolation_process_scopes";

const digestCheck = sqliteDigestCheck;
const textCheck = (column: string): string =>
  `length(${column}) BETWEEN 1 AND 256`;
const stampCheck = (column: string): string =>
  `datetime(${column}) IS NOT NULL AND ${column} GLOB '*Z'`;

const immutableColumns = [
  "execution_id",
  "owner_kind",
  "command_id",
  "operation_id",
  "run_id",
  "assignment_id",
  "epoch",
  "host_key",
  "store_id",
  "supervisor_boot_id",
  "os_boot_identity",
  "pid_namespace",
  "capability_digest",
  "workspace_handle",
  "workspace_generation",
  "physical_key",
  "physical_generation",
  "policy_digest",
  "authority_digest",
  "request_digest",
  "driver",
] as const;
const immutableScope = immutableColumns
  .map((column) => `OLD.${column} IS NOT NEW.${column}`)
  .join(" OR ");

// These triggers are retained across legacy fixture downgrades only when no
// isolation scope was written. Existing primary keys and receipt owners stay intact.
export const ISOLATION_SCOPE_TABLE_AND_INDEXES_SCHEMA = `
CREATE TABLE IF NOT EXISTS isolation_process_scopes (
  execution_id TEXT PRIMARY KEY NOT NULL CHECK (length(execution_id)=36 AND
    substr(execution_id,9,1)='-' AND substr(execution_id,14,1)='-' AND substr(execution_id,19,1)='-' AND substr(execution_id,24,1)='-' AND
    length(replace(execution_id,'-',''))=32 AND replace(execution_id,'-','') NOT GLOB '*[^a-f0-9]*'),
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('acp_session','workspace_command','project_setup','mcp_probe')),
  command_id TEXT UNIQUE REFERENCES command_receipts(command_id) ON DELETE RESTRICT,
  operation_id TEXT UNIQUE REFERENCES non_run_command_receipts(operation_id) ON DELETE RESTRICT,
  session_process_command_id TEXT UNIQUE REFERENCES session_process_obligations(command_id) ON DELETE RESTRICT,
  run_id TEXT CHECK (${textCheck("run_id")}),
  assignment_id TEXT CHECK (${textCheck("assignment_id")}),
  epoch INTEGER CHECK (typeof(epoch)='integer' AND epoch BETWEEN 1 AND 2147483647 OR epoch IS NULL),
  host_key TEXT NOT NULL CHECK (length(host_key) BETWEEN 8 AND 64 AND host_key NOT GLOB '*[^A-Za-z0-9_-]*'),
  store_id TEXT NOT NULL CHECK (${textCheck("store_id")}),
  supervisor_boot_id TEXT NOT NULL CHECK (${textCheck("supervisor_boot_id")}),
  os_boot_identity TEXT NOT NULL CHECK (${textCheck("os_boot_identity")}),
  pid_namespace TEXT NOT NULL CHECK (${textCheck("pid_namespace")}),
  capability_digest TEXT NOT NULL CHECK (${digestCheck("capability_digest")}),
  workspace_handle TEXT CHECK (${textCheck("workspace_handle")}),
  workspace_generation INTEGER CHECK (workspace_generation IS NULL OR typeof(workspace_generation)='integer' AND workspace_generation BETWEEN 1 AND 2147483647),
  physical_key TEXT CHECK (${digestCheck("physical_key")}),
  physical_generation INTEGER CHECK (physical_generation IS NULL OR typeof(physical_generation)='integer' AND physical_generation BETWEEN 1 AND 2147483647),
  policy_digest TEXT NOT NULL CHECK (${digestCheck("policy_digest")}),
  authority_digest TEXT NOT NULL CHECK (${digestCheck("authority_digest")}),
  request_digest TEXT NOT NULL CHECK (${digestCheck("request_digest")}),
  driver TEXT NOT NULL CHECK (driver IN ('darwin_seatbelt','linux_bwrap')),
  native_scope_key TEXT CHECK (${textCheck("native_scope_key")}),
  native_witness_json TEXT CHECK (native_witness_json IS NULL OR
    CASE WHEN json_valid(native_witness_json) THEN
      json_type(native_witness_json)='object' AND length(CAST(native_witness_json AS BLOB)) <= 16384
    ELSE 0 END),
  phase TEXT NOT NULL DEFAULT 'pending' CHECK (phase IN ('pending','registered','applied','retiring','held','retired')),
  registered_at TEXT CHECK (registered_at IS NULL OR (${stampCheck("registered_at")})),
  applied_at TEXT CHECK (applied_at IS NULL OR (${stampCheck("applied_at")})),
  applied_digest TEXT CHECK (${digestCheck("applied_digest")}),
  retirement_kind TEXT CHECK (retirement_kind IN ('scope_empty','os_boot_changed','no_start')),
  retired_at TEXT CHECK (retired_at IS NULL OR (${stampCheck("retired_at")})),
  retirement_digest TEXT CHECK (${digestCheck("retirement_digest")}),
  retired_os_boot_identity TEXT CHECK (${textCheck("retired_os_boot_identity")}),
  next_retry_at TEXT CHECK (next_retry_at IS NULL OR (${stampCheck("next_retry_at")})),
  hold_reason TEXT CHECK (hold_reason IN ('scope_unverified','owner_conflict')),
  compacted_at TEXT CHECK (compacted_at IS NULL OR (${stampCheck("compacted_at")})),
  CHECK ((owner_kind IN ('acp_session','workspace_command') AND command_id IS NOT NULL AND operation_id IS NULL AND run_id IS NOT NULL AND assignment_id IS NOT NULL AND epoch IS NOT NULL)
    OR (owner_kind IN ('project_setup','mcp_probe') AND command_id IS NULL AND operation_id IS NOT NULL AND run_id IS NULL AND assignment_id IS NULL AND epoch IS NULL)),
  CHECK ((workspace_handle IS NULL) = (workspace_generation IS NULL)),
  CHECK ((physical_key IS NULL) = (physical_generation IS NULL)),
  CHECK (command_id IS NULL OR (workspace_handle IS NOT NULL AND physical_key IS NOT NULL)),
  CHECK (workspace_handle IS NULL OR physical_key IS NOT NULL),
  CHECK ((registered_at IS NULL) = (native_scope_key IS NULL)),
  CHECK ((registered_at IS NOT NULL AND owner_kind='acp_session') = (session_process_command_id IS NOT NULL)),
  CHECK (session_process_command_id IS NULL OR session_process_command_id=command_id),
  CHECK ((native_witness_json IS NOT NULL) = (registered_at IS NOT NULL AND compacted_at IS NULL)),
  CHECK ((applied_at IS NULL) = (applied_digest IS NULL)),
  CHECK (applied_at IS NULL OR registered_at IS NOT NULL),
  CHECK (phase <> 'pending' OR registered_at IS NULL),
  CHECK (phase <> 'registered' OR (registered_at IS NOT NULL AND applied_at IS NULL)),
  CHECK (phase <> 'applied' OR applied_at IS NOT NULL),
  CHECK ((phase='held') = (hold_reason IS NOT NULL)),
  CHECK ((phase='retired') = (retirement_kind IS NOT NULL) AND
    (retirement_kind IS NULL) = (retired_at IS NULL) AND (retired_at IS NULL) = (retirement_digest IS NULL)),
  CHECK (phase <> 'retired' OR next_retry_at IS NULL),
  CHECK (retirement_kind IS NOT 'no_start' OR (registered_at IS NULL AND applied_at IS NULL)),
  CHECK (retirement_kind IS NOT 'scope_empty' OR registered_at IS NOT NULL),
  CHECK (COALESCE(retirement_kind='os_boot_changed',0) = (retired_os_boot_identity IS NOT NULL)),
  CHECK (retired_os_boot_identity IS NULL OR retired_os_boot_identity<>os_boot_identity),
  CHECK (compacted_at IS NULL OR phase='retired')
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS isolation_active_native_scope_uq
  ON isolation_process_scopes(store_id,os_boot_identity,pid_namespace,driver,native_scope_key)
  WHERE phase <> 'retired' AND native_scope_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS isolation_scope_recovery_idx
  ON isolation_process_scopes(store_id,next_retry_at,execution_id)
  WHERE phase <> 'retired' AND next_retry_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS isolation_scope_workspace_hold_idx
  ON isolation_process_scopes(store_id,physical_key,physical_generation)
  WHERE phase <> 'retired' AND physical_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS isolation_scope_active_run_idx
  ON isolation_process_scopes(run_id)
  WHERE phase <> 'retired' AND run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS isolation_scope_active_workspace_idx
  ON isolation_process_scopes(workspace_handle)
  WHERE phase <> 'retired' AND workspace_handle IS NOT NULL;
`;

export const ISOLATION_SCOPE_TRIGGERS_SCHEMA = `
CREATE TRIGGER IF NOT EXISTS isolation_scope_insert_guard BEFORE INSERT ON isolation_process_scopes BEGIN
  SELECT CASE WHEN NEW.phase <> 'pending' OR NOT EXISTS (
    SELECT 1 FROM host_identity h JOIN host_channel_state c ON c.id=h.id
    WHERE h.host_key=NEW.host_key AND c.store_id=NEW.store_id
  ) THEN RAISE(ABORT,'Isolation scope requires its original host store') END;
  SELECT CASE WHEN NEW.command_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM command_receipts r JOIN run_fences f ON f.run_id=r.run_id
    WHERE r.command_id=NEW.command_id AND r.phase='accepted' AND r.retired_at IS NULL
      AND r.kind=CASE NEW.owner_kind WHEN 'acp_session' THEN 'session.create' ELSE 'workspace.run' END
      AND r.run_id=NEW.run_id AND r.assignment_id=NEW.assignment_id AND r.epoch=NEW.epoch
      AND r.host_key=NEW.host_key AND r.request_digest=NEW.request_digest
      AND f.assignment_id=r.assignment_id AND f.epoch=r.epoch
  ) THEN RAISE(ABORT,'Isolation scope requires the current accepted command receipt') END;
  SELECT CASE WHEN NEW.operation_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM non_run_command_receipts r
    WHERE r.operation_id=NEW.operation_id AND r.phase='accepted' AND r.retired_at IS NULL
      AND r.purpose=CASE NEW.owner_kind WHEN 'project_setup' THEN 'dependency_setup' ELSE 'mcp_probe' END
      AND r.host_key=NEW.host_key AND r.store_id=NEW.store_id
      AND r.request_sha256=NEW.request_digest AND r.authority_digest=NEW.authority_digest
  ) THEN RAISE(ABORT,'Isolation scope requires the original authorized operation receipt') END;
  SELECT CASE WHEN NEW.workspace_handle IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM workspaces w JOIN workspace_execution_state s ON s.workspace_id=w.id
    WHERE w.id=NEW.workspace_handle AND w.released_at IS NULL AND w.run_id=NEW.run_id
      AND s.generation=NEW.workspace_generation AND s.generation=NEW.physical_generation
  ) THEN RAISE(ABORT,'Isolation scope requires the current workspace generation') END;
END;
CREATE TRIGGER IF NOT EXISTS isolation_scope_update_guard BEFORE UPDATE ON isolation_process_scopes BEGIN
  SELECT CASE WHEN ${immutableScope} THEN RAISE(ABORT,'Isolation scope identity is immutable') END;
  SELECT CASE WHEN NOT (
    OLD.phase=NEW.phase OR (OLD.phase='pending' AND NEW.phase IN ('registered','retiring','held','retired'))
      OR (OLD.phase='registered' AND NEW.phase IN ('applied','retiring','held','retired'))
      OR (OLD.phase='applied' AND NEW.phase IN ('retiring','held','retired'))
      OR (OLD.phase='retiring' AND NEW.phase IN ('held','retired'))
      OR (OLD.phase='held' AND NEW.phase IN ('retiring','retired'))
  ) THEN RAISE(ABORT,'Invalid isolation scope transition') END;
  SELECT CASE WHEN (OLD.registered_at IS NOT NULL AND (
    NEW.registered_at IS NOT OLD.registered_at OR NEW.native_scope_key IS NOT OLD.native_scope_key
      OR NEW.session_process_command_id IS NOT OLD.session_process_command_id
      OR (NEW.compacted_at IS NULL AND NEW.native_witness_json IS NOT OLD.native_witness_json)))
    OR (OLD.applied_at IS NOT NULL AND (NEW.applied_at IS NOT OLD.applied_at OR NEW.applied_digest IS NOT OLD.applied_digest))
    OR (OLD.retired_at IS NOT NULL AND (NEW.retired_at IS NOT OLD.retired_at OR NEW.retirement_kind IS NOT OLD.retirement_kind
      OR NEW.retirement_digest IS NOT OLD.retirement_digest OR NEW.retired_os_boot_identity IS NOT OLD.retired_os_boot_identity))
    OR (OLD.compacted_at IS NOT NULL AND NEW.compacted_at IS NOT OLD.compacted_at)
  THEN RAISE(ABORT,'Isolation proof is write-once') END;
  SELECT CASE WHEN OLD.registered_at IS NULL AND NEW.session_process_command_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM session_process_obligations p WHERE p.command_id=NEW.session_process_command_id
      AND p.run_id=NEW.run_id AND p.assignment_id=NEW.assignment_id AND p.epoch=NEW.epoch
      AND p.phase='registered' AND p.os_boot_identity=NEW.os_boot_identity AND p.pid_namespace=NEW.pid_namespace
  ) THEN RAISE(ABORT,'Isolation registration requires its current ACP process owner') END;
END;
CREATE TRIGGER IF NOT EXISTS isolation_scope_delete_guard BEFORE DELETE ON isolation_process_scopes
  BEGIN SELECT RAISE(ABORT,'Isolation scope identity is retained'); END;
CREATE TRIGGER IF NOT EXISTS isolation_scope_command_success BEFORE UPDATE ON command_receipts
  WHEN EXISTS (SELECT 1 FROM isolation_process_scopes s WHERE s.command_id=OLD.command_id)
  BEGIN
    SELECT CASE WHEN OLD.command_id IS NOT NEW.command_id OR OLD.kind IS NOT NEW.kind OR
      OLD.run_id IS NOT NEW.run_id OR OLD.assignment_id IS NOT NEW.assignment_id OR
      OLD.epoch IS NOT NEW.epoch OR OLD.host_key IS NOT NEW.host_key OR OLD.request_digest IS NOT NEW.request_digest
    THEN RAISE(ABORT,'Protected command receipt owner is immutable') END;
    SELECT CASE WHEN OLD.phase='completed' AND (
      NEW.phase IS NOT OLD.phase OR NEW.http_status IS NOT OLD.http_status OR
      NEW.host_session_id IS NOT OLD.host_session_id OR
      ((NEW.retired_at IS NULL OR OLD.retired_at IS NOT NULL OR NEW.body_json<>'{"retired":true}') AND
        (OLD.kind='session.create' AND (OLD.event_id IS NOT NEW.event_id OR OLD.body_json IS NOT NEW.body_json)
        OR OLD.kind='workspace.run' AND json_extract(OLD.body_json,'$.result.isolationApplied')
          IS NOT json_extract(NEW.body_json,'$.result.isolationApplied')))
    ) THEN RAISE(ABORT,'Protected applied isolation receipt is immutable') END;
    SELECT CASE WHEN NEW.phase='completed' AND NEW.retired_at IS NULL AND EXISTS (
      SELECT 1 FROM isolation_process_scopes s WHERE s.command_id=OLD.command_id
        AND (s.applied_digest IS NULL OR json_type(NEW.body_json,CASE s.owner_kind
          WHEN 'acp_session' THEN '$.isolationApplied' ELSE '$.result.isolationApplied' END) IS NOT 'object'))
    THEN RAISE(ABORT,'Protected command success requires applied isolation proof') END;
  END;
CREATE TRIGGER IF NOT EXISTS isolation_scope_operation_success BEFORE UPDATE ON non_run_command_receipts
  WHEN EXISTS (SELECT 1 FROM isolation_process_scopes s WHERE s.operation_id=OLD.operation_id)
  BEGIN
    SELECT CASE WHEN OLD.operation_id IS NOT NEW.operation_id OR OLD.purpose IS NOT NEW.purpose OR
      OLD.project_id IS NOT NEW.project_id OR OLD.host_id IS NOT NEW.host_id OR OLD.host_key IS NOT NEW.host_key OR
      OLD.store_id IS NOT NEW.store_id OR OLD.authority_digest IS NOT NEW.authority_digest OR
      OLD.request_sha256 IS NOT NEW.request_sha256
    THEN RAISE(ABORT,'Protected operation receipt owner is immutable') END;
    SELECT CASE WHEN OLD.phase='completed' AND
      (NEW.phase IS NOT OLD.phase OR NEW.result_json IS NOT OLD.result_json)
    THEN RAISE(ABORT,'Protected applied isolation receipt is immutable') END;
    SELECT CASE WHEN NEW.phase='completed' AND EXISTS (
      SELECT 1 FROM isolation_process_scopes s WHERE s.operation_id=OLD.operation_id
        AND (s.applied_digest IS NULL OR json_type(NEW.result_json,'$.isolationApplied') IS NOT 'object'))
    THEN RAISE(ABORT,'Protected operation success requires applied isolation proof') END;
  END;
CREATE TRIGGER IF NOT EXISTS isolation_scope_acp_release BEFORE UPDATE OF phase ON session_process_obligations
  WHEN NEW.phase='released' AND OLD.phase<>'released'
    AND EXISTS (SELECT 1 FROM isolation_process_scopes s WHERE s.command_id=OLD.command_id AND s.phase<>'retired')
  BEGIN SELECT RAISE(ABORT,'Protected ACP release requires isolation retirement proof'); END;
CREATE TRIGGER IF NOT EXISTS isolation_scope_command_retirement BEFORE UPDATE OF retired_at ON command_receipts
  WHEN OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM isolation_process_scopes s WHERE s.command_id=OLD.command_id AND s.phase<>'retired')
  BEGIN SELECT RAISE(ABORT,'Isolation process retirement is unconfirmed'); END;
CREATE TRIGGER IF NOT EXISTS isolation_scope_operation_retirement BEFORE UPDATE OF acknowledged_at,retired_at ON non_run_command_receipts
  WHEN ((OLD.acknowledged_at IS NULL AND NEW.acknowledged_at IS NOT NULL) OR (OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL))
    AND EXISTS (SELECT 1 FROM isolation_process_scopes s WHERE s.operation_id=OLD.operation_id AND s.phase<>'retired')
  BEGIN SELECT RAISE(ABORT,'Isolation process retirement is unconfirmed'); END;
CREATE TRIGGER IF NOT EXISTS isolation_scope_command_compaction AFTER UPDATE OF retired_at ON command_receipts
  WHEN OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL
  BEGIN UPDATE isolation_process_scopes SET compacted_at=NEW.retired_at,native_witness_json=NULL
    WHERE command_id=OLD.command_id AND phase='retired' AND compacted_at IS NULL; END;
CREATE TRIGGER IF NOT EXISTS isolation_scope_operation_compaction AFTER UPDATE OF retired_at ON non_run_command_receipts
  WHEN OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL
  BEGIN UPDATE isolation_process_scopes SET compacted_at=NEW.retired_at,native_witness_json=NULL
    WHERE operation_id=OLD.operation_id AND phase='retired' AND compacted_at IS NULL; END;
CREATE TRIGGER IF NOT EXISTS isolation_scope_workspace_release BEFORE UPDATE OF released_at ON workspaces
  WHEN OLD.released_at IS NULL AND NEW.released_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM isolation_process_scopes s JOIN workspaces owner ON owner.id=s.workspace_handle
    WHERE s.phase<>'retired' AND owner.real_path=OLD.real_path
  ) BEGIN SELECT RAISE(ABORT,'Isolation process still holds the workspace'); END;
CREATE TRIGGER IF NOT EXISTS isolation_scope_workspace_reuse BEFORE INSERT ON workspaces
  WHEN NEW.released_at IS NULL AND EXISTS (
    SELECT 1 FROM isolation_process_scopes s JOIN workspaces owner ON owner.id=s.workspace_handle
    WHERE s.phase<>'retired' AND owner.real_path=NEW.real_path
  ) BEGIN SELECT RAISE(ABORT,'Isolation process still holds the workspace'); END;
CREATE TRIGGER IF NOT EXISTS isolation_scope_workspace_delete BEFORE DELETE ON workspaces
  WHEN EXISTS (
    SELECT 1 FROM isolation_process_scopes s WHERE s.phase<>'retired' AND s.workspace_handle=OLD.id
  ) BEGIN SELECT RAISE(ABORT,'Isolation process still holds the workspace'); END;
CREATE TRIGGER IF NOT EXISTS isolation_scope_managed_checkout_release BEFORE UPDATE OF removed_at ON managed_project_checkouts
  WHEN OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM isolation_process_scopes s JOIN non_run_command_receipts r ON r.operation_id=s.operation_id
    WHERE s.phase<>'retired' AND s.owner_kind='mcp_probe'
      AND s.physical_generation=OLD.checkout_generation AND r.project_id=OLD.project_id
  ) BEGIN SELECT RAISE(ABORT,'Isolation process still holds the managed checkout'); END;
`;

export const ISOLATION_STORE_SCHEMA = `${ISOLATION_SCOPE_TABLE_AND_INDEXES_SCHEMA}${ISOLATION_SCOPE_TRIGGERS_SCHEMA}`;

const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\x00-\x1f\x7f]+$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const generation = z.number().int().min(1).max(2147483647);
const stamp = z.iso.datetime();
const executionId = z
  .string()
  .uuid()
  .regex(/^[0-9a-f-]+$/u);
const driver = z.enum(["darwin_seatbelt", "linux_bwrap"]);
const scopeOwner = z.union([
  z
    .object({
      kind: z.enum(["acp_session", "workspace_command"]),
      commandId: identifier,
      runId: identifier,
      assignmentId: identifier,
      epoch: generation,
      slot: z.string().regex(ACP_SLOT_PATTERN).optional(),
    })
    .strict()
    .refine(({ kind, slot }) => kind === "acp_session" || slot === undefined),
  z
    .object({
      kind: z.enum(["project_setup", "mcp_probe"]),
      operationId: identifier,
    })
    .strict(),
]);
const reservationInput = z
  .object({
    executionId,
    owner: scopeOwner,
    driver,
    capabilityDigest: digest,
    policyDigest: digest,
    authorityDigest: digest,
    requestDigest: digest,
    workspace: z.object({ handle: identifier, generation }).strict().optional(),
    physical: z.object({ key: digest, generation }).strict().optional(),
    nextRetryAt: stamp,
  })
  .strict()
  .refine(
    (input) =>
      !("commandId" in input.owner) || (input.workspace && input.physical),
    {
      message:
        "Protected commands require a workspace and its physical generation",
    },
  );

const ownerProof = z
  .object({
    executionId,
    capabilityDigest: digest,
    policyDigest: digest,
    requestDigest: digest,
  })
  .strict();
const nativeWitness = z.discriminatedUnion("driver", [
  z
    .object({
      driver: z.literal("darwin_seatbelt"),
      scopeKey: z.string().regex(/^[1-9][0-9]{0,19}$/u),
      monitorPid: generation,
    })
    .strict(),
  z
    .object({
      driver: z.literal("linux_bwrap"),
      scopeKey: identifier,
      namespaceId: identifier,
    })
    .strict(),
]);
const registrationInput = ownerProof
  .extend({ witness: nativeWitness })
  .strict();
const appliedInput = ownerProof.extend({ appliedDigest: digest }).strict();
const holdInput = ownerProof
  .extend({
    reason: z.enum(["scope_unverified", "owner_conflict"]),
    nextRetryAt: stamp.nullable(),
  })
  .strict();
const retirementInput = z.discriminatedUnion("kind", [
  ownerProof
    .extend({ kind: z.literal("no_start"), retirementDigest: digest })
    .strict(),
  ownerProof
    .extend({
      kind: z.literal("scope_empty"),
      retirementDigest: digest,
      nativeScopeKey: identifier,
    })
    .strict(),
  ownerProof
    .extend({
      kind: z.literal("os_boot_changed"),
      retirementDigest: digest,
      observedOsBootIdentity: identifier,
    })
    .strict(),
]);

export type IsolationReservation = z.infer<typeof reservationInput>;
export type IsolationRegistration = z.infer<typeof registrationInput>;
export type IsolationApplication = z.infer<typeof appliedInput>;
export type IsolationHold = z.infer<typeof holdInput>;
export type IsolationRetirement = z.infer<typeof retirementInput>;

export type IsolationProcessScope = Readonly<{
  execution_id: string;
  owner_kind: IsolationReservation["owner"]["kind"];
  acp_slot: string | null;
  command_id: string | null;
  operation_id: string | null;
  session_process_command_id: string | null;
  run_id: string | null;
  assignment_id: string | null;
  epoch: number | null;
  host_key: string;
  store_id: string;
  supervisor_boot_id: string;
  os_boot_identity: string;
  pid_namespace: string;
  capability_digest: string;
  workspace_handle: string | null;
  workspace_generation: number | null;
  physical_key: string | null;
  physical_generation: number | null;
  policy_digest: string;
  authority_digest: string;
  request_digest: string;
  driver: IsolationReservation["driver"];
  native_scope_key: string | null;
  native_witness_json: string | null;
  phase: "pending" | "registered" | "applied" | "retiring" | "held" | "retired";
  registered_at: string | null;
  applied_at: string | null;
  applied_digest: string | null;
  retirement_kind: IsolationRetirement["kind"] | null;
  retired_at: string | null;
  retirement_digest: string | null;
  retired_os_boot_identity: string | null;
  next_retry_at: string | null;
  hold_reason: IsolationHold["reason"] | null;
  compacted_at: string | null;
}>;

type IsolationStoreContext = Readonly<{
  db: DatabaseSync;
  storage: SqliteStorage;
  hostKey: string;
  storeId: string;
  bootId: string;
  osBootIdentity: string;
  pidNamespace: string;
  now: () => Date;
}>;

function conflict(message: string): never {
  throw new HostRuntimeEventError("command_invariant_conflict", message);
}

export function workspaceIsolationKey(realPath: string): string {
  return createHash("sha256").update(realPath).digest("hex");
}

export function createIsolationStore(context: IsolationStoreContext) {
  const {
    db,
    storage,
    hostKey,
    storeId,
    bootId,
    osBootIdentity,
    pidNamespace,
    now,
  } = context;

  function write<Result>(operation: () => Result): Result {
    return writeTx(storage, db, operation);
  }

  function get(id: string): IsolationProcessScope | null {
    return (
      (db
        .prepare(
          "SELECT * FROM isolation_process_scopes WHERE execution_id=? AND store_id=?",
        )
        .get(id, storeId) as IsolationProcessScope | undefined) ?? null
    );
  }

  function verify(proof: z.infer<typeof ownerProof>): IsolationProcessScope {
    const scope = get(proof.executionId);

    if (
      !scope ||
      scope.host_key !== hostKey ||
      scope.capability_digest !== proof.capabilityDigest ||
      scope.policy_digest !== proof.policyDigest ||
      scope.request_digest !== proof.requestDigest
    )
      return conflict(
        "Isolation proof does not match the original physical owner",
      );

    return scope;
  }

  function requireOriginalBoot(scope: IsolationProcessScope): void {
    if (
      scope.supervisor_boot_id !== bootId ||
      scope.os_boot_identity !== osBootIdentity ||
      scope.pid_namespace !== pidNamespace
    )
      conflict(
        "Isolation application must occur under its original supervisor and OS identity",
      );
  }

  function hasOtherWorkspaceHold(key: string, executionId: string): boolean {
    return Boolean(db.prepare(`
      SELECT 1 FROM isolation_process_scopes
      WHERE store_id=? AND physical_key=? AND phase<>'retired' AND execution_id<>? LIMIT 1
    `).get(storeId, key, executionId));
  }

  function reserveInTransaction(
    input: IsolationReservation,
    setupPhysical?: IsolationReservation["physical"],
  ): "created" | "existing" {
    if (!db.isTransaction)
      conflict(
        "Isolation reservation requires the accepted receipt transaction",
      );
    const request = reservationInput.parse(input);
    const owner = request.owner;
    const acpSlot = owner.kind === "acp_session" ? owner.slot ?? null : null;
    const existing = get(request.executionId);

    if (!existing && request.workspace) {
      const row = db
        .prepare(
          "SELECT real_path FROM workspaces WHERE id=? AND released_at IS NULL",
        )
        .get(request.workspace.handle) as { real_path: string } | undefined;

      if (
        !row ||
        !request.physical ||
        workspaceIsolationKey(row.real_path) !== request.physical.key ||
        request.physical.generation !== request.workspace.generation
      )
        conflict("Isolation reservation does not match its adopted workspace");
    } else if (!existing && owner.kind === "project_setup") {
      if (
        !setupPhysical ||
        setupPhysical.key !== request.physical?.key ||
        setupPhysical.generation !== request.physical?.generation
      )
        conflict(
          "Isolation reservation does not match its dependency setup owner",
        );
    } else if (!existing && request.physical) {
      if (!("operationId" in owner))
        conflict("A command physical owner requires a workspace handle");
      const checkout = db
        .prepare(
          `SELECT c.real_path FROM managed_project_checkouts c
        JOIN non_run_command_receipts r ON r.project_id=c.project_id
        WHERE r.operation_id=? AND c.checkout_generation=? AND c.removed_at IS NULL`,
        )
        .get(owner.operationId, request.physical.generation) as
        { real_path: string } | undefined;

      if (
        !checkout ||
        workspaceIsolationKey(checkout.real_path) !== request.physical.key
      )
        conflict("Isolation reservation does not match its managed checkout");
    }
    const identities = {
      execution_id: request.executionId,
      owner_kind: owner.kind,
      command_id: "commandId" in owner ? owner.commandId : null,
      operation_id: "operationId" in owner ? owner.operationId : null,
      run_id: "runId" in owner ? owner.runId : null,
      assignment_id: "assignmentId" in owner ? owner.assignmentId : null,
      epoch: "epoch" in owner ? owner.epoch : null,
      host_key: hostKey,
      store_id: storeId,
      supervisor_boot_id: bootId,
      os_boot_identity: osBootIdentity,
      pid_namespace: pidNamespace,
      capability_digest: request.capabilityDigest,
      workspace_handle: request.workspace?.handle ?? null,
      workspace_generation: request.workspace?.generation ?? null,
      physical_key: request.physical?.key ?? null,
      physical_generation: request.physical?.generation ?? null,
      policy_digest: request.policyDigest,
      authority_digest: request.authorityDigest,
      request_digest: request.requestDigest,
      driver: request.driver,
    } satisfies Pick<IsolationProcessScope, (typeof immutableColumns)[number]>;

    if (existing) {
      if (existing.acp_slot !== acpSlot)
        conflict("Isolation reservation replay changed its original ACP slot");
      for (const key of immutableColumns) {
        if (
          key !== "supervisor_boot_id" &&
          key !== "os_boot_identity" &&
          key !== "pid_namespace" &&
          existing[key] !== identities[key]
        )
          conflict(
            "Isolation reservation replay changed the original command or policy",
          );
      }

      return "existing";
    }
    if (
      request.physical &&
      hasOtherWorkspaceHold(request.physical.key, request.executionId)
    )
      conflict("A protected process already holds this physical workspace");
    if (request.workspace && request.physical) {
      assertNoOrdinaryWorkspaceOwner(
        request.workspace.handle,
        request.physical.key,
        "commandId" in owner ? owner.commandId : null,
      );
    }
    db.prepare(
      `INSERT INTO isolation_process_scopes (${immutableColumns.join(",")},next_retry_at,acp_slot)
      VALUES (${immutableColumns.map(() => "?").join(",")},?,?)`,
    ).run(
      ...immutableColumns.map((column) => identities[column]),
      request.nextRetryAt,
      acpSlot,
    );

    return "created";
  }

  function assertNoOrdinaryWorkspaceOwner(
    workspaceHandle: string,
    physicalKey: string,
    ownCommandId: string | null,
  ): void {
    const targetWorkspace = db
      .prepare(
        "SELECT real_path FROM workspaces WHERE id = ? AND released_at IS NULL",
      )
      .get(workspaceHandle) as { real_path: string } | undefined;

    if (!targetWorkspace) return;
    const conflictingGitOp = db
      .prepare(
        `SELECT 1 FROM workspaces physical
         JOIN workspace_execution_state operation ON operation.workspace_id = physical.id
         WHERE physical.real_path = ?
           AND physical.released_at IS NULL
           AND operation.operation_claim_id IS NOT NULL
           AND (? IS NULL OR operation.operation_claim_id <> ?)
         LIMIT 1`,
      )
      .get(targetWorkspace.real_path, ownCommandId, ownCommandId);
    const conflictingSession = db
      .prepare(
        `SELECT 1 FROM workspaces physical
         JOIN session_process_obligations p ON p.run_id = physical.run_id
         WHERE physical.real_path = ?
           AND physical.released_at IS NULL
           AND p.phase <> 'released'
           AND (? IS NULL OR p.command_id <> ?)
         LIMIT 1`,
      )
      .get(targetWorkspace.real_path, ownCommandId, ownCommandId);
    const conflictingAcceptedCreate = db
      .prepare(
        `SELECT 1 FROM command_receipts session_create
         WHERE session_create.kind = 'session.create'
           AND session_create.phase = 'accepted'
           AND (? IS NULL OR session_create.command_id <> ?)
           AND NOT EXISTS (
             SELECT 1 FROM isolation_process_scopes s
             WHERE s.command_id = session_create.command_id
           )
           AND EXISTS (
             SELECT 1 FROM workspaces physical
             WHERE physical.real_path = ?
               AND physical.released_at IS NULL
               AND (
                 physical.id = json_extract(session_create.body_json, '$._executionWorkspaceId')
                 OR (
                   json_extract(session_create.body_json, '$._executionWorkspaceId') IS NULL
                   AND physical.run_id = session_create.run_id
                 )
               )
           )
         LIMIT 1`,
      )
      .get(ownCommandId, ownCommandId, targetWorkspace.real_path);
    const conflictingWorkload = db
      .prepare(
        `SELECT 1 FROM command_receipts workload
         WHERE workload.kind = 'workspace.run'
           AND (? IS NULL OR workload.command_id <> ?)
           AND (
             (json_extract(workload.body_json, '$.workspaceProcess.physicalKey') = ?
               AND json_extract(workload.body_json, '$.workspaceProcessRetired') IS NOT 1
               AND json_extract(workload.body_json, '$.result.quiescence') IS NOT 'proved')
             OR (workload.phase = 'accepted'
               AND EXISTS (
                 SELECT 1 FROM workspaces physical
                 WHERE physical.id = json_extract(workload.body_json, '$.workspaceTarget.handle')
                   AND physical.real_path = ?
                   AND physical.released_at IS NULL
               ))
           )
         LIMIT 1`,
      )
      .get(
        ownCommandId,
        ownCommandId,
        physicalKey,
        targetWorkspace.real_path,
      );

    if (
      conflictingGitOp ||
      conflictingSession ||
      conflictingAcceptedCreate ||
      conflictingWorkload
    )
      conflict(
        "An ordinary session, Git operation, or workspace workload already owns this physical workspace",
      );
  }

  function registerInTransaction(
    input: IsolationRegistration,
    sessionCommandId: string | null,
  ): void {
    if (!db.isTransaction)
      conflict("Isolation registration requires its native owner transaction");
    const proof = registrationInput.parse(input);
    const scope = verify(proof);

    requireOriginalBoot(scope);
    if (
      scope.driver !== proof.witness.driver ||
      (scope.owner_kind === "acp_session") !== (sessionCommandId !== null) ||
      (sessionCommandId !== null && sessionCommandId !== scope.command_id)
    )
      conflict(
        "Isolation registration does not match the native driver or ACP owner",
      );
    const encoded = canonicalCommandJson(proof.witness);

    if (scope.phase === "registered" && scope.native_witness_json === encoded)
      return;
    if (scope.phase !== "pending")
      conflict("Isolation owner cannot register or replace its native scope");
    if (
      scope.physical_key &&
      hasOtherWorkspaceHold(scope.physical_key, scope.execution_id)
    )
      conflict("A protected process already holds this physical workspace");
    if (scope.workspace_handle && scope.physical_key) {
      assertNoOrdinaryWorkspaceOwner(
        scope.workspace_handle,
        scope.physical_key,
        scope.command_id,
      );
    }
    const command = scope.command_id;

    if (
      command &&
      !db
        .prepare(
          `SELECT 1 FROM command_receipts r JOIN run_fences f ON f.run_id=r.run_id
      WHERE r.command_id=? AND r.phase='accepted' AND f.assignment_id=r.assignment_id AND f.epoch=r.epoch`,
        )
        .get(command)
    )
      conflict("Isolation registration lost current assignment authority");
    if (
      scope.operation_id &&
      !db
        .prepare(
          "SELECT 1 FROM non_run_command_receipts WHERE operation_id=? AND phase='accepted'",
        )
        .get(scope.operation_id)
    )
      conflict("Isolation registration lost its accepted project receipt");
    db.prepare(
      `UPDATE isolation_process_scopes SET phase='registered',native_scope_key=?,native_witness_json=?,
      session_process_command_id=?,registered_at=? WHERE execution_id=? AND phase='pending'`,
    ).run(
      proof.witness.scopeKey,
      encoded,
      sessionCommandId,
      now().toISOString(),
      proof.executionId,
    );
  }

  function applyInTransaction(
    input: IsolationApplication,
    evidence: unknown,
    retirement?: IsolationRetirement,
  ): void {
    if (!db.isTransaction)
      conflict(
        "Isolation application requires the receipt and event transaction",
      );
    const proof = appliedInput.parse(input);
    const scope = verify(proof);
    const applied = parseIsolationApplied(evidence);
    const { owner, target } = applied;

    if (retirement && (scope.owner_kind !== "workspace_command" ||
      retirement.executionId !== scope.execution_id || retirement.kind !== "scope_empty"))
      conflict("Workspace application requires its own empty-scope retirement");

    if (
      applied.executionId !== scope.execution_id ||
      applied.driver !== scope.driver ||
      applied.authorityDigest !== scope.authority_digest ||
      applied.policyDigest !== scope.policy_digest ||
      target.hostKey !== scope.host_key ||
      target.storeId !== scope.store_id ||
      target.bootId !== scope.supervisor_boot_id ||
      target.capabilityDigest !== scope.capability_digest ||
      (target.workspace?.id ?? null) !== scope.workspace_handle ||
      (target.workspace?.generation ?? null) !== scope.workspace_generation ||
      owner.kind !== scope.owner_kind ||
      workspaceEvidenceDigest(applied) !== proof.appliedDigest
    )
      conflict(
        "Applied isolation evidence does not match the reserved policy, owner and host target",
      );
    if (scope.applied_digest !== null) {
      if (scope.applied_digest !== proof.appliedDigest)
        conflict(
          "Isolation application replay differs from the original proof",
        );
      if (retirement) retireInTransaction(retirement);

      return;
    }
    if ("commandId" in owner) {
      if (
        owner.commandId !== scope.command_id ||
        owner.runId !== scope.run_id ||
        owner.assignmentId !== scope.assignment_id ||
        owner.assignmentEpoch !== scope.epoch ||
        (owner.kind === "acp_session" &&
          ((scope.acp_slot !== null && owner.slot !== scope.acp_slot) || !db
            .prepare(
              `SELECT 1 FROM session_process_obligations
          WHERE command_id=? AND host_session_id=? AND phase='registered'`,
            )
            .get(
              scope.session_process_command_id,
              applied.hostSessionId ?? null,
            )))
      )
        conflict(
          "Applied isolation evidence does not match the registered ACP session or command",
        );
    } else if (
      owner.operationId !== scope.operation_id ||
      owner.scope.kind !== "project" ||
      !db
        .prepare(
          "SELECT 1 FROM non_run_command_receipts WHERE operation_id=? AND project_id=? AND phase IN ('accepted','indeterminate')",
        )
        .get(scope.operation_id, owner.scope.projectId)
    ) {
      conflict(
        "Applied isolation evidence does not match the original project operation",
      );
    }
    requireOriginalBoot(scope);
    // Stop may have reached the process before its terminal receipt.
    if (scope.phase !== "registered" && !(retirement && scope.phase === "retiring" && scope.registered_at))
      conflict("Isolation application requires the original registered owner");
    if (
      scope.command_id &&
      !db
        .prepare(
          `SELECT 1 FROM run_fences WHERE run_id=? AND assignment_id=? AND epoch=?`,
        )
        .get(scope.run_id, scope.assignment_id, scope.epoch)
    )
      conflict("Isolation application lost current assignment authority");
    db.prepare(
      `UPDATE isolation_process_scopes SET phase=?,applied_at=?,applied_digest=?
      WHERE execution_id=? AND phase=?`,
    ).run(
      scope.phase === "retiring" ? "retiring" : "applied",
      new Date(applied.appliedAt).toISOString(),
      proof.appliedDigest,
      proof.executionId,
      scope.phase,
    );
    if (retirement) retireInTransaction(retirement);
  }

  function requestRetirement(input: z.infer<typeof ownerProof>): void {
    write(() => {
      const scope = verify(ownerProof.parse(input));

      if (scope.phase === "retired" || scope.phase === "retiring") return;
      db.prepare(
        "UPDATE isolation_process_scopes SET phase='retiring',hold_reason=NULL,next_retry_at=? WHERE execution_id=?",
      ).run(now().toISOString(), scope.execution_id);
    });
  }

  function hold(input: IsolationHold): void {
    write(() => {
      const proof = holdInput.parse(input);
      const scope = verify(proof);

      if (scope.phase === "retired")
        conflict("A retired isolation owner cannot be put on hold");
      db.prepare(
        "UPDATE isolation_process_scopes SET phase='held',hold_reason=?,next_retry_at=? WHERE execution_id=?",
      ).run(proof.reason, proof.nextRetryAt, scope.execution_id);
    });
  }

  function retireInTransaction(input: IsolationRetirement): void {
    if (!db.isTransaction)
      conflict("Isolation retirement requires its native owner transaction");
    const proof = retirementInput.parse(input);
    const scope = verify(proof);
    const observedBoot =
      proof.kind === "os_boot_changed" ? proof.observedOsBootIdentity : null;

    if (scope.phase === "retired") {
      if (
        scope.retirement_kind !== proof.kind ||
        scope.retirement_digest !== proof.retirementDigest ||
        scope.retired_os_boot_identity !== observedBoot
      )
        conflict(
          "Isolation retirement replay differs from the original proof",
        );

      return;
    }
    if (
      proof.kind === "scope_empty" &&
      (scope.native_scope_key !== proof.nativeScopeKey ||
        scope.os_boot_identity !== osBootIdentity ||
        scope.pid_namespace !== pidNamespace)
    )
      conflict(
        "Isolation empty-scope evidence does not match the original native owner",
      );
    if (
      proof.kind === "os_boot_changed" &&
      (observedBoot !== osBootIdentity ||
        observedBoot === scope.os_boot_identity)
    )
      conflict("Isolation boot evidence does not prove an OS reboot");
    if (
      proof.kind === "no_start" &&
      (scope.registered_at !== null || scope.applied_at !== null)
    )
      conflict(
        "An isolation owner with registration cannot retire as no-start",
      );
    const retiredAt = now().toISOString();

    db.prepare(
      `UPDATE isolation_process_scopes SET phase='retired',retirement_kind=?,retirement_digest=?,
      retired_at=?,retired_os_boot_identity=?,hold_reason=NULL,next_retry_at=NULL WHERE execution_id=?`,
    ).run(
      proof.kind,
      proof.retirementDigest,
      retiredAt,
      observedBoot,
      scope.execution_id,
    );
    if (scope.session_process_command_id !== null) {
      const changed = db
        .prepare(
          `UPDATE session_process_obligations
        SET phase='released',retired_at=?,retired_os_boot_identity=?
        WHERE command_id=? AND phase='registered'`,
        )
        .run(retiredAt, observedBoot, scope.session_process_command_id);

      if (changed.changes !== 1)
        conflict("Isolation retirement lost its linked ACP process owner");
    }
  }

  return {
    get,
    getCommand: (commandId: string): IsolationProcessScope | null =>
      (db
        .prepare(
          "SELECT * FROM isolation_process_scopes WHERE command_id=? AND store_id=?",
        )
        .get(commandId, storeId) as IsolationProcessScope | undefined) ?? null,
    getOperation: (operationId: string): IsolationProcessScope | null =>
      (db.prepare("SELECT * FROM isolation_process_scopes WHERE operation_id=? AND store_id=?")
        .get(operationId, storeId) as IsolationProcessScope | undefined) ?? null,
    reserveInTransaction,
    registerInTransaction,
    applyInTransaction,
    registerCommand: (input: IsolationRegistration) =>
      write(() => registerInTransaction(input, null)),
    requestRetirement,
    hold,
    retireInTransaction,
    retire: (input: IsolationRetirement) => write(() => retireInTransaction(input)),
    hasCommandHold: (commandId: string): boolean =>
      Boolean(
        db
          .prepare(
            "SELECT 1 FROM isolation_process_scopes WHERE command_id=? AND phase<>'retired'",
          )
          .get(commandId),
      ),
    hasOperationHold: (operationId: string): boolean =>
      Boolean(
        db
          .prepare(
            "SELECT 1 FROM isolation_process_scopes WHERE operation_id=? AND phase<>'retired'",
          )
          .get(operationId),
      ),
    hasOtherWorkspaceHold,
    hasWorkspaceHold: (key: string): boolean =>
      Boolean(
        db
          .prepare(
            `SELECT 1 FROM isolation_process_scopes
      WHERE store_id=? AND physical_key=? AND phase<>'retired' LIMIT 1`,
          )
          .get(storeId, key),
      ),
    due: (before: string, limit: number): readonly IsolationProcessScope[] =>
      db
        .prepare(
          `SELECT * FROM isolation_process_scopes WHERE store_id=? AND phase<>'retired'
        AND next_retry_at<=? ORDER BY next_retry_at,execution_id LIMIT ?`,
        )
        .all(
          storeId,
          stamp.parse(before),
          z.number().int().min(1).max(100).parse(limit),
        ) as IsolationProcessScope[],
  };
}

export type IsolationStore = ReturnType<typeof createIsolationStore>;
