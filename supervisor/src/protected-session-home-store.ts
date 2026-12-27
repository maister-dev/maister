import type { DatabaseSync } from "node:sqlite";
import type { IsolationIntent } from "../../runtime/execution-isolation";
import type { IsolationProcessScope } from "./isolation-store";

import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import {
  sqliteDigestCheck,
  sqliteSlotCheck,
  writeTx,
} from "./isolation-sqlite-helpers";
import { SupervisorError } from "./types";

export type ProtectedHomeOriginalOwner = Readonly<
  Pick<IsolationIntent, "owner" | "target" | "policyDigest" | "authorityDigest">
>;

export type ProtectedHomeRequest = Readonly<{
  owner: Extract<IsolationIntent["owner"], { kind: "acp_session" }>;
  target: IsolationIntent["target"] & {
    workspace: NonNullable<IsolationIntent["target"]["workspace"]>;
  };
  policyDigest: string;
  authorityDigest: string;
  runnerDigest: string;
}>;

type RetainedProtectedHome = Readonly<{
  original: ProtectedHomeOriginalOwner;
  checkpointCommandId: string;
  acpSessionId: string;
  homeDigest: string;
}>;

export function protectedHomeUnavailable(message: string): never {
  throw new SupervisorError("PRECONDITION", message, {
    details: { reason: "isolation_unavailable" },
  });
}

const table = "protected_session_homes";
const digest = sqliteDigestCheck;
const opaque = (column: string) => `length(${column}) BETWEEN 1 AND 128`;

export const PROTECTED_SESSION_HOME_ALTER_AND_TABLE_SCHEMA = `
ALTER TABLE isolation_process_scopes ADD COLUMN acp_slot TEXT
  CHECK (acp_slot IS NULL OR (owner_kind='acp_session' AND ${sqliteSlotCheck("acp_slot")}));
CREATE TABLE ${table} (
  sequence INTEGER PRIMARY KEY,
  command_id TEXT NOT NULL UNIQUE REFERENCES isolation_process_scopes(command_id) ON DELETE RESTRICT,
  origin_command_id TEXT NOT NULL REFERENCES ${table}(command_id) ON DELETE RESTRICT,
  checkpoint_command_id TEXT UNIQUE REFERENCES ${table}(command_id) ON DELETE RESTRICT,
  slot TEXT NOT NULL CHECK (${sqliteSlotCheck("slot")}),
  runner_digest TEXT NOT NULL CHECK (${digest("runner_digest")}),
  workspace_digest TEXT NOT NULL CHECK (${digest("workspace_digest")}),
  home_digest TEXT NOT NULL CHECK (${digest("home_digest")}),
  host_session_id TEXT UNIQUE CHECK (host_session_id IS NULL OR ${opaque("host_session_id")}),
  acp_session_id TEXT CHECK (acp_session_id IS NULL OR ${opaque("acp_session_id")}),
  checkpoint_event_id TEXT UNIQUE CHECK (checkpoint_event_id IS NULL OR ${opaque("checkpoint_event_id")}),
  retirement_digest TEXT CHECK (retirement_digest IS NULL OR (${digest("retirement_digest")})),
  CHECK ((checkpoint_command_id IS NULL AND origin_command_id=command_id)
    OR (checkpoint_command_id IS NOT NULL AND origin_command_id<>command_id AND checkpoint_command_id<>command_id)),
  CHECK ((host_session_id IS NULL)=(acp_session_id IS NULL)),
  CHECK ((checkpoint_event_id IS NULL)=(retirement_digest IS NULL)),
  CHECK (checkpoint_event_id IS NULL OR host_session_id IS NOT NULL)
) STRICT;
`;

export const PROTECTED_SESSION_HOME_INSERT_GUARD_TRIGGER = `
CREATE TRIGGER protected_session_home_insert_guard BEFORE INSERT ON ${table}
BEGIN
  SELECT CASE WHEN NEW.host_session_id IS NOT NULL OR NEW.checkpoint_event_id IS NOT NULL
    OR NOT EXISTS (
      SELECT 1 FROM isolation_process_scopes s
      JOIN command_receipts r ON r.command_id=s.command_id
      WHERE s.command_id=NEW.command_id AND s.phase='pending' AND s.owner_kind='acp_session'
        AND s.driver='darwin_seatbelt' AND r.phase='accepted' AND r.kind='session.create'
        AND (s.acp_slot IS NULL OR s.acp_slot=NEW.slot)
        AND r.request_digest=s.request_digest
    ) THEN RAISE(ABORT,'Protected HOME needs its original accepted create') END;
  SELECT CASE WHEN NEW.checkpoint_command_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ${table} predecessor
    JOIN isolation_process_scopes prior_scope ON prior_scope.command_id=predecessor.command_id
    JOIN isolation_process_scopes next_scope ON next_scope.command_id=NEW.command_id
    JOIN session_process_obligations process ON process.command_id=predecessor.command_id
    WHERE predecessor.command_id=NEW.checkpoint_command_id
      AND predecessor.origin_command_id=NEW.origin_command_id AND predecessor.slot=NEW.slot
      AND predecessor.runner_digest=NEW.runner_digest AND predecessor.workspace_digest=NEW.workspace_digest
      AND predecessor.home_digest=NEW.home_digest AND predecessor.checkpoint_event_id IS NOT NULL
      AND predecessor.retirement_digest=prior_scope.retirement_digest
      AND prior_scope.phase='retired' AND prior_scope.retirement_kind='scope_empty'
      AND process.phase='released' AND process.host_session_id=predecessor.host_session_id
      AND next_scope.run_id=prior_scope.run_id
      AND ((next_scope.assignment_id=prior_scope.assignment_id AND next_scope.epoch=prior_scope.epoch)
        OR (next_scope.assignment_id<>prior_scope.assignment_id AND next_scope.epoch>prior_scope.epoch))
      AND next_scope.host_key=prior_scope.host_key
      AND next_scope.store_id=prior_scope.store_id AND next_scope.workspace_handle=prior_scope.workspace_handle
      AND next_scope.workspace_generation=prior_scope.workspace_generation
      AND next_scope.physical_key=prior_scope.physical_key
      AND next_scope.policy_digest=prior_scope.policy_digest AND next_scope.authority_digest=prior_scope.authority_digest
  ) THEN RAISE(ABORT,'Protected HOME continuation needs its verified checkpoint') END;
END;`;

export const PROTECTED_SESSION_HOME_TRIGGERS_SCHEMA = `
CREATE TRIGGER protected_session_home_slot_guard BEFORE UPDATE OF acp_slot ON isolation_process_scopes
  WHEN NEW.acp_slot IS NOT OLD.acp_slot
  BEGIN SELECT RAISE(ABORT,'Protected ACP slot is immutable'); END;
${PROTECTED_SESSION_HOME_INSERT_GUARD_TRIGGER}
CREATE TRIGGER protected_session_home_update_guard BEFORE UPDATE ON ${table}
BEGIN
  SELECT CASE WHEN NEW.sequence IS NOT OLD.sequence OR NEW.command_id IS NOT OLD.command_id
    OR NEW.origin_command_id IS NOT OLD.origin_command_id OR NEW.checkpoint_command_id IS NOT OLD.checkpoint_command_id
    OR NEW.slot IS NOT OLD.slot OR NEW.runner_digest IS NOT OLD.runner_digest
    OR NEW.workspace_digest IS NOT OLD.workspace_digest OR NEW.home_digest IS NOT OLD.home_digest
    THEN RAISE(ABORT,'Protected HOME ownership is immutable') END;
  SELECT CASE WHEN NOT (
    (OLD.host_session_id IS NULL AND NEW.host_session_id IS NOT NULL AND NEW.checkpoint_event_id IS NULL
      AND EXISTS (
        SELECT 1 FROM isolation_process_scopes s
        JOIN command_receipts r ON r.command_id=s.command_id
        JOIN session_process_obligations process ON process.command_id=s.command_id
        WHERE s.command_id=OLD.command_id AND s.phase='applied' AND s.applied_digest IS NOT NULL
          AND r.kind='session.create' AND r.phase='completed' AND r.http_status=201
          AND process.phase='registered' AND process.host_session_id=NEW.host_session_id
          AND json_extract(r.body_json,'$.sessionId')=NEW.host_session_id
          AND json_extract(r.body_json,'$.acpSessionId')=NEW.acp_session_id
          AND json_extract(r.body_json,'$.isolationApplied.owner.slot')=OLD.slot
          AND (OLD.checkpoint_command_id IS NULL OR EXISTS (
            SELECT 1 FROM ${table} predecessor
            WHERE predecessor.command_id=OLD.checkpoint_command_id AND predecessor.acp_session_id=NEW.acp_session_id
          ))
      ))
    OR (OLD.host_session_id IS NOT NULL AND NEW.host_session_id=OLD.host_session_id
      AND NEW.acp_session_id=OLD.acp_session_id AND OLD.checkpoint_event_id IS NULL
      AND NEW.checkpoint_event_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM isolation_process_scopes s
        JOIN session_process_obligations process ON process.command_id=s.command_id
        JOIN runtime_event_outbox e ON e.event_id=NEW.checkpoint_event_id
        WHERE s.command_id=OLD.command_id AND s.phase='retired' AND s.retirement_kind='scope_empty'
          AND s.applied_digest IS NOT NULL AND NEW.retirement_digest=s.retirement_digest
          AND process.phase='released' AND process.host_session_id=OLD.host_session_id
          AND e.budget_partition='control'
          AND json_extract(e.envelope_json,'$.eventType')='session.exited'
          AND json_extract(e.envelope_json,'$.payload.reason')='checkpoint'
          AND json_extract(e.envelope_json,'$.hostKey')=s.host_key
          AND json_extract(e.envelope_json,'$.hostBootId')=s.supervisor_boot_id
          AND json_extract(e.envelope_json,'$.runId')=s.run_id
          AND json_extract(e.envelope_json,'$.assignmentId')=s.assignment_id
          AND json_extract(e.envelope_json,'$.assignmentEpoch')=s.epoch
          AND json_extract(e.envelope_json,'$.hostSessionId')=OLD.host_session_id
          AND json_extract(e.envelope_json,'$.payload.createdByCommandId')=OLD.command_id
          AND json_extract(e.envelope_json,'$.payload.sessionName')=OLD.slot
          AND json_extract(e.envelope_json,'$.payload.acpSessionId')=OLD.acp_session_id
      ))
  ) THEN RAISE(ABORT,'Protected HOME needs its actual ACP receipt or retired checkpoint event') END;
END;
CREATE TRIGGER protected_session_home_delete_guard BEFORE DELETE ON ${table}
BEGIN SELECT RAISE(ABORT,'Protected HOME evidence is retained'); END;
CREATE TRIGGER protected_session_home_create_receipt AFTER UPDATE OF phase ON command_receipts
WHEN OLD.phase='accepted' AND NEW.phase='completed' AND NEW.kind='session.create'
BEGIN
  UPDATE ${table} SET host_session_id=json_extract(NEW.body_json,'$.sessionId'),
    acp_session_id=json_extract(NEW.body_json,'$.acpSessionId')
  WHERE command_id=NEW.command_id AND host_session_id IS NULL;
END;
CREATE TRIGGER protected_session_home_checkpoint_event AFTER INSERT ON runtime_event_outbox
WHEN json_extract(NEW.envelope_json,'$.eventType')='session.exited'
  AND json_extract(NEW.envelope_json,'$.payload.reason')='checkpoint'
BEGIN
  UPDATE ${table} SET checkpoint_event_id=NEW.event_id,
    retirement_digest=(SELECT s.retirement_digest FROM isolation_process_scopes s WHERE s.command_id=${table}.command_id)
  WHERE host_session_id=json_extract(NEW.envelope_json,'$.hostSessionId') AND checkpoint_event_id IS NULL;
END;`;

export const PROTECTED_SESSION_HOME_SCHEMA = `${PROTECTED_SESSION_HOME_ALTER_AND_TABLE_SCHEMA}${PROTECTED_SESSION_HOME_TRIGGERS_SCHEMA}`;

type HomeRow = Readonly<{
  command_id: string;
  origin_command_id: string;
  checkpoint_command_id: string | null;
  slot: string;
  runner_digest: string;
  workspace_digest: string;
  home_digest: string;
  host_session_id: string | null;
  acp_session_id: string | null;
  checkpoint_event_id: string | null;
  retirement_digest: string | null;
}>;

type HomeClaim = Readonly<{
  originCommandId: string;
  acpSessionId: string | null;
  checkpointCommandId: string | null;
  homeDigest: string;
}>;

type StoreContext = Readonly<{
  db: DatabaseSync;
  hostKey: string;
  storeId: string;
  bootId: string;
  write: <T>(operation: () => T) => T;
}>;

export function createProtectedSessionHomeStore(context: StoreContext) {
  const { db, hostKey, storeId, bootId, write } = context;
  const read = (commandId: string): HomeRow | undefined =>
    db.prepare(`SELECT * FROM ${table} WHERE command_id=?`).get(commandId) as
      HomeRow | undefined;
  const scope = (commandId: string): IsolationProcessScope | undefined =>
    db
      .prepare(
        "SELECT * FROM isolation_process_scopes WHERE command_id=? AND store_id=?",
      )
      .get(commandId, storeId) as IsolationProcessScope | undefined;

  function workspaceWitness(request: ProtectedHomeRequest): string {
    const { owner, target } = request;
    const physical = db
      .prepare(
        `
      SELECT w.real_path, x.input_digest, x.materialization_generation, x.materialization_digest
      FROM workspaces w JOIN workspace_execution_state x ON x.workspace_id=w.id
      JOIN run_fences f ON f.run_id=w.run_id
      WHERE w.id=? AND w.run_id=? AND f.assignment_id=? AND f.epoch=?
        AND w.released_at IS NULL AND x.generation=? AND x.operation_claim_id IS NULL
        AND x.input_digest IS NOT NULL AND x.materialization_digest IS NOT NULL`,
      )
      .get(
        target.workspace.id,
        owner.runId,
        owner.assignmentId,
        owner.assignmentEpoch,
        target.workspace.generation,
      );

    if (
      target.hostKey !== hostKey ||
      target.storeId !== storeId ||
      target.bootId !== bootId ||
      !physical
    )
      return protectedHomeUnavailable(
        "Current protected HOME workspace or host ownership is unavailable",
      );

    return workspaceEvidenceDigest(physical);
  }

  function hasCompetingHome(request: ProtectedHomeRequest): boolean {
    // A new v33 pending ACP create cannot start before retaining its own
    // HOME. Older pending owners lack that proven ordering and still hold.
    return Boolean(
      db
        .prepare(
          `
      SELECT 1 FROM isolation_process_scopes s LEFT JOIN ${table} h ON h.command_id=s.command_id
      WHERE s.run_id=? AND s.owner_kind='acp_session' AND s.command_id<>? AND s.phase<>'retired'
        AND (s.phase<>'pending' OR s.acp_slot IS NULL OR h.command_id IS NOT NULL) LIMIT 1`,
        )
        .get(request.owner.runId, request.owner.commandId),
    );
  }

  function findResume(
    request: ProtectedHomeRequest,
    acpSessionId: string,
  ): RetainedProtectedHome | null {
    const workspaceDigest = workspaceWitness(request);
    const { owner, target } = request;
    const latest = db
      .prepare(
        `
      SELECT h.* FROM ${table} h
      JOIN isolation_process_scopes s ON s.command_id=h.command_id
      WHERE s.run_id=?
        AND ((s.assignment_id=? AND s.epoch=?) OR (s.assignment_id<>? AND s.epoch<?))
        AND s.store_id=?
        AND h.slot=? AND h.host_session_id IS NOT NULL
      ORDER BY h.sequence DESC LIMIT 1`,
      )
      .get(
        owner.runId,
        owner.assignmentId,
        owner.assignmentEpoch,
        owner.assignmentId,
        owner.assignmentEpoch,
        storeId,
        owner.slot,
      ) as HomeRow | undefined;

    if (
      !latest?.checkpoint_event_id ||
      latest.acp_session_id !== acpSessionId ||
      latest.runner_digest !== request.runnerDigest ||
      latest.workspace_digest !== workspaceDigest
    )
      return null;
    const predecessor = scope(latest.command_id);
    const latestClaim = db
      .prepare(`SELECT command_id FROM ${table} WHERE checkpoint_command_id=?`)
      .get(latest.command_id);

    if (
      hasCompetingHome(request) ||
      (latestClaim && latestClaim.command_id !== owner.commandId) ||
      predecessor?.phase !== "retired" ||
      predecessor.retirement_kind !== "scope_empty" ||
      predecessor.retirement_digest !== latest.retirement_digest ||
      predecessor.host_key !== target.hostKey ||
      predecessor.workspace_handle !== target.workspace.id ||
      predecessor.workspace_generation !== target.workspace.generation ||
      predecessor.policy_digest !== request.policyDigest ||
      predecessor.authority_digest !== request.authorityDigest
    )
      return null;

    const origin = scope(latest.origin_command_id);
    const originHome = read(latest.origin_command_id);

    if (
      !originHome ||
      originHome.slot !== owner.slot ||
      originHome.origin_command_id !== originHome.command_id ||
      originHome.home_digest !== latest.home_digest ||
      !origin?.command_id ||
      origin.owner_kind !== "acp_session" ||
      origin.run_id !== owner.runId ||
      origin.assignment_id === null ||
      origin.epoch === null ||
      !(
        (origin.assignment_id === owner.assignmentId &&
          origin.epoch === owner.assignmentEpoch) ||
        (origin.assignment_id !== owner.assignmentId &&
          origin.epoch < owner.assignmentEpoch)
      ) ||
      origin.host_key !== target.hostKey ||
      origin.workspace_handle !== target.workspace.id ||
      origin.workspace_generation !== target.workspace.generation ||
      origin.policy_digest !== request.policyDigest ||
      origin.authority_digest !== request.authorityDigest
    )
      return null;

    return {
      original: {
        owner: {
          kind: "acp_session",
          commandId: origin.command_id,
          runId: origin.run_id,
          assignmentId: origin.assignment_id,
          assignmentEpoch: origin.epoch,
          slot: originHome.slot,
        },
        target: {
          hostKey: origin.host_key,
          storeId: origin.store_id,
          bootId: origin.supervisor_boot_id,
          capabilityDigest: origin.capability_digest,
          workspace: {
            id: origin.workspace_handle,
            generation: origin.workspace_generation,
          },
        },
        policyDigest: origin.policy_digest,
        authorityDigest: origin.authority_digest,
      },
      checkpointCommandId: latest.command_id,
      acpSessionId,
      homeDigest: latest.home_digest,
    };
  }

  function retain(request: ProtectedHomeRequest, claim: HomeClaim): void {
    writeTx({ write }, db, () => {
      const current = scope(request.owner.commandId);
      const { owner, target } = request;
      const workspaceDigest = workspaceWitness(request);

      if (
        current?.phase !== "pending" ||
        current.driver !== "darwin_seatbelt" ||
        hasCompetingHome(request) ||
        current.owner_kind !== "acp_session" ||
        current.run_id !== owner.runId ||
        (current.acp_slot !== null && current.acp_slot !== owner.slot) ||
        current.assignment_id !== owner.assignmentId ||
        current.epoch !== owner.assignmentEpoch ||
        current.host_key !== hostKey ||
        current.supervisor_boot_id !== bootId ||
        current.workspace_handle !== target.workspace.id ||
        current.workspace_generation !== target.workspace.generation ||
        current.policy_digest !== request.policyDigest ||
        current.authority_digest !== request.authorityDigest ||
        current.capability_digest !== target.capabilityDigest
      )
        return protectedHomeUnavailable(
          "Protected HOME no longer owns its pending create",
        );

      if (claim.acpSessionId !== null) {
        const match = findResume(request, claim.acpSessionId);

        if (
          !match ||
          match.original.owner.kind !== "acp_session" ||
          match.checkpointCommandId !== claim.checkpointCommandId ||
          match.original.owner.commandId !== claim.originCommandId ||
          match.homeDigest !== claim.homeDigest
        )
          return protectedHomeUnavailable(
            "Protected continuation does not match its original HOME and checkpoint",
          );
      } else if (
        claim.checkpointCommandId !== null ||
        claim.originCommandId !== owner.commandId
      ) {
        return protectedHomeUnavailable(
          "A fresh protected session must have its own HOME",
        );
      }

      const recorded = read(owner.commandId);

      if (recorded) {
        if (
          recorded.origin_command_id !== claim.originCommandId ||
          recorded.checkpoint_command_id !== claim.checkpointCommandId ||
          recorded.slot !== owner.slot ||
          recorded.runner_digest !== request.runnerDigest ||
          recorded.workspace_digest !== workspaceDigest ||
          recorded.home_digest !== claim.homeDigest
        )
          return protectedHomeUnavailable(
            "Protected HOME replay changed its retained evidence",
          );
      } else {
        db.prepare(
          `INSERT INTO ${table} (command_id,origin_command_id,checkpoint_command_id,slot,runner_digest,workspace_digest,home_digest)
          VALUES (?,?,?,?,?,?,?)`,
        ).run(
          owner.commandId,
          claim.originCommandId,
          claim.checkpointCommandId,
          owner.slot,
          request.runnerDigest,
          workspaceDigest,
          claim.homeDigest,
        );
      }
    });
  }

  return {
    findResume,
    retain,
    readBinding(
      commandId: string,
    ): Readonly<{ slot: string; hostSessionId: string | null }> | null {
      const home = read(commandId);
      const owner = scope(commandId);
      const slot = owner?.acp_slot ?? home?.slot;

      if (
        owner?.owner_kind !== "acp_session" ||
        !slot ||
        (home && home.slot !== slot)
      )
        return null;

      return { slot, hostSessionId: home?.host_session_id ?? null };
    },
  };
}

export type ProtectedSessionHomeStore = ReturnType<
  typeof createProtectedSessionHomeStore
>;
