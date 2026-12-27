import { NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import {
  taskLaunchOptionsSnapshot,
} from "@/lib/tasks/launch-options";
import {
  externalTaskLaunchErrorResponse,
  externalTaskLaunchPrincipal,
  externalTaskLaunchProject,
  readExternalTaskLaunchOptions,
} from "@/lib/tasks/launch-external";
import {
  acceptsTaskLaunchV2,
  taskIsolationForPrincipal,
  taskLaunchV2Preview,
  taskLaunchV2Response,
} from "@/lib/tasks/launch-v2";
import { assertTaskLaunchTokenAuthority } from "@/lib/tasks/launch-token";
import { handleExt } from "@/lib/tokens/ext-handler";

export async function GET(request: Request): Promise<NextResponse> {
  const db = getDb();
  const versioned = acceptsTaskLaunchV2(request);

  try {
    return await handleExt(
      request,
      {
        scopeLabel: "runs:launch",
        admitLibrarian: !versioned,
        endpoint: "GET /api/v1/ext/task-launch-intents/options",
        method: "GET",
        db,
        resolveProjectId: async () =>
          externalTaskLaunchProject(db, readExternalTaskLaunchOptions(request).taskId),
      },
      async (context) => {
        try {
          const principal = await externalTaskLaunchPrincipal(
            db,
            request,
            context,
          );
          const selection = readExternalTaskLaunchOptions(request);

          return await db.transaction(async (tx) => {
            await assertTaskLaunchTokenAuthority(tx, principal, context.projectId, [
              "launchRun",
            ]);
            const preview = versioned
              ? await taskLaunchV2Preview(tx, selection.taskId, selection)
              : await taskLaunchOptionsSnapshot(tx, context.projectId, selection);
            const options = {
              ...preview,
              isolation: taskIsolationForPrincipal(preview.isolation, "project_token"),
            };

            if (versioned) return taskLaunchV2Response(options);
            return NextResponse.json(options, {
              headers: { "Cache-Control": "no-store", Vary: "Accept" },
            });
          });
        } catch (error) {
          return externalTaskLaunchErrorResponse(error);
        }
      },
    );
  } catch (error) {
    return externalTaskLaunchErrorResponse(error);
  }
}
