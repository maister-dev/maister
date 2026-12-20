import "server-only";
import type { SessionUser } from "@/lib/authz";
import type { SpaceDb, SpaceReferenceAccessInput } from "./access";
import type { SpaceProof } from "./external-authority";
import type { TokenActor } from "@/lib/tokens/verify";

import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { evaluateSpaceReferenceAccess, spaceNotFound } from "./access";
import { lockRelationProjects } from "./confirm";

import { spaceReferences, taskRelations, tasks } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";

export async function relationTasks(
  tx: SpaceDb,
  userId: string,
  spaceId: string,
  ids: string[],
) {
  const rows = await tx
    .select({ id: tasks.id, projectId: tasks.projectId })
    .from(tasks)
    .where(inArray(tasks.id, ids));

  if (rows.length !== 2 || rows[0].projectId === rows[1].projectId)
    throw spaceNotFound();
  await lockRelationProjects(
    tx,
    userId,
    spaceId,
    new Map(
      rows.map((r) => [r.projectId, new Set(["manageTaskRelations" as const])]),
    ),
  );
  const current = await tx
    .select({
      id: tasks.id,
      revision: tasks.revision,
      projectId: tasks.projectId,
      status: tasks.status,
    })
    .from(tasks)
    .where(inArray(tasks.id, ids))
    .orderBy(asc(tasks.id))
    .for("share");

  if (
    current.length !== 2 ||
    !current.every((r) =>
      rows.some((a) => a.id === r.id && a.projectId === r.projectId),
    )
  )
    throw spaceNotFound();

  return current;
}
export async function relationTarget(
  tx: SpaceDb,
  userId: string,
  spaceId: string,
  input: { fromTaskId: string; toTaskId: string } | { targetId: string },
) {
  const [edge] =
    "targetId" in input
      ? await tx
          .select()
          .from(taskRelations)
          .where(
            and(
              eq(taskRelations.id, input.targetId),
              eq(taskRelations.spaceId, spaceId),
            ),
          )
          .for("update")
      : [input];

  if (!edge || ("initiativeId" in edge && edge.initiativeId))
    throw spaceNotFound();
  const endpoints = [edge.fromTaskId, edge.toTaskId];
  const state = await relationTasks(tx, userId, spaceId, endpoints);

  return { state, proof: { spaceId, projects: [], endpoints } };
}

export async function referenceTarget(
  tx: SpaceDb,
  user: SessionUser,
  actor: TokenActor,
  spaceId: string,
  input: {
    targetId: string;
    refKind?: SpaceReferenceAccessInput["refKind"];
    projectId?: string | null;
    targetRevision?: number | null;
  },
  options?: { mode?: "write" | "receipt" },
) {
  const [ref] = input.refKind
    ? [
        {
          refKind: input.refKind,
          targetId: input.targetId.trim(),
          projectId: input.projectId ?? null,
          targetRevision: input.targetRevision ?? null,
        },
      ]
    : await tx
        .select()
        .from(spaceReferences)
        .where(
          and(
            eq(spaceReferences.id, input.targetId),
            eq(spaceReferences.spaceId, spaceId),
          ),
        )
        .for("share");

  if (!ref) throw spaceNotFound();
  const proof: SpaceProof = { spaceId, projects: [] };

  if (ref.refKind === "external") {
    if (!(await evaluateSpaceReferenceAccess(tx, user, ref, actor.tokenId)))
      throw spaceNotFound();

    return { state: ref, proof };
  }
  const id = ref.targetId;
  const result = await tx.execute<{
    project_id: string | null;
    version: string;
    revision: number | null;
    digest?: string;
  }>(
    ref.refKind === "task"
      ? sql`SELECT project_id,xmin::text version,revision FROM tasks WHERE id=${id} FOR SHARE`
      : ref.refKind === "knowledge"
        ? sql`SELECT project_id,xmin::text version,current_revision revision FROM brain_items WHERE id=${id} FOR SHARE`
        : ref.refKind === "discussion"
          ? sql`SELECT project_id,xmin::text version,NULL revision FROM runs WHERE id=${id} FOR SHARE`
          : sql`SELECT r.project_id,r.xmin::text||':'||a.xmin::text version,a.revision,a.content_digest digest FROM product_artifact_revisions a JOIN runs r ON r.id=a.run_id WHERE a.id=${id} FOR SHARE OF r,a`,
  );
  const state = result.rows[0];

  if (
    !state ||
    !(await evaluateSpaceReferenceAccess(tx, user, ref, actor.tokenId))
  )
    throw spaceNotFound();
  if (
    state.project_id &&
    !(await lockProjectWriteGrant(tx, state.project_id, user.id, [
      ref.refKind === "task" ? "readBoard" : "readRepoFiles",
    ]))
  )
    throw spaceNotFound();
  const isReceipt = options?.mode === "receipt";

  if (
    !isReceipt &&
    ref.refKind === "task" &&
    input.targetRevision != null &&
    input.targetRevision !== state.revision
  )
    throw new MaisterError("CONFLICT", "Review the current task revision");
  if (
    !isReceipt &&
    state.digest &&
    "targetDigest" in input &&
    input.targetDigest &&
    input.targetDigest !== state.digest
  )
    throw new MaisterError("CONFLICT", "Review the current artifact");
  proof.reference = {
    refKind: ref.refKind,
    targetId: id,
    projectId: ref.projectId,
    targetRevision: ref.targetRevision,
  };

  return { state, proof };
}

export async function listReferences(
  tx: SpaceDb,
  user: SessionUser,
  actor: TokenActor,
  spaceId: string,
  revision: number,
) {
  const rows = await tx
    .select()
    .from(spaceReferences)
    .where(eq(spaceReferences.spaceId, spaceId))
    .orderBy(asc(spaceReferences.id));
  const items = [];

  for (const ref of rows) {
    if (await evaluateSpaceReferenceAccess(tx, user, ref, actor.tokenId))
      items.push({
        id: ref.id,
        label: ref.refKind,
        revision,
        refKind: ref.refKind,
        targetId: ref.targetId,
        ...(ref.projectId ? { projectId: ref.projectId } : {}),
        ...(ref.targetRevision ? { targetRevision: ref.targetRevision } : {}),
      });
  }

  return items;
}
export async function listRelations(
  tx: SpaceDb,
  user: SessionUser,
  spaceId: string,
  revision: number,
) {
  const rows = await tx.execute<{
    id: string;
    kind: string;
    from_task_id: string;
    to_task_id: string;
  }>(sql`
 SELECT e.id,e.kind,e.from_task_id,e.to_task_id FROM task_relations e
 WHERE e.space_id=${spaceId} AND e.initiative_id IS NULL AND
 (SELECT count(*) FROM tasks t JOIN projects p ON p.id=t.project_id AND p.archived_at IS NULL
 JOIN space_projects sp ON sp.space_id=e.space_id AND sp.project_id=t.project_id AND sp.status='active'
 WHERE t.id IN (e.from_task_id,e.to_task_id) AND
 (${user.role === "admin"} OR EXISTS(SELECT 1 FROM project_members pm WHERE pm.project_id=t.project_id AND pm.user_id=${user.id})))=2 ORDER BY e.id`);

  return rows.rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    label: r.kind,
    revision,
    fromTaskId: r.from_task_id,
    toTaskId: r.to_task_id,
  }));
}
