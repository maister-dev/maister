import { NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { readTaskLaunchReceipt } from "@/lib/tasks/launch-receipt";
import { taskLaunchErrorResponse } from "@/lib/tasks/launch-http";
import { taskLaunchForUser } from "@/lib/tasks/launch-access";
import {
  acceptsTaskLaunchLifecycle, acceptsTaskLaunchV2, requiresTaskLaunchV2Receipt, taskLaunchLifecycleResponse,
  taskLaunchV2Response, versionedTaskLaunchLifecycleForUser,
} from "@/lib/tasks/launch-v2";
import { versionedTaskLaunchStream } from "@/lib/tasks/launch-v2-stream";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ intentId: string }> },
): Promise<Response> {
  try {
    const user = await requireActiveSession();
    const { intentId } = await params;
    const db = getDb();
    const lifecycle = await versionedTaskLaunchLifecycleForUser(db, intentId, user.id);
    const versioned = lifecycle?.receipt;
    if (versioned && request.headers.get("accept")?.split(",").some((value) => value.trim() === "text/event-stream"))
      return versionedTaskLaunchStream(db, request, intentId, user.id, versioned);
    if (lifecycle && acceptsTaskLaunchLifecycle(request)) return taskLaunchLifecycleResponse(lifecycle);
    if (versioned)
      return acceptsTaskLaunchV2(request) ? taskLaunchV2Response(versioned) : requiresTaskLaunchV2Receipt();
    const intent = await taskLaunchForUser(db, intentId, user.id);
    return NextResponse.json(
      await readTaskLaunchReceipt(db, intent),
      { headers: { "Cache-Control": "no-store", Vary: "Accept" } },
    );
  } catch (error) {
    return taskLaunchErrorResponse(error);
  }
}
