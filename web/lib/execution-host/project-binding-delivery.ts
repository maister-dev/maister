import "server-only";

import type {
  ExecutionHostBindingRelay,
} from "../../../runtime/execution-host-control";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";

import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import {
  executionHostEnrollments,
  executionHostProjectGrants,
  projects,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { databaseNow } from "./enrollment/invitations";
import { readActiveDeliveryLease } from "./enrollment/session-lease";
import { bindingControl, bindingUnavailable } from "./project-binding-authority";

export { bindingControl, requireAppliedProjectBinding } from "./project-binding-authority";

const resultSchema = z.strictObject({
  action: z.enum(["install", "remove"]),
  projectId: z.string(),
  repositoryId: z.string(),
  revision: z.string(),
  digest: z.string(),
  outcome: z.enum(["applied", "replayed"]),
});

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
