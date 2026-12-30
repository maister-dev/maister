import type { ToolSpec } from "./types";

import askHumanInputSchema from "../../../runtime/ask-human-input.schema.json";

export const HITL_UPLOAD_TOOL_SPECS: Record<string, ToolSpec> = {
  hitl_media_upload_reserve: {
    description:
      "Reserve a file for one HITL field. Requires exact global personal hitl:attachments:upload. Send the bytes with authenticated HTTP PUT to contentPath, then submit the sealed attachmentId through the native answer tool.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1 },
        hitlRequestId: { type: "string", minLength: 1 },
        fieldId: { type: "string", minLength: 1 },
        intentKey: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          pattern: "^[A-Za-z0-9][A-Za-z0-9_.:-]*$",
        },
        expectedDraftVersion: {
          type: "integer",
          minimum: 0,
          maximum: 2147483646,
        },
        name: { type: "string", minLength: 1, maxLength: 256 },
        byteSize: { type: "integer", minimum: 0, maximum: 8388608 },
        sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
        declaredMediaType: { type: "string", minLength: 1, maxLength: 128 },
      },
      required: [
        "runId",
        "hitlRequestId",
        "fieldId",
        "intentKey",
        "expectedDraftVersion",
        "name",
        "byteSize",
        "sha256",
        "declaredMediaType",
      ],
      additionalProperties: false,
    },
  },
  hitl_media_upload_cancel: {
    description:
      "Cancel one current HITL upload with its observed draft version. Requires exact global personal hitl:attachments:upload. Refresh status after a stale draft conflict.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1 },
        hitlRequestId: { type: "string", minLength: 1 },
        fieldId: { type: "string", minLength: 1 },
        uploadId: { type: "string", minLength: 1 },
        expectedDraftVersion: {
          type: "integer",
          minimum: 0,
          maximum: 2147483647,
        },
      },
      required: [
        "runId",
        "hitlRequestId",
        "fieldId",
        "uploadId",
        "expectedDraftVersion",
      ],
      additionalProperties: false,
    },
  },
  hitl_media_upload_status: {
    description:
      "Inspect the current file draft or a specific reservation for one HITL field. Requires exact global personal hitl:attachments:upload.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1 },
        hitlRequestId: { type: "string", minLength: 1 },
        fieldId: { type: "string", minLength: 1 },
        uploadId: { type: "string", minLength: 1 },
      },
      required: ["runId", "hitlRequestId", "fieldId"],
      additionalProperties: false,
    },
  },
};

export const HITL_TOOL_SPECS: Record<string, ToolSpec> = {
  hitl_list: {
    description:
      "List pending Human requests for a run. For an oversized retained Structured Ask, pass schemaRequestId and follow schemaCursor to read base64 JSON chunks.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        schemaRequestId: { type: "string", minLength: 1, maxLength: 192 },
        schemaCursor: { type: "string", minLength: 1, maxLength: 2048 },
        cursor: { type: "string", minLength: 1, maxLength: 2048 },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["runId"],
    },
  },
  hitl_lookup_options: {
    description:
      "Search a declared Structured Ask catalog under current personal-token authority. Pass nextCursor to continue a search, or pass selectedId to resolve current labels.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1, maxLength: 192 },
        hitlRequestId: { type: "string", minLength: 1, maxLength: 192 },
        questionId: { type: "string", minLength: 1, maxLength: 192 },
        q: { type: "string", maxLength: 128 },
        selectedId: {
          type: "array",
          maxItems: 32,
          items: { type: "string", minLength: 1, maxLength: 256 },
        },
        cursor: { type: "string", minLength: 1, maxLength: 2048 },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["runId", "hitlRequestId", "questionId"],
      additionalProperties: false,
    },
  },
  hitl_inbox: {
    description:
      "List pending HITL requests across projects visible to the owner of a global personal token",
    inputSchema: {
      type: "object",
      properties: {
        cursor: { type: "string", minLength: 1, maxLength: 2048 },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        includeCompany: { type: "boolean" },
      },
    },
  },
  hitl_review_preview: {
    description:
      "Preview an ordinary Human review rework decision without submitting it. Optionally pass workspacePolicy and sessionPolicy inside response. Pass the returned fingerprints (and confirmationFingerprint inside response when workspacePolicy is not keep) to hitl_respond. Requires an exact personal Human answer grant.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1, maxLength: 192 },
        hitlRequestId: { type: "string", minLength: 1, maxLength: 192 },
        response: { type: "object" },
      },
      required: ["runId", "hitlRequestId", "response"],
      additionalProperties: false,
    },
  },
  hitl_delivery_retry: {
    description:
      "Retry delivery with the winning personal token only when hitl_answer_get reports retryAllowed. Use the original acceptedId. Never resubmit answer content.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1, maxLength: 256 },
        hitlRequestId: { type: "string", minLength: 1, maxLength: 256 },
        acceptedId: { type: "string", minLength: 1, maxLength: 256 },
      },
      required: ["runId", "hitlRequestId", "acceptedId"],
      additionalProperties: false,
    },
  },
  hitl_answer_get: {
    description:
      "Read the winning answer receipt after a timeout or closure. Check delivery, file delivery and continuation separately. Requires a personal token with hitl:read.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1, maxLength: 256 },
        hitlRequestId: { type: "string", minLength: 1, maxLength: 256 },
      },
      required: ["runId", "hitlRequestId"],
      additionalProperties: false,
    },
  },
  hitl_respond: {
    description:
      "Answer a pending HITL request for a run. Human-kind requests, Structured Ask and agent questions require a global personal token with exact hitl:respond:human scope and current owner authority. For an ordinary review rework, first call hitl_review_preview and supply both fingerprints (plus optional sessionPolicy and required confirmationFingerprint inside response when workspacePolicy is not keep). Safe public error fields are returned in tool content with isError=true.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        hitlRequestId: { type: "string" },
        optionId: { type: "string", minLength: 1 },
        response: { type: "object" },
        confidence: { type: "number", minimum: 0, maximum: 1 },
        additionalNote: { type: "string", maxLength: 2000 },
        chosenDisposition: {
          type: "string",
          enum: ["resume", "record_only"],
          description:
            "For assignedQuestionVersion=1, choose resume or record_only when requestedDisposition=human_choice. Otherwise omit to accept the requested disposition or choose record_only. Answering new_attempt and confirming the successor both require the browser.",
        },
        reviewSourceFingerprint: {
          type: "string",
          pattern: "^sha256:[a-f0-9]{64}$",
        },
        reviewFeedbackFingerprint: {
          type: "string",
          pattern: "^sha256:[a-f0-9]{64}$",
        },
      },
      required: ["runId", "hitlRequestId"],
    },
  },
  ask_human: {
    description:
      'Ask a Human a task-bound question from this running standalone agent. The server derives the requesting agent and source run. Use reTriggerMode="triage" only from core:triager. Assigned primary task runs use continuationVersion=1 with a per-turn requestKey, optional continuationDisposition (resume|new_attempt|record_only|human_choice, default resume), and optional bounded continuationInstruction (1..2000 chars). Use Structured Ask v1 with kind="structured_ask", version=1, and ordered sections. Ask one independent round at a time. Legacy MAIster forms with schemaVersion=1 and fields remain supported.',
    inputSchema: {
      ...askHumanInputSchema,
      type: "object",
    },
  },
};
