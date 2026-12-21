import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TokenActor } from "./verify";
import type { OperationTuple } from "./external-operation-key";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  externalRequestDigest,
  operationIdentity,
  operationTuple,
  qualifiedNativeKey,
} from "./external-operation-key";
import {
  reconcileAgentOperationReceipt,
  reconcileOperatorMessageReceipt,
  reconcileScheduleReceipt,
  reconcileScratchReceipt,
  type ReconcilerDeps,
} from "./external-operation-reconcilers";
import { lockPublicProjectAuthority } from "./public-project-authority";
import { PROJECT_ACTION_BY_SCOPE } from "./ext-handler";

import { externalOperations as ops } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  checkSpaceReceipt,
  lockSpaceToken,
  spaceGrants,
  spaceProof,
  type SpaceOperation,
  type SpaceProof,
} from "@/lib/spaces/external-authority";

const log = pino({
  name: "external-operation",
  level: process.env.LOG_LEVEL ?? "info",
});

// Never trust a client-supplied scope or infer a write action from a read grant.
const scopes = {
  ...spaceGrants,
  externalScratchStart: "scratch:start",
  externalScratchSend: "scratch:message",
  externalScratchBranch: "scratch:control",
  externalScratchInterrupt: "scratch:control",
  externalScratchRecover: "scratch:control",
  externalScratchStop: "scratch:control",
  externalScratchDiscard: "scratch:control",
  externalScratchHandoff: "scratch:share",
  extReportGate: "gates:report",
  externalAgentScheduleCreate: "schedules:manage",
  externalAgentScheduleUpdate: "schedules:manage",
  externalAgentScheduleDelete: "schedules:manage",
  externalAgentScheduleRunNow: "schedules:trigger",
  externalTaskScheduleCreate: "schedules:manage",
  externalTaskScheduleUpdate: "schedules:manage",
  externalTaskScheduleDelete: "schedules:manage",
  externalTaskScheduleRunNow: "schedules:trigger",
  externalScheduledLaunchCreate: "schedules:manage",
  externalScheduledLaunchReschedule: "schedules:manage",
  externalScheduledLaunchRearm: "schedules:manage",
  externalScheduledLaunchCancel: "schedules:manage",
  externalScheduledLaunchRunNow: "schedules:trigger",
  externalAgentLaunch: "agents:launch",
  externalAgentRetry: "runs:recover",
  externalAgentAttach: "agents:configure",
  externalAgentUpdate: "agents:configure",
  externalAgentDetach: "agents:configure",
  extCreateTask: "tasks:create",
  extUpdateTask: "tasks:update",
  extTriageTask: "tasks:triage",
  extCreateTaskComment: "comments:create",
  extAddTaskRelation: "relations:create",
  extRemoveTaskRelation: "relations:delete",
  extSendOperatorMessage: "runs:message",
} as const;

type Kind = keyof typeof scopes;
type Row = typeof ops.$inferSelect;
type Identity = ReturnType<typeof operationIdentity>;
export type ExternalWrite = OperationTuple & {
  kind: Kind;
  projectId: string | null;
  sourceProjectId?: string;
  body: unknown;
};

const locator = z.string().min(1).max(256);
const outcome = z.strictObject({
  status: z.enum([
    "stored",
    "delivered",
    "accepted",
    "blocked",
    "queued",
    "running",
    "refused",
    "refused_requires_rework",
    "failed",
    "launch_failed",
    "unknown",
  ]),
  revision: z.number().int().nonnegative().optional(),
  reason: z
    .string()
    .regex(/^[a-z0-9_]{1,128}$/)
    .optional(),
});

const storedOutcome = outcome.extend({
  spaceProof: spaceProof.optional(),
  controlAttempt: locator.optional(),
  controlCommand: locator.optional(),
  agentId: locator.optional(),
  agentRevision: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

type Outcome = z.infer<typeof outcome>;
export type BoundEffect = Outcome & {
  nativeKind: string;
  nativeId: string;
  httpStatus: number;
};
export type ExternalReceipt = BoundEffect & { operationId: string };
export type ExternalClaim = Readonly<{
  operationId: string;
  nativeKey: string;
  replay: ExternalReceipt | null;
}>;
type Expired = Readonly<{ operationId: string; status: "expired" }>;

function hidden(): never {
  throw new MaisterError("UNAUTHORIZED", "Operation unavailable", {
    details: { reason: "operation_unavailable" },
  });
}

function match(identity: Identity) {
  return and(
    eq(ops.integrationScopeKey, identity.integrationScopeKey),
    eq(ops.operationKind, identity.operationKind),
    eq(ops.operationVersion, identity.operationVersion),
    eq(ops.destinationKey, identity.destinationKey),
    eq(ops.idempotencyKey, identity.idempotencyKey),
  );
}

async function authorize(
  tx: Db,
  actor: TokenActor,
  owner: Pick<
    Row,
    | "operationKind"
    | "operationVersion"
    | "projectId"
    | "sourceProjectId"
    | "actorUserId"
  >,
): Promise<string> {
  const { operationKind, operationVersion, projectId, sourceProjectId } = owner;
  const kind = actor.publicCredential;

  if (
    !kind ||
    actor.ownerUserId !== owner.actorUserId ||
    operationVersion !== 1 ||
    !Object.hasOwn(scopes, operationKind) ||
    (operationKind === "extReportGate" && kind !== "S") ||
    (operationKind.startsWith("externalScratch") && kind !== "P") ||
    (kind === "S" &&
      (operationKind === "extSendOperatorMessage" ||
        operationKind.startsWith("externalTaskSchedule") ||
        operationKind.startsWith("externalScheduledLaunch") ||
        operationKind.startsWith("externalAgent")))
  )
    hidden();
  const scope = scopes[operationKind as Kind];

  if (Object.hasOwn(spaceGrants, operationKind)) {
    if (kind !== "P" || projectId !== null || sourceProjectId !== null)
      hidden();
    await lockSpaceToken(tx, actor, scope);

    return scope;
  }
  if (!projectId) hidden();
  const action = PROJECT_ACTION_BY_SCOPE[scope];

  if (!action) hidden();
  const issuer = {
    tokenId: actor.tokenId,
    ownerUserId: actor.ownerUserId,
    kind,
  };
  const required =
    operationKind === "externalAgentRetry"
      ? [scope, "agents:read", "agents:launch", "runs:read"]
      : [scope];
  const targets = sourceProjectId
    ? [projectId, sourceProjectId].sort()
    : [projectId];

  for (const target of targets) {
    if (scope === "scratch:control" || scope === "scratch:share") {
      // Acquire the stronger project lock up front when a launch is possible.
      const launch =
        operationKind === "externalScratchBranch" ||
        operationKind === "externalScratchRecover";

      await lockPublicProjectAuthority(
        tx,
        issuer,
        target,
        [
          scope,
          "scratch:read",
          ...(launch ? ["scratch:start"] : []),
          ...(scope === "scratch:share" ? ["tasks:read", "tasks:update"] : []),
        ],
        [
          action,
          "readScratchRun",
          ...(launch ? ["launchRun" as const] : []),
          ...(operationKind === "externalScratchBranch"
            ? ["readRepoFiles" as const]
            : []),
          ...(operationKind === "externalScratchRecover" ||
          operationKind === "externalScratchDiscard"
            ? ["recoverRun" as const]
            : []),
          ...(scope === "scratch:share"
            ? ["editTask" as const, "readBoard" as const]
            : []),
        ],
      );
      continue;
    }
    await lockPublicProjectAuthority(
      tx,
      issuer,
      target,
      required,
      operationKind.startsWith("externalAgentSchedule")
        ? ["editSettings", "readRepoFiles", "launchRun"]
        : scope.startsWith("schedules:")
          ? [action, "launchRun"]
          : [action],
    );
  }

  return scope;
}

function expired(row: Row): boolean {
  return (
    row.status === "expired" ||
    (row.expiresAt !== null && row.expiresAt.getTime() <= Date.now())
  );
}

function publicOutcome(value: unknown): Outcome {
  const {
    spaceProof: _proof,
    controlAttempt: _attempt,
    controlCommand: _command,
    agentRevision: _,
    agentId: _agent,
    ...fields
  } = storedOutcome.parse(value);

  return fields;
}

function receipt(row: Row): ExternalReceipt {
  if (!row.nativeReceiptId || !row.nativeReceiptKind || !row.httpStatus)
    throw new MaisterError("CONFLICT", "Operation outcome is unresolved", {
      details: { reason: "operation_unknown" },
    });

  return {
    operationId: row.id,
    nativeKind: row.nativeReceiptKind,
    nativeId: row.nativeReceiptId,
    httpStatus: row.httpStatus,
    ...publicOutcome(row.projection),
  };
}

const reconcilerDeps: ReconcilerDeps = {
  hidden,
  scopeForKind: (kind) => scopes[kind as Kind],
  parseProjection: (raw) => storedOutcome.parse(raw),
  storageState,
  toReceipt: receipt,
  settleScratchControl,
};

async function currentReceipt(
  tx: Db,
  row: Row,
  actor: TokenActor,
): Promise<ExternalReceipt> {
  const value = receipt(row);

  if (Object.hasOwn(spaceGrants, row.operationKind)) {
    await checkSpaceReceipt(
      tx,
      actor,
      row.operationKind as SpaceOperation,
      storedOutcome.parse(row.projection).spaceProof,
    );

    return value;
  }

  const afterScratch = await reconcileScratchReceipt(
    tx,
    row,
    actor,
    value,
    reconcilerDeps,
  );

  if (afterScratch !== value) return afterScratch;

  const afterSchedule = await reconcileScheduleReceipt(
    tx,
    row,
    afterScratch,
    reconcilerDeps,
  );

  if (afterSchedule) return afterSchedule;

  const afterAgent = await reconcileAgentOperationReceipt(
    tx,
    row,
    actor,
    afterScratch,
    reconcilerDeps,
  );

  if (afterAgent) return afterAgent;

  return reconcileOperatorMessageReceipt(tx, row, afterScratch, reconcilerDeps);
}

function trace(row: Row, result: string): void {
  const age = Date.now() - row.createdAt.getTime();

  log.info(
    {
      operationKind: row.operationKind,
      operationId: row.id,
      outcome: result,
      ageBucket: age < 60000 ? "minute" : age < 86400000 ? "day" : "older",
    },
    "external operation",
  );
}

/** The caller owns the transaction. Only the winner can execute and bind a native effect. */
export async function claimExternalOperation(
  tx: Db,
  actor: TokenActor,
  input: ExternalWrite,
): Promise<ExternalClaim> {
  const { projectId, sourceProjectId, body, ...tuple } = input;

  if (!operationTuple.safeParse(tuple).success)
    throw new MaisterError("CONFIG", "Invalid operation identity");
  const identity = operationIdentity(actor.tokenId, tuple);
  const owner = {
    ...identity,
    projectId,
    sourceProjectId: sourceProjectId ?? null,
    actorUserId: actor.ownerUserId,
  };

  await authorize(tx, actor, owner);
  const requestDigest = externalRequestDigest(body);
  const [created] = await tx
    .insert(ops)
    .values({ ...owner, requestDigest })
    .onConflictDoNothing({
      target: [
        ops.integrationScopeKey,
        ops.operationKind,
        ops.operationVersion,
        ops.destinationKey,
        ops.idempotencyKey,
      ],
    })
    .returning();
  const nativeKey = qualifiedNativeKey(actor.tokenId, tuple);

  if (created) {
    trace(created, "claimed");

    return { operationId: created.id, nativeKey, replay: null };
  }
  const replay = await findExternalReplay(tx, actor, input);

  if (!replay) hidden();

  return { operationId: replay.operationId, nativeKey, replay };
}

export async function findExternalReplay(
  tx: Db,
  actor: TokenActor,
  input: ExternalWrite,
): Promise<ExternalReceipt | null> {
  const { projectId, sourceProjectId, body, ...tuple } = input;
  const identity = operationIdentity(actor.tokenId, tuple);

  await authorize(tx, actor, {
    ...identity,
    projectId,
    sourceProjectId: sourceProjectId ?? null,
    actorUserId: actor.ownerUserId,
  });
  const [row] = await tx
    .select()
    .from(ops)
    .where(match(identity))
    .for("update");

  if (!row) return null;
  if (row.projectId !== projectId || row.actorUserId !== actor.ownerUserId)
    hidden();
  if (row.sourceProjectId !== (sourceProjectId ?? null))
    await authorize(tx, actor, row);
  if (expired(row))
    throw new MaisterError("CONFLICT", "Operation key has expired", {
      details: { reason: "operation_expired" },
    });
  if (
    row.requestDigest !== externalRequestDigest(body) ||
    row.sourceProjectId !== (sourceProjectId ?? null)
  )
    throw new MaisterError(
      "CONFLICT",
      "Operation key already used for another request",
      { details: { reason: "idempotency_payload_mismatch" } },
    );
  trace(row, "replayed");

  return currentReceipt(tx, row, actor);
}

function storageState(status: Outcome["status"]): Row["status"] {
  switch (status) {
    case "accepted":
      return "admitted";
    case "queued":
    case "running":
    case "blocked":
      return "pending";
    case "unknown":
      return "unknown";
    case "refused":
    case "refused_requires_rework":
      return "refused";
    default:
      return "succeeded";
  }
}

/** Database effects bind inside their transaction. Pending work must already
 * have an immutable, independently recoverable native command or intent. */
export async function bindExternalOperation(
  tx: Db,
  claim: ExternalClaim,
  effect: BoundEffect & {
    spaceProof?: SpaceProof;
    agentRevision?: string;
    agentId?: string;
    controlAttempt?: string;
  },
): Promise<ExternalReceipt> {
  const { nativeKind, nativeId, httpStatus, ...fields } = effect;
  const projection = storedOutcome.parse(fields);
  const status =
    effect.nativeKind === "scratch_run" && effect.status === "accepted"
      ? "succeeded"
      : storageState(projection.status);

  if (claim.replay)
    throw new MaisterError("CONFLICT", "Operation already bound");
  const [row] = await tx
    .update(ops)
    .set({
      nativeReceiptKind: locator.parse(nativeKind),
      nativeReceiptId: locator.parse(nativeId),
      httpStatus,
      projection,
      status,
      updatedAt: sql`clock_timestamp()`,
      expiresAt:
        status === "succeeded" || status === "refused"
          ? sql`clock_timestamp()+interval '30 days'`
          : null,
    })
    .where(
      and(
        eq(ops.id, claim.operationId),
        eq(ops.status, "admitted"),
        sql`${ops.nativeReceiptId} IS NULL`,
      ),
    )
    .returning();

  if (!row) throw new MaisterError("CONFLICT", "Operation binding changed");
  trace(row, status);

  return receipt(row);
}

export async function bindScratchCommand(
  tx: Db,
  id: string,
  commandId: string,
) {
  const result =
    await tx.execute(sql`UPDATE external_operations o SET projection=o.projection || jsonb_build_object('controlCommand',c.id)
    FROM execution_commands c WHERE o.id=${id} AND o.status='unknown' AND c.id=${commandId}
    AND c.run_id=o.native_receipt_id AND c.execution_assignment_id=o.projection->>'controlAttempt'
    AND c.kind=case when o.operation_kind='externalScratchInterrupt' then 'session.cancel' else 'session.delete' end
    AND NOT(o.projection ? 'controlCommand')`);

  if (result.rowCount !== 1)
    throw new MaisterError("CONFLICT", "Scratch command changed");
}

export async function settleScratchControl(
  tx: Db,
  id: string,
  runId: string,
  applied: boolean,
  settled?: { status?: Outcome["status"]; httpStatus?: number },
) {
  const outcomeStatus = settled?.status ?? (applied ? "stored" : "refused");
  const httpStatus = settled?.httpStatus ?? 200;
  const [row] = await tx
    .update(ops)
    .set({
      projection: sql`${ops.projection} || jsonb_build_object('status',${outcomeStatus}::text)`,
      status: applied ? "succeeded" : "refused",
      httpStatus,
      updatedAt: sql`clock_timestamp()`,
      expiresAt: sql`clock_timestamp()+interval '30 days'`,
    })
    .where(
      and(
        eq(ops.id, id),
        eq(ops.nativeReceiptKind, "scratch_run"),
        eq(ops.nativeReceiptId, runId),
        eq(ops.status, "unknown"),
      ),
    )
    .returning();

  if (!row) throw new MaisterError("CONFLICT", "Control settlement changed");

  return receipt(row);
}

/** Read-only scope lookup for `handleOwnedExt.resolveScopeLabel` (no locks or mutations). */
export async function resolveExternalOperationScope(
  db: Db,
  actor: TokenActor,
  selector: string | OperationTuple,
): Promise<string> {
  const predicate =
    typeof selector === "string"
      ? and(
          eq(ops.integrationScopeKey, "token:" + actor.tokenId),
          eq(ops.id, selector),
        )
      : match(operationIdentity(actor.tokenId, selector));
  const [row] = await db
    .select({
      operationKind: ops.operationKind,
      operationVersion: ops.operationVersion,
      actorUserId: ops.actorUserId,
    })
    .from(ops)
    .where(predicate);

  if (
    !row ||
    row.actorUserId !== actor.ownerUserId ||
    row.operationVersion !== 1 ||
    !Object.hasOwn(scopes, row.operationKind)
  )
    hidden();

  return scopes[row.operationKind as Kind];
}

export async function lookupExternalOperation(
  tx: Db,
  actor: TokenActor,
  selector: string | OperationTuple,
): Promise<{
  scope: string;
  result: Omit<ExternalReceipt, "httpStatus"> | Expired;
}> {
  const predicate =
    typeof selector === "string"
      ? and(
          eq(ops.integrationScopeKey, "token:" + actor.tokenId),
          eq(ops.id, selector),
        )
      : match(operationIdentity(actor.tokenId, selector));
  const [row] = await tx.select().from(ops).where(predicate);

  if (!row) hidden();
  const scope = await authorize(tx, actor, row);
  const [current] = await tx.select().from(ops).where(predicate).for("update");

  if (!current) hidden();
  trace(current, expired(current) ? "expired" : "lookup");
  if (expired(current))
    return { scope, result: { operationId: row.id, status: "expired" } };
  const { httpStatus: _status, ...result } = await currentReceipt(
    tx,
    current,
    actor,
  );

  return { scope, result };
}

export async function expireExternalOperations(db: Db): Promise<number> {
  const result = await db.execute(sql`WITH due AS (
    SELECT id FROM external_operations WHERE expires_at <= now()
      ORDER BY expires_at,id LIMIT 500 FOR UPDATE SKIP LOCKED
  ) UPDATE external_operations o SET status='expired',native_receipt_kind=NULL,
    native_receipt_id=NULL,http_status=NULL,projection=NULL,expires_at=NULL,updated_at=now()
    FROM due WHERE o.id=due.id`);

  return result.rowCount ?? 0;
}
