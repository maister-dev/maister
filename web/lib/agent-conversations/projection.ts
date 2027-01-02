import "server-only";

import type { ThreadOwner } from "./citations";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { and, eq, inArray } from "drizzle-orm";

import { validateAnswer } from "./answer";
import { readAuthorizedThread } from "./citations";
import { conversationRefusal } from "./http-errors";
import { conversationEnvelope, taskExceptionId } from "./inputs";
import { conversationProfileSummary } from "./profile";
import { sourceSummary, turnReceiptFields } from "./receipts";
import { sourceLimitations } from "./reflection-support";

import { getProjectRole, projectRolesForActions } from "@/lib/authz";
import {
  agents,
  agentProjectLinks as links,
  projectAgentConversations as threads,
  projectAgentConversationTurns as turns,
  projects,
  runs,
  runSessions as sessions,
  tasks,
} from "@/lib/db/schema";

export type AuthorizedThread = Awaited<ReturnType<typeof readAuthorizedThread>>;

export async function attachmentState(
  tx: ExecutionDbTransaction,
  thread: AuthorizedThread["thread"],
) {
  const stateFor = await attachmentReader(
    tx,
    thread.projectId,
    thread.sourceAgentId,
  );
  return stateFor(thread.agentLinkId);
}

export async function attachmentReader(
  tx: ExecutionDbTransaction,
  projectId: string,
  agentId: string,
) {
  const [agent] = await tx
    .select({
      enabled: agents.enabled,
      quarantined: agents.quarantinedAt,
      linkId: links.id,
      active: links.enabled,
    })
    .from(agents)
    .leftJoin(
      links,
      and(eq(links.agentId, agents.id), eq(links.projectId, projectId)),
    )
    .where(eq(agents.id, agentId));
  return (agentLinkId: string) => {
    if (!agent) return "deleted" as const;
    if (!agent.linkId) return "detached" as const;
    if (agent.linkId !== agentLinkId) return "replaced" as const;
    if (!agent.active || !agent.enabled || agent.quarantined)
      return "disabled" as const;
    return "attached" as const;
  };
}

export function threadSummary(
  { thread, history }: AuthorizedThread,
  state: Awaited<ReturnType<typeof attachmentState>>,
) {
  const { question } = conversationEnvelope.parse(history[0].requestEnvelope);
  return {
    conversationId: thread.id,
    agentId: thread.sourceAgentId,
    version: String(thread.version),
    createdAt: thread.createdAt.toISOString(),
    updatedAt: thread.updatedAt.toISOString(),
    archivedAt: thread.archivedAt?.toISOString() ?? null,
    attachmentState: state,
    label: [...question.trim()].slice(0, 256).join(""),
    readOnly: state !== "attached" || thread.archivedAt !== null,
  };
}

export type ProjectAgentConversationSummary = Awaited<
  ReturnType<typeof threadSummary>
>;

function disclosedTurn(
  thread: AuthorizedThread,
  turn: AuthorizedThread["history"][number],
) {
  const { scope, question } = conversationEnvelope.parse(turn.requestEnvelope);
  const packet = thread.packets.get(turn.runId);
  if (!packet) throw conversationRefusal("conversation_resource_not_found");
  const outcome =
    turn.disposition === "answered" &&
    turn.settledAt &&
    !turn.stopRequestedAt &&
    turn.answerPayload
      ? validateAnswer(
          JSON.stringify(turn.answerPayload),
          scope,
          packet.sources,
        )
      : null;
  if (turn.disposition === "answered" && outcome?.disposition !== "answered")
    throw conversationRefusal("conversation_resource_not_found");
  return {
    question,
    scope,
    ...(outcome?.disposition === "answered" ? { answer: outcome.answer } : {}),
    sources: packet.sources.map(sourceSummary),
    limitations: sourceLimitations(scope, packet.sources),
  };
}

/** A prefilter can reject candidates only. Escaping both sides preserves literal JSON punctuation. */
export function mayMatchThread(
  history: AuthorizedThread["history"],
  query: string | undefined,
): boolean {
  if (!query) return true;
  const needle = JSON.stringify(query.toLowerCase()).slice(1, -1);
  return history.some((turn) =>
    JSON.stringify([turn.requestEnvelope, turn.answerPayload])
      .toLowerCase()
      .includes(needle),
  );
}

export function matchesThread(
  thread: AuthorizedThread,
  query: string | undefined,
): boolean {
  if (!query) return true;
  const needle = query.toLowerCase();
  return thread.history.some((turn) => {
    const { question, answer } = disclosedTurn(thread, turn);
    const text = [
      question,
      ...(answer
        ? [
            ...answer.facts.map((c) => c.text),
            ...answer.rationale.map((c) => c.text),
            ...answer.interpretations.map((c) => c.text),
            ...answer.suggestions.map((c) => c.text),
            ...answer.missingEvidence,
            answer.clarification,
            answer.generalAdvice,
          ]
        : []),
    ];
    return text.some((part) => part?.toLowerCase().includes(needle));
  });
}

type ThreadAction = "append" | "archive" | "reopen";
type TurnAction = "cancel" | "retry" | "preview_change";

export async function projectConversation(
  tx: ExecutionDbTransaction,
  owner: ThreadOwner,
  authorized: AuthorizedThread,
  page: Readonly<{
    items: AuthorizedThread["history"];
    nextCursor: string | null;
  }>,
) {
  const conversation = threadSummary(
    authorized,
    await attachmentState(tx, authorized.thread),
  );
  const { history } = authorized;
  const idle = history.every((turn) => turn.releasedAt !== null);
  const canContinue = !conversation.readOnly && idle && history.length < 64;
  const role =
    !conversation.readOnly &&
    page.items.some(
      (turn) => turn.disposition === "answered" && turn.releasedAt,
    )
      ? await getProjectRole(owner.userId, owner.projectId, tx)
      : null;
  const canEdit =
    role !== null && projectRolesForActions(["editSettings"]).includes(role);
  const actions: ThreadAction[] = [];
  if (canContinue) actions.push("append");
  if (idle && conversation.attachmentState === "attached")
    actions.push(conversation.archivedAt ? "reopen" : "archive");

  const rows = await tx
    .select({
      id: runs.id,
      runner: sessions.runnerSnapshot,
      profile: runs.projectAgentProfile,
      activity: runs.agentActivitySnapshot,
      receipt: turnReceiptFields,
    })
    .from(runs)
    .innerJoin(turns, eq(turns.runId, runs.id))
    .innerJoin(threads, eq(threads.id, turns.conversationId))
    .innerJoin(
      sessions,
      and(eq(sessions.runId, runs.id), eq(sessions.sessionName, "default")),
    )
    .where(
      and(
        eq(runs.agentConversationId, owner.conversationId),
        inArray(
          runs.id,
          page.items.map((item) => item.runId),
        ),
      ),
    );
  const frozen = new Map(rows.map((row) => [row.id, row]));
  const pageTurns = page.items.map((turn) => {
    const disclosure = disclosedTurn(authorized, turn);

    return { turn, disclosure, taskId: taskExceptionId(disclosure.scope) };
  });
  const exceptions = pageTurns.flatMap(({ taskId }) =>
    taskId ? [taskId] : [],
  );
  const targets = exceptions.length
    ? await tx
        .select({ id: tasks.id, number: tasks.number, slug: projects.slug })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(
          and(
            eq(tasks.projectId, owner.projectId),
            inArray(tasks.id, exceptions),
          ),
        )
    : [];
  const hrefs = new Map(
    targets.map(({ id, slug, number }) => [
      id,
      `/projects/${encodeURIComponent(slug)}/tasks/${number}`,
    ]),
  );
  const items = [];

  for (const { turn, disclosure, taskId } of pageTurns) {
    const row = frozen.get(turn.runId);
    const taskHref = taskId && hrefs.get(taskId);

    if (
      (taskId && !taskHref) ||
      !row?.runner?.id ||
      !row.profile ||
      !row.activity?.packageRevision ||
      row.profile.agentId !== owner.agentId ||
      row.profile.projectId !== owner.projectId ||
      row.activity.agentId !== owner.agentId ||
      row.activity.packageInstallId !== row.profile.packageInstallId
    )
      throw conversationRefusal("conversation_resource_not_found");
    const { receipt } = row;
    const permitted: TurnAction[] = [];
    if (
      !receipt.stopRequested &&
      !turn.settledAt &&
      !receipt.released &&
      ["Pending", "Running"].includes(receipt.runStatus)
    )
      permitted.push("cancel");
    if (canContinue && turn.disposition !== "answered") permitted.push("retry");
    if (
      canEdit &&
      !taskId &&
      turn.disposition === "answered" &&
      receipt.released &&
      authorized.packets
        .get(turn.runId)
        ?.sources.some((source) => source.excerpt !== null)
    )
      permitted.push("preview_change");
    items.push({
      receipt,
      ordinal: turn.ordinal,
      createdAt: turn.createdAt.toISOString(),
      retryOfTurnId: turn.retryOfTurnRunId,
      profile: conversationProfileSummary({
        agentId: owner.agentId,
        definitionRevision: row.activity.packageRevision,
        personaOrigin: row.profile.promptOrigin,
        runnerId: row.runner.id,
        model: row.runner.model,
      }),
      ...disclosure,
      ...(taskHref ? { taskHref } : {}),
      actions: permitted,
    });
  }
  return {
    conversation,
    turns: { items, nextCursor: page.nextCursor, limitation: null },
    actions,
  };
}

export type ProjectAgentConversationDetail = Awaited<
  ReturnType<typeof projectConversation>
>;
