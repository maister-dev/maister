import { NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { replaceInteractiveTaskLaunch } from "@/lib/tasks/launch-replace";
import { interactiveTaskLaunchReplaceBodySchema, interactiveTaskLaunchV2ReplaceSchema } from "@/lib/tasks/launch-schema";
import {
  assertInteractiveLaunchOrigin,
  readTaskLaunchBody,
  taskLaunchErrorResponse,
  taskLaunchRequestKey,
} from "@/lib/tasks/launch-http";
import { MaisterError } from "@/lib/errors";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";
import {
  acceptsTaskLaunchV2,
  acceptVersionedInteractiveTaskLaunch,
  hasTaskLaunchV2Body,
  requiresTaskLaunchV2Receipt,
  taskLaunchV2Response,
  versionedTaskLaunchForUser,
} from "@/lib/tasks/launch-v2";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ intentId: string }> },
): Promise<NextResponse> {
  try {
    const principal = await interactiveTaskLaunchPrincipal();

    assertInteractiveLaunchOrigin(request);
    const key = taskLaunchRequestKey(request);
    const { intentId } = await params;
    const db = getDb();
    const versioned = await versionedTaskLaunchForUser(db, intentId, principal.userId);
    if (versioned) {
      if (!acceptsTaskLaunchV2(request)) return requiresTaskLaunchV2Receipt();
      if (!hasTaskLaunchV2Body(request))
        throw new MaisterError("CONFIG", "Versioned replacement requires the v2 Content-Type", {
          details: { reason: "launch_request_invalid" },
        });
      const parsed = interactiveTaskLaunchV2ReplaceSchema.safeParse(await readTaskLaunchBody(request));
      if (!parsed.success)
        throw new MaisterError("CONFIG", "Replacement body is invalid", {
          details: { reason: "launch_request_invalid" },
        });
      const { expectedStateVersion, ...input } = parsed.data;
      const receipt = await acceptVersionedInteractiveTaskLaunch(
        db, principal, input, key, { requestId: intentId, expectedStateVersion },
      );
      return taskLaunchV2Response(receipt, 202, `/api/task-launch-intents/${receipt.requestId}`);
    }
    const parsed = interactiveTaskLaunchReplaceBodySchema.safeParse(await readTaskLaunchBody(request));

    if (!parsed.success)
      throw new MaisterError("CONFIG", "Replacement body is invalid", {
        details: { reason: "launch_request_invalid" },
      });
    const receipt = await replaceInteractiveTaskLaunch(
      db,
      principal,
      intentId,
      parsed.data,
      key,
    );

    wakeAcceptedTaskLaunch(db, receipt);

    return NextResponse.json(receipt, {
      status: 202,
      headers: {
        Location: `/api/task-launch-intents/${receipt.intentId}`,
        "Cache-Control": "no-store",
        Vary: "Accept",
      },
    });
  } catch (error) {
    return taskLaunchErrorResponse(error);
  }
}
