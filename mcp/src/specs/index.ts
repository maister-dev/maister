import type { ToolSpec } from "./types";

import { z } from "zod";

import scopedAskHumanInputSchema from "../../../runtime/scoped-ask-human-input.schema.json";
import versionedPrivateAskHumanInputSchema from "../../../runtime/versioned-private-ask-human-input.schema.json";
import versionedScopedAskHumanInputSchema from "../../../runtime/versioned-scoped-ask-human-input.schema.json";
import versionedTaskAskHumanInputSchema from "../../../runtime/versioned-task-ask-human-input.schema.json";

import { agentToolSpecs } from "../agent-tools";
import { initiativeToolSpecs } from "../initiative-tools";
import {
  KNOWLEDGE_TOOL_SPECS,
  specialistMediaToolSpec,
} from "../knowledge-tools";
import { librarianVaultToolSpecs } from "../librarian-vault-tools";
import { scheduleToolSpecs } from "../schedule-tools";
import { scratchToolSpecs } from "../scratch-tools";
import { signalToolSpecs } from "../signal-tools";
import { spaceRepositoryToolSpecs } from "../space-repository-tools";
import { spaceToolSpecs } from "../space-tools";
import { TASK_LAUNCH_TOOL_SPECS } from "../task-launch-tools";
import { allowedTools } from "../toolsets";

import { EVALUATIONS_TOOL_SPECS } from "./evaluations-specs";
import { HITL_TOOL_SPECS, HITL_UPLOAD_TOOL_SPECS } from "./hitl-specs";
import { LIBRARIAN_TOOL_SPECS } from "./librarian-specs";
import { MEMORY_TOOL_SPECS } from "./memory-specs";
import {
  RUN_MANAGEMENT_TOOL_SPECS,
  RUN_ORCHESTRATION_TOOL_SPECS,
  RUNS_TOOL_SPECS,
} from "./runs-specs";
import { OPERATION_TOOL_SPECS, STAND_TOOL_SPECS } from "./stand-and-ops-specs";
import {
  internalListForToolset,
  PROJECT_WORK_TOOL_SPECS,
  TASK_UPDATE_TOOL_SPECS,
  TASKS_TOOL_SPECS,
} from "./tasks-specs";
import { composeToolSpecs, librarianStatement } from "./types";

export const installationPaging = z.strictObject({
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.int().min(1).max(50).optional().meta({ default: 20 }),
});

export const installationPageInputs = {
  project_list: installationPaging,
  task_list: installationPaging.extend({ slug: z.string().min(1).max(192) }),
  run_activity: installationPaging.extend({
    runId: z.string().min(1).max(192),
  }),
};

export type InstallationPageTool = keyof typeof installationPageInputs;

const installationReadDescriptions: Readonly<Record<string, string>> = {
  project_list:
    "List authorized active projects as compact identities. Follow nextCursor with cursor and the same limit to read the next page.",
  project_get:
    "Read an authorized active project's compact identity (id, projectId, slug, name).",
  task_list:
    "List compact task summaries in one authorized active project. Follow nextCursor with cursor and the same limit to read the next page.",
  task_get:
    "Read a compact task summary (id, projectId, slug, number, title, status) in one authorized active project.",
  run_get:
    "Read compact run metadata (id, projectId, slug, status, runKind, taskId, startedAt, endedAt) in one authorized active project.",
  run_activity:
    "Read execution-event metadata for an authorized run. This page excludes event payloads. Follow nextCursor with cursor and the same limit to read the next page.",
};

export function isInstallationPageTool(
  name: string,
): name is InstallationPageTool {
  return Object.hasOwn(installationPageInputs, name);
}

// Both transports publish tools/list in registration order, filtered by profile.
export const TOOL_SPECS: Record<string, ToolSpec> = composeToolSpecs(
  spaceToolSpecs,
  initiativeToolSpecs,
  scratchToolSpecs,
  signalToolSpecs,
  scheduleToolSpecs,
  agentToolSpecs,
  librarianVaultToolSpecs,
  spaceRepositoryToolSpecs,
  OPERATION_TOOL_SPECS,
  TASK_LAUNCH_TOOL_SPECS,
  KNOWLEDGE_TOOL_SPECS,
  STAND_TOOL_SPECS,
  TASKS_TOOL_SPECS,
  EVALUATIONS_TOOL_SPECS,
  MEMORY_TOOL_SPECS,
  TASK_UPDATE_TOOL_SPECS,
  RUNS_TOOL_SPECS,
  HITL_UPLOAD_TOOL_SPECS,
  RUN_ORCHESTRATION_TOOL_SPECS,
  LIBRARIAN_TOOL_SPECS,
  RUN_MANAGEMENT_TOOL_SPECS,
  HITL_TOOL_SPECS,
  PROJECT_WORK_TOOL_SPECS,
);

// Precompiled JSON-Schema validators (hoisted out of dispatchTool hot path).
const compiledInputValidators: Partial<Record<string, z.ZodTypeAny>> = {};

export function compiledInputValidator(name: string): z.ZodTypeAny {
  let validator = compiledInputValidators[name];

  if (!validator) {
    const spec = TOOL_SPECS[name];

    if (!spec) throw new Error(`Unknown tool: ${name}`);
    validator = z.fromJSONSchema(
      spec.inputSchema as z.core.JSONSchema.JSONSchema,
    );
    compiledInputValidators[name] = validator;
  }

  return validator;
}

/** An invalid explicit origin must never select the ordinary task route. */
export function questionOrigin(
  toolset?: string,
  origin?: string,
): "librarian" | "flow-node" | "scratch" | "task" | null {
  if (origin !== undefined)
    return origin === "flow-node" &&
      (toolset === "flow-node" || toolset === "vault")
      ? "flow-node"
      : null;
  if (toolset === "librarian" || toolset === "flow-node") return toolset;
  if (toolset === "scratch-ask") return "scratch";

  return "task";
}

// The default preserves the existing surface. Personal tools require opt-in.
export function toolNamesForToolset(
  toolset: string | undefined,
  scopes: readonly string[] = [],
  askHumanOrigin?: string,
  mediaPublisher?: string,
): string[] {
  const allowed = allowedTools(toolset, scopes, askHumanOrigin, mediaPublisher);

  return Object.keys(TOOL_SPECS).filter((name) => allowed.has(name));
}

const publicOperationKeyTools = new Set([
  "task_create", "task_update", "triage_set", "comment_create",
  "relation_add", "relation_remove", "run_operator_message", "gate_report",
]);
export const PUBLIC_OPERATION_KEY = /^[A-Za-z0-9._:-]{8,128}$/;

export function usesPublicOperationKey(name: string, toolset?: string): boolean {
  return (toolset === "personal-assistant" || toolset === "project-integration") &&
    publicOperationKeyTools.has(name);
}

export function toolSpecForToolset(
  name: string,
  toolset: string | undefined,
  askHumanOrigin?: string,
  askHumanVersion?: string,
  nativeAskOwner?: string,
): ToolSpec {
  const standard = TOOL_SPECS[name];
  const internalList = internalListForToolset(name, toolset);

  if (internalList) return internalList.spec;
  if (usesPublicOperationKey(name, toolset)) {
    return {
      ...standard,
      inputSchema: {
        ...standard.inputSchema,
        properties: {
          ...standard.inputSchema.properties,
          operationKey: {
            type: "string", minLength: 8, maxLength: 128, pattern: PUBLIC_OPERATION_KEY.source,
            description: "Reuse this idempotency key when retrying the same effect.",
          },
        },
      },
    };
  }
  const origin = questionOrigin(toolset, askHumanOrigin);

  if (name === "assignment_question_ask" && nativeAskOwner === "specialist")
    return specialistMediaToolSpec;
  if (name === "ask_human" && origin === "task" && nativeAskOwner === "task")
    return {
      ...standard,
      description:
        "Ask an independent task clarification from this Run. Assigned primary task runs use continuationVersion=1 with a per-turn requestKey, optional continuationDisposition (resume|new_attempt|record_only|human_choice, default resume), and optional bounded continuationInstruction (1..2000 chars). Structured Ask v2 supports per-question sources, published attachments and file or image answers. Preserve the current task and end the turn after opening the question.",
      inputSchema: { ...versionedTaskAskHumanInputSchema, type: "object" },
    };
  if (name === "ask_human" && origin && origin !== "task") {
    const media = askHumanVersion === "2";
    const mediaSchema =
      origin === "librarian"
        ? versionedPrivateAskHumanInputSchema
        : versionedScopedAskHumanInputSchema;

    return {
      description: media
        ? "Ask a human about this execution with a stable requestKey and a Structured Ask form. Version 2 supports per-question context, published attachments and optional file or image answers. Use verified publication IDs for author material. Ask one independent round, then end the turn."
        : "Ask a human to clarify this execution. Supply a stable requestKey and Structured Ask v1 (kind structured_ask, version 1, ordered sections). Ask one independent round, then end the turn. After the answer arrives, ask any dependent questions in a new round. Legacy MAIster forms are also accepted.",
      inputSchema: {
        ...(media ? mediaSchema : scopedAskHumanInputSchema),
        type: "object",
      },
    };
  }
  if (
    toolset === "librarian" &&
    (name === "task_create" || name === "task_update")
  ) {
    const pins =
      name === "task_update"
        ? {
            expectedRevision: { type: "integer", minimum: 0 },
            expectedStatementRevision: {
              type: ["integer", "null"],
              minimum: 0,
            },
            expectedManifestDigest: {
              type: "string",
              pattern: "^[a-f0-9]{64}$",
            },
          }
        : {};
    const properties = {
      turnId: { type: "string" },
      selectionId: { type: "string" },
      ...pins,
    };
    const selection = {
      type: "object",
      additionalProperties: false,
      properties,
      required: Object.keys(properties),
    };
    const required = standard.inputSchema.required ?? [];

    const {
      executionTarget: _executionTarget,
      expectedTargetRevision: _targetRevision,
      source: _source,
      ...fields
    } = standard.inputSchema.properties ?? {};

    if (name === "task_update")
      return {
        ...standard,
        description: "Update the task title or prompt with the reviewed selection and revision.",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: [...required, "operationKey"],
          properties: { ...fields, selection },
          anyOf: [{ required: ["title"] }, { required: ["prompt"] }, { required: ["selection"] }],
        },
      };

    return {
      ...standard,
      description:
        "Create a Backlog task with a typed statement and stable operationKey. Use empty arrays for unused statement lists. Choose an optional launchable flowId from flow_list.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["slug", "title", "statement", "operationKey"],
        properties: { ...fields, statement: librarianStatement, selection },
      },
    };
  }
  if (toolset === "librarian" && name === "memory_propose") {
    return {
      ...standard,
      description:
        "Ask the owner to confirm a Project Brain proposal. Returns a pending card.",
      inputSchema: {
        ...standard.inputSchema,
        required: [...(standard.inputSchema.required ?? []), "operationKey"],
        properties: {
          ...standard.inputSchema.properties,
          operationKey: { type: "string", minLength: 1, maxLength: 128 },
        },
      },
    };
  }
  if (toolset === "librarian" && name === "knowledge_propose") {
    return {
      ...standard,
      description:
        "Ask the owner to confirm a structured knowledge proposal for governed review.",
    };
  }
  if (
    toolset !== "installation" ||
    !Object.hasOwn(installationReadDescriptions, name)
  )
    return standard;

  return {
    ...standard,
    description: installationReadDescriptions[name],
    inputSchema: isInstallationPageTool(name)
      ? (z.toJSONSchema(
          installationPageInputs[name],
        ) as ToolSpec["inputSchema"])
      : standard.inputSchema,
  };
}

export function isToolInToolset(
  name: string,
  toolset: string | undefined,
  scopes: readonly string[] = [],
  askHumanOrigin?: string,
  mediaPublisher?: string,
): boolean {
  return (
    Object.hasOwn(TOOL_SPECS, name) &&
    allowedTools(toolset, scopes, askHumanOrigin, mediaPublisher).has(name)
  );
}
