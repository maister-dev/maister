import type { NextResponse } from "next/server";
import type { ExtCtx } from "@/lib/tokens/ext-handler";

import { getDb } from "@/lib/db/client";
import { handleExt } from "@/lib/tokens/ext-handler";
import { cancelTokenTaskLaunch } from "@/lib/tasks/launch-cancel";
import { taskLaunchRequestKey } from "@/lib/tasks/launch-http";
import { wakeTaskLaunchQueue } from "@/lib/tasks/launch-wake";
import {
  externalTaskLaunchAudit,
  externalTaskLaunchContinuation,
  externalTaskLaunchErrorResponse,
  externalTaskLaunchIntentProject,
  externalTaskLaunchPrincipal,
  externalTaskLaunchReceiptResponse,
  externalTaskLaunchMediaRefusal,
  externalVersionedLaunchAudit,
  readExternalTaskLaunchCancellation,
} from "@/lib/tasks/launch-external";
import {
  cancelVersionedTokenTaskLaunch, hasTaskLaunchV2Body, requiresTaskLaunchV2Receipt,
  taskLaunchV2Response, versionedTaskLaunchForTokenWrite,
} from "@/lib/tasks/launch-v2";

const CONTRACT = {
  endpoint: "POST /api/v1/ext/task-launch-intents/{intentId}/cancel",
  statusCode: 200,
} as const;

export async function POST(
  request: Request,
  route: { params: Promise<{ intentId: string }> },
): Promise<NextResponse> {
  const db = getDb();
  const versioned = hasTaskLaunchV2Body(request);
  const { intentId } = await route.params;
  const cancel = async (context: ExtCtx): Promise<NextResponse> => {
    try {
      const principal = await externalTaskLaunchPrincipal(db, request, context);
      const key = taskLaunchRequestKey(request);
      const refusal = externalTaskLaunchMediaRefusal(request);
      if (refusal) return refusal;
      const body = await readExternalTaskLaunchCancellation(request.clone());
      if (await versionedTaskLaunchForTokenWrite(db, intentId, principal)) {
        if (!versioned) return requiresTaskLaunchV2Receipt();
        const result = await cancelVersionedTokenTaskLaunch(
          db, principal, intentId, body.expectedStateVersion, key, externalVersionedLaunchAudit(context, CONTRACT),
        );
        wakeTaskLaunchQueue(db);
        return taskLaunchV2Response(result, 200, `/api/v1/ext/task-launch-intents/${intentId}`);
      }
      const receipt = await cancelTokenTaskLaunch(
        db,
        principal,
        intentId,
        body,
        key,
        externalTaskLaunchAudit(context, CONTRACT),
      );

      wakeTaskLaunchQueue(db);

      return externalTaskLaunchReceiptResponse(receipt, CONTRACT.statusCode);
    } catch (error) {
      return externalTaskLaunchErrorResponse(error);
    }
  };

  try {
    return await handleExt(
      request,
      {
        db,
        scopeLabel: "runs:launch",
        admitLibrarian: !versioned,
        endpoint: CONTRACT.endpoint,
        method: "POST",
        successAuditInWork: true,
        resolveProjectId: () => externalTaskLaunchIntentProject(db, intentId),
        idempotency: versioned ? undefined : {
          kind: "task_launch_cancel",
          keyMaxLength: 256,
          target: {
            route: "/api/v1/ext/task-launch-intents/{intentId}/cancel",
            intentId,
          },
          parseBody: readExternalTaskLaunchCancellation,
          continuation: externalTaskLaunchContinuation(
            db,
            request,
            CONTRACT,
            cancel,
            () => wakeTaskLaunchQueue(db),
          ),
        },
      },
      cancel,
    );
  } catch (error) {
    return externalTaskLaunchErrorResponse(error);
  }
}
