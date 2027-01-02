import "server-only";

import type {
  AttachmentCapacitySnapshot,
  AttachmentCapacityTarget,
  AttachmentDebitExclusion,
  CapacityQueryDb,
} from "./attachment-capacity-sql";

import { and, eq } from "drizzle-orm";
import pino from "pino";

import { agentProjectLinks, taskLaunchIntents } from "@/lib/db/schema";

import { countAttachmentSlotUsage } from "./attachment-capacity-sql";

const log = pino({
  name: "attachment-capacity",
  level: process.env.LOG_LEVEL ?? "info",
});

/**
 * Resolve the active `agent_project_links` row governing a project standalone
 * agent Run. Graph nodes (`run_kind !== 'agent'`), installation sessions
 * (`project_id IS NULL`), and company runs (`company_id IS NOT NULL`) have
 * separate owners and return `null`.
 */
export async function resolveAttachmentForRun(
  db: CapacityQueryDb,
  run: Readonly<{
    runKind: string;
    companyId: string | null;
    projectId: string | null;
    agentLinkId?: string | null;
    agentConversationId?: string | null;
    sourceAgentId?: string | null;
    agentId?: string | null;
  }>,
): Promise<AttachmentCapacityTarget | null> {
  if (
    run.runKind !== "agent" ||
    run.companyId !== null ||
    run.projectId === null
  ) {
    return null;
  }

  // A private turn cannot acquire the replacement attachment by name.
  if (
    run.agentConversationId != null &&
    (!run.agentLinkId || !run.sourceAgentId)
  ) {
    return null;
  }

  if (run.agentLinkId) {
    const [byId] = await db
      .select({
        id: agentProjectLinks.id,
        projectId: agentProjectLinks.projectId,
        agentId: agentProjectLinks.agentId,
        maxConcurrentRuns: agentProjectLinks.maxConcurrentRuns,
      })
      .from(agentProjectLinks)
      .where(
        and(
          eq(agentProjectLinks.id, run.agentLinkId),
          eq(agentProjectLinks.projectId, run.projectId),
          run.agentConversationId != null && run.sourceAgentId
            ? and(
                eq(agentProjectLinks.enabled, true),
                eq(agentProjectLinks.agentId, run.sourceAgentId),
              )
            : undefined,
        ),
      )
      .limit(1);

    return byId ?? null;
  }

  const qualifiedAgentId = run.sourceAgentId ?? run.agentId ?? null;

  if (!qualifiedAgentId) return null;

  const [byAgent] = await db
    .select({
      id: agentProjectLinks.id,
      projectId: agentProjectLinks.projectId,
      agentId: agentProjectLinks.agentId,
      maxConcurrentRuns: agentProjectLinks.maxConcurrentRuns,
    })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.projectId, run.projectId),
        eq(agentProjectLinks.agentId, qualifiedAgentId),
      ),
    )
    .limit(1);

  return byAgent ?? null;
}

/**
 * Resolve the active `agent_project_links` row governing an agent
 * `task_launch_intents` record. Flow intents return `null`.
 */
export async function resolveAttachmentForIntent(
  db: CapacityQueryDb,
  intent: Pick<
    typeof taskLaunchIntents.$inferSelect,
    "projectId" | "agentLinkId" | "executionWitness" | "settingsSnapshot"
  >,
): Promise<AttachmentCapacityTarget | null> {
  if (intent.settingsSnapshot.kind !== "agent") return null;

  const attributedLinkId =
    intent.agentLinkId ??
    intent.executionWitness?.attachmentId ??
    (intent.settingsSnapshot.version === 2
      ? (intent.settingsSnapshot.agentSnapshot?.linkId ?? null)
      : null);

  if (attributedLinkId) {
    const [byId] = await db
      .select({
        id: agentProjectLinks.id,
        projectId: agentProjectLinks.projectId,
        agentId: agentProjectLinks.agentId,
        maxConcurrentRuns: agentProjectLinks.maxConcurrentRuns,
      })
      .from(agentProjectLinks)
      .where(
        and(
          eq(agentProjectLinks.id, attributedLinkId),
          eq(agentProjectLinks.projectId, intent.projectId),
        ),
      )
      .limit(1);

    return byId ?? null;
  }

  const qualifiedAgentId = intent.settingsSnapshot.agentId;

  if (!qualifiedAgentId) return null;

  const [byAgent] = await db
    .select({
      id: agentProjectLinks.id,
      projectId: agentProjectLinks.projectId,
      agentId: agentProjectLinks.agentId,
      maxConcurrentRuns: agentProjectLinks.maxConcurrentRuns,
    })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.projectId, intent.projectId),
        eq(agentProjectLinks.agentId, qualifiedAgentId),
      ),
    )
    .limit(1);

  return byAgent ?? null;
}

/**
 * Resolve an attachment directly by `(projectId, agentId)` for pre-insert
 * taskless/trigger admission checks.
 */
export async function resolveAttachmentByProjectAgent(
  db: CapacityQueryDb,
  projectId: string,
  agentId: string,
): Promise<AttachmentCapacityTarget | null> {
  const [link] = await db
    .select({
      id: agentProjectLinks.id,
      projectId: agentProjectLinks.projectId,
      agentId: agentProjectLinks.agentId,
      maxConcurrentRuns: agentProjectLinks.maxConcurrentRuns,
    })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.projectId, projectId),
        eq(agentProjectLinks.agentId, agentId),
      ),
    )
    .limit(1);

  return link ?? null;
}

export async function checkAttachmentCapacityForLink(
  db: CapacityQueryDb,
  link: AttachmentCapacityTarget,
  exclusion: AttachmentDebitExclusion = {},
): Promise<AttachmentCapacitySnapshot> {
  const { used, ownDebit, effectiveUsed } = await countAttachmentSlotUsage(
    db,
    link,
    exclusion,
  );
  const limit = link.maxConcurrentRuns;
  const available = limit === null || effectiveUsed < limit;

  log.debug(
    {
      linkId: link.id,
      projectId: link.projectId,
      agentId: link.agentId,
      used,
      limit,
      ownDebit,
      effectiveUsed,
      available,
    },
    "attachment capacity evaluated",
  );

  return {
    linkId: link.id,
    projectId: link.projectId,
    agentId: link.agentId,
    limit,
    used,
    ownDebit,
    effectiveUsed,
    available,
  };
}

export async function checkAttachmentCapacityForLinkId(
  db: CapacityQueryDb,
  target: Readonly<{ projectId: string; linkId: string }>,
  exclusion: AttachmentDebitExclusion = {},
): Promise<AttachmentCapacitySnapshot | null> {
  const [link] = await db
    .select({
      id: agentProjectLinks.id,
      projectId: agentProjectLinks.projectId,
      agentId: agentProjectLinks.agentId,
      maxConcurrentRuns: agentProjectLinks.maxConcurrentRuns,
    })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.id, target.linkId),
        eq(agentProjectLinks.projectId, target.projectId),
      ),
    )
    .limit(1);

  if (!link) return null;

  return checkAttachmentCapacityForLink(db, link, exclusion);
}

export async function checkAttachmentCapacityForRun(
  db: CapacityQueryDb,
  run: Readonly<{
    id: string;
    runKind: string;
    companyId: string | null;
    projectId: string | null;
    agentLinkId?: string | null;
    agentConversationId?: string | null;
    sourceAgentId?: string | null;
    agentId?: string | null;
    taskLaunchIntentId?: string | null;
  }>,
): Promise<AttachmentCapacitySnapshot | null> {
  const link = await resolveAttachmentForRun(db, run);

  if (!link) return null;

  return checkAttachmentCapacityForLink(db, link, {
    excludeRunId: run.id,
    excludeIntentId: run.taskLaunchIntentId ?? null,
  });
}

export async function checkAttachmentCapacityForIntent(
  db: CapacityQueryDb,
  intent: Pick<
    typeof taskLaunchIntents.$inferSelect,
    | "id"
    | "projectId"
    | "runId"
    | "agentLinkId"
    | "executionWitness"
    | "settingsSnapshot"
  >,
): Promise<AttachmentCapacitySnapshot | null> {
  const link = await resolveAttachmentForIntent(db, intent);

  if (!link) return null;

  return checkAttachmentCapacityForLink(db, link, {
    excludeRunId: intent.runId,
    excludeIntentId: intent.id,
  });
}
