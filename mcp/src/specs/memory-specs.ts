import type { ToolSpec } from "./types";

import { z } from "zod";

import agentMemorySchema from "../../../runtime/agent-memory.schema.json";

import { vaultSearchInput } from "../librarian-vault-tools";

const rawAgentMemorySchema: Record<string, unknown> = agentMemorySchema;

export const agentMemoryInput = z.fromJSONSchema(
  rawAgentMemorySchema as z.core.JSONSchema.JSONSchema,
);

const vaultPage = {
  cursor: { type: "string", minLength: 1, maxLength: 2048 },
  limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
};

export const MEMORY_TOOL_SPECS: Record<string, ToolSpec> = {
  memory_recall: {
    description:
      "Recall relevant project-memory items (ADR-122) via hybrid vector + lexical ranking. No LLM at read. Requires the project's Brain to be enabled and (for agent tokens) can_read_brain.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        q: { type: "string", minLength: 1, maxLength: 2000 },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        kinds: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "lesson",
              "observation",
              "state_fact",
              "decision",
              "direction",
            ],
          },
        },
        minConfidence: { type: "number", minimum: 0, maximum: 1 },
      },
      required: ["slug", "q"],
    },
  },
  memory_clusters: {
    description:
      "List recurring Project Brain evidence clusters for an improver agent. Server-computed from embedding proximity and shared provenance. Requires memory:read and can_read_brain for agent tokens.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        kinds: {
          type: "array",
          items: {
            type: "string",
            enum: ["lesson", "observation", "state_fact"],
          },
        },
        minRecurrence: { type: "integer", minimum: 2, maximum: 20 },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["slug"],
    },
  },
  memory_propose: {
    description:
      "Create a Project Brain improvement proposal from evidence and a draft. Project autonomy may auto-draft allowed low-risk catalog proposals, but this never publishes or writes repo files. Requires memory:write and can_write_brain for agent tokens.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        kind: {
          type: "string",
          enum: ["rule", "skill", "flow", "adr", "roadmap", "state"],
        },
        evidenceItemIds: {
          type: "array",
          items: { type: "string" },
        },
        draft: {
          type: "object",
          additionalProperties: true,
        },
        blastRadius: {
          type: "string",
          enum: ["low", "medium", "high"],
        },
        clusterHash: { type: ["string", "null"] },
        rationale: { type: "string", maxLength: 4000 },
      },
      required: ["slug", "kind", "draft"],
    },
  },
  memory_retain: {
    description:
      "Retain a project-memory item (ADR-122). Embeds; an exact duplicate is a no-op, a near item is recorded as a review candidate, never merged. Requires the project's Brain to be enabled and (for agent tokens) can_write_brain. The body carries no project id.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        content: { type: "string", minLength: 1, maxLength: 32000 },
        kind: {
          type: "string",
          enum: [
            "lesson",
            "observation",
            "state_fact",
            "decision",
            "direction",
          ],
        },
        title: { type: "string", minLength: 1, maxLength: 512 },
        tags: {
          type: "array",
          maxItems: 10,
          items: { type: "string", minLength: 1, maxLength: 64 },
        },
      },
      required: ["slug", "content", "kind"],
    },
  },
  memory: {
    description:
      "Work in the current session's private /memories vault. View one note or a directory page, create a note, replace one literal occurrence, insert text, delete or rename a note or folder. Pass the observed revision and hash for changes and reuse a request key for retries.",
    inputSchema: agentMemorySchema as ToolSpec["inputSchema"],
  },
  memory_search: {
    description:
      "Search visible notes in the session vault. Text queries default to hybrid search with lexical fallback. A tag alone lists matching notes.",
    inputSchema: vaultSearchInput,
    annotations: { readOnlyHint: true },
  },
  memory_backlinks: {
    description:
      "List visible current notes linking to the specified vault note path.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        ...vaultPage,
        path: {
          type: "string",
          minLength: 1,
          maxLength: 512,
          pattern: "^/memories(?:/[^/]+)*$",
        },
      },
    },
    annotations: { readOnlyHint: true },
  },
  memory_tags: {
    description: "List frontmatter tags and counts of visible current notes.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: vaultPage,
    },
    annotations: { readOnlyHint: true },
  },
  memory_promote: {
    description:
      "Submit an exact current vault note revision as evidence for a governed Brain or knowledge proposal. Returns a pending submission receipt and a link for inspecting its review state.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "ifRevisionId", "ifHash", "requestKey", "target"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 256 },
        path: {
          type: "string",
          minLength: 1,
          maxLength: 512,
          pattern: "^/memories(?:/[^/]+)*$",
        },
        ifRevisionId: { type: "string", minLength: 1, maxLength: 192 },
        ifHash: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          pattern: "^[a-f0-9]{64}$",
        },
        requestKey: {
          type: "string",
          minLength: 8,
          maxLength: 128,
          pattern: "^[A-Za-z0-9_.:-]{8,128}$",
        },
        target: {
          type: "object",
          additionalProperties: false,
          required: ["kind", "ownerKind", "ownerId"],
          properties: {
            kind: { type: "string", enum: ["brain", "knowledge"] },
            ownerKind: { type: "string", enum: ["project", "company"] },
            ownerId: { type: "string", minLength: 1, maxLength: 192 },
          },
        },
      },
    },
  },
  agent_memory_write: {
    description:
      "Deprecated for one release. Use the memory tool for new work. This compatibility command replaces /memories/index.md in the current session vault. Supply its current ifHash, or null for a first write. A conflict includes the authorized current index state.",
    inputSchema: {
      type: "object",
      // D24: `dispatchTool` silently drops args it does not destructure, and the
      // project-scope prompt block tells the agent to always pass `slug` — so a
      // habitual `slug` here must be a VISIBLE client-side validation failure,
      // never a silent drop.
      additionalProperties: false,
      properties: {
        // The DEFAULT MAISTER_AGENT_MEMORY_MAX_CHARS. The server is the
        // authority and may be configured lower or higher; this bound only
        // stops an obviously oversized payload client-side, and the route still
        // answers 422 CONFIG against the live cap.
        content: { type: "string", maxLength: 32768 },
        // JSON Schema, not OpenAPI: `nullable: true` is not a keyword here and
        // a validating client would reject the documented first-writer form.
        // Same spelling as triage_set's clear-path nullables.
        ifHash: { type: ["string", "null"] },
      },
      required: ["content"],
    },
  },
};
