import "server-only";

import type { ProjectReceipt, ProjectSetup, ProjectSetupRequest } from "../../../runtime/execution-host-project-operation";
import type { IsolationIntent } from "../../../runtime/execution-isolation";
import type { StoredIsolationDecision, StoredIsolationIntent } from "@/lib/db/isolation-storage-types";
import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";

import { and, eq, ne, sql } from "drizzle-orm";

import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import {
  readCompactedProjectSetup,
  readProjectReceipt,
  readProjectSetupRequest,
  setupOperationDigest,
} from "../../../runtime/execution-host-project-operation";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { loadRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { executionHosts, executionIsolationBindings as bindings, projectHostOperations } from "@/lib/db/schema";
import { isProtectedSetupOperation } from "@/lib/execution-isolation/optional-capture";
import { MaisterError } from "@/lib/errors";
import { readQualifiedIsolationCapability } from "./capability-evidence";

type Operation = typeof projectHostOperations.$inferSelect;

export function protectedSetupUnavailable(): never {
  throw new MaisterError(
    "PRECONDITION",
    "A current qualified host is required for protected dependency setup",
    { details: { reason: "isolation_unavailable" } },
  );
}

export async function protectProjectSetup(db: Db, base: ProjectSetup, lease: ActiveDeliveryLease) {
  const settings = await loadRunnerIsolationSettings({ projectId: base.projectId, runnerIds: [] }, db);
  const [host] = await db.select().from(executionHosts)
    .where(eq(executionHosts.id, base.hostId)).for("share");
  const qualified = host && readQualifiedIsolationCapability(host, lease);
  const capability = qualified?.capability;
  if (
    settings.admissionState !== "active" ||
    !settings.project ||
    host?.kind !== "outbound" ||
    host.retiredAt ||
    !qualified ||
    !capability ||
    capability.driver !== "darwin_seatbelt" ||
    capability.hostKey !== host.hostKey ||
    capability.storeId !== base.storeId ||
    capability.bootId !== host.lastBootId ||
    lease.hostId !== host.id ||
    lease.storeId !== capability.storeId ||
    lease.bootId !== capability.bootId ||
    !capability.profiles.some((profile) =>
      profile.workloadClass === "project_setup" &&
      profile.workspace === "none" && profile.network === "none")
  )
    protectedSetupUnavailable();

  const resolved = resolveIsolationPolicy({
    platform: settings.platform.policy,
    restrictions: [{ layer: "project", restriction: settings.project.policy }],
    assignedGrants: {},
    demand: { required: true, workspace: "none", network: "none" },
  });
  if (!resolved.allowed) protectedSetupUnavailable();
  const { policy, policyDigest } = resolved;
  if (
    policy.workspace !== "none" || policy.network !== "none" ||
    [policy.hardLimits, policy.toolIds, policy.mcpIds, policy.destinationIds,
      policy.serviceIds, policy.readOnlyRootIds, policy.writableRootIds].some((list) => list.length)
  )
    protectedSetupUnavailable();

  const decision: StoredIsolationDecision = {
    version: 1,
    slot: "dependency_setup",
    runnerId: null,
    required: true,
    policy,
    policyDigest,
    sourceRevisions: {
      platform: settings.platform.revision,
      project: { id: settings.project.id, revision: settings.project.revision },
      runner: null,
      authorityDigest: base.authorityDigest,
    },
  };
  const isolationIntent = {
    version: 1,
    owner: { kind: "project_setup", operationId: base.operationId, scope: { kind: "project", projectId: base.projectId } },
    target: {
      hostKey: capability.hostKey,
      storeId: capability.storeId,
      bootId: capability.bootId,
      capabilityDigest: qualified.digest,
      workspace: null,
    },
    policy,
    policyDigest,
    authorityDigest: base.authorityDigest,
    expiresAt: base.deadline,
  } satisfies StoredIsolationIntent;
  const request = { ...base, isolationIntent };
  return {
    decision,
    command: readProjectSetupRequest({
      ...request,
      requestDigest: setupOperationDigest(request),
    }),
    isolationIntent,
  };
}

export function readOwnedSetup(row: Operation): ProjectSetupRequest {
  const request = readProjectSetupRequest(row.requestPayload);
  const intent = request.isolationIntent;
  const protectedSetup = isProtectedSetupOperation(row);
  if (
    row.purpose !== "dependency_setup" ||
    request.projectId !== row.projectId ||
    request.storeId !== row.hostStoreId ||
    request.hostId !== row.executionHostId ||
    request.operationId !== row.id ||
    request.requestDigest !== row.requestDigest ||
    protectedSetup !== (intent !== undefined)
  )
    protectedSetupUnavailable();
  if (intent && (
    intent.owner.kind !== "project_setup" ||
    intent.owner.operationId !== request.operationId ||
    intent.owner.scope.projectId !== request.projectId ||
    intent.target.storeId !== request.storeId ||
    intent.target.workspace !== null ||
    request.deadline !== row.deadlineAt.toISOString() ||
    intent.expiresAt !== request.deadline ||
    intent.authorityDigest !== request.authorityDigest ||
    row.isolationDecision?.policyDigest !== intent.policyDigest ||
    row.isolationDecision.sourceRevisions.authorityDigest !== request.authorityDigest
  ))
    protectedSetupUnavailable();
  return request;
}

export type OwnedSetupRecord = Readonly<{
  setup: ProjectSetup;
  isolationIntent?: IsolationIntent;
  compacted: boolean;
}>;

/**
 * Ownership reader for terminal/replay setup consumers that may run after
 * receipt retirement has atomically stripped `isolationIntent` and `receiptRef`.
 * Live/unretired rows still go through strict `readOwnedSetup`.
 */
export function readOwnedSetupRecord(row: Operation): OwnedSetupRecord {
  const protectedSetup = isProtectedSetupOperation(row);
  if (protectedSetup && row.retiredAt !== null) {
    const terminal =
      row.state === "succeeded" ||
      row.state === "failed" ||
      row.state === "cancelled";
    if (!terminal || row.receiptRef !== null) protectedSetupUnavailable();
    let setup: ProjectSetup;
    try {
      setup = readCompactedProjectSetup(row.requestPayload);
    } catch {
      protectedSetupUnavailable();
    }
    if (
      row.purpose !== "dependency_setup" ||
      setup.projectId !== row.projectId ||
      setup.storeId !== row.hostStoreId ||
      setup.hostId !== row.executionHostId ||
      setup.operationId !== row.id ||
      setup.requestDigest !== row.requestDigest ||
      setup.deadline !== row.deadlineAt.toISOString() ||
      row.isolationDecision?.required !== true ||
      row.isolationDecision.sourceRevisions.authorityDigest !==
        setup.authorityDigest
    )
      protectedSetupUnavailable();
    return { setup, compacted: true };
  }
  const request = readOwnedSetup(row);
  return {
    setup: request,
    isolationIntent: request.isolationIntent,
    compacted: false,
  };
}

function proofContext(value: Pick<IsolationIntent, "owner" | "target" | "policyDigest">) {
  return workspaceEvidenceDigest([value.owner, value.target, value.policyDigest]);
}

export function verifySetupIsolationReceipt(row: Operation, receipt: ProjectReceipt): void {
  const applied = receipt.phase === "completed" ? receipt.isolationApplied : undefined;
  const retirement = receipt.isolationRetirement;
  const intent = row.purpose === "dependency_setup" ? readOwnedSetup(row).isolationIntent : undefined;

  if (!intent) {
    if (applied || retirement) protectedSetupUnavailable();
    return;
  }
  const context = proofContext(intent);
  if (retirement && proofContext(retirement) !== context) protectedSetupUnavailable();
  if (
    receipt.phase === "completed" &&
    (!applied || !retirement || retirement.reason !== "scope_empty" ||
      applied.driver !== "darwin_seatbelt" ||
      applied.authorityDigest !== intent.authorityDigest ||
      proofContext(applied) !== context ||
      Date.parse(applied.appliedAt) > Date.parse(intent.expiresAt))
  )
    protectedSetupUnavailable();
  if (receipt.phase === "rejected" && !retirement) protectedSetupUnavailable();
}

/** A cancelled queued writer has no path to its native start operation. */
export async function retireUnsentProtectedSetup(tx: Db, row: Operation, now: Date): Promise<void> {
  if (!isProtectedSetupOperation(row)) return;
  const { isolationIntent: intent } = readOwnedSetup(row);
  if (
    !intent || row.state !== "cancelled" || row.claimToken || row.leaseExpiresAt ||
    row.acceptedAt || row.completedAt || row.receiptRef || row.receiptDigest
  )
    protectedSetupUnavailable();

  const [retired] = await tx.update(bindings).set({
    state: "retired",
    retirementKind: "no_start",
    retirementDigest: workspaceEvidenceDigest([
      "project-setup-web-before-send.v1", row.id, row.requestDigest, row.attempts, intent,
    ]),
    physicalRetiredAt: now,
    nextRetryAt: null,
  }).where(and(
    eq(bindings.operationId, row.id),
    eq(bindings.requestDigest, row.requestDigest),
    eq(bindings.state, "pending"),
  )).returning({ id: bindings.id });
  if (!retired) protectedSetupUnavailable();

  // R3-09: atomically compact the cancelled operation and binding so private
  // isolationIntent bodies are cleared and post-deadline GC is never deadlocked.
  await tx
    .update(projectHostOperations)
    .set({
      retiredAt: now,
      updatedAt: now,
      requestPayload: sql`${projectHostOperations.requestPayload} - 'isolationIntent'`,
      receiptRef: null,
    })
    .where(eq(projectHostOperations.id, row.id));
  await tx
    .update(bindings)
    .set({ compactedAt: now, isolationIntent: null })
    .where(eq(bindings.id, retired.id));
}

export async function mayReplaceUnstartedSetup(db: Db, row: Operation): Promise<boolean> {
  if (!isProtectedSetupOperation(row) || (row.state !== "cancelled" && row.state !== "failed"))
    return false;
  const [binding] = await db.select().from(bindings).where(eq(bindings.operationId, row.id));
  return binding?.requestDigest === row.requestDigest &&
    binding.state === "retired" && binding.retirementKind === "no_start" && binding.executionId === null;
}

export async function holdProtectedSetup(tx: Db, row: Operation): Promise<void> {
  if (!isProtectedSetupOperation(row)) return;
  await tx.update(bindings).set({
    state: "held",
    holdReason: "scope_unverified",
  }).where(and(eq(bindings.operationId, row.id), ne(bindings.state, "retired")));
}

/** Retain positive physical retirement even when readback happens on a later Supervisor boot. */
export async function readBackSetupIsolation(tx: Db, row: Operation, receipt: ProjectReceipt): Promise<void> {
  verifySetupIsolationReceipt(row, receipt);
  if (!isProtectedSetupOperation(row)) return;
  const retirement = receipt.isolationRetirement;
  const prior = row.receiptRef && readProjectReceipt(row.receiptRef).isolationRetirement;
  if (prior && (!retirement || workspaceEvidenceDigest(prior) !== workspaceEvidenceDigest(retirement)))
    protectedSetupUnavailable();
  if (!retirement && receipt.phase !== "indeterminate") return;
  const [binding] = await tx.select().from(bindings).where(eq(bindings.operationId, row.id)).for("update");
  if (!binding || binding.requestDigest !== row.requestDigest || binding.ownerKind !== "project_setup")
    protectedSetupUnavailable();

  if (!retirement) {
    if (binding.state === "retired") protectedSetupUnavailable();
    await holdProtectedSetup(tx, row);
    return;
  }
  if (binding.state === "retired") {
    if (
      binding.retirementDigest !== retirement.evidenceDigest ||
      binding.retirementKind !== retirement.reason ||
      binding.physicalRetiredAt?.getTime() !== Date.parse(retirement.observedAt) ||
      binding.executionId !== (retirement.executionId ?? null)
    )
      protectedSetupUnavailable();
    return;
  }
  await tx.update(bindings).set({
    state: "retired",
    holdReason: null,
    nextRetryAt: null,
    executionId: retirement.executionId ?? null,
    retirementKind: retirement.reason,
    retirementDigest: retirement.evidenceDigest,
    physicalRetiredAt: new Date(retirement.observedAt),
  }).where(eq(bindings.id, binding.id));
}
