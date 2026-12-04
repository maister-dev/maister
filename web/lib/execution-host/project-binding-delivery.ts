import "server-only";

import type {
  ExecutionHostBindingControl,
  ExecutionHostBindingRelay,
} from "../../../runtime/execution-host-control";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
  executionHostEnrollments,
  executionHostProjectGrants,
  executionHostProjectOffers,
  projects,
  users,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError } from "@/lib/errors";
import { takeSchedulerLock } from "@/lib/scheduler";
import { databaseNow } from "./enrollment/invitations";
import { readActiveDeliveryLease } from "./enrollment/session-lease";
import { bindingDigest, projectSource } from "./project-bindings";

const resultSchema = z.strictObject({
  action: z.enum(["install", "remove"]),
  projectId: z.string(),
  repositoryId: z.string(),
  revision: z.string(),
  digest: z.string(),
  outcome: z.enum(["applied", "replayed"]),
});

function bindingUnavailable(message: string): MaisterError {
  return new MaisterError("PRECONDITION", message, {
    details: { reason: "project_binding_changed" },
  });
}

export async function bindingControl(
  db: Db,
  hostId: string,
  request: ExecutionHostBindingRelay,
): Promise<ExecutionHostBindingControl> {
  const [projectId, expectedRevision] = request.arguments;
  const [current] = await db
    .select({
      grant: executionHostProjectGrants,
      project: projects,
      ownerId: executionHostEnrollments.ownerUserId,
      credentialRevokedAt: executionHostEnrollments.credentialRevokedAt,
      ownerStatus: users.accountStatus,
      offer: executionHostProjectOffers,
    })
    .from(executionHostProjectGrants)
    .innerJoin(projects, eq(projects.id, executionHostProjectGrants.projectId))
    .innerJoin(
      executionHostEnrollments,
      eq(executionHostEnrollments.hostId, executionHostProjectGrants.hostId),
    )
    .leftJoin(users, eq(users.id, executionHostEnrollments.ownerUserId))
    .leftJoin(
      executionHostProjectOffers,
      and(
        eq(executionHostProjectOffers.hostId, executionHostProjectGrants.hostId),
        eq(executionHostProjectOffers.projectId, projectId),
        eq(executionHostProjectOffers.revision, executionHostProjectGrants.offerRevision),
      ),
    )
    .where(
      and(
        eq(executionHostProjectGrants.hostId, hostId),
        eq(executionHostProjectGrants.projectId, projectId),
      ),
    )
    .orderBy(desc(executionHostProjectGrants.revision))
    .limit(1);
  if (!current || current.grant.revision.toString() !== expectedRevision)
    throw bindingUnavailable("The approved repository binding was replaced");
  const { grant, project, ownerId, ownerStatus, offer, credentialRevokedAt } = current;
  const scope = {
    projectId,
    repositoryId: grant.repositoryId,
    revision: expectedRevision,
    digest: grant.bindingDigest,
  };
  const source = projectSource(project);
  const { locator, branch } = source;
  const install =
    !grant.revokedAt &&
    !credentialRevokedAt &&
    !project.archivedAt &&
    (ownerId === null || (ownerStatus === "active" && offer?.withdrawnAt === null)) &&
    locator !== null &&
    branch !== null &&
    grant.repositoryId === source.repositoryId &&
    grant.sourceRevision === source.sourceRevision &&
    grant.bindingDigest === bindingDigest(project, hostId, grant.offerRevision?.toString() ?? null);
  return {
    operation: "applyProjectBinding",
    arguments: [
      install
        ? {
            kind: "install",
            ...scope,
            sourceRevision: source.sourceRevision,
            locator,
            ref: branch,
          }
        : { kind: "remove", ...scope },
    ],
  };
}

export async function acknowledgeBinding(
  db: Db,
  lease: ActiveDeliveryLease,
  request: ExecutionHostBindingRelay,
  result: ExecutionHostReadResult,
): Promise<void> {
  const [projectId, revision] = request.arguments;
  const parsed = resultSchema.safeParse(result.body);
  if (
    result.status !== 200 ||
    !parsed.success ||
    parsed.data.projectId !== projectId ||
    parsed.data.revision !== revision
  )
    throw bindingUnavailable("The workload did not acknowledge the approved binding");
  await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await tx.select({ id: projects.id }).from(projects)
      .where(eq(projects.id, projectId)).for("share");
    await tx.select({ hostId: executionHostEnrollments.hostId }).from(executionHostEnrollments)
      .where(eq(executionHostEnrollments.hostId, lease.hostId)).for("update");
    const current = await readActiveDeliveryLease(tx, lease.hostId);
    if (!current || current.sessionId !== lease.sessionId || current.generation !== lease.generation)
      throw bindingUnavailable("The host changed its delivery connection");
    const { arguments: [update] } = await bindingControl(tx, lease.hostId, request);
    if (
      parsed.data.action !== update.kind ||
      parsed.data.repositoryId !== update.repositoryId ||
      parsed.data.digest !== update.digest
    )
      throw bindingUnavailable("The workload acknowledged different repository evidence");
    const now = await databaseNow(tx);
    await declareStageDHostRegistryWriter(tx);
    await tx
      .update(executionHostProjectGrants)
      .set({
        bindingAckGeneration: lease.generation,
        bindingAckAction: update.kind,
        ...(update.kind === "install"
          ? { appliedAt: sql`COALESCE(${executionHostProjectGrants.appliedAt}, ${now})` }
          : { revokedAt: sql`COALESCE(${executionHostProjectGrants.revokedAt}, ${now})` }),
      })
      .where(and(
        eq(executionHostProjectGrants.hostId, lease.hostId),
        eq(executionHostProjectGrants.projectId, projectId),
        eq(executionHostProjectGrants.revision, BigInt(revision)),
      ));
  });
}

export async function pendingBindings(
  db: Db,
  lease: ActiveDeliveryLease,
): Promise<ExecutionHostBindingRelay[]> {
  const { rows } = await db.execute<{ project_id: string; revision: string }>(sql`
    WITH latest AS (
      SELECT DISTINCT ON (project_id) *
      FROM execution_host_project_grants
      WHERE host_id = ${lease.hostId}
      ORDER BY project_id, revision DESC
    )
    SELECT latest.project_id, latest.revision::text AS revision
    FROM latest JOIN projects project ON project.id = latest.project_id
    WHERE latest.binding_ack_generation IS DISTINCT FROM ${lease.generation.toString()}::bigint
      OR (latest.binding_ack_action = 'install' AND
        (latest.revoked_at IS NOT NULL OR project.archived_at IS NOT NULL
          OR project.execution_host_source_revision::text <> latest.source_revision))
    ORDER BY latest.project_id LIMIT 4
  `);
  return rows.map((row) => ({
    operation: "applyProjectBinding",
    arguments: [row.project_id, row.revision],
  }));
}

export async function requireAppliedProjectBinding(
  db: Db,
  hostId: string,
  repositoryId: string,
) {
  const [grant] = await db
    .select({
      projectId: executionHostProjectGrants.projectId,
      revision: executionHostProjectGrants.revision,
      generation: executionHostProjectGrants.bindingAckGeneration,
    })
    .from(executionHostProjectGrants)
    .where(and(
      eq(executionHostProjectGrants.hostId, hostId),
      eq(executionHostProjectGrants.repositoryId, repositoryId),
      isNull(executionHostProjectGrants.revokedAt),
      eq(executionHostProjectGrants.bindingAckAction, "install"),
    ))
    .limit(1);
  const lease = grant ? await readActiveDeliveryLease(db, hostId) : undefined;
  if (grant && lease?.generation === grant.generation) {
    const control = await bindingControl(db, hostId, {
      operation: "applyProjectBinding",
      arguments: [grant.projectId, grant.revision.toString()],
    });
    const [update] = control.arguments;
    if (update.kind === "install") return update;
  }
  throw new MaisterError("UNAUTHORIZED", "The host needs an applied grant for this repository", {
    details: { reason: "project_binding_required" },
  });
}
