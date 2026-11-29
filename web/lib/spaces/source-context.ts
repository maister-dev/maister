import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { KnowledgeDatabase } from "@/lib/brain/knowledge-access";
import type { SpaceDb } from "./access";
import type {
  SpaceDiscussionSourceKind,
  SpaceDiscussionVisibilityRef,
} from "./types";

import { and, asc, desc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import pino from "pino";

import {
  evaluateSpaceReferenceAccess,
  isProjectVisibleToActorInTx,
} from "./access";
import {
  SPACE_DISCUSSION_MAX_CITATIONS,
  SPACE_LIBRARIAN_CONTEXT_MAX_CHARS,
} from "./types";

import { projectRolesForActions } from "@/lib/authz";
import { searchKnowledge } from "@/lib/brain/knowledge-search";
import { recall } from "@/lib/brain/recall";
import * as schema from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { sha256 } from "@/lib/evaluations/digest";

const log = pino({
  name: "spaces.source-context",
  level: process.env.LOG_LEVEL ?? "info",
});

const {
  projectMembers,
  projects,
  spaceDiscussionMessages,
  spaceDiscussions,
  spaceDiscussionTurnSources,
  spaceMembers,
  spaceProjects,
  spaces,
  tasks,
  users,
} = schema;

export type ObservedTurnSource = {
  projectId: string | null;
  sourceKind: SpaceDiscussionSourceKind;
  sourceId: string;
  sourceRevision: string | null;
  sourceDigest: string | null;
  restrictionClass: string;
  disclosed: boolean;
};

export type GatheredScopedTurnContext = {
  prompt: string;
  observedSources: ObservedTurnSource[];
  visibilityRefs: SpaceDiscussionVisibilityRef[];
  charCount: number;
  truncated: boolean;
};

function sourceAccessRevokedError(
  message = "Source access revoked",
): MaisterError {
  return new MaisterError("CONFLICT", message, {
    details: { reason: "source_access_revoked" },
  });
}

async function hasProjectActions(
  db: SpaceDb,
  projectId: string,
  actor: Pick<SessionUser, "id" | "role">,
  actions: readonly ("readBoard" | "readBrain" | "readRepoFiles")[],
): Promise<boolean> {
  const [project] = await db
    .select({ id: projects.id, archivedAt: projects.archivedAt })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  if (!project || project.archivedAt !== null) return false;
  if (actor.role === "admin") return true;

  const allowedRoles = projectRolesForActions(actions);
  const [member] = await db
    .select({ id: projectMembers.id })
    .from(projectMembers)
    .where(
      and(
        eq(projectMembers.projectId, projectId),
        eq(projectMembers.userId, actor.id),
        inArray(projectMembers.role, allowedRoles),
      ),
    )
    .limit(1);

  return member !== undefined;
}

/**
 * Evaluates whether a single source visibility ref is currently readable by
 * `viewer` using native MAIster authorization predicates (SDS-07).
 */
export async function evaluateVisibilityRefForViewer(
  db: SpaceDb,
  viewer: Pick<SessionUser, "id" | "role">,
  ref: SpaceDiscussionVisibilityRef,
): Promise<boolean> {
  if (ref.sourceKind === "board") {
    if (!ref.projectId) return false;

    return hasProjectActions(db, ref.projectId, viewer, ["readBoard"]);
  }

  if (ref.sourceKind === "repo_file") {
    if (!ref.projectId) return false;

    return hasProjectActions(db, ref.projectId, viewer, ["readRepoFiles"]);
  }

  if (ref.sourceKind === "brain") {
    const parsedRev =
      ref.sourceRevision !== null && /^[1-9][0-9]*$/.test(ref.sourceRevision)
        ? Number.parseInt(ref.sourceRevision, 10)
        : null;

    if (ref.projectId) {
      const canReadBrain = await hasProjectActions(db, ref.projectId, viewer, [
        "readBrain",
      ]);

      if (!canReadBrain) return false;
    }

    return evaluateSpaceReferenceAccess(db, viewer, {
      refKind: "knowledge",
      projectId: ref.projectId,
      targetId: ref.sourceId,
      targetRevision: parsedRev,
    });
  }

  if (ref.sourceKind === "artifact") {
    const parsedRev =
      ref.sourceRevision !== null && /^[1-9][0-9]*$/.test(ref.sourceRevision)
        ? Number.parseInt(ref.sourceRevision, 10)
        : null;

    return evaluateSpaceReferenceAccess(db, viewer, {
      refKind: "artifact",
      projectId: ref.projectId,
      targetId: ref.sourceId,
      targetRevision: parsedRev,
    });
  }

  if (ref.sourceKind === "discussion") {
    if (ref.projectId) {
      return hasProjectActions(db, ref.projectId, viewer, ["readBoard"]);
    }

    return true;
  }

  // ref.sourceKind === "reference"
  if (ref.projectId) {
    return hasProjectActions(db, ref.projectId, viewer, ["readBoard"]);
  }

  return true;
}

/**
 * Re-verifies actor account status, discussion access (Space membership /
 * project visibility / unbound ownership), active enrollment of selected
 * projects in Space scope, and current read grants on every selected project.
 */
export async function verifyActorTurnGrants(
  db: SpaceDb,
  input: {
    discussionId: string;
    actorUserId: string;
    selectedProjectIds: readonly string[];
    expectedScopeGeneration?: number;
  },
): Promise<{
  actor: Pick<SessionUser, "id" | "role">;
  discussion: typeof spaceDiscussions.$inferSelect;
  selectedProjectIds: string[];
}> {
  const [userRow] = await db
    .select({
      id: users.id,
      role: users.role,
      accountStatus: users.accountStatus,
      mustChangePassword: users.mustChangePassword,
    })
    .from(users)
    .where(eq(users.id, input.actorUserId))
    .limit(1);

  if (
    !userRow ||
    userRow.accountStatus !== "active" ||
    userRow.mustChangePassword
  ) {
    throw sourceAccessRevokedError("Actor account is no longer active");
  }

  const actor: Pick<SessionUser, "id" | "role"> = {
    id: userRow.id,
    role: userRow.role,
  };

  const [discussion] = await db
    .select()
    .from(spaceDiscussions)
    .where(eq(spaceDiscussions.id, input.discussionId))
    .limit(1);

  if (!discussion || discussion.status !== "open") {
    throw sourceAccessRevokedError("Discussion is no longer open");
  }

  if (
    input.expectedScopeGeneration !== undefined &&
    discussion.scopeGeneration !== input.expectedScopeGeneration
  ) {
    throw new MaisterError("CONFLICT", "Discussion scope changed mid-turn", {
      details: { reason: "stale_scope" },
    });
  }

  const selectedProjectIds = [...new Set(input.selectedProjectIds)].sort();

  if (discussion.scopeKind === "unbound") {
    if (discussion.ownerUserId !== actor.id) {
      throw sourceAccessRevokedError("Discussion owner access revoked");
    }
  } else if (discussion.scopeKind === "project") {
    if (!discussion.projectId) {
      throw sourceAccessRevokedError("Project discussion lost its project");
    }

    if (
      selectedProjectIds.some((projectId) => projectId !== discussion.projectId)
    ) {
      throw sourceAccessRevokedError(
        "Selected project outside project discussion scope",
      );
    }

    const visible = await isProjectVisibleToActorInTx(
      db,
      discussion.projectId,
      actor,
    );

    if (!visible) {
      throw sourceAccessRevokedError("Project read access revoked");
    }
  } else if (discussion.scopeKind === "space") {
    if (!discussion.spaceId) {
      throw sourceAccessRevokedError("Space discussion lost its Space");
    }

    const [spaceRow] = await db
      .select({
        id: spaces.id,
        status: spaces.status,
        retiredAt: spaces.retiredAt,
      })
      .from(spaces)
      .where(eq(spaces.id, discussion.spaceId))
      .limit(1);

    if (!spaceRow || spaceRow.status !== "active" || spaceRow.retiredAt) {
      throw sourceAccessRevokedError("Space is retired or unavailable");
    }

    const [member] = await db
      .select({ role: spaceMembers.role })
      .from(spaceMembers)
      .where(
        and(
          eq(spaceMembers.spaceId, discussion.spaceId),
          eq(spaceMembers.userId, actor.id),
        ),
      )
      .limit(1);

    // SPC-01: global admin gets zero implicit Space membership.
    if (!member) {
      throw sourceAccessRevokedError("Space membership revoked");
    }

    if (selectedProjectIds.length > 0) {
      const enrolled = await db
        .select({ projectId: spaceProjects.projectId })
        .from(spaceProjects)
        .where(
          and(
            eq(spaceProjects.spaceId, discussion.spaceId),
            eq(spaceProjects.status, "active"),
            inArray(spaceProjects.projectId, selectedProjectIds),
          ),
        );
      const enrolledSet = new Set(enrolled.map((row) => row.projectId));

      for (const projectId of selectedProjectIds) {
        if (!enrolledSet.has(projectId)) {
          throw sourceAccessRevokedError(
            "Selected project is no longer enrolled in this Space",
          );
        }
      }
    }
  }

  // Re-verify live project read access on every selected project.
  for (const projectId of selectedProjectIds) {
    const visible = await isProjectVisibleToActorInTx(db, projectId, actor);

    if (!visible) {
      throw sourceAccessRevokedError(
        `Project read access revoked for ${projectId}`,
      );
    }
  }

  return { actor, discussion, selectedProjectIds };
}

function dedupeSources(
  sources: readonly ObservedTurnSource[],
): ObservedTurnSource[] {
  const seen = new Set<string>();
  const result: ObservedTurnSource[] = [];

  for (const source of sources) {
    const key = [
      source.sourceKind,
      source.projectId ?? "",
      source.sourceId,
      source.sourceRevision ?? "",
      source.disclosed ? "1" : "0",
    ].join("\0");

    if (seen.has(key)) continue;
    seen.add(key);
    result.push(source);
  }

  return result;
}

function deriveVisibilityRefs(
  sources: readonly ObservedTurnSource[],
  inheritedRefs: readonly SpaceDiscussionVisibilityRef[],
): SpaceDiscussionVisibilityRef[] {
  const seen = new Set<string>();
  const refs: SpaceDiscussionVisibilityRef[] = [];

  const pushRef = (ref: SpaceDiscussionVisibilityRef) => {
    if (refs.length >= SPACE_DISCUSSION_MAX_CITATIONS) return;
    const key = [
      ref.sourceKind,
      ref.projectId ?? "",
      ref.sourceId,
      ref.sourceRevision ?? "",
    ].join("\0");

    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };

  for (const source of sources) {
    if (!source.disclosed) continue;
    pushRef({
      sourceKind: source.sourceKind,
      projectId: source.projectId,
      sourceId: source.sourceId,
      sourceRevision: source.sourceRevision,
      restrictionClass: source.restrictionClass,
    });
  }

  for (const inherited of inheritedRefs) {
    pushRef(inherited);
  }

  return refs;
}

function truncateToBudget(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }

  const marker = "\n[Context truncated to bounded turn limit]";
  const budget = Math.max(0, maxChars - marker.length);

  return {
    text: `${text.slice(0, budget)}${marker}`,
    truncated: true,
  };
}

/**
 * Gathers source-grounded context strictly from `selectedProjectIds` for a
 * scoped Space Librarian turn, re-verifies actor grants, filters prior
 * discussion messages per speaker disclosure (SDS-06 / SDS-07), persists
 * observed sources into `space_discussion_turn_sources`, and builds a bounded
 * prompt (`<= 60_000` chars).
 */
export async function gatherScopedTurnContext(
  db: SpaceDb,
  input: {
    turnId: string;
    discussionId: string;
    actor: Pick<SessionUser, "id" | "role">;
    selectedProjectIds: readonly string[];
    queryText: string;
    triggerMessageSeq?: bigint;
    expectedScopeGeneration?: number;
  },
): Promise<GatheredScopedTurnContext> {
  const verified = await verifyActorTurnGrants(db, {
    discussionId: input.discussionId,
    actorUserId: input.actor.id,
    selectedProjectIds: input.selectedProjectIds,
    expectedScopeGeneration: input.expectedScopeGeneration,
  });

  const { actor, discussion, selectedProjectIds } = verified;
  const selectedSet = new Set(selectedProjectIds);
  const observedSources: ObservedTurnSource[] = [];
  const inheritedVisibilityRefs: SpaceDiscussionVisibilityRef[] = [];

  // 1. Selected projects & board tasks (strictly limited to selectedProjectIds).
  const projectLines: string[] = [];
  const selectedProjectRows =
    selectedProjectIds.length > 0
      ? await db
          .select({
            id: projects.id,
            slug: projects.slug,
            name: projects.name,
            brainEnabled: projects.brainEnabled,
          })
          .from(projects)
          .where(
            and(
              inArray(projects.id, selectedProjectIds),
              isNull(projects.archivedAt),
            ),
          )
          .orderBy(asc(projects.slug))
      : [];

  if (selectedProjectRows.length !== selectedProjectIds.length) {
    throw sourceAccessRevokedError("Selected project is unavailable");
  }

  for (const proj of selectedProjectRows) {
    observedSources.push({
      projectId: proj.id,
      sourceKind: "board",
      sourceId: proj.id,
      sourceRevision: null,
      sourceDigest: sha256(`${proj.id}:${proj.slug}:${proj.name}`),
      restrictionClass: "project_read_board",
      disclosed: true,
    });
    projectLines.push(
      `- Project ${proj.slug} (id: ${proj.id}, name: ${proj.name})`,
    );
  }

  const taskLines: string[] = [];

  if (selectedProjectIds.length > 0) {
    const taskRows = await db
      .select({
        id: tasks.id,
        projectId: tasks.projectId,
        number: tasks.number,
        title: tasks.title,
        status: tasks.status,
        revision: tasks.revision,
      })
      .from(tasks)
      .where(inArray(tasks.projectId, selectedProjectIds))
      .orderBy(desc(tasks.updatedAt))
      .limit(30);

    const slugByProject = new Map(
      selectedProjectRows.map((p) => [p.id, p.slug]),
    );

    for (const task of taskRows) {
      observedSources.push({
        projectId: task.projectId,
        sourceKind: "board",
        sourceId: task.id,
        sourceRevision: String(task.revision),
        sourceDigest: sha256(`${task.id}:${task.revision}:${task.title}`),
        restrictionClass: "project_read_board",
        disclosed: true,
      });
      const slug = slugByProject.get(task.projectId) ?? task.projectId;

      taskLines.push(
        `- [${slug}#${task.number}] (${task.status}, rev ${task.revision}) ${task.title} (taskId: ${task.id})`,
      );
    }
  }

  // 2. Native Brain / structured knowledge ONLY for selected projects with
  // brainEnabled and live `readBrain` authorization.
  const knowledgeLines: string[] = [];
  const brainProjects = selectedProjectRows.filter((p) => p.brainEnabled);

  if (brainProjects.length > 0) {
    const regCheck = await db.execute<{ t: string | null }>(
      sql`SELECT to_regclass('public.brain_items') AS t`,
    );

    if (regCheck.rows[0]?.t) {
      for (const proj of brainProjects) {
        const canReadBrain = await hasProjectActions(db, proj.id, actor, [
          "readBrain",
        ]);

        if (!canReadBrain) continue;

        try {
          const page = await searchKnowledge(
            db as unknown as KnowledgeDatabase,
            { kind: "user", userId: actor.id },
            {
              owner: { kind: "project", projectId: proj.id },
              q: "",
              limit: 10,
            },
          );

          for (const item of page.items) {
            observedSources.push({
              projectId: proj.id,
              sourceKind: "brain",
              sourceId: item.id,
              sourceRevision: String(item.revision),
              sourceDigest: sha256(
                `${item.id}:${item.revision}:${item.title}:${item.assertionPreview}`,
              ),
              restrictionClass:
                item.visibility === "restricted"
                  ? "knowledge_restricted"
                  : "project_read_brain",
              disclosed: true,
            });
            knowledgeLines.push(
              `- [${proj.slug} knowledge:${item.id} rev ${item.revision}] ${item.title}: ${item.assertionPreview.slice(0, 400)}`,
            );
          }
        } catch (err) {
          if (
            isMaisterError(err) &&
            (err.code === "UNAUTHORIZED" || err.code === "PRECONDITION")
          ) {
            log.debug(
              { projectId: proj.id, code: err.code },
              "skipping unauthorized project knowledge in scoped context",
            );
          } else {
            log.warn(
              { projectId: proj.id, err: String(err) },
              "project knowledge search skipped during scoped context build",
            );
          }
        }

        // Optional semantic recall when embedding client is configured;
        // gracefully skipped when embeddings are unconfigured.
        if (input.queryText.trim().length > 0) {
          try {
            const recalled = await recall(proj.id, input.queryText, {
              limit: 5,
              db: db as unknown as Parameters<typeof recall>[2] extends {
                db?: infer D;
              }
                ? D
                : never,
            });

            for (const hit of recalled) {
              observedSources.push({
                projectId: proj.id,
                sourceKind: "brain",
                sourceId: hit.id,
                sourceRevision: null,
                sourceDigest: sha256(`${hit.id}:${hit.title}`),
                restrictionClass: "project_read_brain",
                disclosed: true,
              });
            }
          } catch {
            // Embedding provider is optional in local/test deployments.
          }
        }
      }
    }
  }

  // 3. Prior visible discussion messages filtered for THIS speaker (SDS-07).
  // Hidden messages from prior speakers or referencing projects outside this
  // turn's selected subset MUST NOT enter the prompt.
  const historyRows = await db
    .select()
    .from(spaceDiscussionMessages)
    .where(
      input.triggerMessageSeq !== undefined
        ? and(
            eq(spaceDiscussionMessages.discussionId, discussion.id),
            lte(spaceDiscussionMessages.seq, input.triggerMessageSeq),
          )
        : eq(spaceDiscussionMessages.discussionId, discussion.id),
    )
    .orderBy(desc(spaceDiscussionMessages.seq))
    .limit(40);

  const chronological = [...historyRows].reverse();
  const historyLines: string[] = [];

  for (const msg of chronological) {
    if (msg.restrictedOnBind && msg.authorUserId !== actor.id) {
      continue;
    }

    const refs = Array.isArray(msg.visibilityRefs) ? msg.visibilityRefs : [];
    let allVisible = true;

    for (const ref of refs) {
      // Enforce both live viewer disclosure AND the turn's selected project
      // subset (SDS-06) so unselected project C content never enters an A+B prompt.
      if (
        ref.projectId !== null &&
        selectedSet.size > 0 &&
        !selectedSet.has(ref.projectId)
      ) {
        allVisible = false;
        break;
      }

      const ok = await evaluateVisibilityRefForViewer(db, actor, ref);

      if (!ok) {
        allVisible = false;
        break;
      }
    }

    if (!allVisible) {
      continue;
    }

    for (const ref of refs) {
      inheritedVisibilityRefs.push(ref);
    }

    observedSources.push({
      projectId: null,
      sourceKind: "discussion",
      sourceId: msg.id,
      sourceRevision: msg.seq.toString(),
      sourceDigest: sha256(`${msg.id}:${msg.seq.toString()}:${msg.body}`),
      restrictionClass: "discussion_member",
      disclosed: true,
    });

    const speaker =
      msg.role === "assistant"
        ? "Space Librarian"
        : msg.role === "system"
          ? "System"
          : `User(${msg.authorUserId ?? "unknown"})`;

    historyLines.push(`[#${msg.seq.toString()}] ${speaker}: ${msg.body}`);
  }

  const dedupedSources = dedupeSources(observedSources);

  // Persist every observed source into `space_discussion_turn_sources`.
  if (dedupedSources.length > 0) {
    await db.insert(spaceDiscussionTurnSources).values(
      dedupedSources.map((src) => ({
        turnId: input.turnId,
        projectId: src.projectId,
        sourceKind: src.sourceKind,
        sourceId: src.sourceId,
        sourceRevision: src.sourceRevision,
        sourceDigest: src.sourceDigest,
        restrictionClass: src.restrictionClass,
        disclosed: src.disclosed,
      })),
    );
  }

  const sections: string[] = [
    [
      "You are the scoped Space Librarian for MAIster.",
      `Discussion: "${discussion.title}" (id: ${discussion.id}, scope: ${discussion.scopeKind}, generation: ${discussion.scopeGeneration}).`,
      "Rules:",
      "- You have strictly read-only discovery access to ONLY the authorized selected projects listed below.",
      "- Ground every factual claim with exact project slugs/IDs and task/knowledge revisions.",
      "- Never invent side-effects, never claim to create/update tasks, launch runs, or access projects outside the selected scope.",
      "- If information is outside the selected project scope or unavailable, state that explicitly.",
    ].join("\n"),
    selectedProjectRows.length > 0
      ? `## Selected Authorized Projects\n${projectLines.join("\n")}`
      : "## Selected Authorized Projects\n(None selected for this turn)",
  ];

  if (taskLines.length > 0) {
    sections.push(
      `## Recent Tasks in Selected Projects\n${taskLines.join("\n")}`,
    );
  }

  if (knowledgeLines.length > 0) {
    sections.push(
      `## Grounded Project Knowledge\n${knowledgeLines.join("\n")}`,
    );
  }

  if (historyLines.length > 0) {
    sections.push(
      `## Visible Discussion Transcript\n${historyLines.join("\n")}`,
    );
  }

  sections.push(`## Current Request\n${input.queryText}`);

  const combined = sections.join("\n\n");
  const { text: prompt, truncated } = truncateToBudget(
    combined,
    SPACE_LIBRARIAN_CONTEXT_MAX_CHARS,
  );
  const visibilityRefs = deriveVisibilityRefs(
    dedupedSources,
    inheritedVisibilityRefs,
  );

  return {
    prompt,
    observedSources: dedupedSources,
    visibilityRefs,
    charCount: prompt.length,
    truncated,
  };
}
