"use server";

import pino from "pino";

import { isMaisterError } from "@/lib/errors";

import {
  productFeedbackSchema,
  sendProductFeedback,
} from "./artifact-feedback";

const log = pino({
  name: "product-feedback-action",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function submitProductFeedback(runId: string, input: unknown) {
  const parsed = productFeedbackSchema.safeParse(input);
  if (typeof runId !== "string" || runId.length > 128 || !parsed.success)
    return { state: "invalid" } as const;
  try {
    const receipt = await sendProductFeedback(runId, parsed.data);
    return { state: "accepted", ...receipt } as const;
  } catch (error) {
    const code = isMaisterError(error) ? error.code : "CRASH";
    const superseded =
      isMaisterError(error) && error.details?.reason === "superseded_preview";
    log.warn(
      { runId, revisionId: parsed.data.revisionId, code },
      "Artifact feedback refused",
    );
    return { state: superseded ? "superseded" : "failed" } as const;
  }
}
