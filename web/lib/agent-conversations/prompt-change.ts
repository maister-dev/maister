import "server-only";

import type {
  ChangeContext,
  ChangeDraft,
  ChangeReceipt,
  PromptChange,
} from "./change-contract";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { createHash } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { conversationRefusal } from "./http-errors";

import { lockBindingImpact } from "@/lib/agents/binding-review";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import {
  projectAgentProfileSnapshotSchema,
  promptOverrideSchema,
  readProjectAgentProfile,
} from "@/lib/agents/project-instance-profile";
import { updateAgentPromptInTransaction } from "@/lib/agents/project-links";
import { requireProjectActionForUser } from "@/lib/authz";
import { runs } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { redactUntrustedRepairText } from "@/lib/flows/graph/repair-feedback";

const log = pino({
  name: "conversation-project-instructions",
  level: process.env.LOG_LEVEL ?? "info",
});
const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const unavailable = {
  historical: null,
  historicalSha256: null,
  historicalOrigin: "unavailable",
} as const;

function transferable(text: string): boolean {
  return text.length <= 65536 && redactUntrustedRepairText(text) === text;
}

/** Resolve full retained bytes through a verified, reauthorized Run witness, never from the current package. */
async function historicalInstructions(
  tx: ExecutionDbTransaction,
  ctx: ChangeContext,
  intent: PromptChange,
) {
  const candidates = ctx.sources.filter(
    (source) =>
      source.kind === "instructions" &&
      source.provenance === "retained_persona",
  );
  const selected = candidates.filter((source) =>
    intent.sourceHandles.includes(source.handle),
  );
  const matches = selected.length ? selected : candidates;
  if (matches.length !== 1) return unavailable;
  const [source] = matches;
  if (
    !source.runId ||
    source.sourceId !== source.runId ||
    !source.revision ||
    !source.excerpt
  )
    return unavailable;
  const [run] = await tx
    .select({ profile: runs.projectAgentProfile })
    .from(runs)
    .where(
      and(
        eq(runs.id, source.runId),
        eq(runs.projectId, ctx.projectId),
        eq(runs.sourceAgentId, ctx.agentId),
        isNull(runs.agentConversationId),
      ),
    );
  const parsed = projectAgentProfileSnapshotSchema.safeParse(run?.profile);
  if (!parsed.success) return unavailable;
  const profile = parsed.data;
  if (
    profile.projectId !== ctx.projectId ||
    profile.agentId !== ctx.agentId ||
    profile.promptSha256 !== source.revision ||
    !transferable(profile.prompt) ||
    !profile.prompt.startsWith(source.excerpt) ||
    (!source.truncated && source.excerpt !== profile.prompt)
  )
    return unavailable;
  return {
    historical: profile.prompt,
    historicalOrigin: profile.promptOrigin,
    historicalSha256: profile.promptSha256,
  };
}

async function lockPromptChange(
  tx: ExecutionDbTransaction,
  ctx: ChangeContext,
  intent: PromptChange,
) {
  const { priorPromptSha256, ...review } = intent.base;
  if (ctx.agentLinkId !== review.linkId)
    throw conversationRefusal("binding_changed");
  const { projectId, agentId, userId } = ctx;
  await lockBindingImpact(tx, ctx, review).catch((error) => {
    if (
      isMaisterError(error) &&
      error.details?.reason === "agent_binding_changed"
    ) {
      log.warn(
        { reason: "binding_changed" },
        "Rejected stale project instructions",
      );
      throw conversationRefusal("binding_changed");
    }
    throw error;
  });
  const current =
    await tx.execute(sql`SELECT 1 FROM agent_project_links l JOIN agents a ON a.id=l.agent_id
    JOIN project_members m ON m.project_id=l.project_id JOIN users u ON u.id=m.user_id
    WHERE m.user_id=${userId} AND m.project_id=${projectId} AND l.id=${ctx.agentLinkId}
      AND l.enabled AND a.enabled AND a.quarantined_at IS NULL
    FOR SHARE OF m,u`);
  if (!current.rows.length) throw conversationRefusal("attachment_changed");
  await requireProjectActionForUser(userId, projectId, "readRepoFiles", tx);
  await requireProjectActionForUser(userId, projectId, "editSettings", tx);
  const profile = await readProjectAgentProfile(tx, projectId, agentId);
  if (!profile) throw conversationRefusal("binding_changed");
  if (
    (profile.promptOverride === null
      ? null
      : sha256(profile.promptOverride)) !== priorPromptSha256
  )
    throw conversationRefusal("base_revision_stale");
  const effective = await resolveEffectiveAgentDefinition(ctx, tx).catch(
    (error) => {
      if (
        isMaisterError(error) &&
        (error.code === "PRECONDITION" || error.code === "CONFIG")
      )
        throw conversationRefusal("binding_changed");
      throw error;
    },
  );
  if (
    effective.packageInstallId !== review.installRevision ||
    effective.parsed.mode !== "session"
  )
    throw conversationRefusal("binding_changed");
  const inherited = effective.parsed.prompt;
  const before = profile.promptOverride ?? inherited;
  const parsed = promptOverrideSchema.nullable().safeParse(intent.prompt);
  if (!parsed.success) throw conversationRefusal("invalid_body");
  const after = parsed.data ?? inherited;
  // A project instruction can preserve its own project boundary only.
  if (
    ctx.restrictions.some(
      (restriction) =>
        (restriction.kind !== "project_context" &&
          restriction.kind !== "project_visibility") ||
        restriction.projectId !== projectId,
    ) ||
    ![before, inherited, after, intent.rationale].every(transferable)
  )
    throw conversationRefusal("source_not_exportable");
  return {
    inherited,
    before,
    after,
    currentOrigin:
      profile.promptOverride === null
        ? ("package" as const)
        : ("project" as const),
  };
}

export async function previewPromptChange(
  tx: ExecutionDbTransaction,
  ctx: ChangeContext,
  intent: PromptChange,
): Promise<ChangeDraft> {
  const { inherited, before, after, currentOrigin } = await lockPromptChange(
    tx,
    ctx,
    intent,
  );
  const history = await historicalInstructions(tx, ctx, intent);
  log.debug(
    { historicalOrigin: history.historicalOrigin, currentOrigin },
    "Compared project instructions",
  );
  return {
    destination: "project_instructions",
    audience: "project_agent",
    before,
    after,
    limitations: ["future_launches_only", "repository_persistence_separate"],
    instructions: {
      inherited,
      ...history,
      currentOrigin,
      currentSha256: sha256(before),
    },
  };
}

/** Preview proof and native revision receipt are owned by the enclosing confirmation transaction. */
export async function applyPromptChange(
  tx: ExecutionDbTransaction,
  ctx: ChangeContext,
  intent: PromptChange,
  _operationKey: string,
): Promise<ChangeReceipt> {
  await lockPromptChange(tx, ctx, intent);
  const { id, linkRevision } = await updateAgentPromptInTransaction(
    tx,
    {
      id: ctx.agentLinkId,
      expectedLinkRevision: intent.base.expectedRevision,
      schedulesRevision: intent.base.schedulesRevision,
    },
    intent.prompt,
  );
  log.info(
    {
      projectId: ctx.projectId,
      agentId: ctx.agentId,
      linkRevision,
      action: intent.action,
    },
    "Reviewed project instructions updated",
  );
  return {
    destination: "project_instructions",
    id,
    state: "applied",
    revision: String(linkRevision),
  };
}
