import "server-only";

import type { TaskHelperTracking } from "@/lib/tasks/launch-options";

import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import pino from "pino";

import { isAgentLaunchError } from "@/lib/agents/launch-types";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { tasks } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { taskLaunchPreviewPurpose, taskLaunchPreviewState } from "@/lib/tasks/launch-preview";
import { agentSettingsPreviewRefusal } from "@/lib/tasks/launch-preview-refusal";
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

const log = pino({ name: "task-launch-options", level: process.env.LOG_LEVEL ?? "info" });
const discoveryHeaders = { "Cache-Control": "private, no-store", Vary: "Accept" };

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
        const purpose = helperAuxiliary
          ? "helper"
          : taskLaunchPreviewPurpose(task.assignedAgentLinkId, selection.agentId);
        const discovery = lifecycle
          ? await activeVersionedTaskLaunch(tx, task.projectId, selection.taskId, purpose)
          : null;
        const active = discovery && discovery !== "competing" ? discovery : null;

        if (lifecycle) {
          const acceptsJson = request.headers
            .get("accept")
            ?.split(",")
            .some((media) => media.trim().toLowerCase() === "application/json");

          const tracking = async (): Promise<TaskHelperTracking> => {
            const legacy = discovery ? null : await taskLaunchPreviewState(tx, selection.taskId, "helper");

            return {
              trackingOnly: true,
              taskId: selection.taskId,
              activeLaunch: legacy?.activeLaunch ?? null,
              ...(active ? { activeVersionedLaunch: active.lifecycle, activeLaunchPlacement: active.placement } : {}),
              ...(discovery === "competing" || legacy?.competingLaunch ? { competingLaunch: true } : {}),
            };
          };
          if (acceptsJson && helperAuxiliary && !selection.agentId)
            return NextResponse.json(await tracking(), { headers: discoveryHeaders });
          if (
            acceptsJson &&
            selection.agentId &&
            (selection.workspace !== undefined || helperAuxiliary)
          ) {
            try {
              const snapshot = await taskLaunchOptionsSnapshot(
                tx,
                task.projectId,
                selection,
                { ...placement, activeLaunch: active?.lifecycle ?? null },
                { actorId: user.id, helperAuxiliary },
              );

              return NextResponse.json({
                ...snapshot,
                ...(active ? { activeLaunchPlacement: active.placement } : {}),
                ...(discovery === "competing" ? { competingLaunch: true } : {}),
              }, { headers: discoveryHeaders });
            } catch (error) {
              // An unavailable attachment prevents new work, not cancellation of a
              // previously accepted helper. Keep authorization and storage failures fatal.
              const reason = isAgentLaunchError(error) && error.code === "PRECONDITION"
                ? error.kind
                : agentSettingsPreviewRefusal(error)?.reason;

              if (purpose !== "helper" || !reason) throw error;
              const retained = await tracking();

              if (!retained.activeLaunch && !retained.activeVersionedLaunch) throw error;
              log.info({ taskId: selection.taskId, reason }, "[FIX:Y12] Retained helper tracking after eligibility changed");
              return NextResponse.json(retained, { headers: discoveryHeaders });
            }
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
            activeLaunch: active?.lifecycle.receipt ?? null,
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
