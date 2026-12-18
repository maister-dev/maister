import "server-only";

import type { Db } from "@/lib/execution-host/db";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";
import {
  flows,
  projectFlowLinkPublications as links,
  projects,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

const log = pino({ name: "host-flow-projections" });

export async function refreshBoundFlowProjections(
  tx: Db,
  projectId: string,
): Promise<void> {
  const rows = await tx
    .select({ ref: flows.flowRefId })
    .from(flows)
    .where(eq(flows.projectId, projectId));
  if (rows.length)
    await queueHostFlowProjections(
      tx,
      randomUUID(),
      projectId,
      rows.map(({ ref }) => ref),
    );
}

/** Serialize with attach, compensation, enablement and detach. Keep the high
 * water mark even after a detached target goes offline or its grant expires. */
export async function queueHostFlowProjections(
  tx: Db,
  parent: string,
  projectId: string,
  refs: readonly string[],
): Promise<void> {
  const [project] = await tx
    .select({ root: projects.repoPath })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("update");
  if (!project || project.root !== null)
    throw new MaisterError(
      "PRECONDITION",
      "Expected a remote project for Flow projection",
    );
  const created = await tx.execute(sql`
    WITH requested AS (SELECT DISTINCT unnest(ARRAY[${sql.join(
      refs.map((ref) => sql`${ref}`),
      sql`,`,
    )}]::text[]) AS ref),
    current_targets AS (
      SELECT g.host_id,e.store_id FROM execution_host_project_grants g
      JOIN execution_host_enrollments e USING (host_id)
      WHERE g.project_id=${projectId} AND g.revoked_at IS NULL AND e.credential_revoked_at IS NULL
    ), targets AS (
      SELECT r.ref,t.host_id,t.store_id FROM requested r CROSS JOIN current_targets t
      UNION
      SELECT l.flow_ref_id,l.execution_host_id,l.host_store_id
      FROM project_flow_link_publications l JOIN requested r ON r.ref=l.flow_ref_id
      WHERE l.project_id=${projectId} AND l.target_kind='host_managed'
    )
    INSERT INTO project_flow_link_publications(operation_id,parent_operation_id,project_id,flow_ref_id,
      target_kind,execution_host_id,host_store_id,projection_revision,action,pin_digest)
    SELECT gen_random_uuid()::text,${parent},${projectId},t.ref,'host_managed',t.host_id,t.store_id,
      COALESCE(prior.projection_revision,0)+1,
      CASE WHEN c.host_id IS NOT NULL AND f.id IS NOT NULL AND f.enablement_state <> 'Disabled'
        THEN 'publish' ELSE 'detach' END,
      encode(sha256(convert_to(jsonb_build_array(t.ref, f.enabled_revision_id, f.revision, f.enablement_state)::text,'UTF8')),'hex')
    FROM targets t LEFT JOIN current_targets c USING(host_id,store_id)
    LEFT JOIN flows f ON f.project_id=${projectId} AND f.flow_ref_id=t.ref
    LEFT JOIN LATERAL (
      SELECT projection_revision FROM project_flow_link_publications p WHERE p.project_id=${projectId}
        AND p.target_kind='host_managed' AND p.flow_ref_id=t.ref
        AND p.execution_host_id=t.host_id AND p.host_store_id=t.store_id
      ORDER BY projection_revision DESC LIMIT 1
    ) prior ON true
    ON CONFLICT (parent_operation_id,flow_ref_id,execution_host_id,host_store_id)
      WHERE target_kind='host_managed' DO NOTHING
    RETURNING operation_id,flow_ref_id,execution_host_id,projection_revision,action
  `);
  if (!created.rowCount) return;
  await tx.execute(sql`
    UPDATE project_flow_link_publications old SET settled_at=clock_timestamp(),reason='superseded'
    FROM project_flow_link_publications fresh
    WHERE fresh.parent_operation_id=${parent} AND fresh.project_id=${projectId}
      AND old.project_id=fresh.project_id AND old.flow_ref_id=fresh.flow_ref_id
      AND old.execution_host_id=fresh.execution_host_id AND old.host_store_id=fresh.host_store_id
      AND old.projection_revision<fresh.projection_revision AND old.settled_at IS NULL AND old.host_operation_id IS NULL
  `);
  for (const row of created.rows)
    log.info({ projectId, parent, ...row }, "queued host Flow projection");
}

/** Addressed workloads consume the frozen Flow asset object in the assigned
 * workspace. There is no mutable project symlink to install or reclaim. */
export async function settleSealedFlowProjection(
  tx: Db,
  job: typeof links.$inferSelect,
): Promise<void> {
  if (job.hostOperationId !== null)
    throw new MaisterError(
      "PRECONDITION",
      "A physical projection needs its host receipt",
    );
  const updated = await tx
    .update(links)
    .set({ settledAt: sql`clock_timestamp()`, reason: "sealed_assets" })
    .where(
      and(
        eq(links.operationId, job.operationId),
        eq(links.flowRefId, job.flowRefId),
        eq(links.projectionRevision, job.projectionRevision),
        isNull(links.settledAt),
        isNull(links.hostOperationId),
      ),
    )
    .returning({ id: links.operationId });
  if (updated.length)
    log.info(
      {
        projectId: job.projectId,
        flowRefId: job.flowRefId,
        hostId: job.executionHostId,
        revision: String(job.projectionRevision),
        action: job.action,
      },
      "resolved Flow projection through pinned workspace assets",
    );
}
