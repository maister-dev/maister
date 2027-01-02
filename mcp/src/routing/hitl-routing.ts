import type { ResolvedRoute } from "./types";

import { z } from "zod";

import { encodePathSegment } from "../path-segment";

const hitlRespondChosenDispositionSchema = z
  .enum(["resume", "record_only"])
  .optional();

export function resolveHitlRoute(
  name: string,
  args: Record<string, unknown>,
): ResolvedRoute | null {
  switch (name) {
    case "hitl_media_upload_reserve":
    case "hitl_media_upload_cancel":
    case "hitl_media_upload_status": {
      const { runId, hitlRequestId, fieldId, uploadId, ...body } = args;
      const path = `/api/v1/ext/runs/${encodePathSegment(runId, "runId")}/hitl/${encodePathSegment(hitlRequestId, "hitlRequestId")}/fields/${encodePathSegment(fieldId, "fieldId")}/uploads`;

      if (name === "hitl_media_upload_cancel")
        return {
          method: "DELETE",
          path:
            path +
            "/" +
            encodePathSegment(uploadId, "uploadId") +
            "?expectedDraftVersion=" +
            encodeURIComponent(String(body.expectedDraftVersion)),
        };

      return name === "hitl_media_upload_reserve"
        ? { method: "POST", path, body }
        : {
            method: "GET",
            path:
              uploadId === undefined
                ? path
                : path + "/" + encodePathSegment(uploadId, "uploadId"),
          };
    }
    case "hitl_list": {
      const query = new URLSearchParams();

      for (const key of ["cursor", "limit", "schemaRequestId", "schemaCursor"]) {
        if (args[key] !== undefined) query.set(key, String(args[key]));
      }
      const path = `/api/v1/ext/runs/${encodePathSegment(args.runId, "runId")}/hitl`;

      return { method: "GET", path: query.size ? `${path}?${query}` : path };
    }
    case "hitl_lookup_options": {
      const lookup = (["runId", "hitlRequestId", "questionId"] as const).map(
        (key) => encodePathSegment(args[key], key),
      );
      const [runId, hitlRequestId, questionId] = lookup;
      const query = new URLSearchParams();

      for (const key of ["q", "limit", "cursor"]) {
        if (args[key] !== undefined) query.set(key, String(args[key]));
      }
      if (Array.isArray(args.selectedId))
        for (const id of args.selectedId) query.append("selectedId", String(id));
      const pathname = `/api/v1/ext/runs/${runId}/hitl/${hitlRequestId}/lookup/${questionId}`;

      return {
        method: "GET",
        path: query.size ? `${pathname}?${query}` : pathname,
      };
    }
    case "hitl_inbox": {
      const query = new URLSearchParams();

      for (const key of ["cursor", "limit", "includeCompany"]) {
        if (args[key] !== undefined) query.set(key, String(args[key]));
      }

      return {
        method: "GET",
        path: query.size ? `/api/v1/ext/hitl?${query}` : "/api/v1/ext/hitl",
      };
    }
    case "hitl_review_preview": {
      const { runId, hitlRequestId, response } = args as {
        runId: string;
        hitlRequestId: string;
        response: Record<string, unknown>;
      };

      return {
        method: "POST",
        path: `/api/v1/ext/runs/${encodePathSegment(runId, "runId")}/hitl/${encodePathSegment(hitlRequestId, "hitlRequestId")}/review-feedback-preview`,
        body: { response },
      };
    }
    case "hitl_delivery_retry":
      return {
        method: "POST",
        path: `/api/v1/ext/runs/${encodePathSegment(args.runId, "runId")}/hitl/${encodePathSegment(args.hitlRequestId, "hitlRequestId")}/answer/retry-delivery`,
        body: { acceptedId: args.acceptedId },
      };
    case "hitl_answer_get":
      return {
        method: "GET",
        path: `/api/v1/ext/runs/${encodePathSegment(args.runId, "runId")}/hitl/${encodePathSegment(args.hitlRequestId, "hitlRequestId")}/answer`,
      };
    case "hitl_respond": {
      const {
        runId,
        hitlRequestId,
        optionId,
        response,
        confidence,
        additionalNote,
        chosenDisposition: rawChosenDisposition,
        reviewSourceFingerprint,
        reviewFeedbackFingerprint,
      } = args as {
        runId: string;
        hitlRequestId: string;
        optionId?: string;
        response?: unknown;
        confidence?: number;
        additionalNote?: string;
        chosenDisposition?: unknown;
        reviewSourceFingerprint?: string;
        reviewFeedbackFingerprint?: string;
      };
      const chosenDisposition: "resume" | "record_only" | undefined =
        hitlRespondChosenDispositionSchema.parse(rawChosenDisposition);
      const body: Record<string, unknown> = {};

      if (optionId !== undefined) body.optionId = optionId;
      if (response !== undefined) body.response = response;
      if (confidence !== undefined) body.confidence = confidence;
      if (additionalNote !== undefined) body.additionalNote = additionalNote;
      if (chosenDisposition !== undefined)
        body.chosenDisposition = chosenDisposition;
      if (reviewSourceFingerprint !== undefined)
        body.reviewSourceFingerprint = reviewSourceFingerprint;
      if (reviewFeedbackFingerprint !== undefined)
        body.reviewFeedbackFingerprint = reviewFeedbackFingerprint;

      return {
        method: "POST",
        path: `/api/v1/ext/runs/${encodePathSegment(runId, "runId")}/hitl/${encodePathSegment(hitlRequestId, "hitlRequestId")}/respond`,
        body,
      };
    }
    case "ask_human": {
      const {
        slug,
        taskId,
        question,
        schema,
        reTriggerMode,
        requestKey,
        continuationVersion,
        continuationDisposition,
        continuationInstruction,
      } = args as {
        slug: string;
        taskId: string;
        question: string;
        schema: Record<string, unknown>;
        reTriggerMode?: "agent" | "triage";
        requestKey?: string;
        continuationVersion?: 1;
        continuationDisposition?:
          | "resume"
          | "new_attempt"
          | "record_only"
          | "human_choice";
        continuationInstruction?: string;
      };
      const body: Record<string, unknown> = { question, schema };

      if (reTriggerMode !== undefined) body.reTriggerMode = reTriggerMode;
      if (requestKey !== undefined) body.requestKey = requestKey;
      if (continuationVersion !== undefined)
        body.continuationVersion = continuationVersion;
      if (continuationDisposition !== undefined)
        body.continuationDisposition = continuationDisposition;
      if (continuationInstruction !== undefined)
        body.continuationInstruction = continuationInstruction;

      return {
        method: "POST",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}/human-asks`,
        body,
      };
    }
    default:
      return null;
  }
}
