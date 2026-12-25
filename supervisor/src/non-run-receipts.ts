import type { DatabaseSync } from "node:sqlite";
import type {
  ProjectMutation,
  ProjectSetup,
  ProjectSetupRequest,
  ProjectMcpProbe,
  ProjectConfigCommand,
  ProjectDisposal,
  ProjectLookup,
  ProjectSettlement,
  ProjectObject,
  ProjectReceipt,
  ProjectRetirement,
  ProjectFailure,
} from "../../runtime/execution-host-project-operation";
import type { SqliteStorage } from "./sqlite-storage";
import type {
  IsolationApplied,
  IsolationRetirement as ProjectIsolationRetirement,
} from "../../runtime/execution-isolation";

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";
import { parseIsolationRetirement } from "../../runtime/execution-isolation";
import {
  readDiscovery,
  type Discovery,
} from "../../runtime/execution-host-registration";
import { managedRemoteDigest } from "../../runtime/managed-remote";
import {
  configDestinationDigest,
  readConfigCommit,
  readProjectSetupRequest,
  readProjectMcpProbe,
  readConfigPush,
  projectRemoteTargetDigest,
  isAcquisition,
  projectReceiptDigest,
  projectLookup,
  readProjectMutation,
  readProjectDisposal,
  readProjectReceipt,
  readProjectSettlement,
} from "../../runtime/execution-host-project-operation";

import {
  workspaceIsolationKey,
  type IsolationApplication,
  type IsolationReservation,
  type IsolationRetirement,
  type IsolationStore,
} from "./isolation-store";
import { SupervisorError } from "./types";

export const PROJECT_RECEIPTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS non_run_command_receipts (
  operation_id TEXT PRIMARY KEY NOT NULL, purpose TEXT NOT NULL CHECK (purpose IN
    ('registration_inspect','remote_mutation','config_commit','config_push','flow_link_sync',
     'dependency_setup','mcp_probe','provider_observation','checkout_disposal')), host_key TEXT NOT NULL, host_id TEXT NOT NULL,
  store_id TEXT NOT NULL, project_id TEXT, registration_intent_id TEXT,
  authority_digest TEXT NOT NULL CHECK(length(authority_digest)=64 AND authority_digest NOT GLOB '*[^a-f0-9]*'),
  request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64 AND request_sha256 NOT GLOB '*[^a-f0-9]*'),
  phase TEXT NOT NULL CHECK(phase IN ('accepted','completed','rejected','indeterminate')),
  result_json TEXT, error_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL, acknowledged_at TEXT, retired_at TEXT,
  CHECK ((project_id IS NULL) <> (registration_intent_id IS NULL)),
  CHECK ((purpose='registration_inspect')=(registration_intent_id IS NOT NULL)),
  CHECK ((phase='completed')=(result_json IS NOT NULL)),
  CHECK ((phase='rejected')=(error_json IS NOT NULL)),
  CHECK (result_json IS NULL OR (json_valid(result_json) AND json_type(result_json)='object')),
  CHECK (error_json IS NULL OR (json_valid(error_json) AND json_type(error_json)='object')),
  CHECK (retired_at IS NULL OR (acknowledged_at IS NOT NULL AND phase IN ('completed','rejected')))
);
CREATE TABLE IF NOT EXISTS managed_project_checkouts (
  project_id TEXT NOT NULL, checkout_generation INTEGER NOT NULL CHECK (checkout_generation>0),
  real_path TEXT NOT NULL UNIQUE, source_locator_digest TEXT NOT NULL
    CHECK(length(source_locator_digest)=64 AND source_locator_digest NOT GLOB '*[^a-f0-9]*'),
  source_revision INTEGER NOT NULL CHECK (source_revision>=0), writer_claim_id TEXT, writer_fence INTEGER NOT NULL DEFAULT 0 CHECK(writer_fence>=0),
  created_at TEXT NOT NULL, removed_at TEXT, PRIMARY KEY (project_id,checkout_generation)
);
CREATE UNIQUE INDEX IF NOT EXISTS managed_project_current ON managed_project_checkouts(project_id) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS non_run_command_receipts_active ON non_run_command_receipts(host_id, store_id) WHERE retired_at IS NULL;
`;

type StoredReceipt = {
  authority_digest: string;
  project_id: string | null;
  registration_intent_id: string | null;
  purpose: string;
  host_id: string;
  host_key: string;
  store_id: string;
  request_sha256: string;
  phase: string;
  result_json: string | null;
  error_json: string | null;
  retired_at: string | null;
};
type ReceiptContext = {
  db: DatabaseSync;
  storage: SqliteStorage;
  hostKey: string;
  storeId: string;
  stateDirReal: string | null;
  now: () => Date;
  assertPhysicalAdmission: () => void;
  isolation: IsolationStore;
};
type OriginProof = Pick<
  ProjectMutation,
  "checkoutGeneration" | "grantRevision" | "sourceRevision" | "branch" | "fence"
> & { snapshot: string };
type Writer = ProjectMutation | ProjectConfigCommand;
type Checkout = Readonly<{ locator: string; branch: string; path: string }>;
type ProtectedCompletion = Readonly<{
  application: IsolationApplication;
  evidence: IsolationApplied;
  retirement?: Extract<IsolationRetirement, { kind: "scope_empty" }>;
}>;
type ProtectedRejection = Readonly<{
  retirement: IsolationRetirement;
}>;
type ProtectedSettlement = ProtectedCompletion | ProtectedRejection;
type Acceptance =
  | { kind: "execute"; checkout: Checkout }
  | { kind: "replay"; receipt: ProjectReceipt };

function conflict(): never {
  throw new SupervisorError(
    "CONFLICT",
    "Project operation identity or outcome conflict",
  );
}

function storedFailure(row: StoredReceipt):
  | (ProjectFailure & {
      isolationRetirement?: unknown;
    })
  | null {
  return row.error_json === null
    ? null
    : (JSON.parse(row.error_json) as ProjectFailure & {
        isolationRetirement?: unknown;
      });
}

function receiptOf(row: StoredReceipt, key: ProjectLookup): ProjectReceipt {
  const { isolationRetirement: _retirement, ...failure } =
    storedFailure(row) ?? {};
  const result =
    row.result_json === null
      ? null
      : (JSON.parse(row.result_json) as Record<string, unknown>);

  return readProjectReceipt({
    ...projectLookup(key),
    phase: row.phase,
    ...(result
      ? result.preview
        ? { result: result.result, preview: result.preview }
        : {
            result:
              result.proof || result.isolationApplied ? result.result : result,
          }
      : {}),
    ...(result?.isolationApplied &&
    (row.purpose === "dependency_setup" || row.purpose === "mcp_probe")
      ? { isolationApplied: result.isolationApplied }
      : {}),
    ...(row.error_json !== null ? { error: failure } : {}),
  });
}

function checkoutForClaim(ctx: ReceiptContext, claim: Writer): Checkout {
  const binding = ctx.db
    .prepare(
      `SELECT locator,ref FROM host_project_bindings WHERE repository_id=? AND project_id=?
    AND revision=? AND source_revision=? AND locator IS NOT NULL`,
    )
    .get(
      claim.projectId,
      claim.projectId,
      BigInt(claim.grantRevision),
      claim.sourceRevision,
    );

  if (
    typeof binding?.locator !== "string" ||
    typeof binding.ref !== "string" ||
    ("action" in claim &&
      (claim.branch !== binding.ref ||
        claim.targetDigest !==
          (isAcquisition(claim)
            ? projectRemoteTargetDigest(binding.locator, claim.branch)
            : managedRemoteDigest(binding.locator, claim.branch, claim)))) ||
    ("commit" in claim &&
      (binding.ref !== claim.ref ||
        claim.destinationDigest !==
          configDestinationDigest(binding.locator, claim.ref)))
  ) {
    throw new SupervisorError(
      "PRECONDITION",
      "Current approved project binding required",
    );
  }
  if (!ctx.stateDirReal)
    throw new SupervisorError(
      "PRECONDITION",
      "Project operations require durable host storage",
    );
  const projectKey = createHash("sha256").update(claim.projectId).digest("hex");

  return {
    locator: binding.locator,
    branch: binding.ref,
    path: join(
      ctx.stateDirReal,
      "managed-projects",
      projectKey,
      String(claim.checkoutGeneration),
    ),
  };
}

function reserveCheckout(
  ctx: ReceiptContext,
  claim: Writer,
  checkout: Checkout,
  stamp: string,
): void {
  if (ctx.isolation.hasWorkspaceHold(workspaceIsolationKey(checkout.path)))
    conflict();
  const locatorDigest = createHash("sha256")
    .update(checkout.locator)
    .digest("hex");
  const result = ctx.db
    .prepare(
      `INSERT INTO managed_project_checkouts
    (project_id,checkout_generation,real_path,source_locator_digest,source_revision,writer_claim_id,writer_fence,created_at)
    VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(project_id,checkout_generation) DO UPDATE SET writer_claim_id=excluded.writer_claim_id,writer_fence=excluded.writer_fence
      WHERE removed_at IS NULL AND real_path=excluded.real_path AND source_locator_digest=excluded.source_locator_digest
        AND source_revision=excluded.source_revision AND writer_claim_id IS NULL AND writer_fence<excluded.writer_fence
    ON CONFLICT DO NOTHING`,
    )
    .run(
      claim.projectId,
      claim.checkoutGeneration,
      checkout.path,
      locatorDigest,
      BigInt(claim.sourceRevision),
      claim.operationId,
      claim.fence,
      stamp,
    );

  if (result.changes !== 1) conflict();
}

export function projectReceiptStore(ctx: ReceiptContext) {
  const { db, storage, now } = ctx;
  const write = <T>(fn: () => T): T =>
    storage.write(() => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();

        db.exec("COMMIT");

        return result;
      } finally {
        if (db.isTransaction) db.exec("ROLLBACK");
      }
    });

  function load(key: ProjectLookup): StoredReceipt | undefined {
    if (key.storeId !== ctx.storeId)
      throw new SupervisorError(
        "CONFLICT",
        "Different project operation store",
      );
    const row = db
      .prepare("SELECT * FROM non_run_command_receipts WHERE operation_id=?")
      .get(key.operationId) as StoredReceipt | undefined;

    if (
      row &&
      (row.host_id !== key.hostId ||
        row.host_key !== ctx.hostKey ||
        row.store_id !== key.storeId ||
        row.request_sha256 !== key.requestDigest)
    )
      conflict();

    return row;
  }
  function lookup(key: ProjectLookup): ProjectReceipt | null {
    const row = load(key);

    if (!row) return null;
    const receipt: ProjectReceipt = row.retired_at
      ? { ...projectLookup(key), phase: "retired" }
      : receiptOf(row, key);
    const isolationRetirement = operationRetirement(row, key);

    return isolationRetirement
      ? readProjectReceipt({ ...receipt, isolationRetirement })
      : receipt;
  }

  function operationRetirement(
    row: StoredReceipt,
    key: ProjectLookup,
  ): ProjectIsolationRetirement | undefined {
    const ownerKind =
      row.purpose === "dependency_setup"
        ? "project_setup"
        : row.purpose === "mcp_probe"
          ? "mcp_probe"
          : undefined;

    if (!ownerKind || !row.project_id) return;
    const scope = ctx.isolation.getOperation(key.operationId);
    const rawAbsence = storedFailure(row)?.isolationRetirement;

    if (rawAbsence !== undefined) {
      const absence = parseIsolationRetirement(rawAbsence);

      if (
        scope ||
        row.phase !== "rejected" ||
        absence.reason !== "no_start" ||
        absence.owner.kind !== ownerKind ||
        absence.owner.scope.kind !== "project" ||
        absence.owner.operationId !== key.operationId ||
        absence.owner.scope.projectId !== row.project_id ||
        absence.target.hostKey !== row.host_key ||
        absence.target.storeId !== key.storeId ||
        absence.target.workspace !== null
      )
        conflict();

      return absence;
    }
    if (
      scope?.owner_kind !== ownerKind ||
      scope.phase !== "retired" ||
      scope.host_key !== row.host_key ||
      scope.store_id !== key.storeId ||
      scope.request_digest !== key.requestDigest ||
      scope.authority_digest !== row.authority_digest ||
      !scope.retirement_kind ||
      !scope.retirement_digest ||
      !scope.retired_at
    )
      return;
    const reason =
      scope.retirement_kind === "os_boot_changed"
        ? "boot_changed"
        : scope.retirement_kind;

    return {
      version: 1,
      owner: {
        kind: ownerKind,
        operationId: key.operationId,
        scope: { kind: "project", projectId: row.project_id },
      },
      target: {
        hostKey: scope.host_key,
        storeId: scope.store_id,
        bootId: scope.supervisor_boot_id,
        capabilityDigest: scope.capability_digest,
        workspace: null,
      },
      policyDigest: scope.policy_digest,
      reason,
      ...(reason === "no_start" ? {} : { executionId: scope.execution_id }),
      evidenceDigest: scope.retirement_digest,
      observedAt: scope.retired_at,
    };
  }
  // Serialize a negative acknowledgement against every admission on this store.
  // Delayed delivery will find this exact terminal identity before any checkout access.
  function settleMissing(input: ProjectSettlement): ProjectReceipt {
    const key = readProjectSettlement(input);
    const intent = key.setupRequest?.isolationIntent;

    return write(() => {
      const row = load(key);

      if (intent && intent.target.hostKey !== ctx.hostKey) conflict();
      if (row) {
        if (
          row.purpose !== key.purpose ||
          row.authority_digest !== key.authorityDigest ||
          (row.project_id ?? row.registration_intent_id) !== key.ownerId
        )
          conflict();
        const previous = lookup(key);

        if (!previous) conflict();

        return previous;
      }
      const stamp = now().toISOString();
      const inspection = key.purpose === "registration_inspect";

      if (intent && ctx.isolation.getOperation(key.operationId)) conflict();
      const isolationRetirement =
        intent &&
        parseIsolationRetirement({
          version: 1,
          owner: intent.owner,
          target: intent.target,
          policyDigest: intent.policyDigest,
          reason: "no_start",
          evidenceDigest: workspaceEvidenceDigest([
            "project-setup-absent.v1",
            projectLookup(key),
            intent,
            stamp,
          ]),
          observedAt: stamp,
        });
      const error: ProjectFailure = {
        status: 503,
        code: "EXECUTOR_UNAVAILABLE",
        reason: "source_unavailable",
      };

      db.prepare(
        `INSERT INTO non_run_command_receipts
        (operation_id,purpose,host_key,host_id,store_id,project_id,registration_intent_id,authority_digest,request_sha256,phase,error_json,created_at,updated_at,expires_at)
        VALUES (?,?,?,?,?,?,?,?,?,'rejected',?,?,?,?)`,
      ).run(
        key.operationId,
        key.purpose,
        ctx.hostKey,
        key.hostId,
        key.storeId,
        inspection ? null : key.ownerId,
        inspection ? key.ownerId : null,
        key.authorityDigest,
        key.requestDigest,
        JSON.stringify({
          ...error,
          ...(isolationRetirement ? { isolationRetirement } : {}),
        }),
        stamp,
        stamp,
        stamp,
      );

      return lookup(key) ?? conflict();
    });
  }
  function rejectInterruptedMcpProbes(): readonly string[] {
    const failure: ProjectFailure = {
      status: 409,
      code: "PRECONDITION",
      reason: "mcp_probe_failed",
    };

    return write(() =>
      db
        .prepare(
          `UPDATE non_run_command_receipts SET phase='rejected',error_json=?,updated_at=?
         WHERE purpose='mcp_probe' AND phase IN ('accepted','indeterminate')
           AND host_key=? AND store_id=?
           AND NOT EXISTS (SELECT 1 FROM isolation_process_scopes s
             WHERE s.operation_id=non_run_command_receipts.operation_id AND s.phase<>'retired')
           RETURNING operation_id`,
        )
        .all(
          JSON.stringify(failure),
          now().toISOString(),
          ctx.hostKey,
          ctx.storeId,
        )
        .map((row) => String(row.operation_id)),
    );
  }
  function hasActiveSetupOwnerMarker(
    physicalKey: string | null,
    operationId: string,
  ): boolean {
    if (!ctx.stateDirReal || !physicalKey) return false;
    const ownerPath = join(
      ctx.stateDirReal,
      "dependency-setups",
      physicalKey,
      "running",
    );

    if (!existsSync(ownerPath)) return false;
    try {
      const info = lstatSync(ownerPath);

      if (!info.isFile() || info.size > 65536) return true;
      const raw = readFileSync(ownerPath, "utf8");

      if (!raw.startsWith("{")) return true;
      const parsed = readProjectSetupRequest(JSON.parse(raw));

      return parsed.operationId === operationId;
    } catch {
      return true;
    }
  }
  function rejectInterruptedProjectSetups(): readonly string[] {
    const failure: ProjectFailure = {
      status: 503,
      code: "EXECUTOR_UNAVAILABLE",
      reason: "source_unavailable",
    };

    return write(() => {
      const candidates = db
        .prepare(
          `SELECT r.operation_id, s.physical_key
           FROM non_run_command_receipts r
           JOIN isolation_process_scopes s
             ON s.operation_id = r.operation_id
            AND s.owner_kind = 'project_setup'
           WHERE r.purpose = 'dependency_setup'
             AND r.phase = 'accepted'
             AND r.host_key = ?
             AND r.store_id = ?
             AND s.phase = 'retired'
             AND s.applied_at IS NULL
             AND s.registered_at IS NULL
             AND s.retirement_kind IN ('no_start', 'os_boot_changed')`,
        )
        .all(ctx.hostKey, ctx.storeId) as Array<{
        operation_id: string;
        physical_key: string | null;
      }>;
      const rejectedIds: string[] = [];
      const rejectStmt = db.prepare(
        `UPDATE non_run_command_receipts SET phase='rejected',error_json=?,updated_at=?
         WHERE operation_id=? AND purpose='dependency_setup' AND phase='accepted'
           AND host_key=? AND store_id=?
         RETURNING operation_id`,
      );
      const failureJson = JSON.stringify(failure);
      const stamp = now().toISOString();

      for (const candidate of candidates) {
        if (
          hasActiveSetupOwnerMarker(
            candidate.physical_key,
            candidate.operation_id,
          )
        )
          continue;
        const updated = rejectStmt.get(
          failureJson,
          stamp,
          candidate.operation_id,
          ctx.hostKey,
          ctx.storeId,
        ) as { operation_id: string } | undefined;

        if (updated) rejectedIds.push(String(updated.operation_id));
      }

      return rejectedIds;
    });
  }
  function rejectInterruptedInspections(): readonly string[] {
    const failure: ProjectFailure = {
      status: 503,
      code: "EXECUTOR_UNAVAILABLE",
      reason: "source_unavailable",
    };

    return write(() =>
      db
        .prepare(
          `UPDATE non_run_command_receipts
      SET phase='rejected',error_json=?,updated_at=?
      WHERE purpose='registration_inspect' AND phase='accepted' AND host_key=? AND store_id=?
      RETURNING operation_id`,
        )
        .all(
          JSON.stringify(failure),
          now().toISOString(),
          ctx.hostKey,
          ctx.storeId,
        )
        .map((row) => String(row.operation_id)),
    );
  }
  function assertBoundSetup(claim: ProjectSetup | ProjectMcpProbe): void {
    ctx.assertPhysicalAdmission();
    if (
      now().toISOString() >= claim.deadline ||
      !db
        .prepare(
          `SELECT 1 FROM host_project_bindings WHERE project_id=? AND revision=? AND source_revision=?`,
        )
        .get(claim.projectId, BigInt(claim.grantRevision), claim.sourceRevision)
    )
      throw new SupervisorError(
        "PRECONDITION",
        "A project workload requires an active binding",
      );
  }
  function requireSetup(claim: ProjectSetup | ProjectMcpProbe): void {
    assertBoundSetup(claim);
    if (
      "physicalKey" in claim &&
      ctx.isolation.hasWorkspaceHold(claim.physicalKey)
    )
      throw new SupervisorError(
        "PRECONDITION",
        "A project workload requires an active binding",
      );
  }

  function requireProtectedSetup(
    claim: ProjectSetup,
    reservation: IsolationReservation,
  ): void {
    assertBoundSetup(claim);
    const scope = ctx.isolation.get(reservation.executionId);

    if (
      !scope ||
      scope.owner_kind !== "project_setup" ||
      scope.operation_id !== claim.operationId ||
      scope.request_digest !== claim.requestDigest ||
      scope.authority_digest !== claim.authorityDigest ||
      scope.policy_digest !== reservation.policyDigest ||
      scope.capability_digest !== reservation.capabilityDigest ||
      scope.physical_key !== claim.physicalKey ||
      scope.physical_generation !== claim.installGeneration ||
      (scope.phase !== "pending" && scope.phase !== "registered") ||
      lookup(claim)?.phase !== "accepted" ||
      ctx.isolation.hasOtherWorkspaceHold(
        claim.physicalKey,
        reservation.executionId,
      )
    )
      conflict();
  }
  function acceptSetup(
    input: ProjectSetupRequest,
    isolation?: IsolationReservation,
  ): ProjectReceipt | null {
    const claim = readProjectSetupRequest(input);

    if (
      Boolean(claim.isolationIntent) !== Boolean(isolation) ||
      (isolation && isolation.requestDigest !== claim.requestDigest)
    )
      conflict();

    return acceptBoundInput(claim, isolation);
  }
  function acceptMcpProbe(
    input: ProjectMcpProbe,
    isolation?: IsolationReservation,
  ): ProjectReceipt | null {
    const claim = readProjectMcpProbe(input);

    if (
      (!isolation && claim.isolationIntent) ||
      (isolation && isolation.requestDigest !== claim.requestDigest)
    )
      conflict();

    return acceptBoundInput(claim, isolation);
  }
  function acceptBoundInput(
    claim: ProjectSetup | ProjectMcpProbe,
    isolation?: IsolationReservation,
  ): ProjectReceipt | null {
    return write(() => {
      const prior = lookup(claim);
      const reserve = () => {
        if (!isolation) return;
        if (
          !("operationId" in isolation.owner) ||
          isolation.owner.operationId !== claim.operationId ||
          (prior && !ctx.isolation.get(isolation.executionId))
        )
          conflict();
        const physical =
          "physicalKey" in claim
            ? { key: claim.physicalKey, generation: claim.installGeneration }
            : undefined;

        ctx.isolation.reserveInTransaction(isolation, physical);
      };

      if (prior) {
        if (
          prior.isolationRetirement?.reason === "no_start" &&
          !ctx.isolation.getOperation(claim.operationId)
        )
          return prior;
        reserve();

        return prior;
      }
      requireSetup(claim);
      const stamp = now().toISOString();

      db.prepare(
        `INSERT INTO non_run_command_receipts
        (operation_id,purpose,host_key,host_id,store_id,project_id,authority_digest,request_sha256,phase,created_at,updated_at,expires_at)
        VALUES (?,?,?,?,?,?,?,?,'accepted',?,?,?)`,
      ).run(
        claim.operationId,
        "bindingId" in claim ? "mcp_probe" : "dependency_setup",
        ctx.hostKey,
        claim.hostId,
        claim.storeId,
        claim.projectId,
        claim.authorityDigest,
        claim.requestDigest,
        stamp,
        stamp,
        claim.deadline,
      );
      reserve();

      return null;
    });
  }
  function acceptInspection(input: Discovery): ProjectReceipt | null {
    const claim = readDiscovery(input);

    return write(() => {
      const prior = lookup(claim);

      if (prior) return prior;
      const stamp = now().toISOString();

      if (stamp >= claim.deadline)
        throw new SupervisorError(
          "PRECONDITION",
          "Registration authority expired",
        );
      ctx.assertPhysicalAdmission();
      db.prepare(
        `INSERT INTO non_run_command_receipts
        (operation_id,purpose,host_key,host_id,store_id,registration_intent_id,authority_digest,request_sha256,phase,created_at,updated_at,expires_at)
        VALUES (?,'registration_inspect',?,?,?,?,?,?,'accepted',?,?,?)`,
      ).run(
        claim.operationId,
        ctx.hostKey,
        claim.hostId,
        claim.storeId,
        claim.intentId,
        claim.authorityDigest,
        claim.requestDigest,
        stamp,
        stamp,
        claim.deadline,
      );

      return null;
    });
  }
  function validateWriter(input: Writer): Writer {
    return "action" in input
      ? readProjectMutation(input)
      : "projection" in input
        ? readConfigCommit(input)
        : readConfigPush(input);
  }
  function acceptWriter(input: Writer): Acceptance {
    const claim = validateWriter(input);
    const purpose =
      "action" in claim
        ? "remote_mutation"
        : "projection" in claim
          ? "config_commit"
          : "config_push";

    return write(() => {
      const receipt = lookup(claim);

      if (receipt) return { kind: "replay", receipt };
      const stamp = now().toISOString();

      ctx.assertPhysicalAdmission();
      let checkout: Checkout | undefined;
      let rejection: ProjectFailure | null = null;

      try {
        if (stamp >= claim.deadline)
          throw new SupervisorError(
            "PRECONDITION",
            "Project operation expired before acceptance",
          );
        checkout = checkoutForClaim(ctx, claim);
        if (
          (!("action" in claim) || !isAcquisition(claim)) &&
          !db
            .prepare(
              "SELECT 1 FROM managed_project_checkouts WHERE project_id=? AND checkout_generation=? AND removed_at IS NULL",
            )
            .get(claim.projectId, claim.checkoutGeneration)
        )
          conflict();
        reserveCheckout(ctx, claim, checkout, stamp);
      } catch (error) {
        if (!(error instanceof SupervisorError)) throw error;
        if (error.code === "PRECONDITION")
          rejection = {
            status: 409,
            code: "PRECONDITION",
            reason: "project_binding_required",
          };
        else if (error.code === "CONFLICT")
          rejection = {
            status: 409,
            code: "CONFLICT",
            reason: "non_run_operation_conflict",
          };
        else throw error;
      }
      // A durable refusal lets a reconnect release this exact slot without re-running admission.
      db.prepare(
        `INSERT INTO non_run_command_receipts
        (operation_id,purpose,host_key,host_id,store_id,project_id,authority_digest,request_sha256,phase,error_json,created_at,updated_at,expires_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        claim.operationId,
        purpose,
        ctx.hostKey,
        claim.hostId,
        ctx.storeId,
        claim.projectId,
        claim.authorityDigest,
        claim.requestDigest,
        rejection ? "rejected" : "accepted",
        rejection ? JSON.stringify(rejection) : null,
        stamp,
        stamp,
        claim.deadline,
      );
      if (rejection)
        return {
          kind: "replay",
          receipt: {
            ...projectLookup(claim),
            phase: "rejected",
            error: rejection,
          },
        };
      if (!checkout) conflict();

      return { kind: "execute", checkout };
    });
  }
  function disposalOwner(claim: ProjectDisposal) {
    if (!ctx.stateDirReal) conflict();
    const projectKey = createHash("sha256")
      .update(claim.projectId)
      .digest("hex");
    const path = join(
      ctx.stateDirReal,
      "managed-projects",
      projectKey,
      String(claim.checkoutGeneration),
    );
    const row = db
      .prepare(
        `SELECT c.source_locator_digest AS locatorDigest, json_extract(r.result_json,'$.proof.branch') AS branch
    FROM managed_project_checkouts c JOIN non_run_command_receipts r ON r.project_id=c.project_id
    WHERE c.project_id=? AND c.checkout_generation=? AND c.real_path=? AND c.source_revision=? AND c.removed_at IS NULL
      AND r.operation_id=? AND r.purpose='remote_mutation' AND r.phase='completed' AND r.acknowledged_at IS NOT NULL
      AND r.host_key=? AND r.host_id=? AND r.store_id=?
      AND json_extract(r.result_json,'$.proof.grantRevision')=? AND json_extract(r.result_json,'$.proof.sourceRevision')=?
      AND json_extract(r.result_json,'$.proof.checkoutGeneration')=? AND json_extract(r.result_json,'$.proof.fence')=?
      AND json_extract(r.result_json,'$.proof.snapshot')=?`,
      )
      .get(
        claim.projectId,
        claim.checkoutGeneration,
        path,
        BigInt(claim.sourceRevision),
        claim.quiescenceId,
        ctx.hostKey,
        claim.hostId,
        claim.storeId,
        claim.grantRevision,
        claim.sourceRevision,
        claim.checkoutGeneration,
        claim.fence - 1,
        claim.preservationDigest,
      );

    if (
      typeof row?.branch !== "string" ||
      typeof row.locatorDigest !== "string"
    )
      conflict();

    return { path, branch: row.branch, locatorDigest: row.locatorDigest };
  }
  function acceptDisposal(input: ProjectDisposal) {
    const claim = readProjectDisposal(input);

    return write(() => {
      const previous = lookup(claim);

      if (previous) return { kind: "replay" as const, receipt: previous };
      ctx.assertPhysicalAdmission();
      const stamp = now().toISOString();
      let refused = false;

      try {
        if (stamp >= claim.deadline) conflict();
        if (
          ctx.isolation.hasWorkspaceHold(
            workspaceIsolationKey(disposalOwner(claim).path),
          )
        )
          conflict();
        if (
          db
            .prepare(
              `UPDATE managed_project_checkouts SET writer_claim_id=?,writer_fence=?
        WHERE project_id=? AND checkout_generation=? AND writer_claim_id IS NULL AND writer_fence=? AND removed_at IS NULL`,
            )
            .run(
              claim.operationId,
              claim.fence,
              claim.projectId,
              claim.checkoutGeneration,
              claim.fence - 1,
            ).changes !== 1
        )
          conflict();
      } catch (error) {
        if (!(error instanceof SupervisorError) || error.code !== "CONFLICT")
          throw error;
        refused = true;
      }
      const failure = {
        status: 409,
        code: "CONFLICT",
        reason: "non_run_operation_conflict",
      } as const;

      db.prepare(
        `INSERT INTO non_run_command_receipts
        (operation_id,purpose,host_key,host_id,store_id,project_id,authority_digest,request_sha256,phase,error_json,created_at,updated_at,expires_at)
        VALUES (?,'checkout_disposal',?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        claim.operationId,
        ctx.hostKey,
        claim.hostId,
        ctx.storeId,
        claim.projectId,
        claim.authorityDigest,
        claim.requestDigest,
        refused ? "rejected" : "accepted",
        refused ? JSON.stringify(failure) : null,
        stamp,
        stamp,
        claim.deadline,
      );
      if (refused)
        return {
          kind: "replay" as const,
          receipt: {
            ...projectLookup(claim),
            phase: "rejected" as const,
            error: failure,
          },
        };

      return { kind: "execute" as const };
    });
  }
  function requireDisposal(input: ProjectDisposal) {
    const claim = readProjectDisposal(input);

    assertWriter(claim);

    return disposalOwner(claim);
  }

  function assertWriter(claim: Writer | ProjectDisposal): void {
    if (now().toISOString() >= claim.deadline)
      throw new SupervisorError("PRECONDITION", "Writer deadline expired");
    assertOriginalWriter(claim);
  }
  function assertOriginalWriter(claim: Writer | ProjectDisposal): void {
    const active = lookup(claim);

    if (
      (active?.phase !== "accepted" && active?.phase !== "indeterminate") ||
      !db
        .prepare(
          `SELECT 1 FROM managed_project_checkouts
      WHERE project_id=? AND checkout_generation=? AND writer_claim_id=? AND writer_fence=? AND removed_at IS NULL`,
        )
        .get(
          claim.projectId,
          claim.checkoutGeneration,
          claim.operationId,
          claim.fence,
        )
    )
      conflict();
  }
  function requireWriter(claim: Writer): Checkout {
    assertWriter(claim);

    return checkoutForClaim(ctx, validateWriter(claim));
  }
  function settle(
    value: ProjectReceipt,
    proof?: OriginProof,
    isolation?: ProtectedSettlement,
  ): ProjectReceipt {
    const receipt = readProjectReceipt(
      isolation &&
        "application" in isolation &&
        value.phase === "completed" &&
        value.isolationApplied === undefined
        ? { ...value, isolationApplied: isolation.evidence }
        : value,
    );

    return write(() => {
      const previous = lookup(receipt);

      if (!previous) conflict();
      if (isolation) {
        if ("application" in isolation) {
          const scope = ctx.isolation.get(isolation.application.executionId);

          if (
            receipt.phase !== "completed" ||
            scope?.operation_id !== receipt.operationId
          )
            conflict();
          ctx.isolation.applyInTransaction(
            isolation.application,
            isolation.evidence,
          );
          if (isolation.retirement) {
            if (
              isolation.retirement.executionId !==
              isolation.application.executionId
            )
              conflict();
            ctx.isolation.retireInTransaction(isolation.retirement);
          }
        } else {
          const scope = ctx.isolation.get(isolation.retirement.executionId);

          if (
            receipt.phase !== "rejected" ||
            scope?.operation_id !== receipt.operationId
          )
            conflict();
          ctx.isolation.retireInTransaction(isolation.retirement);
        }
      }
      if (previous.phase !== "accepted" && previous.phase !== "indeterminate") {
        if (projectReceiptDigest(previous) !== projectReceiptDigest(receipt))
          conflict();

        return previous;
      }
      db.prepare(
        `UPDATE non_run_command_receipts SET phase=?,result_json=?,error_json=?,updated_at=? WHERE operation_id=?`,
      ).run(
        receipt.phase,
        receipt.phase === "completed"
          ? JSON.stringify(
              receipt.preview
                ? { result: receipt.result, preview: receipt.preview }
                : proof || (isolation && "application" in isolation)
                  ? {
                      result: receipt.result,
                      proof,
                      isolationApplied:
                        isolation && "application" in isolation
                          ? isolation.evidence
                          : undefined,
                    }
                  : receipt.result,
            )
          : null,
        receipt.phase === "rejected" ? JSON.stringify(receipt.error) : null,
        now().toISOString(),
        receipt.operationId,
      );
      if (
        receipt.phase === "completed" &&
        load(receipt)?.purpose === "checkout_disposal"
      ) {
        if (
          db
            .prepare(
              "UPDATE managed_project_checkouts SET removed_at=? WHERE writer_claim_id=? AND removed_at IS NULL",
            )
            .run(now().toISOString(), receipt.operationId).changes !== 1
        )
          conflict();
      }
      if (receipt.phase !== "indeterminate")
        db.prepare(
          "UPDATE managed_project_checkouts SET writer_claim_id=NULL WHERE writer_claim_id=?",
        ).run(receipt.operationId);

      return lookup(receipt) ?? conflict();
    });
  }
  function retire(ack: ProjectRetirement): ProjectReceipt {
    const stamp = now().toISOString();

    write(() => {
      const row = load(ack);

      if (ctx.isolation.hasOperationHold(ack.operationId))
        throw new SupervisorError(
          "CONFLICT",
          "Protected project operation has not retired",
        );
      if (
        !row ||
        !["completed", "rejected"].includes(row.phase) ||
        projectReceiptDigest(receiptOf(row, ack)) !== ack.appliedDigest
      )
        throw new SupervisorError(
          "CONFLICT",
          "Invalid project receipt acknowledgement",
        );
      db.prepare(
        "UPDATE non_run_command_receipts SET acknowledged_at=?,updated_at=? WHERE operation_id=? AND acknowledged_at IS NULL",
      ).run(stamp, stamp, ack.operationId);
    });

    return write(() => {
      db.prepare(
        "UPDATE non_run_command_receipts SET retired_at=?,updated_at=? WHERE operation_id=? AND acknowledged_at IS NOT NULL AND retired_at IS NULL",
      ).run(stamp, stamp, ack.operationId);
      const receipt = lookup(ack);

      if (receipt?.phase !== "retired") conflict();

      return receipt;
    });
  }
  function resultHeld(object: ProjectObject, hostId: string): boolean {
    return !!db
      .prepare(
        `SELECT 1 FROM non_run_command_receipts WHERE phase='completed' AND retired_at IS NULL
      AND host_id=? AND store_id=? AND coalesce(json_extract(result_json,'$.objectId'),json_extract(result_json,'$.result.objectId'))=?
      AND coalesce(json_extract(result_json,'$.sha256'),json_extract(result_json,'$.result.sha256'))=? AND coalesce(json_extract(result_json,'$.byteLength'),json_extract(result_json,'$.result.byteLength'))=?`,
      )
      .get(
        hostId,
        ctx.storeId,
        object.objectId,
        object.sha256,
        object.byteLength,
      );
  }
  function settlementInfo(key: ProjectSettlement): {
    expired: boolean;
    checkoutPath: string | null;
  } | null {
    const row = db
      .prepare(
        "SELECT expires_at, purpose, authority_digest, project_id, registration_intent_id FROM non_run_command_receipts WHERE operation_id=?",
      )
      .get(key.operationId) as
      | {
          expires_at: string;
          purpose: string;
          authority_digest: string;
          project_id: string | null;
          registration_intent_id: string | null;
        }
      | undefined;

    if (!row) return null;
    if (
      row.purpose !== key.purpose ||
      row.authority_digest !== key.authorityDigest ||
      (row.project_id ?? row.registration_intent_id) !== key.ownerId
    )
      conflict();
    const checkout = db
      .prepare(
        "SELECT real_path FROM managed_project_checkouts WHERE writer_claim_id=? AND removed_at IS NULL",
      )
      .get(key.operationId) as { real_path: string } | undefined;

    return {
      expired: now().toISOString() >= row.expires_at,
      checkoutPath: checkout?.real_path ?? null,
    };
  }
  function retiredProjectInput(key: ProjectLookup): boolean {
    const row = load(key);

    return (
      !!row?.retired_at &&
      ["config_commit", "dependency_setup", "mcp_probe"].includes(row.purpose)
    );
  }
  function retiredObject(key: ProjectLookup): ProjectObject | null {
    const row = load(key);

    if (!row?.retired_at) return null;
    const original = receiptOf(row, key);

    return original.phase === "completed" ? original.result : null;
  }

  return {
    resultHeld,
    retiredObject,
    retiredProjectInput,
    acceptFetch: (claim: ProjectMutation) => acceptWriter(claim),
    acceptConfig: (claim: ProjectConfigCommand) => acceptWriter(claim),
    acceptDisposal,
    requireDisposal,
    acceptInspection,
    acceptSetup,
    acceptMcpProbe,
    requireSetup,
    requireProtectedSetup,
    rejectInterruptedInspections,
    rejectInterruptedMcpProbes,
    rejectInterruptedProjectSetups,
    completeInspection: (receipt: ProjectReceipt) => {
      if (receipt.phase !== "completed" || !receipt.preview) conflict();

      return settle(receipt);
    },
    lookup,
    settleMissing,
    settlementInfo,
    retire,
    requireWriter,
    settlementCheckout(claim: Writer): Checkout {
      assertOriginalWriter(claim);

      return checkoutForClaim(ctx, validateWriter(claim));
    },
    complete: (
      key: ProjectLookup,
      result: ProjectObject,
      proof?: OriginProof,
      isolation?: ProtectedCompletion,
    ) =>
      settle(
        {
          ...projectLookup(key),
          phase: "completed",
          result,
          ...(isolation ? { isolationApplied: isolation.evidence } : {}),
        },
        proof,
        isolation,
      ),
    reject: (
      key: ProjectLookup,
      error: ProjectFailure,
      isolationRetirement?: IsolationRetirement,
    ) =>
      settle(
        { ...projectLookup(key), phase: "rejected", error },
        undefined,
        isolationRetirement ? { retirement: isolationRetirement } : undefined,
      ),
    markIndeterminate: (key: ProjectLookup) =>
      settle({ ...projectLookup(key), phase: "indeterminate" }),
  };
}
