import type { NextResponse } from "next/server";
import type { ExtCtx } from "@/lib/tokens/ext-handler";

import { getDb } from "@/lib/db/client";
import { handleExt } from "@/lib/tokens/ext-handler";
import { replaceTokenTaskLaunch } from "@/lib/tasks/launch-replace";
import { readTaskLaunchBody, taskLaunchRequestKey } from "@/lib/tasks/launch-http";
import { externalTaskLaunchV2ReplaceSchema } from "@/lib/tasks/launch-schema";
import { launchRefusal } from "@/lib/tasks/launch-resolution";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";
import {
  externalTaskLaunchAudit,
  externalTaskLaunchContinuation,
  externalTaskLaunchErrorResponse,
  externalTaskLaunchIntentProject,
  externalTaskLaunchPrincipal,
  externalTaskLaunchReceiptResponse,
  externalTaskLaunchMediaRefusal,
  externalVersionedLaunchAudit,
  readExternalTaskLaunchReplacement,
} from "@/lib/tasks/launch-external";
import {
  acceptVersionedTokenTaskLaunch, hasTaskLaunchV2Body, requiresTaskLaunchV2Receipt,
  taskLaunchV2Response, versionedTaskLaunchForTokenWrite,
} from "@/lib/tasks/launch-v2";

const CONTRACT = {
  endpoint: "POST /api/v1/ext/task-launch-intents/{intentId}/replace",
  statusCode: 202,
} as const;

export async function POST(
  request: Request,
  route: { params: Promise<{ intentId: string }> },
): Promise<NextResponse> {
  const db = getDb();
  const versioned = hasTaskLaunchV2Body(request);
  const { intentId } = await route.params;
  const replace = async (context: ExtCtx): Promise<NextResponse> => {
    try {
      const principal = await externalTaskLaunchPrincipal(db, request, context);
      const key = taskLaunchRequestKey(request);
      const refusal = externalTaskLaunchMediaRefusal(request);
      if (refusal) return refusal;
      if (await versionedTaskLaunchForTokenWrite(db, intentId, principal)) {
        if (!versioned) return requiresTaskLaunchV2Receipt();
        const parsed = externalTaskLaunchV2ReplaceSchema.safeParse(await readTaskLaunchBody(request.clone()));
        if (!parsed.success) throw launchRefusal("launch_request_invalid", "CONFIG");
        const { expectedStateVersion, ...input } = parsed.data;
        const result = await acceptVersionedTokenTaskLaunch(db, principal, input, key,
          externalVersionedLaunchAudit(context, CONTRACT), { requestId: intentId, expectedStateVersion });
        return taskLaunchV2Response(result, 202, `/api/v1/ext/task-launch-intents/${result.requestId}`);
      }
      const body = await readExternalTaskLaunchReplacement(request.clone());
      const receipt = await replaceTokenTaskLaunch(
        db,
        principal,
        intentId,
        body,
        key,
        externalTaskLaunchAudit(context, CONTRACT),
      );

      wakeAcceptedTaskLaunch(db, receipt);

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
          kind: "task_launch_replace",
          keyMaxLength: 256,
          target: {
            route: "/api/v1/ext/task-launch-intents/{intentId}/replace",
            intentId,
          },
          parseBody: readExternalTaskLaunchReplacement,
          continuation: externalTaskLaunchContinuation(
            db,
            request,
            CONTRACT,
            replace,
            (receipt) => wakeAcceptedTaskLaunch(db, receipt),
          ),
        },
      },
      replace,
    );
  } catch (error) {
    return externalTaskLaunchErrorResponse(error);
  }
}
