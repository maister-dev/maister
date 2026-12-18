import "server-only";

import type { TokenActor } from "@/lib/tokens/verify";
import type { SpaceDb } from "./access";
import type { SpaceDetail, SpaceProjectSummary } from "./types";

import { asc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { assertActiveSpaceActorInTx } from "./access";
import { listRelations, listReferences } from "./external-relations";
import { spaceJson } from "./http";
import { initiativePage } from "./initiatives";
import { getSpaceOverview } from "./overview";
import { getSpace, listSpaces } from "./store";
import { lockSpaceToken } from "./external-authority";

import { spaceMembers, users } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  issueCursor,
  readCursor,
  snapshotRetention,
  resyncRequired,
} from "@/lib/tokens/snapshot-cursor";

export function projects(items: SpaceProjectSummary[]) {
  return items
    .filter((p) => p.status === "active")
    .map((p) => ({
      id: p.projectId,
      projectId: p.projectId,
      label: p.name,
      revision: p.addedInGeneration,
    }));
}
function view(space: SpaceDetail, scopes: readonly string[], userId: string) {
  const allowedActions: string[] = [];

  if (space.ownerFrozen) allowedActions.push("open_web");
  if (
    !space.ownerFrozen &&
    space.status === "retired" &&
    space.members.some((m) => m.userId === userId && m.role === "owner") &&
    scopes.includes("spaces:manage")
  )
    allowedActions.push("restore");
  if (space.canEdit) {
    if (scopes.includes("spaces:manage"))
      allowedActions.push("rename", "retire");
    if (scopes.includes("spaces:members")) allowedActions.push("members");
    if (scopes.includes("spaces:projects")) allowedActions.push("projects");
  }

  return {
    spaceId: space.id,
    name: space.name,
    slug: space.slug,
    state: space.status,
    revision: space.revision,
    ownerFrozen: space.ownerFrozen,
    scopeGeneration: space.scopeGeneration,
    allowedActions,
    projects: projects(space.projects),
  };
}

export const pageParams = {
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(2048).optional(),
};
export function queryInput(request: Request) {
  const params = new URL(request.url).searchParams;

  if (new Set(params.keys()).size !== params.size)
    throw new MaisterError("CONFIG", "Duplicate query parameter");

  return Object.fromEntries(params);
}
export async function spaceCatalog(
  tx: SpaceDb,
  actor: TokenActor,
  request: Request,
  action:
    | "list"
    | "get"
    | "overview"
    | "members"
    | "projects"
    | "references"
    | "relations",
  spaceId: string,
) {
  const { userId, scopes } = await lockSpaceToken(tx, actor, "spaces:read");
  const user = await assertActiveSpaceActorInTx(tx, userId);

  if (action === "list") {
    const { q, limit, cursor } = z
      .strictObject({
        ...pageParams,
        q: z.string().trim().min(1).max(120).optional(),
      })
      .parse(queryInput(request));
    const scope = { userId, token: actor.tokenId, q, limit };
    const position = cursor ? readCursor("spaces", scope, cursor) : null;
    const result =
      await tx.execute(sql`SELECT s.id,s.revision,s.scope_generation,s.updated_at,m.role,
 (SELECT jsonb_agg(jsonb_build_array(p.id,p.name,p.slug) ORDER BY p.id)
 FROM space_projects sp JOIN projects p ON p.id=sp.project_id AND p.archived_at IS NULL
 WHERE sp.space_id=s.id AND sp.status='active'
 AND (${user.role === "admin"} OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=p.id AND pm.user_id=${userId}))) projects
 FROM spaces s JOIN space_members m ON m.space_id=s.id AND m.user_id=${userId} ORDER BY s.id`);
    const version = contentDigest(result.rows);

    if (cursor && position?.version !== version) return resyncRequired();
    const page = await listSpaces(tx, user, {
      limit,
      q,
      cursor: position?.anchor,
    });

    return spaceJson({
      items: page.items.map((item) => view(item, scopes, userId)),
      ...(page.nextCursor
        ? {
            nextCursor: issueCursor("spaces", scope, {
              version,
              anchor: page.nextCursor,
              expiresAt: position?.expiresAt ?? Date.now() + snapshotRetention,
            }),
          }
        : {}),
    });
  }
  const space = await getSpace(tx, user, spaceId);

  if (action === "references")
    return itemPage(
      request,
      actor,
      await listReferences(tx, user, actor, spaceId, space.revision),
    );
  if (action === "relations")
    return itemPage(
      request,
      actor,
      await listRelations(tx, user, spaceId, space.revision),
    );
  if (action === "members" || action === "projects") {
    const items =
      action === "members"
        ? (
            await tx
              .select({
                id: users.id,
                name: users.name,
                role: spaceMembers.role,
              })
              .from(spaceMembers)
              .innerJoin(users, eq(users.id, spaceMembers.userId))
              .where(eq(spaceMembers.spaceId, spaceId))
              .orderBy(asc(spaceMembers.userId))
          ).map((m) => ({
            id: m.id,
            label: m.name?.trim().slice(0, 512) || m.id,
            role: m.role,
            revision: space.revision,
          }))
        : projects(space.projects);

    return itemPage(request, actor, items);
  }
  z.strictObject({}).parse(queryInput(request));
  if (action === "overview") {
    const overview = await getSpaceOverview(tx, user, spaceId, {
      groupBy: "project",
      limit: 100,
    });

    return spaceJson({
      spaceId,
      scopeGeneration: space.scopeGeneration,
      projects: projects(overview.standaloneProjects),
      initiatives: scopes.includes("initiatives:read")
        ? (
            await initiativePage(
              tx,
              { ...user, knowledgeTokenId: actor.tokenId },
              scopes,
              spaceId,
              { limit: 100 },
            )
          ).items
        : [],
    });
  }
  const response = spaceJson(view(space, scopes, userId));

  response.headers.set("ETag", '"' + space.revision + '"');

  return response;
}

export function itemPage(
  request: Request,
  actor: TokenActor,
  items: readonly object[],
) {
  const { cursor, limit } = z
    .strictObject(pageParams)
    .parse(queryInput(request));
  const scope = {
    token: actor.tokenId,
    path: new URL(request.url).pathname,
    limit,
  };
  const position = cursor ? readCursor("spaces", scope, cursor) : null;
  const version = contentDigest(items);

  if (cursor && position?.version !== version) return resyncRequired();
  const start = Number(position?.anchor ?? 0);

  return spaceJson({
    items: items.slice(start, start + limit),
    ...(items.length > start + limit
      ? {
          nextCursor: issueCursor("spaces", scope, {
            version,
            anchor: String(start + limit),
            expiresAt: position?.expiresAt ?? Date.now() + snapshotRetention,
          }),
        }
      : {}),
  });
}
