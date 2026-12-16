import "server-only";

import { groupHitlInbox } from "@/lib/inbox/hitl-task-groups";
import { getHitlInbox } from "@/lib/queries/hitl";

export interface NextPendingTask {
  runId: string;
  /** Where the task's open requests are answered. */
  href: string;
  title: string;
  taskRef: string | null;
  requestCount: number;
}

/**
 * The next task in the project inbox that waits for this user, skipping the
 * run being viewed. It lets a reviewer who has just answered or approved go
 * straight on, in inbox order.
 */
export async function nextPendingTask(
  projectId: string,
  userId: string,
  excludeRunId: string,
): Promise<NextPendingTask | null> {
  const inbox = await getHitlInbox(projectId, {
    recipient: { kind: "user", userId },
  });

  for (const entry of groupHitlInbox(inbox.items)) {
    const items = entry.kind === "request" ? [entry.item] : entry.items;
    const lead = items[0];

    if (lead.runId === excludeRunId) continue;

    return {
      runId: lead.runId,
      href:
        lead.runKind === "scratch"
          ? `/scratch-runs/${lead.runId}`
          : `/runs/${lead.runId}#pending-input`,
      title: lead.taskTitle ?? lead.prompt,
      taskRef: lead.taskRef,
      requestCount: items.length,
    };
  }

  return null;
}
