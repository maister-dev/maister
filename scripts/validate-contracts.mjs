#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

import SwaggerParser from "@apidevtools/swagger-parser";
import { DiagnosticSeverity, Parser } from "@asyncapi/parser";
import { parse } from "yaml";
import Ajv from "ajv";
import addFormats from "ajv-formats";

import { validateOperationManifest } from "../mcp/src/operation-manifest.ts";
import { canonicalCommandJson } from "../runtime/command-json.ts";
import {
  parseCommandEventPayloadV2,
  parseCommandReceiptV2,
} from "../runtime/command-evidence.ts";
import { EXECUTION_HOST_CAPABILITY_VARY, EXECUTION_ISOLATION_HEADER } from "../runtime/execution-host-address.ts";
import { MAX_HOST_OPERATIONS } from "../runtime/execution-host-profile.ts";
import { HOST_CONTROL_MAX_BYTES, HOST_WSS_MAX_BYTES } from "../runtime/execution-host-reads.ts";
import { workspaceIntegrityLimitSchema } from "../runtime/operational-integrity-types.ts";
import {
  OperationalWorkspaceCapabilitySchema,
  computeIntegrityReceiptDigest,
  parseWorkspaceIntegrityRequest,
  parseWorkspaceIntegrityResult,
} from "../runtime/operational-workspace.ts";
import { normalizeOpenApiBounds } from "./openapi-schema.mjs";

const OPENAPI_FILES = [
  "docs/api/external/operations.openapi.yaml",
  "docs/api/web.openapi.yaml",
  "docs/api/supervisor.openapi.yaml",
  "docs/api/execution-host-channel.openapi.yaml",
  "docs/api/external/stand-connector.openapi.yaml",
  "docs/api/external/github-catalog.openapi.yaml",
  "docs/api/external/skills-sh-search.openapi.yaml",
  "docs/api/external/mcp-registry.openapi.yaml",
  "docs/api/external/npm-registry.openapi.yaml",
];

const ASYNCAPI_FILES = [
  "docs/api/async/operational-lifecycle.asyncapi.yaml",
  "docs/api/async/attention-stream.asyncapi.yaml",
  "docs/api/async/librarian-stream.asyncapi.yaml",
  "docs/api/async/space-discussions.asyncapi.yaml",
  "docs/api/async/project-agent-conversations.asyncapi.yaml",
  "docs/api/async/outbound-webhooks.asyncapi.yaml",
  "docs/api/async/supervisor-sse.asyncapi.yaml",
  "docs/api/async/execution-host-events.asyncapi.yaml",
  "docs/api/async/execution-host-channel.asyncapi.yaml",
  "docs/api/async/execution-host-inventory.asyncapi.yaml",
  "docs/api/async/execution-host-project-settings.asyncapi.yaml",
  "docs/api/async/execution-host-browser-authorization.asyncapi.yaml",
  "docs/api/async/web-evaluations.asyncapi.yaml",
  "docs/api/async/web-runs.asyncapi.yaml",
];

function readYaml(file) {
  try {
    const parsed = parse(readFileSync(file, "utf8"), {
      prettyErrors: true,
      strict: true,
    });

    if (!parsed || typeof parsed !== "object") {
      throw new Error("document is empty or not an object");
    }

    return parsed;
  } catch (err) {
    throw new Error(`${file}: YAML parse failed: ${err.message}`);
  }
}

function pointerSegments(ref) {
  if (!ref.startsWith("#/")) {
    throw new Error(`external refs are not supported by validate:contracts: ${ref}`);
  }

  return ref
    .slice(2)
    .split("/")
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function resolvePointer(doc, ref) {
  let current = doc;

  for (const segment of pointerSegments(ref)) {
    if (
      current === null ||
      typeof current !== "object" ||
      !(segment in current)
    ) {
      throw new Error(`unresolved local ref ${ref}`);
    }

    current = current[segment];
  }
  return current;
}

function visitRefs(doc, node, path = "$") {
  if (Array.isArray(node)) {
    node.forEach((item, index) => visitRefs(doc, item, `${path}[${index}]`));
    return;
  }

  if (!node || typeof node !== "object") return;

  if (typeof node.$ref === "string") {
    try {
      resolvePointer(doc, node.$ref);
    } catch (err) {
      throw new Error(`${path}: ${err.message}`);
    }
  }

  for (const [key, value] of Object.entries(node)) {
    visitRefs(doc, value, `${path}.${key}`);
  }
}

function assertObject(doc, key, file) {
  if (!doc[key] || typeof doc[key] !== "object" || Array.isArray(doc[key])) {
    throw new Error(`${file}: missing object '${key}'`);
  }
}

function schemaFor(doc, name, file) {
  const schema = doc.components?.schemas?.[name];

  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new Error(`${file}: missing schema '${name}'`);
  }

  return schema;
}

function assertEnumIncludes(schema, values, context) {
  if (!Array.isArray(schema?.enum)) {
    throw new Error(`${context}: expected enum`);
  }

  const missing = values.filter((value) => !schema.enum.includes(value));

  if (missing.length > 0) {
    throw new Error(`${context}: missing enum values ${missing.join(", ")}`);
  }
}

function assertNullableString(schema, context) {
  if (schema?.type !== "string" || schema?.nullable !== true) {
    throw new Error(`${context}: expected nullable string`);
  }
}

function assertRequired(schema, key, context) {
  if (!Array.isArray(schema?.required) || !schema.required.includes(key)) {
    throw new Error(`${context}: expected required '${key}'`);
  }
}

function assertIncompatibilityUnion(schema, context) {
  if (!Array.isArray(schema?.oneOf)) {
    throw new Error(`${context}: expected incompatibility union`);
  }

  const hasTypedReason = schema.oneOf.some(
    (branch) =>
      branch?.$ref === "#/components/schemas/FlowManifestIncompatibility",
  );
  const hasNull = schema.oneOf.some(
    (branch) =>
      branch?.type === "object" &&
      branch?.nullable === true &&
      branch?.enum?.includes(null),
  );

  if (!hasTypedReason || !hasNull) {
    throw new Error(
      `${context}: expected FlowManifestIncompatibility or null`,
    );
  }
}

function assertIncompatibleResponseBranch(schema, name, file) {
  if (!Array.isArray(schema.oneOf)) {
    throw new Error(`${file}: ${name} must use a compatible/incompatible union`);
  }

  const compatible = schema.oneOf.find(
    (branch) => branch?.properties?.compatible?.enum?.includes(true),
  );
  const incompatible = schema.oneOf.find(
    (branch) => branch?.properties?.compatible?.enum?.includes(false),
  );

  const compatibleIncompatibility = compatible?.properties?.incompatibility;

  if (
    !compatible?.required?.includes("incompatibility") ||
    compatibleIncompatibility?.type !== "object" ||
    compatibleIncompatibility?.nullable !== true ||
    !compatibleIncompatibility?.enum?.includes(null)
  ) {
    throw new Error(
      `${file}: ${name} compatible branch must expose incompatibility: null`,
    );
  }

  if (
    !incompatible ||
    !incompatible.required?.includes("incompatibility") ||
    incompatible.properties?.incompatibility?.$ref !==
      "#/components/schemas/FlowManifestIncompatibility"
  ) {
    throw new Error(
      `${file}: ${name} incompatible branch must expose FlowManifestIncompatibility`,
    );
  }
}

function validateM43WebContract(doc, file) {
  if (file !== "docs/api/web.openapi.yaml") return;

  const incompatibility = schemaFor(doc, "FlowManifestIncompatibility", file);
  assertEnumIncludes(
    incompatibility.properties?.kind,
    ["legacy_steps", "invalid_manifest", "engine_incompatible"],
    `${file}: FlowManifestIncompatibility.kind`,
  );

  const launchOptions = schemaFor(doc, "TaskRunLaunchOptionsResponse", file);
  const launchability = launchOptions.properties?.launchability;
  const relaunch = launchOptions.properties?.relaunch;
  const flows = launchOptions.properties?.flows;
  const flowIssueReasons = [
    "unconfigured",
    "flow_missing",
    "no_revision",
    "not_enabled",
    "not_installed",
    "setup_failed",
    "setup_pending",
    "unsupported_schema",
    "incompatible",
  ];

  assertNullableString(
    launchOptions.properties?.task?.properties?.flowId,
    `${file}: TaskRunLaunchOptionsResponse.task.flowId`,
  );
  assertRequired(
    launchOptions.properties?.task,
    "flowId",
    `${file}: TaskRunLaunchOptionsResponse.task`,
  );
  assertNullableString(
    launchability?.properties?.incompatibilityReason,
    `${file}: TaskRunLaunchOptionsResponse.launchability.incompatibilityReason`,
  );
  assertNullableString(
    relaunch?.properties?.incompatibilityReason,
    `${file}: TaskRunLaunchOptionsResponse.relaunch.incompatibilityReason`,
  );
  assertNullableString(
    flows?.items?.properties?.disabledReasonMessage,
    `${file}: TaskRunLaunchOptionsResponse.flows[].disabledReasonMessage`,
  );
  assertRequired(
    launchability,
    "incompatibilityReason",
    `${file}: TaskRunLaunchOptionsResponse.launchability`,
  );
  assertRequired(
    relaunch,
    "incompatibilityReason",
    `${file}: TaskRunLaunchOptionsResponse.relaunch`,
  );
  assertRequired(
    flows?.items,
    "disabledReasonMessage",
    `${file}: TaskRunLaunchOptionsResponse.flows[]`,
  );
  assertEnumIncludes(
    launchability?.properties?.reason,
    [
      "launchable",
      "busy",
      "crashed",
      "target_terminal",
      "flagged",
      "blocked",
      ...flowIssueReasons,
    ],
    `${file}: TaskRunLaunchOptionsResponse.launchability.reason`,
  );
  assertEnumIncludes(
    relaunch?.properties?.reason,
    ["launchable", "flagged", "blocked", ...flowIssueReasons],
    `${file}: TaskRunLaunchOptionsResponse.relaunch.reason`,
  );

  for (const name of [
    "RunGraphResponse",
    "RunGraphStatusResponse",
    "RunTranscriptResponse",
  ]) {
    assertIncompatibleResponseBranch(schemaFor(doc, name, file), name, file);
  }

  const upgradePreview = schemaFor(doc, "UpgradePreview", file);

  for (const key of ["compatible", "incompatibility", "nodes"]) {
    if (!upgradePreview.required?.includes(key)) {
      throw new Error(`${file}: UpgradePreview must require '${key}'`);
    }
  }
  assertIncompatibilityUnion(
    upgradePreview.properties?.incompatibility,
    `${file}: UpgradePreview.incompatibility`,
  );
}

function validateExecutionHostEventContract(doc, file) {
  if (file !== "docs/api/async/execution-host-events.asyncapi.yaml") return;

  const envelope = schemaFor(doc, "RuntimeEventEnvelope", file);
  const expectedSpine = [
    "envelopeVersion",
    "eventId",
    "hostKey",
    "hostBootId",
    "streamId",
    "sequence",
    "runId",
    "assignmentId",
    "assignmentEpoch",
    "hostSessionId",
    "eventType",
    "occurredAt",
    "payloadSchema",
    "payload",
  ];
  for (const key of expectedSpine) {
    assertRequired(envelope, key, `${file}: RuntimeEventEnvelope`);
  }
  if (envelope.additionalProperties !== false) {
    throw new Error(`${file}: RuntimeEventEnvelope must close its spine`);
  }
  const sequence = schemaFor(doc, "Sequence", file);
  if (sequence.type !== "string" || !sequence.pattern?.startsWith("^(0|")) {
    throw new Error(`${file}: Sequence must be canonical decimal string`);
  }
  if (envelope.properties?.payload?.additionalProperties !== true) {
    throw new Error(`${file}: RuntimeEventEnvelope.payload must remain open JSON`);
  }
  const ack = schemaFor(doc, "RuntimeEventAck", file);
  assertRequired(ack, "streamId", `${file}: RuntimeEventAck`);
  assertRequired(ack, "throughSequence", `${file}: RuntimeEventAck`);
}

function validateAttentionStreamContract(doc, file) {
  if (file !== "docs/api/async/attention-stream.asyncapi.yaml") return;

  const tick = schemaFor(doc, "AttentionTickEvent", file);
  for (const key of [
    "type",
    "id",
    "occurredAt",
    "decisions",
    "updates",
    "changed",
    "projectIds",
  ]) {
    assertRequired(tick, key, `${file}: AttentionTickEvent`);
  }
  if (tick.additionalProperties !== false) {
    throw new Error(`${file}: AttentionTickEvent must close its spine`);
  }
  // The frame id is the exclusive replay cursor, so it is a canonical decimal
  // string like every other cursor on the wire — never a number.
  if (
    tick.properties?.id?.type !== "string" ||
    !tick.properties?.id?.pattern?.startsWith("^(0|")
  ) {
    throw new Error(`${file}: AttentionTickEvent.id must be a canonical decimal string`);
  }
  // Both counters are counts. A negative one would mean the subtraction in
  // ADR-169 D2 underflowed rather than that nothing is waiting.
  for (const key of ["decisions", "updates"]) {
    const counter = tick.properties?.[key];
    if (counter?.type !== "integer" || counter?.minimum !== 0) {
      throw new Error(`${file}: AttentionTickEvent.${key} must be a non-negative integer`);
    }
  }
  assertEnumIncludes(
    tick.properties?.changed?.items,
    ["decisions", "work", "activity"],
    `${file}: AttentionTickEvent.changed`,
  );
  if (tick.properties?.projectIds?.type !== "array") {
    throw new Error(
      `${file}: AttentionTickEvent.projectIds must be an array — the per-frame ` +
        `visibility filter is asserted against it`,
    );
  }

  const designedReviewFields =
    Object.hasOwn(tick.properties ?? {}, "reviews") ||
    Object.hasOwn(tick.properties ?? {}, "reviewVersion");
  if (designedReviewFields) {
    const reviews = tick.properties.reviews;
    const version = tick.properties.reviewVersion;
    if (reviews?.type !== "integer" || reviews?.minimum !== 0)
      throw new Error(`${file}: AttentionTickEvent.reviews must be a non-negative integer`);
    if (version?.type !== "string" || version?.pattern !== "^[0-9a-f]{64}$")
      throw new Error(`${file}: AttentionTickEvent.reviewVersion must be an opaque SHA-256 value`);
    assertEnumIncludes(tick.properties.changed.items, ["reviews"], `${file}: AttentionTickEvent.changed`);
  }
  // Synthetic frames carry no SSE id and must never advance a replay cursor.
  const heartbeat = schemaFor(doc, "AttentionHeartbeatEvent", file);
  if (heartbeat.properties && "id" in heartbeat.properties) {
    throw new Error(`${file}: AttentionHeartbeatEvent must not carry a frame id`);
  }
}

const LIBRARIAN_STREAM_FILE = "docs/api/async/librarian-stream.asyncapi.yaml";
const LIBRARIAN_STREAM_CHANNEL = "/api/librarian/stream";
const LIBRARIAN_STREAM_FRAMES = {
  LibrarianMessageEvent: ["type", "id", "seq", "messageId"],
  LibrarianTurnEvent: ["type", "id", "seq", "turnId", "status"],
  LibrarianIndicatorEvent: ["type", "id", "seq", "state"],
  LibrarianResetEvent: ["type", "id", "seq", "resetState"],
};

function derefLocal(doc, node) {
  if (typeof node?.$ref !== "string") return node;

  let current = doc;
  for (const segment of pointerSegments(node.$ref)) current = current?.[segment];
  return current;
}

function hasPropertyNamed(schema, name) {
  if (!schema || typeof schema !== "object") return false;
  if (schema.properties && name in schema.properties) return true;

  return [
    ...Object.values(schema.properties ?? {}),
    schema.items,
    ...(schema.oneOf ?? []),
    ...(schema.anyOf ?? []),
    ...(schema.allOf ?? []),
  ].some((child) => hasPropertyNamed(child, name));
}

// Keyed on the channel as well as the path, so a copy of the file anywhere
// (the negative tests) is held to the same contract as the registered one.
function validateLibrarianStreamContract(doc, file) {
  const channel = doc.channels?.[LIBRARIAN_STREAM_CHANNEL];
  if (file !== LIBRARIAN_STREAM_FILE && !channel) return;
  if (!channel) {
    throw new Error(`${file}: missing channel ${LIBRARIAN_STREAM_CHANNEL}`);
  }

  for (const [name, keys] of Object.entries(LIBRARIAN_STREAM_FRAMES)) {
    const frame = schemaFor(doc, name, file);
    for (const key of keys) assertRequired(frame, key, `${file}: ${name}`);
    if (frame.additionalProperties !== false) {
      throw new Error(`${file}: ${name} must close its spine`);
    }
    // The SSE id is the exclusive replay cursor over a bigint sequence, so it
    // is a canonical decimal string like every other cursor on the wire.
    for (const key of ["id", "seq"]) {
      const cursor = frame.properties?.[key];
      if (cursor?.type !== "string" || !cursor?.pattern?.startsWith("^(0|")) {
        throw new Error(`${file}: ${name}.${key} must be a canonical decimal string`);
      }
    }
  }
  assertEnumIncludes(
    schemaFor(doc, "LibrarianIndicatorEvent", file).properties?.state,
    ["running", "unread", "action_required", "none"],
    `${file}: LibrarianIndicatorEvent.state`,
  );
  assertEnumIncludes(
    schemaFor(doc, "LibrarianResetEvent", file).properties?.resetState,
    ["none", "resetting"],
    `${file}: LibrarianResetEvent.resetState`,
  );

  // Synthetic frames carry no SSE id and must never advance a replay cursor.
  const heartbeat = schemaFor(doc, "LibrarianHeartbeatEvent", file);
  if (heartbeat.additionalProperties !== false) {
    throw new Error(`${file}: LibrarianHeartbeatEvent must close its spine`);
  }
  if (
    (heartbeat.properties && "id" in heartbeat.properties) ||
    heartbeat.required?.includes("id")
  ) {
    throw new Error(`${file}: LibrarianHeartbeatEvent must not carry a frame id`);
  }

  const work = schemaFor(doc, "LibrarianWorkEvent", file);
  for (const key of ["type", "reason"])
    assertRequired(work, key, `${file}: LibrarianWorkEvent`);
  if (
    work.additionalProperties !== false ||
    Object.keys(work.properties ?? {}).some(
      (key) => key !== "type" && key !== "reason",
    )
  ) {
    throw new Error(`${file}: LibrarianWorkEvent must contain only type and reason`);
  }

  // Frames are notifications: bodies are fetched from /api/librarian/messages,
  // so no frame reachable from the channel may carry one.
  const messages = channel.subscribe?.message?.oneOf ?? [];
  if (messages.length === 0) {
    throw new Error(`${file}: ${LIBRARIAN_STREAM_CHANNEL} declares no frames`);
  }
  for (const ref of messages) {
    const payload = derefLocal(doc, ref)?.payload;
    const name = payload?.$ref?.split("/").pop() ?? "an inline frame";
    if (hasPropertyNamed(derefLocal(doc, payload), "body")) {
      throw new Error(`${file}: ${name} must not carry a message body`);
    }
  }
}

const SPACE_DISCUSSIONS_STREAM_FILE = "docs/api/async/space-discussions.asyncapi.yaml";
const SPACE_DISCUSSIONS_STREAM_CHANNEL = "/api/space-discussions/{discussionId}/stream";

function validateSpaceDiscussionsStreamContract(doc, file) {
  const channel = doc.channels?.[SPACE_DISCUSSIONS_STREAM_CHANNEL];
  if (file !== SPACE_DISCUSSIONS_STREAM_FILE && !channel) return;
  if (!channel) {
    throw new Error(`${file}: missing channel ${SPACE_DISCUSSIONS_STREAM_CHANNEL}`);
  }

  for (const [name, requiredKeys] of [
    ["DiscussionChangedFrame", ["type", "id", "discussionId", "spaceId", "changeKind", "entityId", "scopeGeneration", "contextEpoch", "occurredAt"]],
    ["DiscussionResetFrame", ["type", "id", "discussionId", "spaceId", "reason", "scopeGeneration", "contextEpoch", "occurredAt"]],
  ]) {
    const frame = schemaFor(doc, name, file);
    for (const key of requiredKeys) assertRequired(frame, key, `${file}: ${name}`);
    if (frame.additionalProperties !== false) {
      throw new Error(`${file}: ${name} must set additionalProperties: false`);
    }
    const cursor = frame.properties?.id;
    if (cursor?.type !== "string" || !cursor?.pattern?.startsWith("^(0|")) {
      throw new Error(`${file}: ${name}.id must be a canonical decimal string`);
    }
  }

  const heartbeat = schemaFor(doc, "DiscussionHeartbeatFrame", file);
  if (heartbeat.additionalProperties !== false) {
    throw new Error(`${file}: DiscussionHeartbeatFrame must set additionalProperties: false`);
  }
  if ((heartbeat.properties && "id" in heartbeat.properties) || heartbeat.required?.includes("id")) {
    throw new Error(`${file}: DiscussionHeartbeatFrame must not carry a frame id`);
  }

  const messages = channel.subscribe?.message?.oneOf ?? [];
  if (messages.length === 0) {
    throw new Error(`${file}: ${SPACE_DISCUSSIONS_STREAM_CHANNEL} declares no frames`);
  }
  for (const ref of messages) {
    const payload = derefLocal(doc, ref)?.payload;
    const resolved = derefLocal(doc, payload);
    const name = payload?.$ref?.split("/").pop() ?? "an inline frame";
    for (const forbidden of ["body", "prompt", "toolOutput", "citations", "diff"]) {
      if (hasPropertyNamed(resolved, forbidden)) {
        throw new Error(`${file}: ${name} must not carry ${forbidden}`);
      }
    }
  }
}

function assertNoNullableRefWithoutType(node, path) {
  if (Array.isArray(node)) {
    node.forEach((item, index) => assertNoNullableRefWithoutType(item, `${path}[${index}]`));
    return;
  }
  if (!node || typeof node !== "object") return;
  if (node.nullable === true && (node.$ref || node.allOf) && !node.type) {
    throw new Error(`${path}: nullable: true beside $ref/allOf without sibling type is invalid OpenAPI 3.0.3`);
  }
  for (const [key, value] of Object.entries(node)) {
    assertNoNullableRefWithoutType(value, `${path}.${key}`);
  }
}

const EXPECTED_SPACE_REFUSAL_REASONS = [
  "space_retired",
  "space_owner_frozen",
  "last_owner_required",
  "space_slug_taken",
  "space_project_limit_exceeded",
  "space_project_already_member",
  "space_project_not_member",
  "project_withdrawn",
  "stale_revision",
  "scope_generation_mismatch",
  "audience_changed",
  "idempotency_payload_mismatch",
  "turn_active",
  "turn_in_progress",
  "stale_scope",
  "source_access_revoked",
  "space_librarian_disabled",
  "space_librarian_daily_cap",
  "proposal_revision_stale",
  "task_publication_required",
  "gating_cycle_detected",
  "dependency_graph_too_large",
  "relation_already_owned",
  "evidence_missing_or_stale",
  "review_basis_stale",
  "incomplete_qualification",
  "no_safe_release_order",
  "target_cell_failed",
  "overlapping_release_in_flight",
  "missing_target_observer",
  "effect_outcome_unknown",
  "lease_fenced",
  "release_ref_mismatch",
  "release_target_disabled",
  "invalid_cursor",
];

const EXPECTED_TASK_RELATION_KINDS = [
  "blocks",
  "depends_on",
  "parent_of",
  "requires",
  "duplicate_of",
];

function schemaReferencesTarget(doc, schemaOrRef, targetRef, seen = new Set()) {
  if (!schemaOrRef || typeof schemaOrRef !== "object") return false;
  if (schemaOrRef.$ref === targetRef) return true;
  const resolved = typeof schemaOrRef.$ref === "string" ? derefLocal(doc, schemaOrRef) : schemaOrRef;
  if (!resolved || typeof resolved !== "object" || seen.has(resolved)) return false;
  seen.add(resolved);
  for (const value of Object.values(resolved)) {
    if (Array.isArray(value)) {
      if (value.some((item) => schemaReferencesTarget(doc, item, targetRef, seen))) return true;
    } else if (value && typeof value === "object") {
      if (schemaReferencesTarget(doc, value, targetRef, seen)) return true;
    }
  }
  return false;
}

export function validateSpacesOpenApiContract(doc, file) {
  if (file === "docs/api/external/operations.openapi.yaml") {
    const extObs = doc.paths?.["/api/v1/ext/spaces/{spaceId}/release-steps/{stepId}/observations"]?.post;
    const observer = doc.components?.securitySchemes?.spaceReleaseObserverToken;
    if (
      extObs?.["x-required-scope"] !== "spaces:release:observe" ||
      !extObs.security?.some((entry) =>
        Object.keys(entry).length === 1 && Array.isArray(entry.spaceReleaseObserverToken)) ||
      observer?.type !== "http" || observer?.scheme !== "bearer"
    ) {
      throw new Error(`${file}: submitExternalSpaceReleaseObservation must require a user observer bearer with 'spaces:release:observe'`);
    }
    const turnToken = doc.components?.securitySchemes?.spaceLibrarianTurnToken;
    for (const kind of ["tree", "file"]) {
      const route = doc.paths?.[`/api/v1/ext/spaces/repository/${kind}`]?.get;
      if (
        route?.["x-required-scope"] !== "projects:read" ||
        route.security?.length !== 1 ||
        Object.keys(route.security[0]).length !== 1 ||
        !Array.isArray(route.security[0].spaceLibrarianTurnToken) ||
        turnToken?.type !== "http" || turnToken?.scheme !== "bearer"
      ) {
        throw new Error(`${file}: Space repository ${kind} must require only the scoped turn bearer and 'projects:read'`);
      }
    }
    return;
  }
  if (file !== "docs/api/web.openapi.yaml") return;

  const refusal = schemaFor(doc, "SpaceRefusalReason", file);
  assertEnumIncludes(refusal, EXPECTED_SPACE_REFUSAL_REASONS, `${file}: SpaceRefusalReason`);
  const extraReasons = (refusal.enum ?? []).filter(
    (value) => !EXPECTED_SPACE_REFUSAL_REASONS.includes(value),
  );
  if (extraReasons.length > 0) {
    throw new Error(`${file}: SpaceRefusalReason has undocumented/orphan values: ${extraReasons.join(", ")}`);
  }

  for (const errSchemaName of ["SpaceErrorBody", "SpaceConflictBody"]) {
    const errSchema = schemaFor(doc, errSchemaName, file);
    if (errSchema.properties?.details?.properties?.reason?.$ref !== "#/components/schemas/SpaceRefusalReason") {
      throw new Error(`${file}: ${errSchemaName}.details.reason must $ref #/components/schemas/SpaceRefusalReason`);
    }
  }

  let refusalWiringCount = 0;
  for (const [pathKey, pathItem] of Object.entries(doc.paths ?? {})) {
    for (const [method, operation] of Object.entries(pathItem ?? {})) {
      if (!Array.isArray(operation?.tags) || !operation.tags.includes("spaces")) continue;
      for (const [status, responseOrRef] of Object.entries(operation.responses ?? {})) {
        if (status === "404") {
          if (responseOrRef?.$ref !== "#/components/responses/SpaceNotFound") {
            throw new Error(`${file}: ${method.toUpperCase()} ${pathKey} 404 must use #/components/responses/SpaceNotFound`);
          }
          continue;
        }
        if (!["403", "409", "422", "429", "503"].includes(status)) continue;
        const resolvedResponse = derefLocal(doc, responseOrRef);
        const schema = resolvedResponse?.content?.["application/json"]?.schema;
        if (!schemaReferencesTarget(doc, schema, "#/components/schemas/SpaceRefusalReason")) {
          throw new Error(
            `${file}: ${method.toUpperCase()} ${pathKey} ${status} response must reference #/components/schemas/SpaceRefusalReason`,
          );
        }
        refusalWiringCount += 1;
      }
    }
  }
  if (refusalWiringCount === 0) {
    throw new Error(`${file}: SpaceRefusalReason has 0 route response usages`);
  }

  for (const relSchemaName of [
    "SpaceProposalEdge",
    "SpaceTaskRelationCreateBody",
    "SpaceTaskRelationReceipt",
  ]) {
    const relSchema = schemaFor(doc, relSchemaName, file);
    const kindEnum = relSchema.properties?.kind?.enum ?? [];
    if (
      kindEnum.length !== EXPECTED_TASK_RELATION_KINDS.length ||
      EXPECTED_TASK_RELATION_KINDS.some((k) => !kindEnum.includes(k))
    ) {
      throw new Error(
        `${file}: ${relSchemaName}.kind enum must equal ${EXPECTED_TASK_RELATION_KINDS.join(", ")}`,
      );
    }
  }

  for (const [name, schema] of Object.entries(doc.components?.schemas ?? {})) {
    if (!name.startsWith("Space")) continue;
    assertNoNullableRefWithoutType(schema, `${file}: components.schemas.${name}`);
    if (schema.type === "object" && schema.additionalProperties !== false) {
      throw new Error(`${file}: ${name} must close object spine with additionalProperties: false`);
    }
  }
}

const AGENT_PATH = "/api/projects/{slug}/agents/{agentId}";
const CONVERSATION_PATH = AGENT_PATH + "/conversations/{conversationId}";
const TURN_PATH = CONVERSATION_PATH + "/turns/{turnId}";
const CONVERSATION_STREAM = CONVERSATION_PATH + "/stream";
const CONVERSATION_ASYNC_FILE = "docs/api/async/project-agent-conversations.asyncapi.yaml";
const VERSION_PATTERN = "^(0|[1-9][0-9]{0,18})$";

function expectMembers(actual, expected, context) {
  if (!Array.isArray(actual) || !isDeepStrictEqual(actual.toSorted(), expected.toSorted())) {
    throw new Error(`${context}: expected ${expected.join(", ")}`);
  }
}

export function validateProjectAgentConversationsStreamContract(doc, file) {
  const channel = doc.channels?.[CONVERSATION_STREAM];
  if (file !== CONVERSATION_ASYNC_FILE && !channel) return;
  const context = file + ": private conversation stream";
  const sub = channel?.subscribe;
  if (doc.asyncapi !== "2.6.0" || !channel || Object.keys(doc.channels).length !== 1 ||
      channel.publish || channel.bindings?.http?.method !== "GET" ||
      sub?.operationId !== "subscribeProjectAgentConversation") {
    throw new Error(context + " requires one subscription channel " + CONVERSATION_STREAM);
  }
  const http = sub.bindings?.http;
  for (const cursor of [http?.headers?.properties?.["Last-Event-ID"], http?.query?.properties?.lastEventId]) {
    if (cursor?.type !== "string" || cursor.pattern !== VERSION_PATTERN)
      throw new Error(context + " requires the canonical version cursor");
  }

  const frames = {
    "conversation.changed": ["type", "version"],
    "conversation.reset": ["type", "version", "reason"],
    "conversation.heartbeat": ["type"],
  };
  const messages = (sub.message?.oneOf ?? []).map((ref) => derefLocal(doc, ref));
  expectMembers(messages.map((msg) => msg?.name), Object.keys(frames), context + " frames");
  const ajv = new Ajv({ strict: false });
  for (const message of messages) {
    const { name } = message;
    const frame = derefLocal(doc, message.payload);
    const where = context + " " + name;
    const props = frame?.properties;
    expectMembers(Object.keys(props ?? {}), frames[name], where + " fields");
    expectMembers(frame.required, frames[name], where + " required fields");
    if (frame.type !== "object" || frame.additionalProperties !== false ||
        frame.patternProperties || props.type.const !== name ||
        Object.values(props).some((field) => field.type !== "string") ||
        (props.version && props.version.pattern !== VERSION_PATTERN)) {
      throw new Error(where + " requires a closed, pointer-only payload");
    }
    if (props.reason) expectMembers(props.reason.enum,
      ["cursor_missing", "cursor_ahead", "cursor_stale", "authority_resync"], where + " reasons");

    const example = frame.example;
    if (!ajv.validate(frame, example) || !isDeepStrictEqual(message.examples?.[0]?.payload, example))
      throw new Error(where + " has an invalid frame example");
    const prefix = props.version ? `id: ${example.version}\n` : "";
    if (message["x-sse-example"] !== `${prefix}event: ${name}\ndata: ${JSON.stringify(example)}\n\n`)
      throw new Error(where + " SSE example must emit the typed payload and only its own cursor");
  }
}

function validateConversationDiagnostics(doc, file) {
  const operation = doc.paths?.["/diagnostics"]?.get;
  const header = operation?.parameters?.find((param) =>
    param.in === "header" && param.name === "X-MAIster-Conversation-Diagnostics");
  if (header?.required !== false || !isDeepStrictEqual(header?.schema?.enum, ["1"]))
    throw new Error(file + ": conversation diagnostics require optional version negotiation");
  const diagnostics = derefLocal(doc, operation.responses?.["200"]?.content?.["application/json"]?.schema);
  const smoke = diagnostics?.properties?.adapters?.items?.properties?.smoke;
  if (smoke?.required?.includes("conversationV1") ||
      smoke?.properties?.conversationV1?.$ref !== "#/components/schemas/ConversationSmokeV1")
    throw new Error(file + ": conversationV1 must be optional for legacy readers");
  const proof = schemaFor(doc, "ConversationSmokeV1", file);
  const validate = addFormats(new Ajv({ strict: false })).compile(proof);
  const example = proof.example;
  expectMembers(proof.required, [
    "purpose", "status", "hostKey", "adapter", "adapterVersion", "mode", "permissionMode",
    "runnerProfileDigest", "policyDigest", "os", "homePolicy", "environmentPolicy",
    "toolsDenied", "mcpDenied", "nativeSubagentsDenied", "probeVersion", "checkedAt",
  ], file + ": ConversationSmokeV1 required fields");
  expectMembers(Object.keys(proof.properties), proof.required, file + ": ConversationSmokeV1 fields");
  if (proof.additionalProperties !== false || example?.status !== "ok" || !validate(example) ||
      validate({ ...example, purpose: "agent" }) || validate({ ...example, permissionMode: "bypassPermissions" }))
    throw new Error(file + ": invalid conversation smoke proof");
  for (const key of ["toolsDenied", "mcpDenied", "nativeSubagentsDenied"]) {
    if (validate({ ...example, [key]: false }) || !validate({ ...example, [key]: false, status: "error" }))
      throw new Error(file + ": successful conversation smoke must prove " + key);
  }
}

// Independent of the published path list so deleting a route and its example together fails.
const CONVERSATION_SCHEMA = "ProjectAgentConversation";
const CONVERSATION_OPERATIONS = [
  // Method, path, operationId, request, success response, additional statuses.
  ["post", AGENT_PATH + "/work/search", "searchProjectAgentWork", "ProjectAgentWorkSearchRequest", "ProjectAgentWorkPage"],
  ["get", AGENT_PATH + "/work/{taskId}", "getProjectAgentWork", null, "ProjectAgentWorkDetail"],
  ["post", AGENT_PATH + "/work/{taskId}/lesson-verification", "verifyProjectAgentLesson", "ProjectAgentWorkLessonRequest", "ProjectAgentWorkLessonReview", [409]],
  ["post", AGENT_PATH + "/conversations/preview", "previewProjectAgentConversation", CONVERSATION_SCHEMA + "PreviewRequest", CONVERSATION_SCHEMA + "Preview", [409, 503]],
  ["post", AGENT_PATH + "/conversations", "createProjectAgentConversation", CONVERSATION_SCHEMA + "CreateRequest", CONVERSATION_SCHEMA + "TurnReceipt", [202, 409, 503]],
  ["get", CONVERSATION_PATH, "getProjectAgentConversation", null, CONVERSATION_SCHEMA + "Detail"],
  ["get", CONVERSATION_STREAM, "streamProjectAgentConversation", null, null],
  ["get", TURN_PATH + "/sources/{handle}", "getProjectAgentConversationSource", null, CONVERSATION_SCHEMA + "Source"],
  ["post", TURN_PATH + "/cancel", "cancelProjectAgentConversationTurn", CONVERSATION_SCHEMA + "CancelRequest", CONVERSATION_SCHEMA + "TurnReceipt", [202, 409]],
  ["post", AGENT_PATH + "/conversations/search", "searchProjectAgentConversations", CONVERSATION_SCHEMA + "SearchRequest", CONVERSATION_SCHEMA + "Page"],
  ["post", CONVERSATION_PATH + "/turns", "appendProjectAgentConversationTurn", CONVERSATION_SCHEMA + "AppendRequest", CONVERSATION_SCHEMA + "TurnReceipt", [202, 409, 503]],
  ["patch", CONVERSATION_PATH, "updateProjectAgentConversation", CONVERSATION_SCHEMA + "UpdateRequest", CONVERSATION_SCHEMA + "Summary", [409]],
  ["post", TURN_PATH + "/changes/preview", "previewProjectAgentChange", CONVERSATION_SCHEMA + "ChangeIntent", CONVERSATION_SCHEMA + "ChangePreview", [409]],
  ["post", TURN_PATH + "/changes/confirm", "confirmProjectAgentChange", CONVERSATION_SCHEMA + "ChangeConfirmRequest", CONVERSATION_SCHEMA + "ChangeReceipt", [409]],
];

function validateConversationParameters(doc, path, method, operation) {
  const { operationId } = operation;
  const params = [...(doc.paths[path].parameters ?? []), ...(operation.parameters ?? [])]
    .map((param) => derefLocal(doc, param));
  const keys = ["createProjectAgentConversation", "appendProjectAgentConversationTurn", "confirmProjectAgentChange"];
  const headers = method === "get" ? [] : ["Origin"];
  if (keys.includes(operationId)) headers.push("Idempotency-Key");
  if (path === CONVERSATION_STREAM) headers.push("Last-Event-ID");
  const queries = {
    getProjectAgentWork: ["limit", "attemptCursor", "assignmentCursor", "closureCursor"],
    getProjectAgentConversation: ["limit", "cursor"],
    streamProjectAgentConversation: ["lastEventId"],
  };
  const expected = [
    ...Array.from(path.matchAll(/\{(\w+)\}/g), (match) => "path:" + match[1]),
    ...headers.map((name) => "header:" + name),
    ...(queries[operationId] ?? []).map((name) => "query:" + name),
  ];
  expectMembers(params.map((p) => p.in + ":" + p.name), expected, operationId + " parameters");
  for (const { in: location, name, schema, required } of params) {
    const mandatory = location === "path" || (location === "header" && name !== "Last-Event-ID");
    if (Boolean(required) !== mandatory)
      throw new Error(`${operationId}: invalid required flag for ${name}`);
    if (name === "Idempotency-Key" && schema?.pattern !== "^[A-Za-z0-9_.:-]{8,128}$")
      throw new Error(operationId + ": invalid Idempotency-Key");
    if (["Last-Event-ID", "lastEventId"].includes(name) && schema?.pattern !== VERSION_PATTERN)
      throw new Error(operationId + ": invalid replay cursor " + name);
  }
}

function conversationRefusals(doc, file) {
  const section = readFileSync("docs/error-taxonomy.md", "utf8")
    .split(/^## Project agent conversations and work history\b.*$/m)[1]?.split(/^## /m)[0];
  const rows = [...(section ?? "").matchAll(/^\| (\d{3}) \| `([A-Z_]+)` \| `([a-z_]+)` \|/gm)]
    .map(([, status, code, reason]) => ({ status, code, reason }));
  const reasons = rows.map((row) => row.reason);
  if (rows.length !== 38 || new Set(reasons).size !== rows.length)
    throw new Error(file + ": incomplete or duplicate conversation refusal taxonomy");
  const refusal = schemaFor(doc, CONVERSATION_SCHEMA + "RefusalReason", file);
  expectMembers(refusal.enum, reasons, file + ": conversation refusal reasons");
  const details = schemaFor(doc, CONVERSATION_SCHEMA + "ErrorBody", file).properties?.details;
  if (derefLocal(doc, details)?.properties?.reason?.$ref !== "#/components/schemas/ProjectAgentConversationRefusalReason")
    throw new Error(file + ": error details must use ProjectAgentConversationRefusalReason");
  const hidden = schemaFor(doc, CONVERSATION_SCHEMA + "NotFoundBody", file);
  const fields = hidden.properties;
  const where = file + ": conversation concealment";
  expectMembers(Object.keys(fields), ["code", "message", "details"], where);
  expectMembers(hidden.required, Object.keys(fields), where);
  expectMembers(fields.code.enum, ["PRECONDITION"], where);
  expectMembers(fields.message.enum, ["Resource not found"], where);
  expectMembers(Object.keys(fields.details.properties), ["reason"], where);
  expectMembers(fields.details.required, ["reason"], where);
  expectMembers(fields.details.properties.reason.enum, ["conversation_resource_not_found"], where);
  return rows;
}

function validateConversationResponse(doc, status, response, success, location) {
  const stream = !success && status === "200";
  const headers = {
    "Cache-Control": stream ? "private, no-cache, no-store, no-transform" : "private, no-store",
    Vary: "Cookie, Authorization",
  };
  if (stream) headers["X-Accel-Buffering"] = "no";
  for (const [name, value] of Object.entries(headers)) {
    const header = derefLocal(doc, response?.headers?.[name]);
    if (!isDeepStrictEqual(header?.schema?.enum, [value]))
      throw new Error(location + ": invalid private header " + name);
  }
  if (stream) {
    if (response.content?.["text/event-stream"]?.schema?.type !== "string")
      throw new Error(location + ": stream requires text/event-stream");
  } else if (status.startsWith("2") &&
      response.content?.["application/json"]?.schema?.$ref !== "#/components/schemas/" + success) {
    throw new Error(location + ": expected " + success);
  }
}

function validateConversationExample(ajv, media, location) {
  const validate = media?.schema?.$ref && ajv.getSchema("web" + media.schema.$ref);
  if (!validate || !validate(media.example))
    throw new Error(location + ": invalid example " + (validate ? ajv.errorsText(validate.errors) : "or missing schema"));
}

function validateConversationRefusal(ajv, response, status, refusals, where) {
  const rows = refusals.filter((row) => row.status === status);
  expectMembers(response["x-conversation-reasons"], rows.map((row) => row.reason), where + " refusal reasons");
  const media = response.content?.["application/json"];
  const body = CONVERSATION_SCHEMA + (status === "404" ? "NotFoundBody" : "ErrorBody");
  if (media?.schema?.$ref !== "#/components/schemas/" + body)
    throw new Error(where + ": expected " + body);
  validateConversationExample(ajv, media, where);
  if (!rows.some(({ code, reason }) => media.example.code === code && media.example.details?.reason === reason))
    throw new Error(where + ": invalid example code or reason");
}

export function validateProjectAgentConversationsOpenApiContract(doc, file) {
  if (file === "docs/api/supervisor.openapi.yaml") return validateConversationDiagnostics(doc, file);
  const web = file === "docs/api/web.openapi.yaml";
  const routes = new Map(CONVERSATION_OPERATIONS.map(([method, path, id]) => [id, method + " " + path]));
  for (const [path, item] of Object.entries(doc.paths)) {
    const scoped = /\/agents\/[^/]+\/(?:work|conversations)(?:\/|$)/.test(path);
    for (const [method, operation] of Object.entries(item)) {
      if (!/^(get|post|put|delete|patch|options|head|trace)$/.test(method)) continue;
      if (!scoped && !routes.has(operation.operationId)) continue;
      if (!web || routes.get(operation.operationId) !== method + " " + path)
        throw new Error(`${file}: unexpected private operation ${method} ${path}`);
    }
  }
  if (!web) return;
  if (doc.openapi !== "3.0.3" || doc.components.securitySchemes?.sessionCookie?.in !== "cookie")
    throw new Error(file + ": private conversations require OpenAPI 3.0.3 and sessionCookie");

  const refusals = conversationRefusals(doc, file);
  const ajv = addFormats(new Ajv({ strict: false, allErrors: true }));
  ajv.addSchema({ components: { schemas: doc.components.schemas } }, "web");
  const checked = new Set();
  for (const [method, path, id, request, success, extra = []] of CONVERSATION_OPERATIONS) {
    const operation = doc.paths[path]?.[method];
    if (operation?.operationId !== id) throw new Error(file + ": missing operation " + id);
    if (!isDeepStrictEqual(operation.security, [{ sessionCookie: [] }]))
      throw new Error(id + " requires sessionCookie only");
    validateConversationParameters(doc, path, method, operation);
    if (request) {
      const media = operation.requestBody?.content?.["application/json"];
      if (!operation.requestBody?.required || media?.schema?.$ref !== "#/components/schemas/" + request)
        throw new Error(id + " requires " + request);
      validateConversationExample(ajv, media, id);
    } else if (operation.requestBody) throw new Error(id + " must not accept a body");
    if (path === CONVERSATION_STREAM && !operation.description?.includes(basename(CONVERSATION_ASYNC_FILE)))
      throw new Error(id + ": orphan stream handshake");

    const statuses = [200, 400, 401, 403, 404, 500, ...(request ? [413, 422] : []), ...extra];
    expectMembers(Object.keys(operation.responses), statuses.map(String), id + " statuses");
    for (const [status, declared] of Object.entries(operation.responses)) {
      const where = id + " " + status;
      const response = derefLocal(doc, declared);
      validateConversationResponse(doc, status, response, success, where);
      if (status.startsWith("2")) continue;
      const component = CONVERSATION_SCHEMA + (status === "404" ? "NotFound" : "Error" + status);
      if (declared.$ref !== "#/components/responses/" + component)
        throw new Error(where + ": expected " + component);
      if (checked.has(status)) continue;
      checked.add(status);
      validateConversationRefusal(ajv, response, status, refusals, where);
    }
  }
  for (const [name, schema] of Object.entries(doc.components.schemas)) {
    if (!/^ProjectAgent(?:Work|Conversation)/.test(name)) continue;
    assertNoNullableRefWithoutType(schema, name);
    assertClosedSchema(schema, doc, name);
  }
}

async function validateOpenApiMetaSchema(file) {
  try {
    await SwaggerParser.validate(file);
  } catch (error) {
    throw new Error(
      `${file}: OpenAPI meta-schema validation failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function validateAsyncApiMetaSchema(file) {
  const result = await new Parser().parse(readFileSync(file, "utf8"));
  const errors = result.diagnostics.filter(
    (diagnostic) => diagnostic.severity === DiagnosticSeverity.Error,
  );

  if (errors.length > 0) {
    throw new Error(
      `${file}: AsyncAPI meta-schema validation failed: ${errors.map((diagnostic) => diagnostic.message).join("; ")}`,
    );
  }
}

export async function validateOpenApi(file, { log = true } = {}) {
  await validateOpenApiMetaSchema(file);
  const doc = readYaml(file);

  if (typeof doc.openapi !== "string" || !doc.openapi.startsWith("3.")) {
    throw new Error(`${file}: expected OpenAPI 3.x document`);
  }

  assertObject(doc, "info", file);
  assertObject(doc, "paths", file);
  assertObject(doc, "components", file);
  visitRefs(doc, doc);
  if (file === "docs/api/external/operations.openapi.yaml")
    validateOperationManifest(doc.paths, readYaml("docs/api/web.openapi.yaml").paths);
  validateM43WebContract(doc, file);
  validateSpacesOpenApiContract(doc, file);
  validateProjectAgentConversationsOpenApiContract(doc, file);
  if (log) console.log(`validate-contracts: ${basename(file)} ok`);
}

export async function validateAsyncApi(file, { log = true } = {}) {
  await validateAsyncApiMetaSchema(file);
  const doc = readYaml(file);

  if (typeof doc.asyncapi !== "string") {
    throw new Error(`${file}: expected AsyncAPI document`);
  }

  assertObject(doc, "info", file);
  assertObject(doc, "channels", file);
  visitRefs(doc, doc);
  validateExecutionHostEventContract(doc, file);
  validateAttentionStreamContract(doc, file);
  validateLibrarianStreamContract(doc, file);
  validateSpaceDiscussionsStreamContract(doc, file);
  validateProjectAgentConversationsStreamContract(doc, file);
  if (log) console.log(`validate-contracts: ${basename(file)} ok`);
}

function validateCompanyBrainExamples() {
  const surfaces = {
    web: readYaml("docs/api/web.openapi.yaml"),
    external: readYaml("docs/api/external/operations.openapi.yaml"),
  };
  const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
  for (const [name, document] of Object.entries(surfaces)) {
    const json = JSON.stringify(document, (_key, value) => normalizeOpenApiBounds(value));

    ajv.addSchema(JSON.parse(json), name);
  }
  for (const [name, schema] of Object.entries(surfaces.external.components.schemas)) {
    if (name.startsWith("CB") && !isDeepStrictEqual(schema, surfaces.web.components.schemas[name])) {
      throw new Error(`${name}: web/external schema parity failed`);
    }
  }
  const { cases } = readYaml("docs/api/company-brain-examples.yaml");
  if (!Array.isArray(cases) || cases.length === 0) throw new Error("company examples: no cases");
  const seen = new Set();
  let count = 0;
  for (const entry of cases) {
    if (typeof entry.id !== "string" || seen.has(entry.id)) throw new Error("company examples: missing or duplicate case id");
    seen.add(entry.id);
    if (typeof entry.valid !== "boolean" || !Array.isArray(entry.surfaces) || entry.surfaces.length === 0) {
      throw new Error(`${entry.id}: expected boolean validity and explicit surfaces`);
    }
    for (const surface of entry.surfaces) {
      if (!Object.hasOwn(surfaces, surface)) throw new Error(`${entry.id}: unknown surface`);
      const validate = ajv.getSchema(`${surface}#/components/schemas/${entry.schema}`);
      if (!validate) throw new Error(`${entry.id}: missing ${surface} schema ${entry.schema}`);
      if (validate(entry.value) !== entry.valid) {
        throw new Error(`${entry.id}: ${surface}/${entry.schema} example validity mismatch`);
      }
      count += 1;
    }
  }
  return count;
}

function validateKnowledgeWorkspaceExamples() {
  const workspaceOperation = /^(?:decideLibrarianCard|(?:create|update)LibrarianMemoryItem|listLibrarianMemory|patch(?:AdminBrain|Project)Settings|patchLibrarianConversation|knowledge(?:Create|Update)Direct|listUnorganizedKnowledge|list(?:Ext|Personal)?Workspace|get(?:Personal)?Workspace|ext(?:Get|Search)PersonalWorkspace|(?:export|apply|preview)WorkspaceSnapshot|(?:preview|submit)(?:TaskRun|ScratchProject|ScratchPersonal)Lesson)/;
  let count = 0;
  for (const file of ["docs/api/web.openapi.yaml", "docs/api/external/operations.openapi.yaml"]) {
    const document = JSON.parse(JSON.stringify(readYaml(file), (_key, value) => normalizeOpenApiBounds(value)));
    const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
    ajv.addSchema(document, "workspace");
    const validateContent = (owner, content, pointer) => {
      for (const [media, representation] of Object.entries(content ?? {})) {
        const examples = Object.values(representation.examples ?? {}).map((example) => example.value);
        if (Object.hasOwn(representation, "example")) examples.push(representation.example);
        if (examples.length === 0) continue;
        const mediaPointer = media.replaceAll("~", "~0").replaceAll("/", "~1");
        const validate = ajv.getSchema(`workspace#${pointer}/content/${mediaPointer}/schema`);
        for (const value of examples) {
          if (!validate?.(value)) throw new Error(`${file}: ${owner} example fails schema: ${ajv.errorsText(validate?.errors)}`);
          count++;
        }
      }
    };
    for (const [path, methods] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        if (!workspaceOperation.test(operation?.operationId ?? "")) continue;
        const pointer = `/paths/${path.replaceAll("/", "~1")}/${method}`;
        validateContent(operation.operationId, operation.requestBody?.content, `${pointer}/requestBody`);
        for (const [status, response] of Object.entries(operation.responses)) {
          if (response.$ref) {
            validateContent(operation.operationId, resolvePointer(document, response.$ref).content, response.$ref.slice(1));
          } else {
            validateContent(operation.operationId, response.content, `${pointer}/responses/${status}`);
          }
        }
      }
    }
  }
  if (count < 40) throw new Error("Knowledge workspace contract examples are incomplete");
  return count;
}

// Reviewed C-02 through C-11 transport surface. Keeping this inventory
// independent prevents deleting both an operation and its example silently.
const STAGE_C_REQUIRED_OPERATIONS = [
  "stageCHostCapabilities", "stageCRepositoryRefs", "stageCResolveRevision",
  "stageCStopPreparation", "stageCStopMaterialization",
  "stageCPrepare", "stageCMaterialize", "stageCRunWorkload", "stageCCancelWorkload",
  "stageCGetWorkspace", "stageCGetWorkspaceStatus", "stageCGetWorkspaceDiff", "stageCGetWorkspaceChangeSummary", "stageCGetReviewFingerprint", "stageCGetWorkspaceRepositoryFiles", "stageCGetWorkspaceChangePreview", "stageCGetWorkspaceMediaObject",
  "stageCGetWorkspaceLog", "stageCCheckpoint", "stageCRestore", "stageCSync",
  "stageCPublish", "stageCGetPublicationTarget", "stageCGetWorkspacePullRequest", "stageCPreserve", "stageCRelease", "stageCGetCommandReceipt",
  "stageCGetRuntimeObjectContent", "stageCTaskHostOptions", "stageCFlowHostOptions",
  "stageCCreateIntent", "stageCCreateConcurrentIntents", "stageCReadIntent",
  "stageCReplaceIntent", "stageCCancelIntent",
  "stageCReadProjectHostSettings", "stageCUpdateProjectHostSettings",
].sort();
const STAGE_C_REFUSALS = {
  invalid_request: [400, "PRECONDITION"],
  request_too_large: [413, "PRECONDITION"],
  workspace_protocol_unsupported: [503, "EXECUTOR_UNAVAILABLE"],
  host_identity_mismatch: [409, "EXECUTOR_UNAVAILABLE"],
  stale_assignment_epoch: [409, "FENCED"],
  stale_workspace_generation: [409, "FENCED"],
  stale_workspace_claim: [409, "FENCED"],
  resource_not_found: [404, "NOT_FOUND"],
  source_commit_unavailable: [409, "PRECONDITION"],
  source_ref_unapproved: [409, "PRECONDITION"],
  workspace_rejected: [409, "PRECONDITION"],
  tool_not_declared: [409, "PRECONDITION"],
  command_digest_mismatch: [409, "CONFLICT"],
  retained_disposition_required: [409, "PRECONDITION"],
  target_ref_changed: [409, "CONFLICT"],
  publication_provider_unavailable: [409, "PRECONDITION"],
  head_changed: [409, "CONFLICT"],
  workspace_writer_active: [409, "PRECONDITION"],
  launch_request_key_conflict: [409, "CONFLICT"],
  host_ineligible: [409, "PRECONDITION"],
  launch_settings_changed: [409, "CONFLICT"],
  settings_revision_mismatch: [409, "CONFLICT"],
  insufficient_project_role: [403, "UNAUTHORIZED"],
  isolation_unavailable: [409, "PRECONDITION"],
  workspace_workload_cancelled: [409, "PRECONDITION"],
};

function canonicalSha256(value) {
  return createHash("sha256").update(canonicalCommandJson(value)).digest("hex");
}

const ISOLATION_METHODS = {
  getExecutionHostCapabilities: "capabilities", createSession: "createSession",
  acceptSessionPrompt: "startPrompt", deliverInput: "deliverInput", steerSession: "steer",
  checkpointSession: "checkpointSession", cancelSessionTurn: "cancelPrompt", deleteSession: "deleteSession",
  stageCRunWorkload: "sendWorkspaceWorkload", stageCCancelWorkload: "cancelWorkspaceWorkload",
  probeProtectedProjectMcp: "probeProjectMcp", runProjectSetup: "runProjectSetup",
  getCommandReceipt: "getCommandReceipt",
  stageCGetCommandReceipt: "getWorkspaceCommandReceipt", getProjectOperationReceipt: "getProjectOperationReceipt",
  retireCommand: "retireCommand", retireProjectOperation: "retireProjectOperation",
  settleProjectOperation: "settleProjectOperation", streamExecutionHostRuntimeEvents: "streamRuntimeEvents",
};

function expectIsolationFields(actual, expected, context) {
  for (const [key, value] of Object.entries(expected)) {
    if (!isDeepStrictEqual(actual?.[key], value)) throw new Error(`${context}: inconsistent ${key}`);
  }
}

function validateIsolationOperations(profile, supervisor, catalog) {
  const operations = profile["x-operations"];
  const reference = "execution-isolation.schema.yaml";
  expectIsolationFields(supervisor, { "x-designed-execution-isolation-profile": reference }, "Supervisor");
  if (!isDeepStrictEqual(Object.keys(operations).sort(), Object.keys(ISOLATION_METHODS).sort()))
    throw new Error("Execution isolation: missing or unknown operation");
  for (const [id, catalogMethod] of Object.entries(ISOLATION_METHODS)) {
    const operation = operations[id];
    expectIsolationFields(operation, { catalogMethod }, id);
    const route = supervisor.paths[operation.path]?.[operation.method.toLowerCase()];
    expectIsolationFields(route, { operationId: id,
      "x-designed-execution-isolation-operation": `${reference}#/x-operations/${id}` }, id);
    const status = operation.response?.status ?? operation.acceptedStatus ?? operation.successStatus;
    if (!Object.hasOwn(catalog.operations, catalogMethod) || (status && !route.responses[status]))
      throw new Error(`${id}: missing catalog method or documented status`);
  }
  const unchanged = ["retireCommand", "retireProjectOperation"];
  const optional = Object.values(ISOLATION_METHODS).filter(method => !unchanged.includes(method));
  const negotiation = profile["x-negotiation"];
  expectIsolationFields(negotiation, {
    token: "execution.isolation.v1", requiredForLegacy: false,
    optInHeader: { name: EXECUTION_ISOLATION_HEADER, value: "1" }, vary: EXECUTION_HOST_CAPABILITY_VARY,
  }, "negotiation");
  if (!isDeepStrictEqual(negotiation.optionalMethods.toSorted(), optional.sort()))
    throw new Error("Execution isolation: wrong optional methods");
  const variants = Object.values(catalog.additionalWorkloadVariants).filter(v => v.token === negotiation.token);
  if (Object.values(catalog.workloadVariants).some(v => v.token === negotiation.token) ||
      variants.some(v => v.required !== false) ||
      !isDeepStrictEqual(variants.map(v => v.method).sort(), optional))
    throw new Error("Execution isolation: missing or invalid optional variants");
  const limits = { negotiatedEntries: MAX_HOST_OPERATIONS, workloadProfile: 16384,
    controlPayload: HOST_CONTROL_MAX_BYTES, wssEnvelope: HOST_WSS_MAX_BYTES, canonicalPolicy: 16384,
    policyTimeout: profile.definitions.Policy.properties.limits.properties.timeoutMs.maximum };
  for (const [name, accept] of Object.entries(limits)) {
    if (name !== "policyTimeout") expectIsolationFields(profile["x-bounds"][name], { maximum: accept }, name);
    expectIsolationFields(profile["x-boundary-vectors"].find(v => v.name === name), { accept, refuse: accept + 1 }, name);
  }
}

function checkIsolationExample(ajv, ref, value) {
  if (!ajv.validate(ref, value)) throw new Error(`${ref}: invalid isolation example: ${ajv.errorsText()}`);
}

function validateIsolationWebExamples(ajv, legacy) {
  const web = readYaml("docs/api/web.openapi.yaml");
  const design = web["x-execution-isolation-v1"];
  expectIsolationFields(design, { profile: "execution-isolation.schema.yaml" }, "Web");
  ajv.addSchema({ components: web.components }, "web");
  const schema = name => `web#/components/schemas/ExecutionIsolation${name}`;
  const examples = design.examples;
  expectIsolationFields(examples.projectEdit, { repeatedRevisionStatus: 409 }, "projectEdit");
  expectIsolationFields(examples.clearOverride.request.isolation, { value: null }, "clearOverride");
  expectIsolationFields(examples.emptyGrant.request.isolation.value, { toolIds: [] }, "emptyGrant");
  for (const [name, timeoutMs] of [["maximumTimeout", 86400000], ["excessiveTimeout", 86400001], ["zeroTimeout", 0]])
    expectIsolationFields(examples[name].request.isolation.value.limits, { timeoutMs }, name);
  for (const key of ["projectEdit", "clearOverride", "emptyGrant", "maximumTimeout"]) {
    const { request, responseAddition } = examples[key];
    checkIsolationExample(ajv, schema("SettingsPatch"), request.isolation);
    if (key === "projectEdit" || key === "clearOverride") {
      checkIsolationExample(ajv, schema("SettingsState"), responseAddition.isolation);
      expectIsolationFields(responseAddition.isolation, { revision: request.isolation.expectedRevision + 1,
        value: request.isolation.value }, key);
    }
  }
  for (const key of ["excessiveTimeout", "zeroTimeout"]) {
    const { status, request } = examples[key];
    if (status !== 422 || ajv.validate(schema("SettingsPatch"), request.isolation))
      throw new Error(`${key}: invalid timeout must be rejected`);
  }
  if (examples.projectEdit.request.isolation.value?.required === true)
    throw new Error("projectEdit success example must not require disabled isolation");
  expectIsolationFields(examples.requiredUnavailable, { status: 409 }, "requiredUnavailable");
  checkIsolationExample(ajv, schema("SettingsPatch"), examples.requiredUnavailable.request.isolation);
  checkIsolationExample(ajv, schema("SettingsError"), examples.requiredUnavailable.response);
  expectIsolationFields(examples.requiredUnavailable.response, {
    code: "CONFLICT",
    details: { reason: "isolation_settings_unavailable" },
  }, "requiredUnavailable");
  for (const area of ["settings", "admission"]) {
    for (const response of Object.values(design[area].responses)) {
      const media = response.content["application/json"];
      const values = media.examples ? Object.values(media.examples).map(entry => entry.value) : [media.example];
      for (const value of values) checkIsolationExample(ajv, "web" + media.schema.$ref, value);
    }
  }
  const launch = examples.pinnedProtectedLaunch;
  const shared = readYaml("runtime/task-launch-v2.schema.json");
  expectIsolationFields(launch, { operationId: web.paths["/api/task-launch-intents"].post.operationId,
    mediaType: shared.receiptMediaType }, "pinnedProtectedLaunch");
  checkIsolationExample(legacy, shared.launch, launch.request);
  checkIsolationExample(ajv, shared.receipt, launch.response.body);
  expectIsolationFields(launch.response, { status: 202 }, "pinnedProtectedLaunch");
  expectIsolationFields(launch.response.body, { kind: "pendingSource", placement: launch.request.placement }, "launch receipt");
  expectIsolationFields(launch.response.headers, { Location: "/api/task-launch-intents/" + launch.response.body.requestId,
    "Content-Type": launch.mediaType }, "launch receipt");
  const wake = readYaml("docs/api/async/web-runs.asyncapi.yaml").components.messages.RunIsolationChanged;
  checkIsolationExample(ajv, wake.payload, wake.examples[0].payload);
  expectIsolationFields(wake.examples[0].payload, { type: "execution.isolation_changed", hostSessionId: null }, "Run wake");

  // Validate real RunIsolationErrorBody responses emitted by GET /api/runs/{runId}/isolation
  // and POST /api/runs/{runId}/isolation/retry-verification.
  const webAjv = addFormats(new Ajv({ strict: true, strictRequired: false }));
  webAjv.addVocabulary(["components", "example", "paths", "x-implementation-status", "x-execution-isolation-v1"]);
  webAjv.addSchema({ components: web.components, paths: web.paths }, "web-ops");
  const retryErrors = [
    ["400", { code: "CONFIG", reason: "invalid_run_id", message: "Run content is unavailable" }],
    ["401", { code: "UNAUTHENTICATED", reason: "read_failed", message: "Run content is unavailable" }],
    ["403", { code: "UNAUTHORIZED", reason: "launch_interactive_origin_required", message: "An interactive request must use the same origin" }],
    ["404", { code: "PRECONDITION", reason: "run_unavailable", message: "Run content is unavailable" }],
    ["409", { code: "CONFLICT", reason: "isolation_verification_not_held", message: "Run content is unavailable" }],
    ["503", { code: "EXECUTOR_UNAVAILABLE", reason: "execution_host_unavailable", message: "Run content could not be loaded" }],
  ];
  for (const [status, body] of retryErrors) {
    checkIsolationExample(
      webAjv,
      `web-ops#/paths/~1api~1runs~1{runId}~1isolation~1retry-verification/post/responses/${status}/content/application~1json/schema`,
      body,
    );
    checkIsolationExample(
      webAjv,
      `web-ops#/paths/~1api~1runs~1{runId}~1isolation/get/responses/${status}/content/application~1json/schema`,
      body,
    );
  }
}

function validateIsolationTransport(ajv, { request, response, wssCommand, wssReply, httpsReceive, httpsSend }) {
  const frames = readYaml("runtime/execution-host-channel.schema.json");
  checkIsolationExample(ajv, frames.HostCommand, wssCommand);
  checkIsolationExample(ajv, frames.HostReply, wssReply);
  const { sessionId, generation, correlationId } = wssCommand;
  expectIsolationFields(wssCommand.payload, { operation: "createSession", arguments: [request] }, "command");
  expectIsolationFields(wssReply, { sessionId, generation, correlationId,
    payload: { operation: "createSession", result: response } }, "reply");
  const channel = readYaml("docs/api/execution-host-channel.openapi.yaml");
  ajv.addSchema({ components: channel.components }, "channel");
  checkIsolationExample(ajv, "channel#/components/schemas/ReceiveResponse", httpsReceive);
  checkIsolationExample(ajv, "channel#/components/schemas/SendRequest", httpsSend);
  expectIsolationFields(httpsReceive, { frames: [wssCommand] }, "receive");
  expectIsolationFields(httpsSend, { sessionId, generation, frames: [wssReply] }, "send");
  const ref = "execution-isolation.schema.yaml";
  for (const [route, method, anchor] of [
    ["sessions", "post", "x-negotiation"], ["channel", "get", "x-transport/connector"],
    ["receive", "post", "x-examples/protectedCreate/httpsReceive"], ["send", "post", "x-examples/protectedCreate/httpsSend"],
  ]) {
    expectIsolationFields(channel.paths["/api/execution-host/v1/" + route][method],
      { "x-designed-execution-isolation": ref + "#/" + anchor }, route);
  }
  expectIsolationFields(readYaml("docs/api/async/execution-host-channel.asyncapi.yaml"), {
    "x-designed-execution-isolation-command": `../${ref}#/x-examples/protectedCreate/wssCommand`,
    "x-designed-execution-isolation-reply": `../${ref}#/x-examples/protectedCreate/wssReply`,
  }, "channel");
  expectIsolationFields(readYaml("docs/api/async/execution-host-events.asyncapi.yaml"), {
    "x-designed-execution-isolation": `../${ref}#/definitions/SessionCreatedWithIsolation`,
    "x-designed-execution-isolation-example": `../${ref}#/x-examples/protectedCreate/event`,
  }, "runtime events");
}

export function validateExecutionIsolationContract(
  profile = readYaml("docs/api/execution-isolation.schema.yaml"),
  supervisor = readYaml("docs/api/supervisor.openapi.yaml"),
  catalog = readYaml("runtime/execution-host-operations.json"),
) {
  validateIsolationOperations(profile, supervisor, catalog);
  const { $id, $schema, definitions } = profile;
  const ajv = addFormats(new Ajv({ strict: true }));
  ajv.addVocabulary(["components", "example", "x-implementation-status", "x-max-canonical-json-bytes"]);
  ajv.addSchema({ $id, $schema, definitions });
  for (const name of Object.keys(definitions)) ajv.getSchema(`${$id}#/definitions/${name}`);
  const check = (name, value) => checkIsolationExample(ajv, `${$id}#/definitions/${name}`, value);
  // Existing create and launch schemas declare properties above their nested 'not: required' clauses.
  const legacy = addFormats(new Ajv({ strict: true, strictRequired: false }));
  legacy.addVocabulary(["components", "example", "paths", "x-designed-execution-isolation-schema", "x-implementation-status"]);
  legacy.addSchema({ components: supervisor.components, paths: supervisor.paths }, "supervisor");
  const host = (name, value) => checkIsolationExample(legacy, "supervisor#/components/schemas/" + name, value);
  const hostCreateRequest = "supervisor#/paths/~1sessions/post/requestBody/content/application~1json/schema";
  const hostCreateResponse = "supervisor#/paths/~1sessions/post/responses/201/content/application~1json/schema";
  const asyncEventsDoc = readYaml("docs/api/async/execution-host-events.asyncapi.yaml");
  const asyncEventsAjv = addFormats(new Ajv({ strict: false }));
  asyncEventsAjv.addSchema({ components: asyncEventsDoc.components }, "async-events");
  const { legacyCreate, protectedCreate, acceptedUnknown, preEffectRefusal, stopConfirmed, noStartConfirmed } =
    profile["x-examples"];
  host("CreateSessionCommand", legacyCreate.request);
  checkIsolationExample(legacy, hostCreateRequest, legacyCreate.request);
  if (legacy.validate("supervisor#/components/schemas/ProtectedCreateSessionCommand", legacyCreate.request))
    throw new Error("legacyCreate: legacy request must not match ProtectedCreateSessionCommand");
  if (Object.hasOwn(legacyCreate.response.body, "isolationApplied"))
    throw new Error("legacyCreate: unsolicited isolationApplied");
  host("StartSessionResponse", legacyCreate.response.body);
  checkIsolationExample(legacy, hostCreateResponse, legacyCreate.response.body);
  if (legacy.validate("supervisor#/components/schemas/ProtectedStartSessionResponse", legacyCreate.response.body))
    throw new Error("legacyCreate: legacy response must not match ProtectedStartSessionResponse");
  expectIsolationFields(legacyCreate.response, { status: 201 }, "legacyCreate");
  const { capability, authorityDefinitions, request, response, receipt, event } = protectedCreate;
  check("IsolationCapability", capability);
  const intent = request.payload?.isolationIntent;
  const payload = request.payload;
  check("IsolationIntent", intent);
  // Validate the complete, unmodified protected request against the live OpenAPI operation.
  checkIsolationExample(legacy, hostCreateRequest, request);
  host("ProtectedCreateSessionCommand", request);
  if (legacy.validate("supervisor#/components/schemas/CreateSessionCommand", request))
    throw new Error("protectedCreate: protected request must not match legacy CreateSessionCommand");
  check("ProtectedCreateResponse", response?.body);
  checkIsolationExample(legacy, hostCreateResponse, response?.body);
  host("ProtectedStartSessionResponse", response?.body);
  if (legacy.validate("supervisor#/components/schemas/StartSessionResponse", response?.body))
    throw new Error("protectedCreate: protected response must not match legacy StartSessionResponse");
  // Incompatible legacy/protected hybrid combinations must fail the published operation schemas.
  if (legacy.validate(hostCreateResponse, { ...response.body, pid: 4242 }))
    throw new Error("protectedCreate: hybrid pid + isolationApplied response must be rejected");
  if (legacy.validate(hostCreateResponse, { ...legacyCreate.response.body, isolationApplied: response.body.isolationApplied }))
    throw new Error("legacyCreate: hybrid legacy + isolationApplied response must be rejected");
  if (legacy.validate(hostCreateRequest, { ...legacyCreate.request, payload: { ...legacyCreate.request.payload, isolationIntent: {} } }))
    throw new Error("legacyCreate: malformed isolationIntent must be rejected by POST /sessions");
  expectIsolationFields(response, { status: 201 }, "protectedCreate");
  const { command, fence } = request;
  const { hostKey, runId, assignmentId, assignmentEpoch } = fence;
  const { owner, target, policyDigest, authorityDigest } = intent;
  expectIsolationFields(intent, { policyDigest: canonicalSha256(intent.policy),
    authorityDigest: canonicalSha256(authorityDefinitions) }, "isolationIntent");
  expectIsolationFields(owner, { kind: "acp_session", commandId: command.id, runId, assignmentId, assignmentEpoch }, "owner");
  expectIsolationFields(target, { hostKey, storeId: capability.storeId, bootId: capability.bootId,
    capabilityDigest: canonicalSha256(capability) }, "target");
  expectIsolationFields(target.workspace, { id: payload.executionWorkspaceId }, "workspace");
  expectIsolationFields(capability, { hostKey }, "capability");
  const { sessionId, acpSessionId, steeringSupported, isolationApplied } = response.body;
  expectIsolationFields(isolationApplied, { owner, target, policyDigest, authorityDigest,
    hostSessionId: sessionId, driver: capability.driver }, "isolationApplied");
  const requestSha256 = canonicalSha256({ requestVersion: 2, ...request, target: { hostSessionId: null } });
  for (const value of [receipt, acceptedUnknown.receipt]) {
    expectIsolationFields(value, { commandId: command.id, ...fence, kind: command.kind,
      requestSha256, hostSessionId: null }, "receipt");
    parseCommandReceiptV2(value);
  }
  expectIsolationFields(receipt, { phase: "completed", httpStatus: 201 }, "receipt");
  expectIsolationFields(receipt.terminal, { result: response.body, eventId: event.eventId,
    streamId: event.streamId, sequence: event.sequence }, "receipt terminal");
  check("SessionCreatedWithIsolation", event);
  // Validate the unmodified maister.session.created.v2 event against both OpenAPI and AsyncAPI contracts.
  host("RuntimeEventEnvelope", event);
  checkIsolationExample(asyncEventsAjv, "async-events#/components/schemas/RuntimeEventEnvelope", event);
  // Validate a real pre-launch protected create rejection event (maister.session.command.v2)
  // matching supervisor/src/command-event.ts (commandReceiptPayloadV2) against both
  // OpenAPI, AsyncAPI, and runtime parseCommandEventPayloadV2 contracts.
  const preLaunchRejectionEventId = "22222222-2222-4222-8222-222222222222";
  const preLaunchRejectionEvent = {
    ...event,
    eventId: preLaunchRejectionEventId,
    sequence: "2",
    hostSessionId: null,
    eventType: "session.command",
    payloadSchema: "maister.session.command.v2",
    payload: {
      commandId: command.id,
      kind: "session.create",
      phase: "rejected",
      sourceCommandId: command.id,
      requestSchema: "maister.command.request.v2",
      requestSha256,
      terminal: {
        outcomeVersion: 2,
        status: "failed",
        eventId: preLaunchRejectionEventId,
        streamId: event.streamId,
        sequence: "2",
        result: null,
        error: {
          code: "PRECONDITION",
          message: "Protected create refused before process start",
          details: {
            reason: "isolation_unavailable",
            sessionCreateQuiescence: { version: 1, process: "not_started" },
          },
        },
      },
    },
  };
  parseCommandEventPayloadV2(preLaunchRejectionEvent.payload, {
    eventId: preLaunchRejectionEvent.eventId,
    streamId: preLaunchRejectionEvent.streamId,
    sequence: preLaunchRejectionEvent.sequence,
    hostSessionId: preLaunchRejectionEvent.hostSessionId,
  });
  host("RuntimeEventEnvelope", preLaunchRejectionEvent);
  checkIsolationExample(asyncEventsAjv, "async-events#/components/schemas/RuntimeEventEnvelope", preLaunchRejectionEvent);
  expectIsolationFields(event, { hostKey, hostBootId: target.bootId, runId, assignmentId, assignmentEpoch,
    hostSessionId: sessionId }, "session.created");
  expectIsolationFields(event.payload, { createdByCommandId: command.id, adapter: payload.runner.adapter,
    sessionName: payload.sessionName, acpSessionId, steeringSupported, isolationApplied }, "session.created");
  for (const value of [stopConfirmed, noStartConfirmed]) {
    check("IsolationRetirement", value.isolationRetirement);
    expectIsolationFields(value.isolationRetirement, { owner, target, policyDigest }, "retirement");
  }
  expectIsolationFields(stopConfirmed, { status: 204, originalReceipt: "/x-examples/protectedCreate/receipt" }, "stop");
  expectIsolationFields(stopConfirmed.isolationRetirement, { reason: "scope_empty",
    executionId: isolationApplied.executionId }, "stop");
  expectIsolationFields(noStartConfirmed.isolationRetirement, { reason: "no_start" }, "no start");
  for (const [name, value] of Object.entries({ IsolationIntent: intent, IsolationApplied: isolationApplied,
    IsolationRetirement: stopConfirmed.isolationRetirement })) {
    if (ajv.validate(`${$id}#/definitions/${name}`, { ...value, target: { ...target, workspace: null } }))
      throw new Error(`${name}: an assigned scope requires a workspace`);
  }
  expectIsolationFields(preEffectRefusal, { status: 409 }, "pre-effect refusal");
  expectIsolationFields(preEffectRefusal.body, { code: "PRECONDITION",
    details: { reason: "isolation_unavailable" } }, "pre-effect refusal");
  expectIsolationFields(acceptedUnknown, { clientAction: "reconcile_original" }, "unknown");
  expectIsolationFields(acceptedUnknown.receipt, { phase: "accepted", httpStatus: 202, terminal: null }, "unknown");
  expectIsolationFields(acceptedUnknown.response, { status: 503 }, "unknown response");
  expectIsolationFields(acceptedUnknown.response.body, { code: "EXECUTOR_UNAVAILABLE",
    details: { reason: "session_create_exit_unconfirmed" } }, "unknown");
  for (const [status, body] of [[409, preEffectRefusal.body], [503, acceptedUnknown.response.body]]) {
    check("IsolationRefusal", body);
    const rule = profile["x-errors"].find(e => e.reason === body.details.reason);
    expectIsolationFields(rule, { status, code: body.code }, "refusal");
  }
  validateIsolationTransport(ajv, protectedCreate);
  validateIsolationWebExamples(ajv, legacy);
  return Object.keys(profile["x-operations"]).length;
}

function stageCRequestDigest(operationId, request, target) {
  return canonicalSha256({ operationId, hostKey: request.owner.hostKey, target, ...request });
}

export function validateStageCWorkspaceExamples(
  profile = readYaml("docs/api/stage-c-workspace.schema.yaml"),
  examples = readYaml("docs/api/stage-c-workspace-examples.yaml"),
) {
  const operations = profile["x-operations"];
  const cases = examples.operationCases;
  assertObject(profile, "x-operations", "Stage C schema");
  assertObject(examples, "operationCases", "Stage C examples");
  if (!isDeepStrictEqual(Object.keys(operations).sort(), STAGE_C_REQUIRED_OPERATIONS)) {
    throw new Error("Stage C profile is missing required operations or declares an unknown operation");
  }
  if (!isDeepStrictEqual(Object.keys(operations).sort(), Object.keys(cases).sort())) {
    throw new Error("Stage C examples must cover each operation exactly once");
  }
  const ajv = new Ajv({ strict: false, allErrors: true });
  addFormats(ajv, ["date-time", "uri", "uuid"]);
  ajv.addSchema(profile);
  const validate = (name, value, valid, context) => {
    const check = ajv.getSchema(`${profile.$id}#/definitions/${name}`);
    if (!check || check(value) !== valid) {
      throw new Error(`${context}: ${name} example validity mismatch: ${ajv.errorsText(check?.errors)}`);
    }
  };
  const validateRefusal = (refusal, id) => {
    validate("Refusal", refusal?.body, true, id);
    const { code, details } = refusal.body;
    if (refusal.newEffects !== 0 ||
        !isDeepStrictEqual([refusal.status, code], STAGE_C_REFUSALS[details.reason])) {
      throw new Error(`${id}: invalid refusal status, code and reason or recorded effects`);
    }
  };
  const web = readYaml("docs/api/web.openapi.yaml");
  const supervisor = readYaml("docs/api/supervisor.openapi.yaml");
  const seenRoutes = new Set();
  for (const [id, operation] of Object.entries(operations)) {
    const { method, path, status, extension, request, response, result } = operation;
    const key = `${method} ${path}`;
    if (seenRoutes.has(key)) throw new Error(`Stage C duplicate operation: ${key}`);
    seenRoutes.add(key);
    const isWeb = path.startsWith("/api/");
    const existing = (isWeb ? web : supervisor).paths?.[path]?.[method.toLowerCase()];
    if (extension) {
      if (!existing?.responses?.[String(status)]) {
        throw new Error(`${id}: missing existing response ${key} ${status}`);
      }
    } else {
      const wrongSurface = (isWeb ? supervisor : web).paths?.[path]?.[method.toLowerCase()];
      const expectedSchema = `stage-c-workspace.schema.yaml#/definitions/${request ?? response}`;
      if (wrongSurface || (isWeb && !existing) || (!isWeb && !path.startsWith("/v1/")) ||
          (existing && (existing.operationId !== id ||
            existing["x-stage-c-schema"] !== expectedSchema ||
            !existing.responses?.[String(status)]))) {
        throw new Error(`${id}: new Stage C route must be versioned and distinct from legacy operations`);
      }
    }
    const example = cases[id];
    if (request === null) {
      if (example.request !== null) throw new Error(`${id}: unexpected request extension`);
    } else {
      validate(request, example.request, true, id);
      validate(request, example.invalidRequest, false, id);
    }
    validate(response, example.response, true, id);
    validateRefusal(example.refusal, id);
    if (result) validate(result, example.result, true, id);
    if (operation.replay) {
      const replay = example.replay;
      if (replay?.newEffects !== 0 ||
          !isDeepStrictEqual(replay.request, example.request) ||
          !isDeepStrictEqual(replay.response, example.response)) {
        throw new Error(`${id}: replay must retain the original request and response`);
      }
    }
    if (operation.replay === "sameCommand") {
      validate("CommandTarget", example.target, true, id);
      const kind = path.includes("{commandId}") ? "cancelWorkload" :
        path.includes("{id}") ? "workspace" : "prepare";
      const original = id === "stageCStopPreparation" ? "stageCPrepare" :
        id === "stageCStopMaterialization" ? "stageCMaterialize" : id;
      if (original !== id && (!existing || !isDeepStrictEqual(example.request, cases[original].request) ||
          example.requestSha256 !== cases[original].requestSha256))
        throw new Error(`${id}: Stop requires the original addressed request`);
      const location = `/v1/commands/${example.request.command.id}`;
      if (example.location !== location || example.replay.location !== location ||
          example.target.kind !== kind ||
          example.target.generation !== example.request.payload.generation ||
          (example.request.owner.kind === "workspaceOperation" &&
            example.target.handle !== example.request.owner.workspaceHandle) ||
          !isDeepStrictEqual(example.target, example.replay.target) ||
          example.request.command.id !== example.response.commandId ||
          stageCRequestDigest(original, example.request, example.target) !== example.requestSha256) {
        throw new Error(`${id}: replay must retain the exact command and resolved target`);
      }
    }
  }
  const readSettings = cases.stageCReadProjectHostSettings;
  const updatedSettings = cases.stageCUpdateProjectHostSettings;
  const projectSettingsETag = (settings) =>
    `"${settings.preferenceRevision}:${settings.eligibilityRevision}"`;
  for (const entry of [readSettings, updatedSettings]) {
    validate("ProjectHostSettingsETag", entry.etag, true, "settings ETag");
    if (entry.etag !== projectSettingsETag(entry.response))
      throw new Error("Stage C settings revision and ETag disagree");
  }
  validate("ProjectHostSettingsETag", updatedSettings.ifMatch, true, "settings If-Match");
  if (updatedSettings.ifMatch !== readSettings.etag ||
      updatedSettings.response.preferenceRevision !== readSettings.response.preferenceRevision + 1 ||
      updatedSettings.response.eligibilityRevision !== readSettings.response.eligibilityRevision ||
      updatedSettings.response.defaultExecutionHostId !== updatedSettings.request.defaultExecutionHostId) {
    throw new Error("Stage C settings update must advance the exact preference revision");
  }
  validateRefusal(examples.requestRefusals.malformed, "malformed request");
  validateRefusal(examples.requestRefusals.oversized, "oversized request");
  const differentCancel = examples.conflictExamples.differentCancelTarget;
  const originalCancel = cases.stageCCancelWorkload;
  validate("CommandTarget", differentCancel.target, true, "changed cancellation target");
  validateRefusal(differentCancel.refusal, "changed cancellation target");
  const { targetCommandId, ...workspace } = differentCancel.target;
  if (targetCommandId === originalCancel.target.targetCommandId ||
      !isDeepStrictEqual({ ...workspace, targetCommandId: originalCancel.target.targetCommandId }, originalCancel.target) ||
      differentCancel.refusal.body.details.reason !== "command_digest_mismatch" ||
      stageCRequestDigest("stageCCancelWorkload", originalCancel.request, differentCancel.target) === originalCancel.requestSha256) {
    throw new Error("Stage C changed cancellation target must conflict on the original command ID");
  }
  if (!Array.isArray(examples.conditionalCases) || examples.conditionalCases.length === 0) {
    throw new Error("Stage C contract is missing conditional examples");
  }
  for (const example of examples.conditionalCases) {
    validate(example.schema, example.value, example.valid, example.id);
  }
  const completed = cases.stageCGetCommandReceipt.response;
  const prepare = cases.stageCPrepare;
  const { accepted, rejected, indeterminate } = examples.receiptExamples;
  for (const [phase, receipt] of Object.entries({ accepted, completed, rejected, indeterminate })) {
    validate("WorkspaceCommandReceipt", receipt, true, phase);
    if (receipt.phase !== phase ||
        receipt.operationId !== "stageCPrepare" ||
        receipt.commandId !== prepare.request.command.id ||
        receipt.requestSha256 !== prepare.requestSha256 ||
        !isDeepStrictEqual(receipt.owner, prepare.request.owner) ||
        !isDeepStrictEqual(receipt.target, prepare.target)) {
      throw new Error(`Stage C ${phase} receipt must correlate to the accepted request`);
    }
  }
  const outcomes = [
    [completed, { result: completed.result }],
    [rejected, { refusal: rejected.refusal }],
    [indeterminate, { condition: indeterminate.condition }],
  ];
  if (!isDeepStrictEqual(accepted.acceptance, prepare.response) ||
      !isDeepStrictEqual(completed.result, prepare.result) ||
      outcomes.some(([receipt, outcome]) => receipt.outcomeSha256 !== canonicalSha256(outcome))) {
    throw new Error("Stage C receipt must preserve original acceptance and exact terminal outcomes");
  }
  const { terminalEvent: event, wrongReceiptHost: foreign, draftWithPrivatePath } = examples.eventExamples;
  validate("WorkspaceTerminalEvent", event, true, "terminal event");
  validate("WorkspaceTerminalEvent", foreign, true, "foreign receipt shape");
  validate("WorkspaceTerminalEvent", draftWithPrivatePath, false, "private path");
  const { result: _result, streamId, eventId, ...expectedPayload } = completed;
  if (event.hostKey !== completed.owner.hostKey ||
      event.streamId !== streamId || event.eventId !== eventId ||
      BigInt(event.sequence) > 9223372036854775807n ||
      !isDeepStrictEqual(event.payload, expectedPayload) ||
      foreign.hostKey === foreign.payload.owner.hostKey) {
    throw new Error("Stage C receipt and canonical stream evidence must agree");
  }
  return seenRoutes.size;
}

const browserAuthorizationMachinePath = "/api/execution-host/v1/browser";
const browserAuthorizationReviewPath = "/api/me/host-authorization";

function assertClosedSchema(schema, document, context, visited = new Set()) {
  if (!schema || typeof schema !== "object") throw new Error(context + " requires a schema");
  if (schema.$ref) {
    const path = schema.$ref.split("/");
    if (path.length !== 4 || path.slice(0, 3).join("/") !== "#/components/schemas") {
      throw new Error(context + " needs a local reusable schema");
    }
    if (!visited.has(schema.$ref)) {
      visited.add(schema.$ref);
      assertClosedSchema(document.components.schemas[path[3]], document, context, visited);
    }
  }
  if (schema.type === "object") {
    if (schema.additionalProperties !== false) throw new Error(context + " requires a closed object");
    for (const value of Object.values(schema.properties ?? {})) assertClosedSchema(value, document, context, visited);
  }
  if (schema.items) assertClosedSchema(schema.items, document, context, visited);
  for (const variant of schema.oneOf ?? []) assertClosedSchema(variant, document, context, visited);
}

function assertBrowserConnectionEvidence(schema) {
  const ajv = new Ajv({ strict: false });
  addFormats(ajv, ["date-time"]);
  const valid = ajv.compile(schema);
  const base = { type: "hostAuthorizationState", revision: "1", occurredAt: "2026-12-14T08:00:00Z" };
  for (const state of ["reviewing", "approved", "rejected", "cancelled", "expired", "policy_invalid", "connected", "disconnected"]) {
    const frame = { ...base, state };
    const registered = state === "connected" || state === "disconnected";
    const connected = state === "connected";
    if (valid(frame) !== !registered || valid({ ...frame, hostId: "host" }) ||
        valid({ ...frame, connected }) || valid({ ...frame, hostId: "host", connected }) !== registered ||
        valid({ ...frame, hostId: "host", connected: !connected })) {
      throw new Error("browser authorization requires state-specific connection evidence for " + state);
    }
  }
}

function assertBrowserMachineProof(machine, action) {
  const post = machine.paths[browserAuthorizationMachinePath + "/" + action.toLowerCase()].post;
  const request = derefLocal(machine, post.requestBody.content["application/json"].schema);
  const identifier = "^[A-Za-z0-9_-]{1,128}$";
  const uuid = "^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-4[0-9A-Fa-f]{3}-[89ABab][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12}$";
  const patterns = {
    hostKey: "^[A-Za-z0-9_-]{8,64}$",
    challengeId: identifier, instanceId: identifier, storeId: identifier,
    attemptId: uuid, publicKey: "^[A-Za-z0-9_-]{59}$", signature: "^[A-Za-z0-9_-]{86}$",
    displayDigest: "^[0-9a-f]{64}$",
    ...(action === "Begin" ? {} : { authorizationId: uuid }),
  };
  for (const [name, pattern] of Object.entries(patterns)) {
    const field = request.properties?.[name];
    const nullable = name === "authorizationId" && ["Cancel", "Status"].includes(action);
    if (!request.required?.includes(name) || field?.type !== "string" ||
        field.pattern !== pattern || Boolean(field.nullable) !== nullable) {
      throw new Error("invalid browser machine proof field " + action + "." + name);
    }
  }
}

export function validateHostBrowserAuthContract(machine, web, events, taxonomy) {
  const operations = [
    ...["options", "begin", "bind", "status", "complete", "cancel"].map((action) => [
      machine, `${browserAuthorizationMachinePath}/${action}`, "post",
    ]),
    [web, "/api/host-authorization/candidate", "post"],
    [web, `${browserAuthorizationReviewPath}/review`, "post"],
    [web, `${browserAuthorizationReviewPath}/decision`, "post"],
    [web, `${browserAuthorizationReviewPath}/stream`, "get"],
    [web, "/api/admin/execution-hosts/personal-registration", "get"],
    [web, "/api/admin/execution-hosts/personal-registration", "put"],
  ];
  const ids = new Set();
  for (const [document, path, method] of operations) {
    const operation = document.paths[path]?.[method];
    if (!operation?.operationId || ids.has(operation.operationId)) {
      throw new Error(`${method.toUpperCase()} ${path} requires a distinct operationId`);
    }
    ids.add(operation.operationId);
    if (method !== "get") {
      assertClosedSchema(operation.requestBody?.content?.["application/json"]?.schema, document, "browser authorization");
      if (document === web) {
        const fetchSite = operation.parameters?.find(({ name, in: where }) => name === "Sec-Fetch-Site" && where === "header");
        if (!fetchSite?.required || !isDeepStrictEqual(fetchSite.schema?.enum, ["same-origin"])) {
          throw new Error(`${path} requires Sec-Fetch-Site: same-origin`);
        }
      }
    }
    for (const [status, declared] of Object.entries(operation.responses)) {
      const localResponsePrefix = "#/components/responses/";
      const response = declared.$ref?.startsWith(localResponsePrefix)
        ? document.components.responses[declared.$ref.slice(localResponsePrefix.length)]
        : declared;
      if (!response) throw new Error(`${path} ${status} requires a response contract`);
      if (!isDeepStrictEqual(response.headers?.["Cache-Control"]?.schema?.enum, ["private, no-store"])) {
        throw new Error(`${path} ${status} requires a private no-store response`);
      }
      const json = response.content?.["application/json"]?.schema;
      if (json) assertClosedSchema(json, document, "browser authorization");
      const reasons = response["x-authorization-reasons"];
      if (Number(status) >= 400 && (!Array.isArray(reasons) || reasons.length === 0)) {
        throw new Error(`${path} ${status} requires safe refusal reasons`);
      }
      for (const reason of reasons ?? []) {
        if (!taxonomy.includes("`" + reason + "`")) throw new Error(`undocumented browser authorization refusal ${reason}`);
      }
      if ((status === "429" || status === "503") && !response.headers?.["Retry-After"]) {
        throw new Error(`${path} ${status} requires Retry-After`);
      }
    }
  }
  const options = machine.paths[`${browserAuthorizationMachinePath}/options`].post;
  const versionRequest = machine.components.schemas.HostBrowserOptionsRequest;
  if (!isDeepStrictEqual(versionRequest.required, ["protocolVersions"]) ||
      versionRequest.properties.protocolVersions?.items?.type !== "integer" ||
      options.responses["426"]?.$ref !== "#/components/responses/HostBrowser426" ||
      !machine.components.responses.HostBrowser426?.["x-authorization-reasons"]?.includes("browser_auth_protocol_unsupported")) {
    throw new Error("browser authorization requires explicit protocol negotiation");
  }
  const review = web.paths[browserAuthorizationReviewPath + "/review"].post;
  const session = review.parameters.find((param) => param.name === "X-Maister-Review-Session" && param.in === "header");
  const response = derefLocal(web, review.responses["200"].content["application/json"].schema);
  if (!session?.required || session.schema?.pattern !== "^[A-Za-z0-9_-]{43}$" ||
      !response.required?.includes("owner") || response.properties?.owner?.minLength !== 1) {
    throw new Error("browser authorization requires the review session precondition and authoritative owner");
  }
  const actions = machine.components.schemas.ChallengeRequest.properties.action.enum;
  for (const action of ["Begin", "Bind", "Status", "Complete", "Cancel"]) {
    assertBrowserMachineProof(machine, action);
    if (!actions.includes(`browser${action}`)) throw new Error(`missing browser challenge action ${action}`);
  }
  const stream = events.channels[`${browserAuthorizationReviewPath}/stream`];
  const heartbeat = stream?.["x-sse-heartbeat"];
  if (!isDeepStrictEqual(heartbeat, { intervalSeconds: 15, comment: "heartbeat" })) {
    throw new Error("browser authorization heartbeat must be an unnumbered comment");
  }
  const fields = {
    HostAuthorizationState: ["type", "revision", "state", "hostId", "connected", "occurredAt"],
    HostAuthorizationAccessEnded: ["type", "reason"],
  };
  const messages = stream.subscribe?.message?.oneOf;
  if (!Array.isArray(messages) ||
      !isDeepStrictEqual(messages.map(({ name }) => name).sort(), Object.keys(fields).sort())) {
    throw new Error("browser authorization stream has an unexpected event");
  }
  for (const { name: frame, payload } of messages) {
    assertClosedSchema(payload, events, "browser authorization");
    const frameSchema = payload.$ref
      ? events.components.schemas[payload.$ref.slice("#/components/schemas/".length)]
      : payload;
    if (frameSchema.type !== "object" || !frameSchema.properties ||
        !isDeepStrictEqual(Object.keys(frameSchema.properties).sort(), fields[frame].sort()) ||
        Object.values(frameSchema.properties).some((field) => !["string", "boolean"].includes(field.type))) {
      throw new Error(`browser authorization unexpected event field in ${frame}`);
    }
    if (frame === "HostAuthorizationState") assertBrowserConnectionEvidence(frameSchema);
  }
}

function validateRemoteOperationalContracts() {
  const file = "docs/api/remote-operational-execution.schema.yaml";
  const spec = readYaml(file);
  const webDoc = readYaml("docs/api/web.openapi.yaml");
  const supervisorDoc = readYaml("docs/api/supervisor.openapi.yaml");
  const ajv = new Ajv({ strict: false });
  addFormats(ajv);
  ajv.addSchema(spec);

  const examples = spec["x-examples"] ?? {};
  for (const [name, value] of Object.entries(examples)) {
    const ok = ajv.validate(`${spec.$id}#/definitions/${name}`, value);
    if (!ok) {
      throw new Error(`${file}: x-examples.${name} failed schema validation: ${ajv.errorsText()}`);
    }
  }

  // Runtime Zod parity for wire envelopes, integrity limits, & receipts (prevents schema/code drift)
  parseWorkspaceIntegrityRequest(examples.IntegrityCaptureRequest);
  parseWorkspaceIntegrityRequest(examples.IntegrityAdvanceRequest);
  parseWorkspaceIntegrityRequest(examples.IntegrityVerifyRequest);
  parseWorkspaceIntegrityRequest(examples.IntegrityVerifyCleanupRequest);
  parseWorkspaceIntegrityResult(examples.IntegrityReceipt);
  workspaceIntegrityLimitSchema.parse(examples.WorkspaceIntegrityLimit);
  const receiptWithLimitBase = {
    ...examples.IntegrityReceipt,
    verdict: "indeterminate",
    reasonCodes: ["operational_integrity_limit"],
    changedPaths: ["src/foo..bar.ts"],
    integrityLimit: examples.WorkspaceIntegrityLimit,
  };
  delete receiptWithLimitBase.receiptDigest;
  const receiptWithLimit = {
    ...receiptWithLimitBase,
    receiptDigest: computeIntegrityReceiptDigest(receiptWithLimitBase),
  };
  if (!ajv.validate(`${spec.$id}#/definitions/IntegrityReceipt`, receiptWithLimit)) {
    throw new Error(`${file}: indeterminate IntegrityReceipt with WorkspaceIntegrityLimit failed schema: ${ajv.errorsText()}`);
  }
  parseWorkspaceIntegrityResult(receiptWithLimit);
  if (
    !ajv.validate(`${spec.$id}#/definitions/SafeRelPath`, "src/foo..bar.ts") ||
    ajv.validate(`${spec.$id}#/definitions/SafeRelPath`, "../secret") ||
    ajv.validate(`${spec.$id}#/definitions/SafeRelPath`, "a\\b")
  ) {
    throw new Error(`${file}: SafeRelPath pattern must accept '..' inside filenames while rejecting traversal and backslashes`);
  }
  OperationalWorkspaceCapabilitySchema.parse(
    examples.OperationalCapabilitiesOptIn.operationalWorkspace,
  );

  // OperationalOutcome & agent launch schema parity across web + external OpenAPI surfaces
  const externalDoc = readYaml("docs/api/external/operations.openapi.yaml");
  if (
    !isDeepStrictEqual(
      webDoc.components?.schemas?.OperationalOutcome,
      externalDoc.components?.schemas?.OperationalOutcome,
    )
  ) {
    throw new Error("OperationalOutcome: web/external OpenAPI schema parity failed");
  }
  const openApiAjv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
  openApiAjv.addSchema(
    JSON.parse(JSON.stringify(webDoc, (_key, value) => normalizeOpenApiBounds(value))),
    "web",
  );
  openApiAjv.addSchema(
    JSON.parse(JSON.stringify(externalDoc, (_key, value) => normalizeOpenApiBounds(value))),
    "external",
  );
  const sampleOutcome = {
    version: 1,
    state: "terminal",
    workspaceProfile: "repo_read",
    preparationStage: "ready",
    selectedHost: { id: "host_01", displayName: "Remote Host B", kind: "outbound" },
    quarantined: false,
    reportedOutcome: null,
    effectiveOutcome: "failed",
    successful: false,
    validation: "unchecked",
    integrity: "indeterminate",
    integrityLimit: examples.WorkspaceIntegrityLimit,
    resultRevision: null,
    reportedResult: null,
    referenceLinks: [],
    reasonCodes: ["operational_integrity_limit"],
    cleanup: null,
  };
  for (const surface of ["web", "external"]) {
    const checkOutcome = openApiAjv.getSchema(`${surface}#/components/schemas/OperationalOutcome`);
    if (!checkOutcome?.(sampleOutcome)) {
      throw new Error(
        `${surface}.openapi.yaml: OperationalOutcome rejected live payload: ${openApiAjv.errorsText(checkOutcome?.errors)}`,
      );
    }
  }
  const checkLaunchBody = openApiAjv.getSchema(
    "web#/paths/~1api~1projects~1{slug}~1agents~1{agentId}~1launch/post/requestBody/content/application~1json/schema",
  );
  const directLaunchSample = {
    taskId: "11111111-2222-4333-8444-555555555501",
    runnerId: "runner_claude_01",
    expectedTaskRevision: 3,
    expectedSettingsToken: "tok_abc",
    workspace: "repo_read",
    placement: { kind: "pinned", executionHostId: "host_01" },
  };
  const manualAssignmentSample = {
    schemaVersion: 1,
    idempotencyKey: "req-op-launch-01",
    assignment: {
      objective: "Investigate incident",
      expectedOutcome: "Structured diagnosis",
      input: "",
      targetIds: [],
      inputRefs: [],
      constraints: [],
      verification: [],
    },
  };
  if (
    !checkLaunchBody?.(directLaunchSample) ||
    !checkLaunchBody?.(manualAssignmentSample) ||
    checkLaunchBody?.({ placement: { kind: "inherit" } })
  ) {
    throw new Error(
      `web.openapi.yaml: POST /api/projects/{slug}/agents/{agentId}/launch requestBody oneOf parity failed: ${openApiAjv.errorsText(checkLaunchBody?.errors)}`,
    );
  }

  // Every declared operation must exist in the corresponding OpenAPI paths table
  const ops = spec["x-operations"] ?? {};
  for (const [opName, op] of Object.entries(ops)) {
    const doc = op.scope === "web" ? webDoc : supervisorDoc;
    const methodKey = String(op.method).toLowerCase();
    if (!doc.paths?.[op.path]?.[methodKey]) {
      throw new Error(
        `${file}: ${op.scope}.openapi.yaml missing ${op.method} ${op.path} (${opName})`,
      );
    }
  }
  return Object.keys(ops).length;
}

export async function validateContracts({ log = true } = {}) {
  for (const file of OPENAPI_FILES) await validateOpenApi(file, { log });
  for (const file of ASYNCAPI_FILES) await validateAsyncApi(file, { log });
  validateHostBrowserAuthContract(
    readYaml("docs/api/execution-host-channel.openapi.yaml"),
    readYaml("docs/api/web.openapi.yaml"),
    readYaml("docs/api/async/execution-host-browser-authorization.asyncapi.yaml"),
    readFileSync("docs/error-taxonomy.md", "utf8"),
  );
  const count = validateCompanyBrainExamples();
  if (log) console.log(`validate-contracts: ${count} Company Brain surface examples and schema parity ok`);
  const workspaceCount = validateKnowledgeWorkspaceExamples();
  if (log) console.log(`validate-contracts: ${workspaceCount} Knowledge workspace examples ok`);
  const stageCCount = validateStageCWorkspaceExamples();
  if (log) console.log(`validate-contracts: ${stageCCount} Stage C designed operations and examples ok`);
  const isolationCount = validateExecutionIsolationContract();
  if (log) console.log(`validate-contracts: ${isolationCount} designed isolation operations and examples ok`);
  const remoteOpCount = validateRemoteOperationalContracts();
  if (log) console.log(`validate-contracts: ${remoteOpCount} Remote operational operations, OpenAPI paths, and Zod parity ok`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await validateContracts();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
