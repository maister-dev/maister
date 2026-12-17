import "server-only";

import type { Db } from "./db";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";
import {
  disposalDigest,
  readProjectDisposal,
} from "../../../runtime/execution-host-project-operation";
import { detectProvider } from "../../../runtime/repository-url";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  projects,
  projectHostOperations as ops,
  projectRegistrationIntents as intents,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  activeInspection,
  authorizeRegistration,
  confirmationKey,
  lockRegistrationIntent,
  queueInspection,
  registrationPreview,
} from "@/lib/project-registration-intent";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { databaseNow } from "./enrollment/invitations";
import { readActiveDeliveryLease } from "./enrollment/session-lease";
import { readManagedRemote } from "./managed-remotes";
import { conflict } from "./project-operation-authority";
import { renewCancelledDisposal } from "./project-operations";
import { reconcileProjectOperation } from "./project-operation-recovery";

const log = pino({ name: "replace-project-source" });
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const revision = z.string().regex(/^(0|[1-9][0-9]{0,18})$/u);
const replacement = z.strictObject({
  hostId: z.string().min(1).max(128),
  decisionId: z.uuid(),
  intentId: z.string().min(1).max(128),
  previewRevision: z.number().int().positive(),
  previewDigest: digest,
  reviewId: z.uuid(),
  snapshot: digest,
  checkoutGeneration: z.number().int().positive(),
  grantRevision: revision,
  sourceRevision: revision,
});
type Owner = Readonly<{ actorId: string; projectId: string }>;
type Decision = z.infer<typeof replacement>;

// Repeat the same authorization and snapshot checks on both sides of the remote read.
async function lockedDecision(
  db: Db,
  owner: Owner,
  body: Decision,
  authorityDigest: string,
) {
  const { projectId, actorId } = owner;
  await assertTaskLaunchUserAuthority(db, projectId, actorId, ["editSettings"]);
  const intent = await lockRegistrationIntent(db, body.intentId);
  await authorizeRegistration(db, intent, actorId);
  const [current] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)))
    .for("update");
  if (!current || current.sourceKind !== "remote") conflict();
  const [prior] = await db
    .select()
    .from(ops)
    .where(
      and(
        eq(ops.projectId, projectId),
        eq(ops.purpose, "checkout_disposal"),
        eq(ops.scopedKey, body.decisionId),
      ),
    );
  if (prior) {
    if (
      prior.actorUserId !== actorId ||
      readProjectDisposal(prior.requestPayload).authorityDigest !==
        authorityDigest
    )
      conflict();
    return {
      completed: true as const,
      id: await renewCancelledDisposal(db, prior),
    };
  }
  if (
    intent.state !== "reviewed" ||
    intent.executionHostId !== body.hostId ||
    intent.locatorDigest === current.sourceLocatorDigest ||
    intent.previewRevision !== body.previewRevision ||
    current.managedCheckoutGeneration !== body.checkoutGeneration ||
    current.executionHostSourceRevision.toString() !== body.sourceRevision
  )
    conflict();
  const preview = registrationPreview(intent);
  if (
    preview.previewDigest !== body.previewDigest ||
    !preview.ref.startsWith("refs/heads/")
  )
    conflict();
  const lease = await readActiveDeliveryLease(db, body.hostId);
  if (
    !lease ||
    lease.storeId !== intent.expectedStoreId ||
    ![
      "disposeProjectCheckout",
      "project.managed-git.v1",
      "capacity.local-claims.v1",
    ].every((op) => lease.effectiveOperations.includes(op))
  )
    conflict();
  const [last] = await db
    .select()
    .from(ops)
    .where(
      and(
        eq(ops.projectId, projectId),
        eq(ops.checkoutGeneration, body.checkoutGeneration),
      ),
    )
    .orderBy(sql`(${ops.requestPayload}->>'fence')::bigint DESC NULLS LAST`)
    .limit(1);
  if (
    last?.id !== body.reviewId ||
    !last.retiredAt ||
    last.hostStoreId !== lease.storeId
  )
    conflict();
  const review = await readManagedRemote(db, owner, last.id);
  if (
    review.action !== "inspect" ||
    review.hostId !== body.hostId ||
    review.remoteId !== "origin" ||
    !review.clean ||
    review.observed !== review.head ||
    review.snapshot !== body.snapshot ||
    review.grantRevision !== body.grantRevision ||
    review.sourceRevision !== body.sourceRevision
  )
    conflict();
  return {
    completed: false as const,
    intent,
    review,
    mainBranch: preview.ref.slice("refs/heads/".length),
    sourceRevision: current.executionHostSourceRevision,
  };
}

export async function replaceProjectSource(
  db: Db,
  owner: Owner,
  input: unknown,
): Promise<string> {
  const parsed = replacement.safeParse(input);
  if (!parsed.success)
    throw new MaisterError(
      "CONFIG",
      "Expected an origin inspection and reviewed replacement source",
      { details: { reason: "invalid_project_request" } },
    );
  const body = parsed.data;
  const { projectId, actorId } = owner;
  const authorityDigest = workspaceEvidenceDigest([
    "replace-source.v1",
    projectId,
    actorId,
    body,
  ]);
  const reserved = await db.transaction(async (tx) => {
    const check = await lockedDecision(tx, owner, body, authorityDigest);
    if (check.completed) return check;
    return {
      completed: false as const,
      id: await queueInspection(tx, check.intent, {
        confirmationDigest: authorityDigest,
      }),
    };
  });
  if (reserved.completed) return reserved.id;
  await reconcileProjectOperation(db, reserved.id);
  const id = await db.transaction(async (tx) => {
    const check = await lockedDecision(tx, owner, body, authorityDigest);
    if (check.completed) return check.id;
    const { intent, review, mainBranch, sourceRevision } = check;
    const now = await databaseNow(tx);
    const [confirmed] = await tx
      .select()
      .from(ops)
      .where(eq(ops.id, reserved.id))
      .for("share");
    if (
      !confirmed ||
      confirmed.registrationIntentId !== intent.id ||
      confirmed.scopedKey !== confirmationKey(intent, authorityDigest) ||
      confirmed.deadlineAt <= now
    )
      conflict();
    if (confirmed.state !== "succeeded")
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Waiting for source confirmation",
        { details: { reason: "project_operation_busy" } },
      );
    await activeInspection(tx, confirmed);
    const deadlineAt = new Date(now.getTime() + 86_400_000);
    const data = {
      operationId: randomUUID(),
      authorityDigest,
      projectId,
      hostId: body.hostId,
      storeId: intent.expectedStoreId,
      deadline: deadlineAt.toISOString(),
      grantRevision: body.grantRevision,
      sourceRevision: body.sourceRevision,
      checkoutGeneration: body.checkoutGeneration,
      fence: review.fence + 1,
      quiescenceId: review.operationId,
      preservationDigest: review.snapshot,
    };
    const payload = readProjectDisposal({
      ...data,
      requestDigest: disposalDigest(data),
    });
    await tx.insert(ops).values({
      id: data.operationId,
      projectId,
      scopedKey: body.decisionId,
      purpose: "checkout_disposal",
      actorUserId: actorId,
      executionHostId: data.hostId,
      hostStoreId: data.storeId,
      grantRevision: BigInt(data.grantRevision),
      sourceRevision,
      checkoutGeneration: data.checkoutGeneration,
      requestDigest: payload.requestDigest,
      requestPayload: payload,
      state: "queued",
      maxAttempts: 12,
      nextAttemptAt: now,
      deadlineAt,
    });
    // The source trigger revokes every old grant and drops readiness in this transaction.
    await tx
      .update(projects)
      .set({
        repoUrl: intent.locator,
        sourceLocatorDigest: intent.locatorDigest,
        mainBranch,
        provider: detectProvider(intent.locator),
        executionHostAutoPlacement: false,
        defaultExecutionHostId: null,
        managedCheckoutGeneration: body.checkoutGeneration + 1,
      })
      .where(eq(projects.id, projectId));
    // Consume the discovery without registering its reserved project.
    await tx
      .update(intents)
      .set({ state: "cancelled", manifestSnapshot: null, updatedAt: now })
      .where(eq(intents.id, intent.id));
    return payload.operationId;
  });
  log.info(
    {
      projectId,
      operationId: id,
      from: body.sourceRevision,
      to: String(BigInt(body.sourceRevision) + 1n),
      hostId: body.hostId,
    },
    "verified replacement source and scheduled original checkout disposal",
  );
  return id;
}
