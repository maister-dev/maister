import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import { z } from "zod";

export type ToolSpec = {
  description: string;
  inputSchema: Tool["inputSchema"];
  annotations?: Tool["annotations"];
};

/** Compose disjoint tool spec maps and fail eagerly if any tool name collides. */
export function composeToolSpecs(
  ...groups: readonly Readonly<Record<string, ToolSpec>>[]
): Record<string, ToolSpec> {
  const combined: Record<string, ToolSpec> = {};

  for (const group of groups) {
    for (const [name, spec] of Object.entries(group)) {
      if (Object.hasOwn(combined, name)) {
        throw new Error(`Duplicate MCP tool spec registration: ${name}`);
      }
      combined[name] = spec;
    }
  }

  return combined;
}

// ADR-206: mirrors `TaskSourceInput` in the external OpenAPI.
export const TASK_SOURCE_PROPERTIES = {
  kind: { type: "string", pattern: "^[a-z][a-z0-9_-]{1,31}$" },
  instance: {
    type: "string",
    minLength: 1,
    maxLength: 253,
    pattern: "^[a-z0-9][a-z0-9._-]*$",
  },
  scope: { type: "string", minLength: 1, maxLength: 256 },
  externalId: { type: "string", minLength: 1, maxLength: 256 },
  externalKey: { type: "string", minLength: 1, maxLength: 64 },
  url: { type: "string", maxLength: 2048, pattern: "^https://[^/@\\s]+(/|$)" },
};

export const clarificationRecipient = z.guid();
export const recipientGuidance =
  "Use the matching userId UUID from project_members_list for recipientUserId. Ask the owner if the name is ambiguous.";

const statementText = { type: "string", minLength: 1 } as const;
const statementList = { type: "array", items: statementText } as const;

export const statementFields = {
  context: statementText,
  goal: statementText,
  acceptance: statementList,
  constraints: statementList,
  outOfScope: statementList,
  links: statementList,
  openQuestions: statementList,
};

export const taskStatement = {
  type: "object",
  properties: statementFields,
  required: Object.keys(statementFields),
} as const;

export const librarianStatement = {
  ...taskStatement,
  additionalProperties: false,
};

export const librarianStatementInput = z.fromJSONSchema(librarianStatement);
