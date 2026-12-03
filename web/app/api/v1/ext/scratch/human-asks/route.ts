import "server-only";

import { NextRequest, NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { requestScratchQuestion } from "@/lib/scratch-runs/structured-question";
import { SCRATCH_QUESTION_SCOPE } from "@/lib/scratch-runs/structured-ask-contract";
import {
  SCOPED_HUMAN_ASK_MAX_BYTES,
  scopedHumanAskBodySchema,
} from "@/lib/services/agent-question-contract";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";
import { privateErrorResponse } from "@/lib/api/private-json";

const endpoint = "POST /api/v1/ext/scratch/human-asks";

export function POST(req: NextRequest): Promise<NextResponse> {
  return handleOwnedExt(
    req,
    {
      scopeLabel: SCRATCH_QUESTION_SCOPE,
      method: "POST",
      endpoint,
    },
    async ({ actor }) => {
      const parsed = scopedHumanAskBodySchema.safeParse(
        await readBoundedJson(req, SCOPED_HUMAN_ASK_MAX_BYTES),
      );

      if (!parsed.success)
        throw new MaisterError("CONFIG", "Invalid scoped Scratch question");
      const receipt = await requestScratchQuestion(
        getDb(),
        actor.tokenId,
        parsed.data,
      );

      return NextResponse.json(receipt, {
        status: receipt.state === "checkpoint_pending" ? 202 : 200,
      });
    },
    (error) => privateErrorResponse(error, endpoint),
  );
}
