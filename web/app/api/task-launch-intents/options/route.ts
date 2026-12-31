import "server-only";

import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { tasks } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { taskLaunchPreviewPurpose } from "@/lib/tasks/launch-preview";
import { launchRefusal } from "@/lib/tasks/launch-resolution";
import {
  readTaskLaunchOptions,
  taskLaunchOptionsSnapshot,
} from "@/lib/tasks/launch-options";
import { taskLaunchErrorResponse } from "@/lib/tasks/launch-http";
import {
  acceptsTaskLaunchV2,
  acceptsTaskLaunchLifecycle,
  activeVersionedTaskLaunch,
  readTaskLaunchPlacementOptions,
  taskLaunchLifecycleResponse,
  taskLaunchV2Preview,
  taskLaunchV2Response,
} from "@/lib/tasks/launch-v2";

/** A read authenticates the session and current project action; it grants no launch authority. */
export async function GET(request: Request): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();
    const lifecycle = acceptsTaskLaunchLifecycle(request);
    const versioned = lifecycle || acceptsTaskLaunchV2(request);
    const placement = versioned ? readTaskLaunchPlacementOptions(request) : {};
    const selectionUrl = new URL(request.url);
    const helperParam = selectionUrl.searchParams.get("helper");
    const helperAuxiliary = helperParam === "1" || helperParam === "true";

    if (helperParam !== null) selectionUrl.searchParams.delete("helper");
    if (versioned) selectionUrl.searchParams.delete("placement");
    const selection = readTaskLaunchOptions(new Request(selectionUrl));
    const db = getDb();
    try {
      return await db.transaction(async (tx) => {
        const [task] = await tx
          .select({ projectId: tasks.projectId, assignedAgentLinkId: tasks.assignedAgentLinkId })
          .from(tasks)
          .where(eq(tasks.id, selection.taskId));

        if (!task) throw launchRefusal("launch_not_found", "PRECONDITION");
        await assertTaskLaunchUserAuthority(tx, task.projectId, user.id, [
          "launchRun",
        ]);
        const purpose = taskLaunchPreviewPurpose(task.assignedAgentLinkId, selection.agentId, helperAuxiliary);
        const discovery = lifecycle
          ? await activeVersionedTaskLaunch(tx, task.projectId, selection.taskId, purpose)
          : null;
        const active = discovery && discovery !== "competing" ? discovery.lifecycle : null;

        if (lifecycle) {
          const acceptsJson = request.headers
            .get("accept")
            ?.split(",")
            .some((media) => media.trim().toLowerCase() === "application/json");

          if (
            acceptsJson &&
            selection.agentId &&
            (selection.workspace !== undefined || helperAuxiliary)
          ) {
            const snapshot = await taskLaunchOptionsSnapshot(
              tx,
              task.projectId,
              selection,
              {
                ...placement,
                activeLaunch: active,
              },
              { actorId: user.id, helperAuxiliary },
            );

            return NextResponse.json(discovery === "competing" ? { ...snapshot, competingLaunch: true } : snapshot, {
              headers: { "Cache-Control": "private, no-store", Vary: "Accept" },
            });
          }
          const preview = await taskLaunchV2Preview(
            tx,
            selection.taskId,
            {
              ...selection,
              ...placement,
            },
            { helperAuxiliary },
          );
          return taskLaunchLifecycleResponse({
            ...preview,
            activeLaunch: active?.receipt ?? null,
          });
        }
        if (versioned)
          return taskLaunchV2Response(
            await taskLaunchV2Preview(
              tx,
              selection.taskId,
              {
                ...selection,
                ...placement,
              },
              { helperAuxiliary },
            ),
          );
        const snapshot = await taskLaunchOptionsSnapshot(
          tx,
          task.projectId,
          selection,
          undefined,
          { actorId: user.id, helperAuxiliary },
        );

        return NextResponse.json(snapshot, {
          headers: { "Cache-Control": "no-store", Vary: "Accept" },
        });
      });
    } catch (error) {
      if (isMaisterError(error) && error.code === "UNAUTHORIZED")
        throw launchRefusal("launch_not_found", "PRECONDITION");
      throw error;
    }
  } catch (error) {
    return taskLaunchErrorResponse(error);
  }
}
