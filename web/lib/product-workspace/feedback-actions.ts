"use server";

import pino from "pino";

import {
  productFeedbackSchema,
  sendProductFeedback,
} from "./artifact-feedback";

import { requireActiveSession } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";

const log = pino({
  name: "product-feedback-action",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function submitProductFeedback(runId: string, input: unknown) {
  await requireActiveSession();
  const parsed = productFeedbackSchema.safeParse(input);

  if (typeof runId !== "string" || runId.length > 128 || !parsed.success)
    return { state: "invalid" } as const;
  try {
    const receipt = await sendProductFeedback(runId, parsed.data);

    return { state: "accepted", ...receipt } as const;
  } catch (error) {
    const code = isMaisterError(error) ? error.code : "CRASH";
    const reason = isMaisterError(error) ? error.details?.reason : undefined;

    log.warn(
      { runId, revisionId: parsed.data.revisionId, code, reason },
      "[FIX] artifact feedback refused",
    );

    return {
      state:
        reason === "superseded_preview"
          ? "superseded"
          : reason === "feedback_turn_busy"
            ? "busy"
            : "failed",
    } as const;
  }
}
