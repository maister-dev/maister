import type { ToolSpec } from "./types";

import { taskStatement } from "./types";

export const LIBRARIAN_TOOL_SPECS: Record<string, ToolSpec> = {
  librarian_memory_remember: {
    description:
      "Remember an explicit fact, goal, commitment or preference the owner asked to retain. Only an owner-message turn may call this tool.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["preference", "goal", "commitment", "fact"],
        },
        content: { type: "string", minLength: 1, maxLength: 2000 },
        scope: { type: "string", enum: ["general", "project"] },
        projectSlug: { type: "string", minLength: 1 },
        validUntil: { type: "string" },
        operationKey: { type: "string", minLength: 1, maxLength: 128 },
      },
      required: ["kind", "content", "scope", "operationKey"],
    },
  },
  librarian_history_search: {
    description:
      "Search the owner's librarian conversation history. Results from older segments are labeled and current project visibility is enforced.",
    inputSchema: {
      type: "object",
      properties: { q: { type: "string", minLength: 1, maxLength: 200 } },
      required: ["q"],
    },
  },
  librarian_card_propose: {
    description:
      "Propose a statement change, human confirmation, or inferred memory suggestion card. The owner reviews and decides it in the MAIster panel; this tool never performs the proposed action.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "task_files",
            "statement_accept",
            "hitl_respond",
            "run_promote",
            "run_discard",
            "memory_suggest",
          ],
        },
        taskId: { type: "string" },
        expectedRevision: { type: "integer", minimum: 0 },
        statement: { type: "object" },
        runId: { type: "string" },
        hitlRequestId: { type: "string" },
        response: { type: "object" },
        mode: {
          type: "string",
          enum: ["local_merge", "rebase_merge", "pull_request"],
        },
        reviewedTargetCommit: { type: "string" },
        sources: {
          type: "array",
          minItems: 1,
          maxItems: 6,
          items: {
            oneOf: [
              {
                type: "object",
                additionalProperties: false,
                required: ["kind", "position"],
                properties: {
                  kind: { const: "composer" },
                  position: { type: "integer", minimum: 1, maximum: 6 },
                },
              },
              {
                type: "object",
                additionalProperties: false,
                required: ["kind", "questionKey", "fieldId"],
                properties: {
                  kind: { const: "answer" },
                  questionKey: { type: "string" },
                  fieldId: { type: "string" },
                },
              },
            ],
          },
        },
        destination: {
          oneOf: [
            {
              type: "object",
              additionalProperties: false,
              required: ["kind", "projectId", "title", "statement"],
              properties: {
                kind: { const: "create" },
                projectId: { type: "string" },
                title: { type: "string" },
                statement: taskStatement,
                flowId: { type: "string" },
              },
            },
            {
              type: "object",
              additionalProperties: false,
              required: ["kind", "projectId", "taskId", "expectedRevision"],
              properties: {
                kind: { const: "update" },
                projectId: { type: "string" },
                taskId: { type: "string" },
                expectedRevision: { type: "integer", minimum: 0 },
                title: { type: "string" },
                prompt: { type: "string" },
              },
            },
          ],
        },
        memory: { type: "object" },
        operationKey: { type: "string", minLength: 1, maxLength: 128 },
      },
      required: ["action", "operationKey"],
    },
  },
};
