import "server-only";
import { activeMcpProbe } from "./project-mcp-authority";
import { activeSetup, settleDependencySetup } from "./project-setup-authority";
import { readBackSetupIsolation, readOwnedSetup, retireUnsentProtectedSetup, verifySetupIsolationReceipt } from "./project-setup-isolation";
import {
  activeConfig,
  configSettlement,
  retireConfig,
  rejectConfig,
  verifyConfigResult,
} from "./project-config-authority";
import { managedRemoteDigest } from "../../../runtime/managed-remote";
import {
  checkedManagedResult,
  requireRemoteReview,
  type RemoteDecision,
} from "./managed-remotes";
import {
  applyInspection,
  failInspection,
} from "@/lib/project-registration-result";
import { activeInspection } from "@/lib/project-registration-intent";
import {
  discoveryReceipt,
  readDiscoveryPreview,
} from "../../../runtime/execution-host-registration";

import type {
  ProjectControl,
  ProjectLookup,
  ProjectOperationRelay,
  ProjectReceipt,
} from "../../../runtime/execution-host-project-operation";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";

import { createHash, randomUUID } from "node:crypto";

import { and, eq, isNull, lte, sql } from "drizzle-orm";
import pino from "pino";

import {
  isProjectRelay,
  readProjectDisposal,
  disposalDigest,
  projectOperationDigest,
  projectRemoteTargetDigest,
  readProjectMutation,
  readProjectSettlement,
  isAcquisition,
  readProjectReceipt,
  projectReceiptDigest,
  projectLookup,
} from "../../../runtime/execution-host-project-operation";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { executionIsolationBindings, projectHostOperations as ops, projects } from "@/lib/db/schema";
import {
  isProtectedProjectOperation,
  isProtectedSetupOperation,
} from "@/lib/execution-isolation/optional-capture";
import { MaisterError } from "@/lib/errors";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { projectChecksControl, providerObservationId } from "./project-checks";
import { readProjectObservation } from "../../../runtime/project-checks";
import { databaseNow } from "./enrollment/invitations";
import { readActiveDeliveryLease } from "./enrollment/session-lease";
import { requireAppliedProjectBinding } from "./project-binding-authority";

import {
  activeFetch,
  activeDisposal,
  authorityDigest,
  conflict,
} from "./project-operation-authority";
import {
  issueProjectWindow,
  readSealedProjectObject,
  windowOffer,
} from "./project-transfers";
import { repositoryWindow } from "./repository-transfer";

const log = pino({ name: "project-operations" });
type Operation = typeof ops.$inferSelect;
type Owner = Readonly<{ actorId: string; projectId: string }>;
type FetchRequest = Owner &
  Readonly<{
    hostId: string;
    decisionId: string;
    expectedHead: string;
    review?: Pick<
      RemoteDecision,
      "branch" | "sourceRevision" | "grantRevision" | "checkoutGeneration"
    >;
  }>;
const ttl = 120_000;
const deliveryMs = 75_000;

function lookup(row: Operation): ProjectLookup {
  return {
    operationId: row.id,
    hostId: row.executionHostId,
    storeId: row.hostStoreId,
    requestDigest: row.requestDigest,
  };
}

export function queueProjectFetch(
  db: Db,
  input: FetchRequest,
): Promise<string> {
  return queueRemoteOperation(db, input);
}

export function queueManagedRemote(
  db: Db,
  input: RemoteDecision,
): Promise<string> {
  return queueRemoteOperation(db, input);
}

async function queueRemoteOperation(
  db: Db,
  input: FetchRequest | RemoteDecision,
): Promise<string> {
  return db.transaction(async (tx) => {
    const { actorId, projectId, hostId, decisionId } = input;
    const change =
      "change" in input
        ? input.change
        : ({
            action: "fetch",
            remoteId: "origin",
            expectedHead: input.expectedHead,
          } as const);
    await assertTaskLaunchUserAuthority(tx, projectId, actorId, [
      "editSettings",
    ]);
    const [project] = await tx
      .select()
      .from(projects)
      .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)))
      .for("update");
    if (!project) conflict();
    const [prior] = await tx
      .select()
      .from(ops)
      .where(
        and(
          eq(ops.projectId, projectId),
          eq(ops.purpose, "remote_mutation"),
          eq(ops.scopedKey, decisionId),
        ),
      );
    if (prior) {
      const saved = readProjectMutation(prior.requestPayload);
      if (
        prior.actorUserId !== actorId ||
        saved.hostId !== hostId ||
        saved.expectedHead !== change.expectedHead ||
        ("change" in input
          ? isAcquisition(saved) ||
            saved.checkoutGeneration !== input.checkoutGeneration ||
            saved.grantRevision !== input.grantRevision ||
            saved.branch !== input.branch ||
            saved.sourceRevision !== input.sourceRevision ||
            !project.repoUrl ||
            saved.targetDigest !==
              managedRemoteDigest(project.repoUrl, input.branch, input.change)
          : !isAcquisition(saved)) ||
        saved.sourceRevision !== project.executionHostSourceRevision.toString()
      )
        conflict();
      return prior.id;
    }
    const [disposal] = await tx
      .select({ id: ops.id })
      .from(ops)
      .where(
        and(
          eq(ops.projectId, projectId),
          eq(ops.purpose, "checkout_disposal"),
          sql`${ops.state} <> 'succeeded' AND NOT EXISTS (
            SELECT FROM project_host_operations done
            WHERE done.project_id=${ops.projectId} AND done.purpose='checkout_disposal' AND done.state='succeeded'
              AND done.execution_host_id=${ops.executionHostId} AND done.host_store_id=${ops.hostStoreId}
              AND done.checkout_generation=${ops.checkoutGeneration}
              AND done.request_payload->>'quiescenceId'=${ops.requestPayload}->>'quiescenceId'
              AND done.request_payload->>'authorityDigest'=${ops.requestPayload}->>'authorityDigest'
          )`,
        ),
      )
      .limit(1);
    if (disposal) conflict();
    const lease = await readActiveDeliveryLease(tx, hostId);
    const binding = await requireAppliedProjectBinding(tx, hostId, projectId);
    if (
      !lease ||
      ![
        "manageProjectRemotes",
        "getProjectOperationReceipt",
        "settleProjectOperation",
        "retireProjectOperation",
        "project.managed-git.v1",
        "capacity.local-claims.v1",
        "transferProjectWindow",
        "project.remote-source.v1",
      ].every((op) => lease.effectiveOperations.includes(op))
    )
      throw new MaisterError(
        "PRECONDITION",
        "Project operations unavailable on the selected host",
        { details: { reason: "project_binding_required" } },
      );
    if ("review" in input && input.review) {
      const review = input.review;
      if (
        project.sourceKind !== "remote" ||
        review.checkoutGeneration !== project.managedCheckoutGeneration ||
        review.grantRevision !== binding.revision ||
        review.sourceRevision !== binding.sourceRevision ||
        review.branch !== binding.ref
      )
        conflict();
    }
    if ("change" in input) {
      if (
        project.sourceKind !== "remote" ||
        input.checkoutGeneration !== project.managedCheckoutGeneration ||
        !input.checkoutGeneration ||
        input.grantRevision !== binding.revision ||
        input.sourceRevision !== binding.sourceRevision ||
        input.branch !== binding.ref
      )
        conflict();
      await requireRemoteReview(tx, input);
    }
    const [previous] = await tx
      .select()
      .from(ops)
      .where(
        and(
          eq(ops.projectId, projectId),
          eq(ops.checkoutGeneration, project.managedCheckoutGeneration),
        ),
      )
      .orderBy(sql`(${ops.requestPayload}->>'fence')::bigint DESC NULLS LAST`)
      .limit(1);
    if (previous && !previous.appliedAt && previous.state !== "cancelled")
      conflict();
    const checkoutGeneration = project.managedCheckoutGeneration || 1;
    if (
      previous &&
      (previous.executionHostId !== hostId ||
        previous.hostStoreId !== lease.storeId ||
        previous.sourceRevision !== project.executionHostSourceRevision)
    )
      conflict();
    if (!project.managedCheckoutGeneration)
      await tx
        .update(projects)
        .set({ managedCheckoutGeneration: checkoutGeneration })
        .where(eq(projects.id, projectId));
    const now = await databaseNow(tx);
    const deadlineAt = new Date(now.getTime() + ttl);
    const payload = {
      operationId: randomUUID(),
      hostId,
      storeId: lease.storeId,
      projectId,
      decisionId,
      ...change,
      authorityDigest: authorityDigest(
        input,
        binding.revision,
        binding.sourceRevision,
        hostId,
        lease.storeId,
        checkoutGeneration,
      ),
      deadline: deadlineAt.toISOString(),
      grantRevision: binding.revision,
      sourceRevision: binding.sourceRevision,
      branch: binding.ref,
      targetDigest:
        "change" in input
          ? managedRemoteDigest(binding.locator, binding.ref, input.change)
          : projectRemoteTargetDigest(binding.locator, binding.ref),
      checkoutGeneration,
      fence: Number(previous?.requestPayload.fence ?? 0) + 1,
    } as const;
    const request = readProjectMutation({
      ...payload,
      requestDigest: projectOperationDigest(payload),
    });
    await tx.insert(ops).values({
      id: request.operationId,
      projectId,
      scopedKey: decisionId,
      purpose: "remote_mutation",
      actorUserId: actorId,
      executionHostId: hostId,
      hostStoreId: lease.storeId,
      grantRevision: BigInt(binding.revision),
      sourceRevision: project.executionHostSourceRevision,
      checkoutGeneration,
      requestDigest: request.requestDigest,
      requestPayload: request,
      state: "queued",
      maxAttempts: 3,
      nextAttemptAt: now,
      deadlineAt,
    });
    return request.operationId;
  });
}

function writerMethod(row: Operation): ProjectOperationRelay["operation"] {
  switch (row.purpose) {
    case "remote_mutation":
      return "manageProjectRemotes";
    case "registration_inspect":
      return "inspectRegistrationSource";
    case "checkout_disposal":
      return "disposeProjectCheckout";
    case "mcp_probe":
      return "probeProjectMcp";
    case "dependency_setup":
      return "runProjectSetup";
    case "config_commit":
      return "persistProjectConfig";
    case "config_push":
      return "pushProjectConfig";
    default:
      conflict();
  }
}
function receiptStatus(operation: ProjectOperationRelay["operation"]): number {
  return [
    "manageProjectRemotes",
    "disposeProjectCheckout",
    "probeProjectMcp",
    "runProjectSetup",
    "persistProjectConfig",
    "pushProjectConfig",
  ].includes(operation)
    ? 202
    : 200;
}

function isResumableWriterRow(row: Operation): boolean {
  return (
    [
      "remote_mutation",
      "checkout_disposal",
      "config_commit",
      "config_push",
    ].includes(row.purpose) &&
    row.acceptedAt !== null &&
    !row.completedAt &&
    row.receiptRef !== null &&
    ["accepted", "indeterminate"].includes(
      readProjectReceipt(row.receiptRef).phase,
    )
  );
}

function resumableWriter(row: Operation, now: Date): boolean {
  return row.deadlineAt > now && isResumableWriterRow(row);
}

export async function claimProjectOperation(
  db: Db,
  id: string,
): Promise<ProjectOperationRelay | null> {
  return db.transaction(async (tx) => {
    const now = await databaseNow(tx);
    const [row] = await tx
      .select()
      .from(ops)
      .where(
        and(
          eq(ops.id, id),
          isNull(ops.retiredAt),
          lte(ops.nextAttemptAt, sql`statement_timestamp()`),
        ),
      )
      .for("update", { skipLocked: true });
    if (!row || (row.leaseExpiresAt && row.leaseExpiresAt > now)) return null;
    if (row.appliedAt && row.receiptDigest) {
      return {
        operation: "retireProjectOperation",
        arguments: [id, row.requestDigest, row.receiptDigest],
      };
    }
    // Only a matching receipt can authorize resuming an interrupted checkout.
    // Unknown delivery still goes through lookup on the original store.
    const send = row.state === "queued";
    if (send && (row.deadlineAt <= now || row.attempts >= row.maxAttempts)) {
      const [cancelled] = await tx
        .update(ops)
        .set({
          state: "cancelled",
          nextAttemptAt: null,
          errorReason: "project_operation_expired",
          updatedAt: now,
        })
        .where(eq(ops.id, id))
        .returning();
      const settledRow = cancelled ?? { ...row, state: "cancelled" as const };
      if (settledRow.purpose === "dependency_setup") {
        await retireUnsentProtectedSetup(tx, settledRow, now);
        await settleDependencySetup(tx, settledRow, "failed", now);
      }
      await rejectConfig(tx, settledRow, now);
      if (settledRow.registrationIntentId)
        await failInspection(tx, settledRow, {
          errorCode: "EXECUTOR_UNAVAILABLE",
          errorReason: "source_unavailable",
        });
      return null;
    }
    const claimToken = randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + deliveryMs);
    await tx
      .update(ops)
      .set({
        claimToken,
        leaseExpiresAt,
        nextAttemptAt: leaseExpiresAt,
        updatedAt: now,
        state: send ? "delivering" : "reconciliation_required",
        attempts: row.attempts + Number(send),
      })
      .where(eq(ops.id, id));
    return {
      operation:
        send || resumableWriter(row, now)
          ? writerMethod(row)
          : row.completedAt
            ? "transferProjectWindow"
            : row.acceptedAt &&
                row.deadlineAt <= now &&
                ["config_commit", "config_push", "remote_mutation"].includes(
                  row.purpose,
                )
              ? "settleProjectOperation"
              : "getProjectOperationReceipt",
      arguments: [id, row.requestDigest, claimToken],
    };
  });
}

/** Extend Web worker ownership only. The immutable checkout fence never changes on retry. */
export async function renewProjectClaim(
  db: Db,
  request: ProjectOperationRelay,
): Promise<boolean> {
  if (request.operation === "retireProjectOperation") return false;
  const [id, digest, token] = request.arguments;
  const expires = sql`statement_timestamp() + ${deliveryMs} * interval '1 millisecond'`;
  const renewed = await db
    .update(ops)
    .set({ leaseExpiresAt: expires, nextAttemptAt: expires })
    .where(
      and(
        eq(ops.id, id),
        eq(ops.requestDigest, digest),
        eq(ops.claimToken, token),
        sql`${ops.leaseExpiresAt}>statement_timestamp()`,
      ),
    )
    .returning({ id: ops.id });
  return renewed.length === 1;
}

function matchesClaim(
  row: Operation,
  relay: ProjectOperationRelay,
  now: Date,
): boolean {
  if (row.requestDigest !== relay.arguments[1] || row.retiredAt) return false;
  if (relay.operation === "retireProjectOperation")
    return !!row.appliedAt && row.receiptDigest === relay.arguments[2];
  return (
    row.claimToken === relay.arguments[2] &&
    !!row.leaseExpiresAt &&
    row.leaseExpiresAt > now &&
    (relay.operation === "getProjectOperationReceipt" ||
    relay.operation === "settleProjectOperation" ||
    (relay.operation === "transferProjectWindow" && row.completedAt)
      ? row.state === "reconciliation_required"
      : (relay.operation === writerMethod(row) ||
          ((row.purpose === "config_commit" ||
            row.purpose === "mcp_probe" ||
            row.purpose === "dependency_setup") &&
            relay.operation === "transferProjectWindow")) &&
        (row.state === "delivering" ||
          (row.state === "reconciliation_required" &&
            isResumableWriterRow(row))))
  );
}

export async function projectWorkloadControl(
  db: Db,
  lease: ActiveDeliveryLease,
  relay: ProjectOperationRelay,
  correlationId?: string,
): Promise<ProjectControl> {
  if (!isProjectRelay(relay)) conflict();
  if (relay.operation === "observeProjectChecks")
    return {
      operation: relay.operation,
      arguments: [await projectChecksControl(db, lease, relay)],
    };
  const [row] = await db
    .select()
    .from(ops)
    .where(eq(ops.id, relay.arguments[0]));
  if (!row && relay.operation === "transferProjectWindow") {
    const { object, ticket } = await repositoryWindow(
      db,
      lease,
      relay,
      correlationId,
    );
    return {
      operation: relay.operation,
      arguments: [windowOffer(object, ticket)],
    };
  }
  const now = await databaseNow(db);
  if (
    !row ||
    row.executionHostId !== lease.hostId ||
    row.hostStoreId !== lease.storeId ||
    !matchesClaim(row, relay, now)
  )
    conflict();
  if (relay.operation === "transferProjectWindow")
    return {
      operation: relay.operation,
      arguments: [await issueProjectWindow(db, row.id, lease, correlationId)],
    };
  if (relay.operation === "settleProjectOperation") {
    if (row.completedAt || row.appliedAt) conflict();
    const setupRequest = isProtectedSetupOperation(row)
      ? readOwnedSetup(row)
      : undefined;
    return {
      operation: relay.operation,
      arguments: [
        readProjectSettlement({
          ...lookup(row),
          purpose: row.purpose,
          ownerId: row.projectId ?? row.registrationIntentId,
          authorityDigest: row.requestPayload.authorityDigest,
          ...(setupRequest && { setupRequest }),
        }),
      ],
    };
  }
  if (relay.operation === "getProjectOperationReceipt")
    return { operation: relay.operation, arguments: [lookup(row)] };
  if (relay.operation === "retireProjectOperation")
    return {
      operation: relay.operation,
      arguments: [{ ...lookup(row), appliedDigest: relay.arguments[2] }],
    };
  if (row.deadlineAt <= now) conflict();
  if (relay.operation === "probeProjectMcp")
    return {
      operation: relay.operation,
      arguments: [(await activeMcpProbe(db, row)).command],
    };
  if (relay.operation === "runProjectSetup")
    return {
      operation: relay.operation,
      arguments: [(await activeSetup(db, row)).command],
    };
  if (
    relay.operation === "persistProjectConfig" ||
    relay.operation === "pushProjectConfig"
  ) {
    const { command } = await activeConfig(db, row);
    if (relay.operation === "persistProjectConfig" && "projection" in command)
      return { operation: relay.operation, arguments: [command] };
    if (relay.operation === "pushProjectConfig" && "commit" in command)
      return { operation: relay.operation, arguments: [command] };
    conflict();
  }
  if (relay.operation === "disposeProjectCheckout")
    return {
      operation: relay.operation,
      arguments: [await activeDisposal(db, row)],
    };
  if (relay.operation === "inspectRegistrationSource")
    return {
      operation: relay.operation,
      arguments: [await activeInspection(db, row)],
    };
  return {
    operation: relay.operation,
    arguments: [await activeFetch(db, row)],
  };
}

function matchingReply(
  row: Operation,
  relay: ProjectOperationRelay,
  reply: ExecutionHostReadResult,
): ProjectReceipt {
  if (reply.status !== receiptStatus(relay.operation)) conflict();
  const receipt =
    relay.operation === "inspectRegistrationSource"
      ? discoveryReceipt(lookup(row), readDiscoveryPreview(reply.body))
      : readProjectReceipt(reply.body);
  if (
    receipt.phase === "completed" &&
    (row.purpose === "registration_inspect"
      ? receipt.preview?.intentId !== row.registrationIntentId
      : !!receipt.preview)
  )
    conflict();
  if (
    workspaceEvidenceDigest(projectLookup(receipt)) !==
    workspaceEvidenceDigest(lookup(row))
  )
    conflict();
  if (
    (row.purpose === "mcp_probe" ||
      row.purpose === "dependency_setup" ||
      row.purpose === "checkout_disposal") &&
    receipt.phase === "completed" &&
    (receipt.result.objectId !== row.id ||
      receipt.result.byteLength !== 0 ||
      receipt.result.sha256 !== createHash("sha256").digest("hex"))
  )
    conflict();
  verifySetupIsolationReceipt(row, receipt);
  return receipt;
}

async function applyProjectResult(
  tx: Db,
  row: Operation,
  now: Date,
): Promise<void> {
  const receipt = readProjectReceipt(row.receiptRef);
  if (receipt.phase !== "completed") conflict();
  let failure = null;
  if (row.purpose === "mcp_probe" || row.purpose === "dependency_setup") {
    if (receipt.result.byteLength !== 0 || receipt.result.objectId !== row.id)
      conflict();
    if (row.purpose === "dependency_setup")
      await settleDependencySetup(tx, row, "succeeded", now);
  } else if (row.purpose === "checkout_disposal") {
    if (receipt.result.byteLength !== 0 || receipt.result.objectId !== row.id)
      conflict();
    await activeDisposal(tx, row, { settled: true });
  } else {
    const bytes = await readSealedProjectObject(tx, row.id, receipt.result);
    if (row.purpose === "registration_inspect") {
      if (!receipt.preview) conflict();
      failure = await applyInspection(tx, row, receipt.preview, bytes);
    } else {
      if (row.purpose === "config_commit" || row.purpose === "config_push")
        await verifyConfigResult(tx, row, bytes, now);
      else await checkedManagedResult(tx, await activeFetch(tx, row), bytes);
    }
  }
  await tx
    .update(ops)
    .set({
      state: failure ? "failed" : "succeeded",
      ...failure,
      claimToken: null,
      leaseExpiresAt: null,
      appliedAt: now,
      updatedAt: now,
      nextAttemptAt: now,
    })
    .where(eq(ops.id, row.id));
}

export async function applyStoredResult(
  db: Db,
  relay: ProjectOperationRelay,
): Promise<boolean> {
  if (relay.operation !== "transferProjectWindow") return false;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(ops)
      .where(eq(ops.id, relay.arguments[0]))
      .for("update");
    const now = await databaseNow(tx);
    if (!row || !matchesClaim(row, relay, now)) conflict();
    const receipt = readProjectReceipt(row.receiptRef);
    if (receipt.phase !== "completed") conflict();
    const sealed =
      await tx.execute(sql`SELECT id FROM project_transfer_objects WHERE id=${receipt.result.objectId}
        AND operation_id=${row.id} AND sealed_at IS NOT NULL`);
    if (!sealed.rows.length && receipt.result.byteLength) {
      // Recheck before forwarding a ticket request, even if no gateway is reachable.
      if (
        row.purpose === "mcp_probe" ||
        row.purpose === "dependency_setup" ||
        row.purpose === "checkout_disposal"
      )
        conflict();
      if (row.purpose === "registration_inspect")
        await activeInspection(tx, row);
      else if (row.purpose === "config_commit" || row.purpose === "config_push")
        await configSettlement(tx, row);
      else await activeFetch(tx, row);
      return false;
    }
    await applyProjectResult(tx, row, now);
    return true;
  });
}

export async function recordProjectReply(
  db: Db,
  relay: ProjectOperationRelay,
  reply: ExecutionHostReadResult,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(ops)
      .where(eq(ops.id, relay.arguments[0]))
      .for("update");
    const now = await databaseNow(tx);
    if (!row || !matchesClaim(row, relay, now)) conflict();
    if (relay.operation === "transferProjectWindow") {
      if (reply.status !== 204 || reply.body !== null) conflict();
      return applyProjectResult(tx, row, now);
    }
    const receipt = matchingReply(row, relay, reply);
    if (relay.operation === "retireProjectOperation") {
      if (receipt.phase !== "retired") conflict();
      const protectedSetup = isProtectedSetupOperation(row);
      const protectedOperation = isProtectedProjectOperation(row);
      if (protectedSetup) {
        if (!receipt.isolationRetirement) conflict();
        await readBackSetupIsolation(tx, row, receipt);
      }
      await retireConfig(tx, row, now);
      await tx
        .update(ops)
        .set({
          retiredAt: now,
          updatedAt: now,
          ...(protectedOperation
            ? {
                requestPayload: sql`${ops.requestPayload} - 'isolationIntent'`,
                receiptRef: null,
              }
            : {}),
        })
        .where(eq(ops.id, row.id));
      if (protectedOperation)
        await tx.update(executionIsolationBindings)
          .set({ compactedAt: now, isolationIntent: null })
          .where(eq(executionIsolationBindings.operationId, row.id));
      return;
    }
    if (receipt.phase === "retired") conflict();
    const protectedSetup = isProtectedSetupOperation(row);
    const terminal =
      receipt.phase === "completed" || receipt.phase === "rejected";
    const receiptDigest = projectReceiptDigest(receipt);
    if (row.receiptDigest && row.receiptDigest !== receiptDigest) conflict();
    if (protectedSetup && relay.operation === "runProjectSetup") {
      // A writer response alone cannot commit dependency material. Reopen it on
      // the original enrolled store using the independent receipt operation.
      await tx.update(ops).set({
        state: "accepted",
        acceptedAt: row.acceptedAt ?? now,
        claimToken: null,
        leaseExpiresAt: null,
        receiptRef: receipt,
        ...(terminal ? { receiptDigest } : {}),
        updatedAt: now,
        nextAttemptAt: now,
      }).where(eq(ops.id, row.id));
      return;
    }
    if (protectedSetup) await readBackSetupIsolation(tx, row, receipt);
    await tx
      .update(ops)
      .set({
        state:
          receipt.phase === "rejected"
            ? "failed"
            : receipt.phase === "accepted"
              ? "accepted"
              : "reconciliation_required",
        claimToken: null,
        leaseExpiresAt: null,
        ...(receipt.phase === "rejected"
          ? {
              errorCode: receipt.error.code,
              errorReason: receipt.error.reason,
              appliedAt: now,
            }
          : {}),
        acceptedAt: row.acceptedAt ?? now,
        receiptRef: receipt,
        ...(terminal
          ? { completedAt: row.completedAt ?? now, receiptDigest }
          : {}),
        updatedAt: now,
        nextAttemptAt: new Date(now.getTime() + (terminal ? 0 : 5000)),
      })
      .where(eq(ops.id, row.id));
    if (receipt.phase === "rejected" && row.purpose === "dependency_setup")
      await settleDependencySetup(tx, row, "failed", now);
    if (receipt.phase === "rejected") await rejectConfig(tx, row, now);
    if (receipt.phase === "rejected" && row.registrationIntentId)
      await failInspection(tx, row, {
        errorCode: receipt.error.code,
        errorReason: receipt.error.reason,
      });
    log.info(
      {
        purpose: row.purpose,
        operationId: row.id,
        hostId: row.executionHostId,
        phase: receipt.phase,
      },
      "project operation receipt verified",
    );
  });
}

export async function readProjectStatus(db: Db, owner: Owner, id: string) {
  return db.transaction(async (tx) => {
    await assertTaskLaunchUserAuthority(tx, owner.projectId, owner.actorId, [
      "editSettings",
    ]);
    const [row] = await tx
      .select({
        id: ops.id,
        state: ops.state,
        purpose: ops.purpose,
        acceptedAt: ops.acceptedAt,
        completedAt: ops.completedAt,
        appliedAt: ops.appliedAt,
        retiredAt: ops.retiredAt,
        errorReason: ops.errorReason,
      })
      .from(ops)
      .where(
        and(
          eq(ops.id, id),
          eq(ops.projectId, owner.projectId),
          eq(ops.actorUserId, owner.actorId),
        ),
      );
    if (!row) conflict();
    return row;
  });
}

export function checkedProjectRelayReply(
  lease: ActiveDeliveryLease,
  request: ProjectOperationRelay,
  result: ExecutionHostReadResult,
): ExecutionHostReadResult {
  if (result.status >= 300) {
    // Never forward raw workload error text through the shared relay.
    return {
      status: result.status,
      body: {
        reason:
          result.status === 404 ? "source_not_visible" : "effect_unconfirmed",
      },
    };
  }
  if (request.operation === "observeProjectChecks") {
    const observation = readProjectObservation(result.body);
    if (
      result.status !== 200 ||
      observation.hostId !== lease.hostId ||
      observation.storeId !== lease.storeId ||
      observation.operationId !== request.arguments[0] ||
      observation.waitId !== providerObservationId(request.arguments[1])
    )
      conflict();
    return { status: 200, body: observation };
  }
  if (request.operation === "inspectRegistrationSource") {
    if (result.status !== 200) conflict();
    return { status: 200, body: readDiscoveryPreview(result.body) };
  }
  if (request.operation === "transferProjectWindow") {
    if (result.status !== 204 || result.body !== null) conflict();
    return { status: 204, body: null };
  }
  const receipt = readProjectReceipt(result.body);
  if (
    receipt.hostId !== lease.hostId ||
    receipt.storeId !== lease.storeId ||
    receipt.requestDigest !== request.arguments[1] ||
    receipt.operationId !== request.arguments[0] ||
    result.status !== receiptStatus(request.operation)
  )
    conflict();
  return { status: result.status, body: receipt };
}

/** Chain only proven non-admissions. Each attempt keeps the same physical generation and fence. */
export async function renewCancelledDisposal(
  tx: Db,
  original: Operation,
): Promise<string> {
  if (
    original.purpose !== "checkout_disposal" ||
    !original.projectId ||
    !original.actorUserId
  )
    conflict();
  let previous = original;
  for (;;) {
    if (
      previous.state !== "cancelled" &&
      !(
        previous.state === "failed" &&
        previous.errorReason === "source_unavailable" &&
        previous.retiredAt
      )
    )
      return previous.id;
    const [locked] = await tx
      .select()
      .from(ops)
      .where(eq(ops.id, previous.id))
      .for("update");
    if (!locked || locked.state !== previous.state) conflict();
    const scopedKey = "retry:" + previous.id;
    const [next] = await tx
      .select()
      .from(ops)
      .where(
        and(
          eq(ops.projectId, original.projectId),
          eq(ops.purpose, "checkout_disposal"),
          eq(ops.scopedKey, scopedKey),
        ),
      );
    if (next) {
      previous = next;
      continue;
    }
    const claim = await activeDisposal(tx, locked);
    const now = await databaseNow(tx);
    const deadlineAt = new Date(now.getTime() + 86_400_000);
    const data = {
      ...claim,
      operationId: randomUUID(),
      deadline: deadlineAt.toISOString(),
    };
    const request = readProjectDisposal({
      ...data,
      requestDigest: disposalDigest(data),
    });
    await tx.insert(ops).values({
      id: request.operationId,
      projectId: request.projectId,
      scopedKey,
      purpose: "checkout_disposal",
      actorUserId: original.actorUserId,
      executionHostId: request.hostId,
      hostStoreId: request.storeId,
      grantRevision: locked.grantRevision,
      sourceRevision: locked.sourceRevision,
      checkoutGeneration: request.checkoutGeneration,
      requestDigest: request.requestDigest,
      requestPayload: request,
      state: "queued",
      maxAttempts: locked.maxAttempts,
      nextAttemptAt: now,
      deadlineAt,
    });
    return request.operationId;
  }
}

export async function retryProjectOperation(
  db: Db,
  owner: Owner,
  id: string,
): Promise<string> {
  return db.transaction(async (tx) => {
    await assertTaskLaunchUserAuthority(tx, owner.projectId, owner.actorId, [
      "editSettings",
    ]);
    const [row] = await tx
      .select()
      .from(ops)
      .where(
        and(
          eq(ops.id, id),
          eq(ops.projectId, owner.projectId),
          eq(ops.actorUserId, owner.actorId),
        ),
      )
      .for("update");
    const now = await databaseNow(tx);
    if (
      row?.purpose === "checkout_disposal" &&
      (row.state === "cancelled" ||
        (row.state === "failed" &&
          row.errorReason === "source_unavailable" &&
          row.retiredAt))
    )
      return renewCancelledDisposal(tx, row);
    if (
      !row ||
      row.retiredAt ||
      row.state === "cancelled" ||
      (row.leaseExpiresAt && row.leaseExpiresAt > now)
    )
      conflict();
    if (row.appliedAt) return id;
    if (row.state === "queued") {
      if (row.deadlineAt <= now || row.attempts >= row.maxAttempts) conflict();
      if (row.purpose === "mcp_probe") await activeMcpProbe(tx, row);
      else if (row.purpose === "dependency_setup") await activeSetup(tx, row);
      else if (row.purpose === "checkout_disposal")
        await activeDisposal(tx, row);
      else if (row.purpose === "config_commit" || row.purpose === "config_push")
        await activeConfig(tx, row);
      else await activeFetch(tx, row);
    }
    await tx
      .update(ops)
      .set({ updatedAt: now, nextAttemptAt: now })
      .where(eq(ops.id, id));
    return id;
  });
}
