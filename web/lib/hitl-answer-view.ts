import "server-only";

import type {
  HitlAnswerState,
  HitlStoredResponse,
  HumanAnswerAttribution,
} from "@/lib/hitl-response-contract";
import type { JsonValue } from "@/lib/hitl-response-contract";

import {
  isConsensusResolutionSchema,
  isReviewSchema,
} from "@/lib/flows/hitl-validate";
import { taskLaunchBodySchema } from "@/lib/tasks/launch-schema";
import {
  publicStructuredAskAnswers,
  structuredAskDeclaration,
  versionedStructuredAskSchema,
} from "@/lib/structured-ask";

export type HitlAnswerView = {
  answerState: HitlAnswerState;
  storedResponse: HitlStoredResponse | null;
  answerAttribution?: HumanAnswerAttribution;
  additionalNote?: string;
};

function containsPrivateKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsPrivateKey);
  if (value === null || typeof value !== "object") return false;

  return Object.entries(value as Record<string, unknown>).some(
    ([key, child]) => key.startsWith("_") || containsPrivateKey(child),
  );
}

export function projectHitlAnswer(input: {
  kind: string;
  response: unknown;
  responseIsNotNull: boolean;
  respondedAt: Date | null;
  confidence?: number | null;
  schema?: unknown;
  answerAttribution?: HumanAnswerAttribution | null;
  additionalNote?: string | null;
}): HitlAnswerView {
  const view = replayableHitlAnswer(input);

  if (!input.responseIsNotNull) return view;

  return {
    ...view,
    ...(input.answerAttribution
      ? { answerAttribution: input.answerAttribution }
      : {}),
    ...(input.additionalNote ? { additionalNote: input.additionalNote } : {}),
  };
}

export function projectStoredStructuredAskDisplay(
  schema: unknown,
  response: unknown,
): { answers: Record<string, unknown> } | undefined {
  const form = versionedStructuredAskSchema.safeParse(structuredAskDeclaration(schema));

  return form.success
    ? publicStructuredAskAnswers(form.data, response)?.response
    : undefined;
}

function replayableHitlAnswer(input: {
  kind: string;
  response: unknown;
  responseIsNotNull: boolean;
  respondedAt: Date | null;
  confidence?: number | null;
  schema?: unknown;
}): HitlAnswerView {
  if (input.respondedAt !== null) return { answerState: "closed", storedResponse: null };
  if (!input.responseIsNotNull) {
    return { answerState: "open", storedResponse: null };
  }

  if (input.kind === "permission") {
    const optionId =
      input.response !== null && typeof input.response === "object"
        ? (input.response as { optionId?: unknown }).optionId
        : undefined;

    return {
      answerState: "answer_stored",
      storedResponse:
        typeof optionId === "string" && optionId.length > 0
          ? { optionId }
          : null,
    };
  }
  if (input.kind === "budget_breach") {
    const stored = input.response as {
      optionId?: unknown;
      restartLaunch?: unknown;
    } | null;
    const request = taskLaunchBodySchema.safeParse(stored?.restartLaunch);

    return {
      answerState: "answer_stored",
      storedResponse:
        stored?.optionId === "restart" &&
        request.success &&
        request.data.relaunchOfRunId
          ? { optionId: "restart", restartLaunch: request.data }
          : null,
    };
  }

  if (
    input.kind !== "form" &&
    input.kind !== "human" &&
    input.kind !== "agent_question"
  ) {
    return { answerState: "answer_stored", storedResponse: null };
  }

  if (
    isReviewSchema(input.schema) ||
    isConsensusResolutionSchema(input.schema)
  ) {
    return { answerState: "answer_stored", storedResponse: null };
  }

  if (containsPrivateKey(input.response)) {
    return { answerState: "answer_stored", storedResponse: null };
  }
  const form = versionedStructuredAskSchema.safeParse(
    structuredAskDeclaration(input.schema),
  );

  if (
    (form.success && publicStructuredAskAnswers(form.data, input.response)?.hasHiddenValues !== false) ||
    (!form.success && (structuredAskDeclaration(input.schema) !== undefined ||
      (typeof input.response === "object" && input.response !== null && "answers" in input.response)))
  )
    return { answerState: "answer_stored", storedResponse: null };

  if (
    input.confidence !== undefined &&
    input.confidence !== null &&
    input.response !== null &&
    typeof input.response === "object" &&
    !Array.isArray(input.response) &&
    (input.response as Record<string, unknown>).confidence !== input.confidence
  ) {
    return { answerState: "answer_stored", storedResponse: null };
  }

  return {
    answerState: "answer_stored",
    storedResponse: {
      response: input.response as JsonValue,
      ...(input.confidence !== undefined && input.confidence !== null
        ? { confidence: input.confidence }
        : {}),
    },
  };
}
