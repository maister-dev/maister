import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import { scratchRouteErrorResponse } from "@/app/api/scratch-runs/scratch-route-error";
import { requireActiveSession } from "@/lib/authz";
import { verifyLivePreviewCapture } from "@/lib/product-workspace/live-preview-capture";
import { parseScratchRequest } from "@/lib/scratch-runs/request";
import { sendScratchUserMessage } from "@/lib/scratch-runs/service";
import { scratchMessageInputSchema } from "@/lib/scratch-runs/types";

const log = pino({
  name: "api-scratch-messages",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const user = await requireActiveSession();
    const parsed = await parseScratchRequest(req, scratchMessageInputSchema);

    log.debug(
      {
        route: "POST /api/scratch-runs/[runId]/messages",
        runId,
        userId: user.id,
        contentType: parsed.contentType,
        fileCount: parsed.uploadedFiles.length,
        metadataAttachmentCount: parsed.body.attachments.length,
      },
      "POST /api/scratch-runs/[runId]/messages parsed request",
    );

    const uploadedFiles = parsed.uploadedFiles.map((file, index) => {
      const receipt = parsed.livePreviewReceipts?.[index];
      if (!receipt) return file;
      return { ...file, sourceProvenance: verifyLivePreviewCapture(receipt, { ...file, runId, userId: user.id }) };
    });
    const response = await sendScratchUserMessage({
      runId,
      body: parsed.body,
      uploadedFiles,
    });

    return NextResponse.json(response, { status: 202 });
  } catch (err) {
    return scratchRouteErrorResponse(err, {
      log,
      route: "POST /api/scratch-runs/[runId]/messages",
      runId,
    });
  }
}
