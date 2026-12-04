import { NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { acceptInteractiveTaskLaunch } from "@/lib/tasks/launch-intent";
import {
  assertInteractiveLaunchOrigin,
  readTaskLaunchBody,
  taskLaunchErrorResponse,
  taskLaunchRequestKey,
} from "@/lib/tasks/launch-http";
import { interactiveTaskLaunchBodySchema, interactiveTaskLaunchV2BodySchema } from "@/lib/tasks/launch-schema";
import { MaisterError } from "@/lib/errors";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";
import {
  acceptVersionedInteractiveTaskLaunch,
  acceptsTaskLaunchV2,
  hasTaskLaunchV2Body,
  requiresTaskLaunchV2Receipt,
  taskLaunchV2Response,
} from "@/lib/tasks/launch-v2";

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const principal = await interactiveTaskLaunchPrincipal();

    assertInteractiveLaunchOrigin(request);
    const requestKey = taskLaunchRequestKey(request);
    if (hasTaskLaunchV2Body(request)) {
      if (!acceptsTaskLaunchV2(request)) return requiresTaskLaunchV2Receipt();
      const parsed = interactiveTaskLaunchV2BodySchema.safeParse(
        await readTaskLaunchBody(request),
      );
      if (!parsed.success)
        throw new MaisterError("CONFIG", "Task launch body is invalid", {
          details: { reason: "launch_request_invalid" },
        });
      const receipt = await acceptVersionedInteractiveTaskLaunch(getDb(), principal, parsed.data, requestKey);
      return taskLaunchV2Response(receipt, 202, `/api/task-launch-intents/${receipt.requestId}`);
    }
    if (acceptsTaskLaunchV2(request))
      throw new MaisterError("CONFIG", "Versioned task launches require the v2 Content-Type", {
        details: { reason: "launch_request_invalid" },
      });
    const parsed = interactiveTaskLaunchBodySchema.safeParse(
      await readTaskLaunchBody(request),
    );

    if (!parsed.success)
      throw new MaisterError("CONFIG", "Task launch body is invalid", {
        details: { reason: "launch_request_invalid" },
      });
    const receipt = await acceptInteractiveTaskLaunch(
      getDb(),
      principal,
      parsed.data,
      requestKey,
    );

    wakeAcceptedTaskLaunch(getDb(), receipt);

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
