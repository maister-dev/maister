import "server-only";
import { managedRemoteDigest } from "../../../runtime/managed-remote";
import { assertAddressedScratchBaseVisible } from "@/lib/scratch-runs/project-git-visibility";
import type { ProjectMutation } from "../../../runtime/execution-host-project-operation";
import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import { and, eq, isNull } from "drizzle-orm";

import {
  projectRemoteTargetDigest,
  readProjectMutation,
  readProjectDisposal,
  isAcquisition,
} from "../../../runtime/execution-host-project-operation";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  projectHostOperations as ops,
  projects,
  executionHostProjectGrants as grants,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { readActiveDeliveryLease } from "./enrollment/session-lease";
import { requireAppliedProjectBinding } from "./project-binding-authority";

type Operation = typeof ops.$inferSelect;
type Owner = Readonly<{ actorId: string; projectId: string }>;
export function conflict(): never {
  throw new MaisterError(
    "CONFLICT",
    "The project operation no longer matches the requested scope",
    { details: { reason: "non_run_operation_conflict" } },
  );
}

export function authorityDigest(
  owner: Owner,
  grantRevision: string,
  sourceRevision: string,
  hostId: string,
  storeId: string,
  checkoutGeneration: number,
): string {
  return workspaceEvidenceDigest([
    "project-authority.v1",
    owner.actorId,
    "remote_mutation",
    owner.projectId,
    grantRevision,
    sourceRevision,
    hostId,
    storeId,
    checkoutGeneration,
  ]);
}

export async function activeFetch(
  db: Db,
  row: Operation,
): Promise<ProjectMutation> {
  const {
    projectId,
    actorUserId: actorId,
    executionHostId: hostId,
    hostStoreId: storeId,
  } = row;
  if (!projectId || !actorId || row.purpose !== "remote_mutation") conflict();
  const request = readProjectMutation(row.requestPayload);
  await assertTaskLaunchUserAuthority(db, projectId, actorId, ["editSettings"]);
  const scope = { db, projectId, viewerUserId: null };
  await assertAddressedScratchBaseVisible({
    ...scope,
    baseBranch: request.branch,
  });
  if ("upstream" in request)
    await assertAddressedScratchBaseVisible({
      ...scope,
      baseBranch: request.upstream,
    });
  const [grant] = await db
    .select({ generation: grants.bindingAckGeneration })
    .from(grants)
    .where(
      and(
        eq(grants.hostId, hostId),
        eq(grants.projectId, projectId),
        eq(grants.revision, BigInt(request.grantRevision)),
        isNull(grants.revokedAt),
      ),
    )
    .for("share");
  if (!grant) conflict();
  const lease = await readActiveDeliveryLease(db, hostId);
  if (!lease || lease.generation !== grant.generation)
    throw new MaisterError(
      "PRECONDITION",
      "Waiting for binding acknowledgement in the current session",
      { details: { reason: "project_binding_required" } },
    );
  const binding = await requireAppliedProjectBinding(db, hostId, projectId);
  const [project] = await db
    .select({ generation: projects.managedCheckoutGeneration })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (
    !project ||
    project.generation !== row.checkoutGeneration ||
    request.projectId !== projectId ||
    request.operationId !== row.id ||
    request.requestDigest !== row.requestDigest ||
    request.hostId !== hostId ||
    request.storeId !== storeId ||
    request.grantRevision !== binding.revision ||
    request.sourceRevision !== binding.sourceRevision ||
    request.deadline !== row.deadlineAt.toISOString() ||
    request.checkoutGeneration !== row.checkoutGeneration ||
    request.decisionId !== row.scopedKey ||
    request.branch !== binding.ref ||
    request.targetDigest !==
      (isAcquisition(request)
        ? projectRemoteTargetDigest(binding.locator, binding.ref)
        : managedRemoteDigest(binding.locator, binding.ref, request)) ||
    request.authorityDigest !==
      authorityDigest(
        { actorId, projectId },
        binding.revision,
        binding.sourceRevision,
        hostId,
        storeId,
        project.generation,
      )
  )
    conflict();
  return request;
}

export async function activeDisposal(
  db: Db,
  row: Operation,
  options?: Readonly<{ settled?: boolean }>,
) {
  const { projectId, actorUserId: actorId } = row;
  if (!projectId || !actorId || row.purpose !== "checkout_disposal") conflict();
  const claim = readProjectDisposal(row.requestPayload);
  if (!options?.settled) {
    await assertTaskLaunchUserAuthority(db, projectId, actorId, [
      "editSettings",
    ]);
  }
  const [current] = await db
    .select({
      generation: projects.managedCheckoutGeneration,
      revision: projects.executionHostSourceRevision,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("share");
  const [review] = await db
    .select()
    .from(ops)
    .where(eq(ops.id, claim.quiescenceId));
  if (
    !current ||
    current.generation <= claim.checkoutGeneration ||
    current.revision <= BigInt(claim.sourceRevision) ||
    claim.projectId !== projectId ||
    claim.hostId !== row.executionHostId ||
    claim.storeId !== row.hostStoreId ||
    claim.operationId !== row.id ||
    claim.requestDigest !== row.requestDigest ||
    claim.deadline !== row.deadlineAt.toISOString() ||
    BigInt(claim.grantRevision) !== row.grantRevision ||
    BigInt(claim.sourceRevision) !== row.sourceRevision ||
    claim.checkoutGeneration !== row.checkoutGeneration ||
    !review?.retiredAt ||
    review.state !== "succeeded" ||
    review.projectId !== projectId ||
    review.actorUserId !== actorId ||
    review.executionHostId !== row.executionHostId ||
    review.hostStoreId !== row.hostStoreId ||
    review.checkoutGeneration !== row.checkoutGeneration ||
    review.grantRevision !== row.grantRevision ||
    review.sourceRevision !== row.sourceRevision ||
    review.purpose !== "remote_mutation" ||
    review.requestPayload.action !== "inspect" ||
    review.requestPayload.remoteId !== "origin" ||
    Number(review.requestPayload.fence) + 1 !== claim.fence
  )
    conflict();
  return claim;
}

export async function currentProjectLease(
  db: Db,
  delivery: Pick<ActiveDeliveryLease, "hostId" | "generation" | "sessionId">,
): Promise<ActiveDeliveryLease> {
  const lease = await readActiveDeliveryLease(db, delivery.hostId);
  if (
    !lease ||
    delivery.sessionId !== lease.sessionId ||
    delivery.generation !== lease.generation
  )
    conflict();
  return lease;
}
