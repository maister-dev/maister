import { NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { scratchRouteErrorResponse } from "@/app/api/scratch-runs/scratch-route-error";
import { requireActiveSession } from "@/lib/authz";
import { MaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { launchScratchBranch } from "@/lib/scratch-runs/branch-launch";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

const log = pino({
  name: "api-scratch-branch",
  level: process.env.LOG_LEVEL ?? "info",
});
const branchBody = z
  .strictObject({
    requestId: z.uuid(),
    content: z.string().max(60_000),
    attachmentIds: z.array(z.guid()).max(30),
  })
  .refine(
    ({ content, attachmentIds }) =>
      content.trim().length > 0 || attachmentIds.length > 0,
  )
  .refine(
    ({ attachmentIds }) => new Set(attachmentIds).size === attachmentIds.length,
  );

export async function POST(
  request: Request,
  { params }: { params: Promise<{ runId: string; messageId: string }> },
): Promise<NextResponse> {
  const { runId, messageId } = await params;

  try {
    const user = await requireActiveSession();

    assertInteractiveLaunchOrigin(request);
    const body = branchBody.safeParse(
      await readBoundedJson(request, 512 * 1024),
    );

    if (!body.success)
      throw new MaisterError(
        "CONFIG",
        "Expected a request ID, edited message and distinct original attachment IDs",
      );
    const result = await launchScratchBranch({
      runId,
      messageId,
      userId: user.id,
      ...body.data,
    });

    return NextResponse.json(result, { status: 202 });
  } catch (error) {
    return scratchRouteErrorResponse(error, {
      log,
      route: "POST /api/scratch-runs/[runId]/messages/[messageId]/branch",
      runId,
    });
  }
}
