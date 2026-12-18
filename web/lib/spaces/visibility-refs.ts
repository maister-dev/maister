import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { SpaceDb } from "./access";
import type { SpaceDiscussionVisibilityRef } from "./types";

import { eq, sql } from "drizzle-orm";

import { evaluateSpaceReferenceAccess, hasProjectActionInTx } from "./access";
import { spaceUuidSchema } from "./schemas";

import { authorizeSourceRestrictions } from "@/lib/brain/knowledge-restrictions";
import { spaceReferences } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";

function parsePositiveIntRevision(value: string | null): number | null {
  if (value === null || !/^[1-9][0-9]*$/.test(value)) {
    return null;
  }

  const parsed = Number.parseInt(value, 10);

  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

export async function evaluateVisibilityRefForViewer(
  tx: SpaceDb,
  viewer: Pick<SessionUser, "id" | "role"> & { knowledgeTokenId?: string },
  ref: SpaceDiscussionVisibilityRef,
): Promise<boolean> {
  if (ref.sourceKind === "board") {
    if (!ref.projectId) return false;

    return hasProjectActionInTx(tx, ref.projectId, viewer, ["readBoard"]);
  }

  if (ref.sourceKind === "repo_file") {
    if (!ref.projectId) return false;

    return hasProjectActionInTx(tx, ref.projectId, viewer, ["readRepoFiles"]);
  }

  if (ref.sourceKind === "brain") {
    const revision = parsePositiveIntRevision(ref.sourceRevision);

    if (revision === null) return false;
    if (
      ref.restrictionClass === "knowledge_read" &&
      (!ref.projectId || !ref.knowledgeRestrictions)
    )
      return false;

    const canRead = await evaluateSpaceReferenceAccess(
      tx,
      viewer,
      {
        refKind: "knowledge",
        projectId: ref.projectId,
        targetId: ref.sourceId,
        targetRevision: revision,
      },
      viewer.knowledgeTokenId,
    );

    if (!canRead || !ref.knowledgeRestrictions) return canRead;

    try {
      await authorizeSourceRestrictions(
        tx,
        viewer.knowledgeTokenId
          ? { kind: "token", tokenId: viewer.knowledgeTokenId }
          : { kind: "user", userId: viewer.id },
        ref.knowledgeRestrictions,
        {
          visited: [],
          remaining: 256,
        },
      );

      return true;
    } catch (error) {
      if (
        isMaisterError(error) &&
        (error.code === "PRECONDITION" || error.code === "UNAUTHORIZED")
      )
        return false;
      throw error;
    }
  }

  if (ref.sourceKind === "company_knowledge") {
    if (ref.projectId !== null) return false;

    const revision = parsePositiveIntRevision(ref.sourceRevision);

    if (revision === null) return false;
    if (!ref.knowledgeRestrictions || ref.knowledgeRestrictions.length === 0)
      return false;

    const ownerCheck = await tx.execute(
      sql`SELECT project_id, company_id FROM brain_items WHERE id = ${ref.sourceId} LIMIT 1`,
    );
    const ownerRow = ownerCheck.rows[0];

    if (
      !ownerRow ||
      ownerRow.project_id !== null ||
      typeof ownerRow.company_id !== "string"
    )
      return false;

    const canRead = await evaluateSpaceReferenceAccess(
      tx,
      viewer,
      {
        refKind: "knowledge",
        projectId: null,
        targetId: ref.sourceId,
        targetRevision: revision,
      },
      viewer.knowledgeTokenId,
    );

    if (!canRead) return false;

    try {
      await authorizeSourceRestrictions(
        tx,
        viewer.knowledgeTokenId
          ? { kind: "token", tokenId: viewer.knowledgeTokenId }
          : { kind: "user", userId: viewer.id },
        ref.knowledgeRestrictions,
        {
          visited: [],
          remaining: 256,
        },
      );

      return true;
    } catch (error) {
      if (
        isMaisterError(error) &&
        (error.code === "PRECONDITION" || error.code === "UNAUTHORIZED")
      )
        return false;
      throw error;
    }
  }

  if (ref.sourceKind === "artifact") {
    return evaluateSpaceReferenceAccess(
      tx,
      viewer,
      {
        refKind: "artifact",
        projectId: ref.projectId,
        targetId: ref.sourceId,
        targetRevision: parsePositiveIntRevision(ref.sourceRevision),
      },
      viewer.knowledgeTokenId,
    );
  }

  if (ref.sourceKind === "discussion") {
    // These legacy captures cannot establish the sources of the reply.
    if (
      ref.restrictionClass === "discussion_member" ||
      ref.restrictionClass === "unknown_folder_sources"
    )
      return false;

    return evaluateSpaceReferenceAccess(
      tx,
      viewer,
      {
        refKind: "discussion",
        projectId: ref.projectId,
        targetId: ref.sourceId,
        targetRevision: null,
      },
      viewer.knowledgeTokenId,
    );
  }

  // ref.sourceKind === "reference"
  if (spaceUuidSchema.safeParse(ref.sourceId).success) {
    const [spaceRef] = await tx
      .select()
      .from(spaceReferences)
      .where(eq(spaceReferences.id, ref.sourceId));

    if (spaceRef) {
      return evaluateSpaceReferenceAccess(
        tx,
        viewer,
        {
          refKind: spaceRef.refKind,
          projectId: spaceRef.projectId,
          targetId: spaceRef.targetId,
          targetRevision: spaceRef.targetRevision,
        },
        viewer.knowledgeTokenId,
      );
    }
  }

  return false;
}

export function deriveVisibilityRefs(
  sources: readonly (SpaceDiscussionVisibilityRef & { disclosed: boolean })[],
): SpaceDiscussionVisibilityRef[] {
  const refs = new Map<string, SpaceDiscussionVisibilityRef>();

  for (const source of sources) {
    if (!source.disclosed) continue;

    const {
      sourceKind,
      projectId,
      sourceId,
      sourceRevision,
      restrictionClass,
      knowledgeRestrictions,
    } = source;
    const key = JSON.stringify([
      sourceKind,
      projectId,
      sourceId,
      sourceRevision,
      restrictionClass,
      knowledgeRestrictions,
    ]);

    refs.set(key, {
      sourceKind,
      projectId,
      sourceId,
      sourceRevision,
      restrictionClass,
      knowledgeRestrictions: knowledgeRestrictions ?? undefined,
    });
  }

  return [...refs.keys()].sort().map((key) => refs.get(key)!);
}
