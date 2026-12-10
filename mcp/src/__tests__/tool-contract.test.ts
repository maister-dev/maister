import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { TOOL_SPECS, toolSpecForToolset } from "@/tools";
import { isTaskLaunchTool, isVersionedTaskLaunchTool, TASK_LAUNCH_V2_MEDIA_TYPE } from "@/task-launch-tools";
import { parseKnowledgeToolArguments } from "@/knowledge-tools";

// Contract guard: the MCP facade `TOOL_SPECS` are a HAND-MAINTAINED mirror of
// the ext route zod schemas, and `dispatchTool` silently drops unknown args —
// so a route-side schema change that is not swept into the facade produces a
// SILENT capability gap (patch 2026-07-02-11.12). This test anchors every tool
// on the canonical external OpenAPI (docs R3: "API specs are the source of
// truth for the surface"), which the routes are themselves contract-tested and
// redocly-linted against. A drift on EITHER side (a tool that omits/ghosts a
// field, a wrong enum/type, a stale spec) trips this test — closing the gap the
// prevention note left open.

const here = dirname(fileURLToPath(import.meta.url));
const OPENAPI_PATH = resolve(
  here,
  "../../../docs/api/external/operations.openapi.yaml",
);

type JsonSchema = {
  type?: string | string[];
  enum?: unknown[];
  nullable?: boolean;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  allOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  additionalProperties?: boolean | JsonSchema;
  propertyNames?: JsonSchema;
  "x-propertyNames"?: JsonSchema;
  "x-maister-mcp-server-owned"?: boolean;
  maxProperties?: number;
  $ref?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  exclusiveMinimum?: boolean | number;
  const?: unknown;
};

// Bounds the facade must mirror when the spec declares them — a bounds-only
// drift (tool max 200 vs spec max 100) is as silent as a type drift.
const MIRRORED_BOUNDS = [
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
] as const;

function inclusiveMinimum(schema: JsonSchema): number | undefined {
  if (
    schema.type === "integer" &&
    typeof schema.exclusiveMinimum === "number"
  ) {
    return Math.floor(schema.exclusiveMinimum) + 1;
  }

  return schema.minimum;
}

// Compare the generated draft-07 inputs with OpenAPI's nullable/ref syntax,
// keeping every execution-policy restriction in the transport contract.
function inputContractShape(raw: JsonSchema): Record<string, unknown> {
  const schema = deref(raw);
  const nullableBranch = schema.anyOf?.find((branch) => branch.type === "null");
  const valueBranch = schema.anyOf?.find((branch) => branch.type !== "null");
  const propertyNames = schema.propertyNames ?? schema["x-propertyNames"];

  if (nullableBranch && valueBranch && schema.anyOf?.length === 2) {
    return { ...inputContractShape(valueBranch), nullable: true };
  }

  return {
    ...(schema.type
      ? {
          type: Array.isArray(schema.type)
            ? schema.type.filter((type) => type !== "null")[0]
            : schema.type,
        }
      : {}),
    ...(schema.nullable ||
    (Array.isArray(schema.type) && schema.type.includes("null"))
      ? { nullable: true }
      : {}),
    ...(schema.enum ? { enum: schema.enum } : {}),
    ...(schema.properties
      ? {
          properties: Object.fromEntries(
            Object.entries(schema.properties).map(([key, value]) => [
              key,
              inputContractShape(value),
            ]),
          ),
        }
      : {}),
    ...(schema.required ? { required: [...schema.required].sort() } : {}),
    ...(schema.additionalProperties !== undefined
      ? {
          additionalProperties:
            typeof schema.additionalProperties === "boolean"
              ? schema.additionalProperties
              : inputContractShape(schema.additionalProperties),
        }
      : {}),
    ...(propertyNames
      ? { propertyNames: inputContractShape(propertyNames) }
      : {}),
    ...(schema.maxProperties !== undefined
      ? { maxProperties: schema.maxProperties }
      : {}),
    ...(inclusiveMinimum(schema) !== undefined
      ? { minimum: inclusiveMinimum(schema) }
      : {}),
    ...(schema.maximum !== undefined ? { maximum: schema.maximum } : {}),
    ...(schema.minLength !== undefined ? { minLength: schema.minLength } : {}),
    ...(schema.maxLength !== undefined ? { maxLength: schema.maxLength } : {}),
    ...(schema.pattern !== undefined ? { pattern: schema.pattern } : {}),
  };
}

type OpenApiDoc = {
  paths: Record<
    string,
    Record<
      string,
      {
        parameters?: OpParameter[];
        security?: Record<string, string[]>[];
        requestBody?: {
          content?: Record<string, { schema?: JsonSchema }>;
        };
      }
    >
  >;
  components?: { schemas?: Record<string, JsonSchema> };
};

const openapi = parse(readFileSync(OPENAPI_PATH, "utf8")) as OpenApiDoc;

// Resolve a single-file local `$ref` ("#/components/schemas/Foo"). The ext spec
// uses only local refs; a foreign ref would surface here as an undefined walk.
function deref<T extends { $ref?: string }>(node: T): T {
  if (node && typeof node === "object" && typeof node.$ref === "string") {
    const segments = node.$ref.replace(/^#\//, "").split("/");
    let cur: unknown = openapi;

    for (const seg of segments) {
      cur = (cur as Record<string, unknown>)[seg];
    }

    return deref(cur as T);
  }

  if (
    node &&
    typeof node === "object" &&
    Array.isArray((node as JsonSchema).allOf) &&
    (node as JsonSchema).allOf?.length === 1
  ) {
    return deref((node as JsonSchema).allOf?.[0] as T);
  }

  return node;
}

// Each MCP tool maps to exactly one ext operation. The (method, path) pair is
// the same routing `resolveRouting` encodes; restating it here as the contract
// anchor means a divergence in either place is caught.
const TOOL_OP: Record<string, { method: string; path: string }> = {
  product_artifact_publish: {
    method: "post",
    path: "/api/v1/ext/runs/{runId}/product-artifacts",
  },
  run_attachment_publish: {
    method: "post",
    path: "/api/v1/ext/runs/{runId}/attachments",
  },
  run_attachment_sources: {
    method: "get",
    path: "/api/v1/ext/runs/{runId}/attachments/sources",
  },
  run_attachment_status: {
    method: "get",
    path: "/api/v1/ext/runs/{runId}/attachments/intents/{intentKey}",
  },
  assignment_question_ask: {
    method: "post",
    path: "/api/v1/ext/specialist-assignments/{assignmentId}/questions",
  },
  assignment_question_respond: {
    method: "post",
    path: "/api/v1/ext/specialist-assignments/{assignmentId}/questions/{questionId}/respond",
  },
  assignment_get: {
    method: "get",
    path: "/api/v1/ext/specialist-assignments/{assignmentId}",
  },
  assignment_context_update: {
    method: "patch",
    path: "/api/v1/ext/specialist-assignments/{assignmentId}/context",
  },
  assignment_context_get: {
    method: "get",
    path: "/api/v1/ext/specialist-assignments/{assignmentId}/context",
  },
  stand_operation_get: {
    method: "get",
    path: "/api/v1/ext/stand-operations/{operationId}",
  },
  stand_operation_observe: {
    method: "post",
    path: "/api/v1/ext/stand-operations/{operationId}/observe",
  },
  stand_operation_dispatch: {
    method: "post",
    path: "/api/v1/ext/stand-operations/{operationId}/dispatch",
  },
  stand_operation_verify: {
    method: "post",
    path: "/api/v1/ext/stand-operations/{operationId}/verification",
  },
  stand_operation_logs: {
    method: "post",
    path: "/api/v1/ext/stand-operations/{operationId}/logs",
  },
  stand_operation_create: {
    method: "post",
    path: "/api/v1/ext/specialist-assignments/{assignmentId}/operations",
  },
  knowledge_witness_get: {
    method: "get",
    path: "/api/v1/ext/knowledge/witnesses/{witnessId}",
  },
  knowledge_propose: {
    method: "post",
    path: "/api/v1/ext/knowledge/proposals",
  },
  knowledge_proposal_get: {
    method: "get",
    path: "/api/v1/ext/knowledge/proposals/{proposalId}",
  },
  knowledge_proposals_list: {
    method: "get",
    path: "/api/v1/ext/knowledge/proposals",
  },
  knowledge_decide: {
    method: "post",
    path: "/api/v1/ext/knowledge/proposals/{proposalId}/decision",
  },
  knowledge_confirm: {
    method: "post",
    path: "/api/v1/ext/knowledge/{recordId}/confirmations",
  },
  knowledge_search: { method: "get", path: "/api/v1/ext/knowledge" },
  knowledge_folders: { method: "get", path: "/api/v1/ext/knowledge/folders" },
  knowledge_connections: { method: "get", path: "/api/v1/ext/knowledge/{recordId}/connections" },
  knowledge_result_get: { method: "get", path: "/api/v1/ext/knowledge/results/{runId}/{revision}" },
  personal_memory_search: { method: "get", path: "/api/v1/ext/librarian/memory" },
  personal_memory_get: { method: "get", path: "/api/v1/ext/librarian/memory/{itemId}" },
  knowledge_revisions_list: {
    method: "get",
    path: "/api/v1/ext/knowledge/{recordId}/revisions",
  },
  proposal_reviews_list: { method: "get", path: "/api/v1/ext/inbox/reviews" },
  proposal_review_get: {
    method: "get",
    path: "/api/v1/ext/inbox/reviews/{kind}/{proposalId}",
  },
  proposal_review_decide: {
    method: "post",
    path: "/api/v1/ext/inbox/reviews/{kind}/{proposalId}/decision",
  },
  personal_vault_list: { method: "get", path: "/api/v1/ext/knowledge/vaults" },
  personal_vault_view: {
    method: "get",
    path: "/api/v1/ext/knowledge/vaults/{locationId}/view",
  },
  personal_vault_revisions: {
    method: "get",
    path: "/api/v1/ext/knowledge/vaults/{locationId}/notes/{noteId}/revisions",
  },
  personal_vault_revision_get: {
    method: "get",
    path: "/api/v1/ext/knowledge/vaults/{locationId}/notes/{noteId}/revisions/{revisionId}",
  },
  knowledge_get: { method: "get", path: "/api/v1/ext/knowledge/{recordId}" },
  knowledge_evidence: {
    method: "get",
    path: "/api/v1/ext/knowledge/{recordId}/evidence",
  },
  knowledge_conflicts: {
    method: "get",
    path: "/api/v1/ext/knowledge/{recordId}/conflicts",
  },
  knowledge_capture_source: {
    method: "post",
    path: "/api/v1/ext/knowledge/sources",
  },
  task_create: { method: "post", path: "/api/v1/ext/projects/{slug}/tasks" },
  task_find_by_source: {
    method: "get",
    path: "/api/v1/ext/projects/{slug}/tasks/by-source",
  },
  task_source_bind: {
    method: "put",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}/source",
  },
  task_list: { method: "get", path: "/api/v1/ext/projects/{slug}/tasks" },
  task_get: {
    method: "get",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}",
  },
  task_update: {
    method: "patch",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}",
  },
  task_complete: {
    method: "post",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}/complete",
  },
  flow_list: { method: "get", path: "/api/v1/ext/projects/{slug}/flows" },
  runner_list: { method: "get", path: "/api/v1/ext/projects/{slug}/runners" },
  space_repository_file: {
    method: "get",
    path: "/api/v1/ext/spaces/repository/file",
  },
  space_repository_tree: {
    method: "get",
    path: "/api/v1/ext/spaces/repository/tree",
  },
  evaluation_context_get: {
    method: "get",
    path: "/api/v1/ext/evaluations/context",
  },
  evaluation_evidence_list: {
    method: "get",
    path: "/api/v1/ext/evaluations/evidence",
  },
  evaluation_evidence_read: {
    method: "get",
    path: "/api/v1/ext/evaluations/evidence/{itemId}",
  },
  evaluation_objective_results: {
    method: "get",
    path: "/api/v1/ext/evaluations/objective-results",
  },
  evaluation_result_submit: {
    method: "post",
    path: "/api/v1/ext/evaluations/result",
  },
  run_launch: { method: "post", path: "/api/v1/ext/runs" },
  task_launch: { method: "post", path: "/api/v1/ext/task-launch-intents" },
  task_launch_options: {
    method: "get",
    path: "/api/v1/ext/task-launch-intents/options",
  },
  task_launch_status: {
    method: "get",
    path: "/api/v1/ext/task-launch-intents/{intentId}",
  },
  task_launch_cancel: {
    method: "post",
    path: "/api/v1/ext/task-launch-intents/{intentId}/cancel",
  },
  task_launch_replace: {
    method: "post",
    path: "/api/v1/ext/task-launch-intents/{intentId}/replace",
  },
  task_launch_v2: { method: "post", path: "/api/v1/ext/task-launch-intents" },
  task_launch_options_v2: { method: "get", path: "/api/v1/ext/task-launch-intents/options" },
  task_launch_status_v2: { method: "get", path: "/api/v1/ext/task-launch-intents/{intentId}" },
  task_launch_cancel_v2: { method: "post", path: "/api/v1/ext/task-launch-intents/{intentId}/cancel" },
  task_launch_replace_v2: { method: "post", path: "/api/v1/ext/task-launch-intents/{intentId}/replace" },
  run_get: { method: "get", path: "/api/v1/ext/runs/{runId}" },
  activity_pulse: { method: "get", path: "/api/v1/ext/activity" },
  run_diff: { method: "get", path: "/api/v1/ext/runs/{runId}/diff" },
  run_changes: { method: "get", path: "/api/v1/ext/runs/{runId}/changes" },
  run_changed_file: { method: "get", path: "/api/v1/ext/runs/{runId}/changes" },
  run_artifacts: { method: "get", path: "/api/v1/ext/runs/{runId}/artifacts" },
  run_artifact_text: {
    method: "get",
    path: "/api/v1/ext/runs/{runId}/artifacts/{artifactId}",
  },
  run_media_get: { method: "get", path: "/api/v1/ext/runs/{runId}/attachments/{attachmentId}" },
  run_media_list: { method: "get", path: "/api/v1/ext/runs/{runId}/attachments" },
  run_activity: {
    method: "get",
    path: "/api/v1/ext/runs/{runId}/activity",
  },
  run_delegate: { method: "post", path: "/api/v1/ext/runs/delegate" },
  run_plan: { method: "post", path: "/api/v1/ext/runs/plan" },
  run_collect: { method: "post", path: "/api/v1/ext/runs/collect" },
  run_cancel: { method: "post", path: "/api/v1/ext/runs/cancel" },
  run_message: { method: "post", path: "/api/v1/ext/runs/message" },
  run_promote: { method: "post", path: "/api/v1/ext/runs/promote" },
  run_rework: { method: "post", path: "/api/v1/ext/runs/rework" },
  specialist_assignment_work_decide: {
    method: "post",
    path: "/api/v1/ext/specialist-assignments/{assignmentId}/work/{workId}/decisions",
  },
  run_sync: { method: "post", path: "/api/v1/ext/runs/sync" },
  run_reopen: { method: "post", path: "/api/v1/ext/runs/reopen" },
  run_recover: { method: "post", path: "/api/v1/ext/runs/{runId}/recover" },
  run_discard: { method: "post", path: "/api/v1/ext/runs/{runId}/discard" },
  readiness_get: {
    method: "get",
    path: "/api/v1/ext/runs/{runId}/readiness",
  },
  gate_report: {
    method: "post",
    path: "/api/v1/ext/runs/{runId}/gates/{gateId}/report",
  },
  memory_recall: {
    method: "get",
    path: "/api/v1/ext/projects/{slug}/memory",
  },
  memory_clusters: {
    method: "get",
    path: "/api/v1/ext/projects/{slug}/memory/clusters",
  },
  memory_propose: {
    method: "post",
    path: "/api/v1/ext/projects/{slug}/memory/proposals",
  },
  memory_retain: {
    method: "post",
    path: "/api/v1/ext/projects/{slug}/memory",
  },
  memory: {
    method: "post",
    path: "/api/v1/ext/agent/memory/commands",
  },
  memory_search: { method: "get", path: "/api/v1/ext/agent/memory/search" },
  memory_backlinks: {
    method: "get",
    path: "/api/v1/ext/agent/memory/backlinks",
  },
  memory_tags: { method: "get", path: "/api/v1/ext/agent/memory/tags" },
  observatory_summary: {
    method: "get",
    path: "/api/v1/ext/observatory/summary",
  },
  memory_promote: { method: "post", path: "/api/v1/ext/agent/memory/promote" },
  // ADR-152: the ONE facade tool with no `slug` — the project comes from the
  // run-bound token (D15/D24).
  agent_memory_write: {
    method: "post",
    path: "/api/v1/ext/agent/memory",
  },
  hitl_list: { method: "get", path: "/api/v1/ext/runs/{runId}/hitl" },
  hitl_lookup_options: {
    method: "get",
    path: "/api/v1/ext/runs/{runId}/hitl/{hitlRequestId}/lookup/{questionId}",
  },
  hitl_media_upload_reserve: {
    method: "post",
    path: "/api/v1/ext/runs/{runId}/hitl/{hitlRequestId}/fields/{fieldId}/uploads",
  },
  hitl_media_upload_status: {
    method: "get",
    path: "/api/v1/ext/runs/{runId}/hitl/{hitlRequestId}/fields/{fieldId}/uploads",
  },
  hitl_inbox: { method: "get", path: "/api/v1/ext/hitl" },
  hitl_review_preview: {
    method: "post",
    path: "/api/v1/ext/runs/{runId}/hitl/{hitlRequestId}/review-feedback-preview",
  },
  hitl_respond: {
    method: "post",
    path: "/api/v1/ext/runs/{runId}/hitl/{hitlRequestId}/respond",
  },
  ask_human: {
    method: "post",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}/human-asks",
  },
  comment_list: {
    method: "get",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}/comments",
  },
  comment_create: {
    method: "post",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}/comments",
  },
  triage_set: {
    method: "post",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}/triage",
  },
  relation_list: {
    method: "get",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}/relations",
  },
  relation_add: {
    method: "post",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}/relations",
  },
  relation_remove: {
    method: "delete",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}/relations",
  },
  // ADR-186: the librarian's visibility-scoped discovery reads.
  project_list: { method: "get", path: "/api/v1/ext/projects" },
  project_get: {
    method: "get",
    path: "/api/v1/ext/projects/{slug}/directory",
  },
  task_search: { method: "get", path: "/api/v1/ext/tasks/search" },
  work_list: { method: "get", path: "/api/v1/ext/work" },
  decisions_list: { method: "get", path: "/api/v1/ext/decisions" },
  activity_feed: { method: "get", path: "/api/v1/ext/activity/feed" },
  project_members_list: {
    method: "get",
    path: "/api/v1/ext/projects/{slug}/members",
  },
  run_stop: { method: "post", path: "/api/v1/ext/runs/{runId}/stop" },
  run_operator_message: {
    method: "post",
    path: "/api/v1/ext/runs/{runId}/operator-message",
  },
  task_statement_accept: {
    method: "post",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}/statement",
  },
  task_send_to_triage: {
    method: "post",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}/send-to-triage",
  },
  task_publish_excerpt: {
    method: "post",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}/publish-excerpt",
  },
  clarification_request: {
    method: "post",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}/clarifications",
  },
  clarification_cancel: {
    method: "delete",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}/clarifications/{clarificationId}",
  },
  clarification_list: {
    method: "get",
    path: "/api/v1/ext/projects/{slug}/tasks/{taskId}/clarifications",
  },
  agent_vault_list: { method: "get", path: "/api/v1/ext/librarian/vaults" },
  agent_vault_view: {
    method: "get",
    path: "/api/v1/ext/librarian/vaults/{vaultId}/view",
  },
  agent_vault_search: {
    method: "get",
    path: "/api/v1/ext/librarian/vaults/{vaultId}/search",
  },
  agent_vault_backlinks: {
    method: "get",
    path: "/api/v1/ext/librarian/vaults/{vaultId}/backlinks",
  },
  agent_vault_tags: {
    method: "get",
    path: "/api/v1/ext/librarian/vaults/{vaultId}/tags",
  },
  agent_vault_propose_edit: {
    method: "post",
    path: "/api/v1/ext/librarian/cards",
  },
  librarian_card_propose: {
    method: "post",
    path: "/api/v1/ext/librarian/cards",
  },
  librarian_memory_remember: {
    method: "post",
    path: "/api/v1/ext/librarian/memory",
  },
  librarian_history_search: {
    method: "get",
    path: "/api/v1/ext/librarian/history/search",
  },
};

// A spec field or parameter marked `x-maister-designed: true` is part of an
// accepted contract whose implementation phase has not landed yet (docs R6
// "Designed"). The facade mirrors it when the phase ships and removes the
// marker; until then the tool must NOT advertise it, because the route would
// refuse it. The marker is the honest seam between the two — never a silent
// skip of an implemented field.
function isDesigned(node: unknown): boolean {
  return (
    typeof node === "object" &&
    node !== null &&
    (node as Record<string, unknown>)["x-maister-designed"] === true
  );
}

function implementedEntries(
  props: Record<string, JsonSchema>,
): Record<string, JsonSchema> {
  return Object.fromEntries(
    Object.entries(props).filter(
      ([, schema]) =>
        !isDesigned(schema) && !schema["x-maister-mcp-server-owned"],
    ),
  );
}

// ADR-187: the librarian's operation key rides the `Idempotency-Key` header.
// The facade advertises it as the `operationKey` argument, so the header is
// part of the tool's contract under that name.
function headerParamNames(op: { parameters?: OpParameter[] }): string[] {
  const out: string[] = [];

  for (const raw of op.parameters ?? []) {
    const p = deref(raw);

    if (p.in === "header" && p.name === "Idempotency-Key" && !isDesigned(p))
      out.push("operationKey");
  }

  return out;
}

function pathParams(pathTemplate: string): string[] {
  return [...pathTemplate.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
}

type OpParameter = {
  $ref?: string;
  name?: string;
  in?: string;
  schema?: JsonSchema;
  content?: Record<string, { schema?: JsonSchema }>;
  required?: boolean;
  "x-maister-credentials"?: string[];
  "x-maister-installation-schema"?: JsonSchema;
};

function queryParameters(
  op: { parameters?: OpParameter[] },
  credential = "projectToken",
): (OpParameter & { name: string })[] {
  return (op.parameters ?? [])
    .map(deref)
    .filter(
      (param): param is OpParameter & { name: string } =>
        param.in === "query" &&
        param.name !== undefined &&
        !isDesigned(param) &&
        (param["x-maister-credentials"]?.includes(credential) ?? true),
    );
}

function queryParamSchemas(
  op: { parameters?: OpParameter[] },
  credential?: string,
): Record<string, JsonSchema> {
  return Object.fromEntries(
    queryParameters(op, credential).map((param) => [
      param.name,
      (credential === "installationAgentToken"
        ? param["x-maister-installation-schema"]
        : undefined) ??
        param.schema ??
        param.content?.["application/json"]?.schema ??
        {},
    ]),
  );
}

function bodySchema(op: {
  requestBody?: { content?: Record<string, { schema?: JsonSchema }> };
}, mediaType = "application/json"): JsonSchema | undefined {
  const raw = op.requestBody?.content?.[mediaType]?.schema;

  if (!raw) return undefined;
  return raw.$ref || mediaType === "application/json" ? deref(raw) : raw;
}

// Base JSON-Schema type(s), with "null" stripped. Nullability is asserted
// separately where it carries clear-vs-omit semantics (triage priority /
// confidence); for the OTHER nullable optionals (gate report url/sha/summary/
// payload) `null` is collapsed to `undefined` server-side, so the facade need
// not advertise it. Comparing base types keeps this check on real type drift
// (string-vs-integer, string-vs-object) without that noise.
function baseTypeSet(schema: JsonSchema): Set<string> {
  const variants = schema.oneOf ?? schema.anyOf;

  if (
    variants &&
    variants.every((variant) => !variant.$ref?.startsWith("#/definitions/"))
  )
    return new Set(
      variants.flatMap((variant) => [
        ...baseTypeSet(variant.$ref ? deref(variant) : variant),
      ]),
    );

  const raw = schema.type;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];

  return new Set(list.filter((t) => t !== "null"));
}

// Full enum set INCLUDING null — an OpenAPI `nullable` enum lists `null`
// explicitly (triage.priority), so the facade enum must carry it too.
function enumSet(schema: JsonSchema): Set<unknown> | null {
  if (schema.enum) return new Set(schema.enum);

  return Object.hasOwn(schema, "const") ? new Set([schema.const]) : null;
}

function toolSpec(name: string): JsonSchema {
  return TOOL_SPECS[name].inputSchema as JsonSchema;
}

function derefAskHuman(node: JsonSchema): JsonSchema {
  if (node.$ref) {
    let current: unknown = toolSpec("ask_human");

    for (const segment of node.$ref.replace(/^#\//, "").split("/"))
      current = (current as Record<string, unknown>)[segment];

    return derefAskHuman(current as JsonSchema);
  }
  if (node.allOf?.length === 1) return derefAskHuman(node.allOf[0]);

  return node;
}

// A stable, order-insensitive rendering of a `oneOf` union's arms: per arm, the
// sorted property names, the sorted required set, each property's base type, and
// whether the arm is closed. A schema with no `oneOf` renders as a single arm, so
// a union collapsing into a plain object is itself a detectable drift.
function unionSignature(schema: JsonSchema): string {
  const arms = schema.oneOf ? schema.oneOf.map(deref) : [schema];

  return arms
    .map((arm) => {
      const props = Object.entries(arm.properties ?? {})
        .map(
          ([name, sub]) =>
            `${name}:${[...baseTypeSet(deref(sub))].sort().join("|")}`,
        )
        .sort()
        .join(",");

      return `{props=[${props}] required=[${[...(arm.required ?? [])].sort().join(",")}] closed=${arm.additionalProperties === false}}`;
    })
    .sort()
    .join(" | ");
}

function expectTargetUnionMirrors(
  openapiNode: JsonSchema,
  toolNode: JsonSchema | undefined,
  label: string,
): void {
  const spec = deref(openapiNode);

  expect(toolNode, `${label} present in TOOL_SPECS`).toBeDefined();
  expect(
    (spec.oneOf ?? []).length,
    `${label} is a oneOf union in the spec`,
  ).toBeGreaterThan(1);
  expect(unionSignature(toolNode as JsonSchema), label).toEqual(
    unionSignature(spec),
  );
}

describe("TOOL_SPECS ↔ external OpenAPI contract", () => {
  it("maps every registered tool to an operation, and vice versa", () => {
    expect(Object.keys(TOOL_OP).sort()).toEqual(Object.keys(TOOL_SPECS).sort());
  });

  it("permits confirmation only when knowledge_decide accepts the proposal", () => {
    const input = {
      proposalId: "proposal",
      expectedRevision: 1,
      reason: "Evidence reviewed.",
      idempotencyKey: "example-key",
    };
    for (const decision of ["accept", "reject"]) {
      for (const acceptAndConfirm of [true, false, undefined]) {
        const args = {
          ...input,
          decision,
          ...(acceptAndConfirm === undefined ? {} : { acceptAndConfirm }),
        };
        expect(parseKnowledgeToolArguments("knowledge_decide", args)).toEqual(
          decision === "reject" && acceptAndConfirm === true ? null : args,
        );
      }
    }
    expect(
      parseKnowledgeToolArguments("knowledge_decide", {
        ...input,
        decision: "accept",
        confirmer: { id: "external" },
      }),
    ).toBeNull();
  });

  it("every mapped operation exists in the spec", () => {
    for (const [tool, { method, path }] of Object.entries(TOOL_OP)) {
      const op = openapi.paths[path]?.[method];

      expect(op, `${tool} → ${method.toUpperCase()} ${path}`).toBeDefined();
      if (tool.startsWith("knowledge_"))
        expect(
          TOOL_SPECS[tool].annotations?.readOnlyHint,
          `${tool} effect`,
        ).toBe(method === "get");
    }
  });

  describe.each(Object.entries(TOOL_OP))("%s", (toolName, { method, path }) => {
    // Optional-chain at collection time: a missing operation must fail the
    // existence test below, not crash the whole file with a TypeError while
    // vitest is still collecting.
    const op = openapi.paths[path]?.[method];

    it("has its operation in the spec", () => {
      expect(op, `${toolName} → ${method.toUpperCase()} ${path}`).toBeDefined();
    });

    if (!op) return;

    const params = pathParams(path);
    const queryFields = queryParamSchemas(op);
    const versioned = isVersionedTaskLaunchTool(toolName);
    if (toolName === "task_launch_options") delete queryFields.placement;
    if (toolName === "task_launch_options_v2")
      queryFields.placement = deref({ $ref: "#/components/schemas/TaskLaunchPlacementV2" });

    // The shared changes HTTP operation switches to a file read when a path
    // is present. The two MCP tools advertise the individual operation modes.
    if (toolName === "run_changes") delete queryFields.path;
    if (toolName === "run_changed_file") {
      delete queryFields.cursor;
      delete queryFields.limit;
      delete queryFields.includeIndexWitness;
    }
    if (toolName === "hitl_media_upload_status") {
      const selectedPath = `${path}/{uploadId}`;
      const selected = openapi.paths[selectedPath] as unknown as {
        get?: object; parameters: OpParameter[];
      };
      it("also maps the optional selector to the scoped stage endpoint", () => {
        expect(selected?.get).toBeDefined();
        expect(pathParams(selectedPath)).toEqual([...params, "uploadId"]);
      });
      const uploadId = selected?.parameters.find((candidate) => candidate.in === "path" && candidate.name === "uploadId");
      if (uploadId?.schema) queryFields.uploadId = uploadId.schema;
    }

    // Native MCP owner objects map to the two URL selector fields; nested ownership stays closed.
    if (
      toolName === "knowledge_search" ||
      toolName === "knowledge_folders" ||
      toolName === "knowledge_proposals_list"
    ) {
      delete queryFields.ownerKind;
      delete queryFields.ownerId;
      queryFields.owner = deref({ $ref: "#/components/schemas/CBOwner" });
    }
    if (toolName === "knowledge_search" || toolName === "personal_memory_search") {
      queryFields.tags = queryFields.tag!;
      delete queryFields.tag;
    }
    const body =
      toolName === "librarian_card_propose"
        ? deref<JsonSchema>({
            $ref: "#/components/schemas/LibrarianCardProposal",
          })
        : toolName === "agent_vault_propose_edit"
          ? deref<JsonSchema>({
              $ref: "#/components/schemas/LibrarianVaultEditInput",
            })
          : bodySchema(op, versioned ? TASK_LAUNCH_V2_MEDIA_TYPE : undefined);
    const bodyProps = implementedEntries(body?.properties ?? {});

    if (toolName === "agent_vault_propose_edit") delete bodyProps.action;
    const bodyRequired = (body?.required ?? []).filter((name) =>
      Object.hasOwn(bodyProps, name),
    );
    const headerFields = headerParamNames(op);

    const generated = toolSpec(toolName);
    const spec =
      toolName === "personal_vault_view"
        ? (generated.anyOf?.find((variant) =>
            variant.required?.includes("path"),
          ) ?? generated)
        : generated;
    const toolProps = spec.properties ?? {};
    const toolRequired = spec.required ?? [];

    if (
      op.security?.some((grant) =>
        Object.hasOwn(grant, "installationAgentToken"),
      ) &&
      (op.parameters ?? [])
        .map(deref)
        .some((parameter) => parameter["x-maister-credentials"])
    ) {
      it("mirrors the installation-specific query schema", () => {
        const credential = "installationAgentToken";
        const fields = queryParamSchemas(op, credential);
        const advertised = toolSpecForToolset(toolName, "installation")
          .inputSchema as JsonSchema;
        const required = queryParameters(op, credential)
          .filter((parameter) => parameter.required)
          .map((parameter) => parameter.name);

        expect(Object.keys(advertised.properties ?? {}).sort()).toEqual(
          [...params, ...Object.keys(fields)].sort(),
        );
        expect([...(advertised.required ?? [])].sort()).toEqual(
          [...params, ...required].sort(),
        );
        for (const [field, schema] of Object.entries(fields))
          expect(
            inputContractShape(advertised.properties![field]),
            field,
          ).toEqual(inputContractShape(schema));
      });
    }

    if (toolName === "memory") {
      it("mirrors the closed session vault command union", () => {
        expect(body).toBeDefined();
        expectTargetUnionMirrors(body!, spec, "memory");
      });

      return;
    }
    if (toolName === "personal_vault_view") {
      it("also mirrors the stable note-ID selector without a path", () => {
        const byNote = generated.anyOf?.find((variant) =>
          variant.required?.includes("noteId"),
        );
        const notePath =
          "/api/v1/ext/knowledge/vaults/{locationId}/notes/{noteId}";
        const noteOp = openapi.paths[notePath]?.get;

        expect(noteOp).toBeDefined();
        expect(byNote?.additionalProperties).toBe(false);
        expect(byNote?.required?.sort()).toEqual(["locationId", "noteId"]);
        expect(Object.keys(byNote?.properties ?? {}).sort()).toEqual([
          "cursor",
          "locationId",
          "noteId",
        ]);
      });
    }

    it("advertises exactly the operation's params + body properties", () => {
      const expected = new Set([
        ...params,
        ...Object.keys(queryFields),
        ...Object.keys(bodyProps),
        ...headerFields,
      ]);

      expect(new Set(Object.keys(toolProps))).toEqual(expected);
    });

    it("marks exactly the path params + required body/query fields as required", () => {
      // Path params are always required (they are URL segments the agent MUST
      // supply); query params are optional with defaults (limit/offset) UNLESS
      // the spec marks the parameter `required: true` (memory_recall `q`).
      const expected = new Set([
        ...params,
        ...bodyRequired,
        ...(toolName === "run_changed_file" ? ["path", "sourceWitness"] : []),
        ...queryParameters(op)
          .filter((parameter) => parameter.required)
          .map((parameter) => parameter.name),
      ]);

      // Idempotency-Key is conditionally required for librarian tokens; the
      // shared OpenAPI operation cannot express that as a required header.
      expect(
        new Set(toolRequired.filter((name) => name !== "operationKey")),
      ).toEqual(expected);
    });

    it("mirrors every body + query field's base type, enum, and bounds", () => {
      // Every typed input the agent sends — request-body fields AND query
      // params (comment_list limit/offset) — must match the spec. Path params
      // are structurally URL strings and checked for presence only, above.
      const typedFields = { ...bodyProps, ...queryFields };

      for (const [field, rawSchema] of Object.entries(typedFields)) {
        const openapiField = deref(rawSchema);
        const toolField = toolProps[field];

        expect(toolField, `${toolName}.${field} present`).toBeDefined();

        expect(baseTypeSet(toolField), `${toolName}.${field} type`).toEqual(
          baseTypeSet(openapiField),
        );

        const specEnum = enumSet(openapiField);
        const designed = (openapiField as Record<string, unknown>)[
          "x-maister-designed-enum"
        ];

        if (Array.isArray(designed)) {
          for (const value of designed) {
            expect(
              specEnum?.delete(value),
              `${toolName}.${field} designed value ${value}`,
            ).toBe(true);
          }
        }

        if (specEnum) {
          expect(
            enumSet(toolField) ?? new Set(),
            `${toolName}.${field} enum`,
          ).toEqual(specEnum);
        }

        for (const bound of MIRRORED_BOUNDS) {
          const specBound =
            bound === "minimum"
              ? inclusiveMinimum(openapiField)
              : openapiField[bound];

          if (specBound !== undefined) {
            expect
              .soft(
                bound === "minimum"
                  ? inclusiveMinimum(toolField)
                  : toolField[bound],
                `${toolName}.${field} ${bound}`,
              )
              .toBe(specBound);
          }
        }
        if (isTaskLaunchTool(toolName)) {
          expect(
            inputContractShape(toolField),
            `${toolName}.${field} complete nested contract`,
          ).toEqual(inputContractShape(openapiField));
        }
      }
    });
  });

  // Nested composites: the generic loop compares only the top-level `target` /
  // `tasks` fields, so their inner shape is asserted explicitly here.
  //
  // ADR-163 made `ExtDelegationTarget` a `oneOf` of two CLOSED arms, so "exactly
  // one of agentId/flowId" is schema rather than prose. `deref` cannot collapse a
  // `oneOf` (there is no single branch to pick), so comparing `.properties` alone
  // would compare `{}` with `{}` and PASS while checking nothing — a guard that
  // stopped looking is worse than no guard. Compare the ARM SETS instead.
  it("ask_human exposes the versioned recursive form grammar, including json and typed array items", () => {
    const union = toolSpec("ask_human").properties!.schema.anyOf ?? [];
    const advertised = union.find(
      (schema) => schema.properties?.schemaVersion?.const === 1,
    );
    const structured = union.find(
      (schema) => schema.properties?.kind?.const === "structured_ask",
    );

    expect(structured?.properties?.version.const).toBe(1);
    expect(structured?.additionalProperties).toBe(false);
    expect(advertised).toBeDefined();
    if (!advertised) return;
    const form = deref(openapi.components!.schemas!.FormSchemaV1);

    expect(new Set(advertised.required)).toEqual(new Set(form.required));
    expect(advertised.properties!.schemaVersion.const).toBe(1);
    expect(form.properties!.schemaVersion.enum).toEqual([1]);
    const field = derefAskHuman(advertised.properties!.fields.items!);
    const expectedField = deref(form.properties!.fields.items!);
    const items = derefAskHuman(field.properties!.items);
    const expectedItems = deref(expectedField.properties!.items);

    for (const [actual, expected] of [
      [field, expectedField],
      [items, expectedItems],
    ]) {
      expect(new Set(Object.keys(actual.properties ?? {}))).toEqual(
        new Set(Object.keys(expected.properties ?? {})),
      );
      expect(new Set(actual.required ?? [])).toEqual(
        new Set(expected.required ?? []),
      );
      expect(new Set(actual.properties!.type.enum)).toEqual(
        new Set(expected.properties!.type.enum),
      );
      for (const [name, property] of Object.entries(
        expected.properties ?? {},
      )) {
        const actualProperty = derefAskHuman(actual.properties![name]);
        const expectedProperty = deref(property);

        expect(baseTypeSet(actualProperty), name).toEqual(
          baseTypeSet(expectedProperty),
        );
        expect(actualProperty.minLength, name).toBe(expectedProperty.minLength);
      }
    }
    expect(derefAskHuman(field.properties!.fields.items!)).toEqual(field);
    expect(derefAskHuman(items.properties!.fields.items!)).toEqual(field);
    expect(derefAskHuman(items.properties!.items)).toEqual(items);
  });

  it("run_delegate.target mirrors ExtDelegationTarget (oneOf arm sets)", () => {
    expectTargetUnionMirrors(
      bodySchema(openapi.paths["/api/v1/ext/runs/delegate"].post)!.properties!
        .target,
      toolSpec("run_delegate").properties!.target,
      "run_delegate.target",
    );
  });

  it("run_plan tasks[].target mirrors ExtDelegationTarget (oneOf arm sets)", () => {
    const openapiItem = deref(
      bodySchema(openapi.paths["/api/v1/ext/runs/plan"].post)!.properties!.tasks
        .items as JsonSchema,
    );
    const toolItem = toolSpec("run_plan").properties!.tasks.items as JsonSchema;

    expectTargetUnionMirrors(
      openapiItem.properties!.target,
      (toolItem.properties ?? {}).target,
      "run_plan.tasks[].target",
    );
  });

  // Proves the arm-set comparison actually inspects both arms: a deliberately
  // drifted arm MUST produce a different signature. Without this case, an
  // arm-set comparison that degenerated to `"" === ""` would still pass.
  it("the oneOf arm-set signature detects a drifted arm", () => {
    const good = deref(
      bodySchema(openapi.paths["/api/v1/ext/runs/delegate"].post)!.properties!
        .target,
    );
    const drifted: JsonSchema = {
      oneOf: (good.oneOf ?? []).map((arm, i) =>
        i === 1
          ? {
              ...arm,
              properties: {
                ...(arm.properties ?? {}),
                packagePath: { type: "string" },
              },
            }
          : arm,
      ),
    };

    expect(unionSignature(good)).not.toEqual(unionSignature(drifted));
    // The signature is non-empty, so the inequality above is a real comparison
    // and not two empty strings differing by accident.
    expect(unionSignature(good)).toContain("agentId");
    expect(unionSignature(good)).toContain("flowId");
  });

  it("run_plan tasks[] items mirror ExtRunPlanTask (props, required, enums)", () => {
    const openapiItem = deref(
      bodySchema(openapi.paths["/api/v1/ext/runs/plan"].post)!.properties!.tasks
        .items as JsonSchema,
    );
    const toolItem = (toolSpec("run_plan").properties!.tasks.items ??
      {}) as JsonSchema;
    const openapiItemProps = openapiItem.properties ?? {};

    expect(new Set(Object.keys(toolItem.properties ?? {}))).toEqual(
      new Set(Object.keys(openapiItemProps)),
    );
    expect(new Set(toolItem.required ?? [])).toEqual(
      new Set(openapiItem.required ?? []),
    );

    for (const [field, rawSchema] of Object.entries(openapiItemProps)) {
      const specField = deref(rawSchema);
      const toolField = (toolItem.properties ?? {})[field];
      const specEnum = enumSet(specField);

      if (specEnum) {
        expect(
          new Set(toolField?.enum ?? []),
          `run_plan.tasks[].${field} enum`,
        ).toEqual(specEnum);
      }

      for (const bound of MIRRORED_BOUNDS) {
        const specBound = specField[bound];

        if (specBound !== undefined) {
          expect(toolField?.[bound], `run_plan.tasks[].${field} ${bound}`).toBe(
            specBound,
          );
        }
      }
    }
  });

  // Nullable-with-clear-semantics: for these two the route distinguishes
  // `null` (clear → 'normal' / NULL) from `undefined` (leave unchanged), so the
  // facade MUST let the agent express null — unlike the gate-report nullables,
  // where null ≡ omit. The generic loop strips null from the base type; this
  // asserts the distinct capability directly.
  // ADR-152: `ifHash: null` is the FIRST-WRITER form, not an omission — the
  // agent must be able to express it. The generic loop strips null from the base
  // type, and `nullable: true` (an OpenAPI keyword) is meaningless in a JSON
  // Schema inputSchema, so this asserts the JSON-Schema spelling directly.
  it("agent_memory_write ifHash accepts null (the first-writer form)", () => {
    const props = toolSpec("agent_memory_write").properties!;
    const ifHashTypes = Array.isArray(props.ifHash.type)
      ? props.ifHash.type
      : [props.ifHash.type];

    expect(ifHashTypes).toContain("string");
    expect(ifHashTypes).toContain("null");
    expect(props.ifHash.nullable).toBeUndefined();
  });

  it("triage_set priority/confidence accept null (the clear path)", () => {
    const props = toolSpec("triage_set").properties!;

    expect(baseTypeSet({ type: props.priority.type }).has("string")).toBe(true);
    expect(props.priority.enum).toContain(null);

    const confidenceTypes = Array.isArray(props.confidence.type)
      ? props.confidence.type
      : [props.confidence.type];

    expect(confidenceTypes).toContain("number");
    expect(confidenceTypes).toContain("null");
  });

  // ADR-165 (AC-33): `run_collect` has no OUTPUT schema in TOOL_SPECS — the
  // agent learns the shape from the tool description alone. That description is
  // therefore the mirror surface, and `resultStatus` is the field whose values
  // an orchestrator branches on. Anchor it on the OpenAPI enum so adding or
  // renaming a status without telling the facade trips here.
  const collectResultStatusEnum = (): Set<unknown> => {
    const summary = deref(
      openapi.components?.schemas?.ExtChildRunSummary ?? {},
    );
    const status = deref((summary.properties ?? {}).resultStatus ?? {});

    return new Set(status.enum ?? []);
  };

  // The description carries the vocabulary as ONE pipe-joined parenthesised
  // list. Parsing that list and comparing it as a SET is the honest mirror: a
  // substring scan would pass on prose ("a failure-terminal child reports
  // unavailable") and on overlaps ("valid" inside "invalid").
  const declaredStatusList = (description: string): Set<string> | null => {
    const m = /resultStatus[^(]*\(([a-z|]+)\)/.exec(description);

    return m ? new Set(m[1].split("|")) : null;
  };

  it("run_collect declares exactly the ExtChildRunSummary.resultStatus values", () => {
    const values = collectResultStatusEnum();

    expect(values).toEqual(
      new Set([
        "pending",
        "valid",
        "absent",
        "missing",
        "stale",
        "invalid",
        "unavailable",
      ]),
    );

    const declared = declaredStatusList(TOOL_SPECS.run_collect.description);

    expect(
      declared,
      "run_collect must declare a resultStatus (a|b|c) list",
    ).not.toBeNull();
    expect(declared).toEqual(values);
    // The result envelope itself, not just the status vocabulary.
    expect(TOOL_SPECS.run_collect.description).toContain("result.value");
    expect(TOOL_SPECS.run_collect.description).toContain("resultFailure");
    expect(TOOL_SPECS.run_collect.description).toContain("operationalOutcome");
    expect(TOOL_SPECS.run_collect.description).toContain(
      "diagnostic evidence, never a success substitute",
    );
    expect(
      deref(
        (
          deref(openapi.components?.schemas?.ExtChildRunSummary ?? {})
            .properties ?? {}
        ).operationalOutcome ?? {},
      ),
    ).toBeDefined();
  });

  // Mutation check: proves the assertion above compares the parsed SET rather
  // than passing on any non-empty description. Both drift directions must fail.
  it("a drifted resultStatus enum fails the run_collect declaration guard", () => {
    const declared = declaredStatusList(TOOL_SPECS.run_collect.description)!;
    const added = new Set([...collectResultStatusEnum(), "quarantined"]);
    const removed = new Set(
      [...collectResultStatusEnum()].filter((v) => v !== "unavailable"),
    );

    expect(declared).not.toEqual(added);
    expect(declared).not.toEqual(removed);
    expect(declaredStatusList("no list here at all")).toBeNull();
  });

  it("resultProfile mirrors the spec bounds on both delegation tools", () => {
    const specField = deref(
      bodySchema(openapi.paths["/api/v1/ext/runs/delegate"].post)!.properties!
        .resultProfile,
    );
    const toolField = toolSpec("run_delegate").properties!.resultProfile;

    for (const bound of MIRRORED_BOUNDS) {
      if (specField[bound] !== undefined) {
        expect(toolField[bound], `run_delegate.resultProfile ${bound}`).toBe(
          specField[bound],
        );
      }
    }

    const planItem = (toolSpec("run_plan").properties!.tasks.items ??
      {}) as JsonSchema;

    expect(
      (planItem.properties ?? {}).resultProfile,
      "run_plan.tasks[].resultProfile must exist",
    ).toBeDefined();
  });
});
