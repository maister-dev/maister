import type { NextResponse } from "next/server";
import type { ExtCtx } from "@/lib/tokens/ext-handler";

import { getDb } from "@/lib/db/client";
import { handleExt } from "@/lib/tokens/ext-handler";
import { acceptTokenTaskLaunch } from "@/lib/tasks/launch-intent";
import { taskLaunchRequestKey } from "@/lib/tasks/launch-http";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";
import {
  externalTaskLaunchAudit,
  externalTaskLaunchContinuation,
  externalTaskLaunchErrorResponse,
  externalTaskLaunchPrincipal,
  externalTaskLaunchProject,
  externalTaskLaunchReceiptResponse,
  externalTaskLaunchMediaRefusal,
  externalVersionedLaunchAudit,
  readExternalTaskLaunchBody,
  readVersionedExternalTaskLaunchBody,
} from "@/lib/tasks/launch-external";
import { acceptVersionedTokenTaskLaunch, hasTaskLaunchV2Body, taskLaunchV2Response } from "@/lib/tasks/launch-v2";

const ENDPOINT = "POST /api/v1/ext/task-launch-intents";
const CONTRACT = { endpoint: ENDPOINT, statusCode: 202 } as const;

export async function POST(request: Request): Promise<NextResponse> {
  const db = getDb();
  const versioned = hasTaskLaunchV2Body(request);
  const readBody = versioned ? readVersionedExternalTaskLaunchBody : readExternalTaskLaunchBody;
  const accept = async (context: ExtCtx): Promise<NextResponse> => {
    try {
      const principal = await externalTaskLaunchPrincipal(db, request, context);
      const key = taskLaunchRequestKey(request);
      const refusal = externalTaskLaunchMediaRefusal(request);
      if (refusal) return refusal;
      if (versioned) {
        const input = await readVersionedExternalTaskLaunchBody(request.clone());
        const receipt = await acceptVersionedTokenTaskLaunch(db, principal, input, key, externalVersionedLaunchAudit(context, CONTRACT));
        return taskLaunchV2Response(receipt, 202, `/api/v1/ext/task-launch-intents/${receipt.requestId}`);
      }
      const body = await readExternalTaskLaunchBody(request.clone());
      const receipt = await acceptTokenTaskLaunch(
        db,
        principal,
        body,
        key,
        externalTaskLaunchAudit(context, CONTRACT),
      );

      wakeAcceptedTaskLaunch(db, receipt);

      return externalTaskLaunchReceiptResponse(receipt);
    } catch (error) {
      return externalTaskLaunchErrorResponse(error);
    }
  };

  try {
    return await handleExt(
      request,
      {
        scopeLabel: "runs:launch",
        admitLibrarian: !versioned,
        endpoint: ENDPOINT,
        method: "POST",
        successAuditInWork: true,
        db,
        resolveProjectId: async () => {
          const body = await readBody(request.clone());

          return externalTaskLaunchProject(db, body.taskId);
        },
        idempotency: versioned ? undefined : {
          kind: "run_launch",
          keyMaxLength: 256,
          target: { route: "/api/v1/ext/task-launch-intents" },
          parseBody: readExternalTaskLaunchBody,
          continuation: externalTaskLaunchContinuation(
            db,
            request,
            CONTRACT,
            accept,
            (receipt) => wakeAcceptedTaskLaunch(db, receipt),
          ),
        },
      },
      accept,
    );
  } catch (error) {
    return externalTaskLaunchErrorResponse(error);
  }
}
