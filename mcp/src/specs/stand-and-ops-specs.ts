import type { ToolSpec } from "./types";

import { z } from "zod";

export const operationSelector = z.union([
  z.strictObject({
    operationId: z
      .string()
      .min(1)
      .max(256)
      .refine((id) => id !== "." && id !== ".."),
  }),
  z.strictObject({
    kind: z.string().min(1).max(256),
    version: z.number().int().min(1).max(2147483647),
    destination: z.string().min(1).max(512),
    key: z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/),
  }),
]);

export const standOperationSelector: ToolSpec["inputSchema"] = {
  type: "object",
  additionalProperties: false,
  required: ["operationId"],
  properties: { operationId: { type: "string", minLength: 1, maxLength: 128 } },
};

export const OPERATION_TOOL_SPECS: Record<string, ToolSpec> = {
  operation_get: {
    description:
      "Recover an external operation using the original credential. Supply its operationId or the original kind, version, canonical destination and client key. An expired receipt cannot be executed again.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      anyOf: operationSelector.options.map((option) =>
        z.toJSONSchema(option, { target: "draft-7" }),
      ),
    },
  },
  observatory_summary: {
    description:
      "Read scoped installation run counts, successful executions and elapsed durations by project.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slug: { type: "string", minLength: 1, maxLength: 192 },
        period: { type: "string", enum: ["24h", "7d", "30d"], default: "7d" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
        cursor: { type: "string", minLength: 1, maxLength: 2048 },
      },
    },
  },
};

export const STAND_TOOL_SPECS: Record<string, ToolSpec> = {
  stand_operation_get: {
    description:
      "Read the current effect, independent verification, and receipt IDs for an operation appointed to this specialist.",
    inputSchema: standOperationSelector,
    annotations: { readOnlyHint: true },
  },
  stand_operation_logs: {
    description:
      "Read a bounded sanitized log excerpt for the appointed stand operation under a current logs grant.",
    inputSchema: standOperationSelector,
    annotations: { readOnlyHint: true },
  },
  stand_operation_observe: {
    description:
      "Observe the exact configured service before an approved restart. Retains the target observation as evidence.",
    inputSchema: standOperationSelector,
  },
  stand_operation_dispatch: {
    description:
      "Dispatch one already approved restart under the current execution fence. If delivery is uncertain, inspect the original operation and use the human recovery flow.",
    inputSchema: standOperationSelector,
  },
  stand_operation_verify: {
    description:
      "Run a fresh independent health probe after the operation has a confirmed applied restart receipt.",
    inputSchema: standOperationSelector,
  },
  stand_operation_create: {
    description:
      "Retain one exact operation intent for a configured component appointed to this assignment, or adopt the exact restart successor already appointed by a human. Reuse the same idempotency key and input on replay. A restart intent awaits exact human approval and current execution authorization.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "assignmentId",
        "expectedRevision",
        "inputRevision",
        "componentId",
        "action",
        "idempotencyKey",
      ],
      properties: {
        assignmentId: { type: "string", minLength: 1, maxLength: 128 },
        expectedRevision: { type: "integer", minimum: 1, maximum: 2147483647 },
        inputRevision: { type: "integer", minimum: 1, maximum: 2147483647 },
        componentId: { type: "string", minLength: 1, maxLength: 128 },
        action: {
          type: "string",
          enum: ["inspect", "logs", "restart", "verify"],
        },
        idempotencyKey: {
          type: "string",
          minLength: 8,
          maxLength: 128,
          pattern: "^[A-Za-z0-9._:-]+$",
        },
      },
    },
  },
};
