import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchRequest } from "./launch-schema";
import type { TaskLaunchReceipt } from "./launch-types";
import type { TaskQualificationSummary } from "./qualification-queries";
import type { TaskLaunchHostSelection } from "@/lib/execution-host/project-preference";

import { and, eq, inArray, sql } from "drizzle-orm";

import { readTaskLaunchReceipt } from "./launch-receipt";
import { taskLaunchSettingsPreview } from "./launch-resolution";
import { getTaskQualificationSummaries } from "./qualification-queries";
import { previewTaskIsolation, type TaskIsolationPreview } from "./launch-isolation";

import { taskLaunchIntents, taskLaunchRequests } from "@/lib/db/schema";
import { bindTaskLaunchPlacementToken } from "@/lib/execution-host/project-preference";

/** Called after project launch authorization; exposes no input or principal credentials. */
export async function taskLaunchPreview(
  db: Db,
  taskId: string,
  selection: Partial<TaskLaunchRequest>,
): Promise<{
  settingsToken: string;
  qualification: TaskQualificationSummary | null;
  activeLaunch: TaskLaunchReceipt | null;
  executionHostSelection?: TaskLaunchHostSelection;
  isolation: TaskIsolationPreview;
}> {
  const [{ metadataToken, placement, projectId, isolationSlots, isolationFlowRevisionId }, state] = await Promise.all([
    taskLaunchSettingsPreview(db, taskId, selection),
    taskLaunchPreviewState(db, taskId),
  ]);

  return {
    settingsToken: bindTaskLaunchPlacementToken(metadataToken, placement),
    ...(placement ? { executionHostSelection: placement.selection } : {}),
    isolation: await previewTaskIsolation(db, {
      projectId, slots: isolationSlots,
      flowRevisionId: isolationFlowRevisionId, agentId: selection.agentId,
      placement: placement ? { kind: "pinned", executionHostId: placement.selection.effectiveExecutionHostId } : null,
    }),
    ...state,
  };
}

/** Shared read projection for a token already resolved by the selected target's authority. */
export async function taskLaunchPreviewState(
  db: Db,
  taskId: string,
): Promise<{
  qualification: TaskQualificationSummary | null;
  activeLaunch: TaskLaunchReceipt | null;
}> {
  const [qualifications, intents] = await Promise.all([
    getTaskQualificationSummaries(db, [taskId]),
    db
      .select({ intent: taskLaunchIntents })
      .from(taskLaunchIntents)
      .leftJoin(taskLaunchRequests, eq(taskLaunchRequests.id, taskLaunchIntents.id))
      .where(
        and(
          eq(taskLaunchIntents.taskId, taskId),
          eq(taskLaunchIntents.reservationLane, "ordinary"),
          sql`${taskLaunchRequests.policyVersion} IS DISTINCT FROM 2`,
          inArray(taskLaunchIntents.state, [
            "queued",
            "preparing",
            "run_bound",
            "held",
          ]),
        ),
      )
      .limit(1),
  ]);
  const intent = intents[0]?.intent;
  return {
    qualification: qualifications.get(taskId) ?? null,
    activeLaunch: intent ? await readTaskLaunchReceipt(db, intent) : null,
  };
}
