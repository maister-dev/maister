import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import {
  privateErrorResponse,
  privateJson,
  readPrivateJson,
} from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import {
  recordBrainSnapshotFeedback,
  snapshotFeedbackInputSchema,
} from "@/lib/brain/injected-memory-read";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ snapshotId: string }> },
): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();
    const { snapshotId } = await context.params;
    const parsed = snapshotFeedbackInputSchema.safeParse(
      await readPrivateJson(request),
    );

    if (!parsed.success) {
      throw new MaisterError("CONFIG", "Invalid snapshot feedback input");
    }

    const result = await recordBrainSnapshotFeedback(
      getDb(),
      user,
      snapshotId,
      parsed.data,
    );

    return privateJson(result);
  } catch (error) {
    return privateErrorResponse(
      error,
      "POST /api/brain/snapshots/[snapshotId]/feedback",
    );
  }
}
