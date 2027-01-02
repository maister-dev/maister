"use client";

import type { ReactElement, ReactNode } from "react";
import type { TaskDetailData, TaskRunRow } from "@/lib/queries/task-detail";

import { useTranslations } from "next-intl";
import { useEscapeWithin } from "@/components/use-escape-within";

import { ConversationEntry } from "@/components/agents/conversation-entry";
import { conversationBase } from "@/components/agents/conversation-request";

export function TaskActionDisclosure({
  label,
  testId,
  children,
}: {
  label: string;
  testId: string;
  children?: ReactNode;
}): ReactElement {
  const container = useEscapeWithin<HTMLDetailsElement>((details) => {
    if (!details.open) return;
    details.open = false;
    details.querySelector("summary")?.focus();
  });
  return (
    <details className="relative" data-testid={testId} ref={container}>
      <summary className="inline-flex h-8 cursor-pointer list-none items-center rounded-md border border-line bg-paper px-2.5 font-mono text-[11px] font-semibold text-ink-2 hover:border-amber hover:text-amber">
        {label}
      </summary>
      <div className="absolute left-0 z-20 mt-1 flex min-w-[220px] max-w-[calc(100vw-2rem)] flex-col gap-2 rounded-lg border border-line bg-paper p-2 shadow-lg sm:left-auto sm:right-0">
        {children}
      </div>
    </details>
  );
}

export function TaskDiscussionChoices({
  slug,
  taskId,
  assignedAgent,
  runs,
  participants,
  discussableAgentIds,
}: {
  slug: string;
  taskId: string;
  assignedAgent: TaskDetailData["task"]["assignedAgent"];
  runs: readonly Pick<TaskRunRow, "runKind" | "sourceAgentId" | "agentName">[];
  participants: readonly string[];
  discussableAgentIds: readonly string[];
}): ReactElement | null {
  const t = useTranslations("agentActivity.conversation");
  const agents = new Map<string, string>();
  if (assignedAgent) agents.set(assignedAgent.agentId, assignedAgent.name);
  for (const run of runs) {
    if (
      run.runKind === "agent" &&
      run.sourceAgentId &&
      !agents.has(run.sourceAgentId)
    )
      agents.set(run.sourceAgentId, run.agentName ?? run.sourceAgentId);
  }
  for (const id of participants) if (!agents.has(id)) agents.set(id, id);

  const choices = Array.from(agents).filter(([id]) =>
    discussableAgentIds.includes(id),
  );
  if (!choices.length) return null;

  const entries = choices.map(([id, name]) => {
    const current = assignedAgent?.agentId === id;
    const role = current
      ? t(runs.length === 0 ? "unstarted" : "assigned")
      : t("participant");
    const caption =
      choices.length > 1 && name !== id ? `${name} (${id})` : name;
    return (
      <ConversationEntry
        key={id}
        base={conversationBase(slug, id)}
        id={`task-discuss-${taskId}-${id}`}
        label={`${t("entry.task")} · ${caption} · ${role}`}
        scope={{ kind: "task", taskId }}
      />
    );
  });

  return entries.length === 1 ? (
    entries[0]
  ) : (
    <TaskActionDisclosure
      label={t("chooseParticipant")}
      testId="task-discussion-agents"
    >
      {entries}
    </TaskActionDisclosure>
  );
}
