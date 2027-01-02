import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import SwaggerParser from "@apidevtools/swagger-parser";
import YAML from "yaml";
import Ajv from "ajv";
import addFormats from "ajv-formats";

import { HITL_RESPOND_REASONS } from "../web/lib/hitl-response-contract.ts";
import { agentAuthorityInputError } from "../runtime/agent-tool-authority.ts";

import {
  validateAsyncApi,
  validateContracts,
  validateOpenApi,
  validateProjectAgentConversationsOpenApiContract,
  validateProjectAgentConversationsStreamContract,
  validateSpacesOpenApiContract,
  validateStageCWorkspaceExamples,
} from "./validate-contracts.mjs";

async function withContractFile(extension, body, callback) {
  const directory = mkdtempSync(join(tmpdir(), "maister-contract-"));
  const file = join(directory, `invalid.${extension}`);
  writeFileSync(file, body, "utf8");

  try {
    return await callback(file);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

test("external SSE channels match the bearer handshake and expose only resume pointers", () => {
  const api = readContract("../docs/api/external/operations.openapi.yaml");
  for (const [file, route] of [
    ["attention-stream", "/api/v1/ext/activity/stream"],
    ["web-runs", "/api/v1/ext/projects/{slug}/scratch-runs/{runId}/stream"],
    ["space-discussions", "/api/v1/ext/space-discussions/{discussionId}/stream"],
  ]) {
    const doc = readContract(`../docs/api/async/${file}.asyncapi.yaml`);
    const channel = doc.channels[route];
    assert.ok(channel, route);
    assert.equal(channel["x-required-scope"], api.paths[route].get["x-required-scope"]);
    assert.deepEqual(api.paths[route].get.security, [{ projectToken: [] }]);
    const frame = channel.subscribe.message.payload;
    assert.equal(frame.additionalProperties, false);
    assert.deepEqual(Object.keys(frame.properties).sort(), ["cursor", "eventId", "type"]);
  }
});

test("external webhook pointers match the opt-in filter without changing attention defaults", () => {
  const hooks = readContract("../docs/api/async/outbound-webhooks.asyncapi.yaml");
  const api = readContract("../docs/api/external/operations.openapi.yaml");
  const event = hooks.channels["assistant-reference"].subscribe.message.payload;
  assert.equal(event.additionalProperties, false);
  assert.deepEqual(Object.keys(event.properties).sort(), ["apiVersion", "id", "occurredAt", "reference", "type"]);
  assert.deepEqual(event.properties.type.enum, api.components.schemas.AssistantEventType.enum);
  const current = api.components.schemas.ExtNotificationSubscriptionInput.properties;
  assert.equal(current.eventTypes.items.enum.length, 4);
});

test("assistant inputs preserve grants on rename and isolate destination purposes", () => {
  const web = readContract("../docs/api/web.openapi.yaml");
  const external = readContract("../docs/api/external/operations.openapi.yaml");
  const ajv = new Ajv({ strict: false, validateFormats: false });
  const schema = (doc, name) => ajv.compile({
    ...doc.components.schemas[name],
    components: doc.components,
  });
  for (const actor of ["P", "U", "S"]) {
    const patch = schema(web, `Assistant${actor}TokenPatch`);
    assert.equal(patch({ name: "Renamed" }), true);
    assert.equal(patch({ scopes: [] }), false);
    assert.equal(patch({ scopes: ["tasks:complete"] }), actor === "P");
    assert.equal(patch({ scopes: ["hitl:scratch:request"] }), false);
  }
  const confirm = schema(external, "AssistantDestinationInput");
  const consentDigest = "a".repeat(64);
  const webhook = { url: "https://receiver.example/events", signingSecretRef: "env:SIGNING" };
  const attention = { action: "create", purpose: "attention", eventTypes: ["attention.digest"], consentDigest, webhook };
  assert.equal(confirm(attention), true);
  assert.equal(confirm({ ...attention, purpose: "reference" }), false);
  assert.equal(confirm({ ...attention, purpose: "reference", eventTypes: ["hitl.delivery_changed"] }), true);
  const previous = {
    subscriptionId: "43f35a37-e56f-4203-83bc-f27b1a344425",
    connectionId: "13d3fed9-a4c4-47c2-a865-d4fb80501a1d",
    purpose: "attention", maskedDestination: "receiver.example",
    destinationRevision: 1, intentRevision: 2, enabled: true,
  };
  assert.equal(confirm({ ...attention, action: "replace" }), false);
  assert.equal(confirm({ action: "disable", previous, consentDigest }), true);
  assert.equal(confirm({ action: "disable", previous, consentDigest, webhook }), false);
  const select = schema(external, "AssistantSelection");
  const identity = { turnId: "turn", selectionId: "selection" };
  assert.equal(select(identity), true);
  assert.equal(select({ ...identity, expectedManifestDigest: consentDigest }), false);
  assert.equal(select({ ...identity, expectedManifestDigest: consentDigest, expectedRevision: 1, expectedStatementRevision: 0 }), true);
});

test("validates every registered contract through official parsers", async () => {
  await validateContracts({ log: false });
});

test("rejects an OpenAPI document that fails official meta-schema validation", async () => {
  await assert.rejects(
    withContractFile(
      "yaml",
      "openapi: 3.0.3\ninfo: { title: missing-version }\npaths: {}\n",
      (file) => validateOpenApi(file, { log: false }),
    ),
    /OpenAPI meta-schema validation failed/,
  );
});

test("rejects an AsyncAPI document that fails official meta-schema validation", async () => {
  await assert.rejects(
    withContractFile(
      "yaml",
      "asyncapi: 2.6.0\ninfo: { title: missing-version }\nchannels: {}\n",
      (file) => validateAsyncApi(file, { log: false }),
    ),
    /AsyncAPI meta-schema validation failed/,
  );
});

function readContract(file) {
  return YAML.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
}

test("attachment representations describe delimited data, private 404s, and busy verification", async () => {
  const pathsByFile = [
    [
      "web.openapi.yaml",
      [
        "/api/runs/{runId}/attachments/{attachmentId}/representations/{kind}",
        "/api/librarian/cards/{cardId}/attachments/{attachmentId}/representations/{kind}",
        "/api/space-discussions/{discussionId}/messages/{messageId}/question/attachments/{attachmentId}/representations/{kind}",
      ],
    ],
    [
      "external/operations.openapi.yaml",
      [
        "/api/v1/ext/runs/{runId}/attachments/{attachmentId}/representations/{kind}",
      ],
    ],
  ];
  const ajv = new Ajv({ strict: false });
  for (const [file, paths] of pathsByFile) {
    const contract = await SwaggerParser.dereference(
      fileURLToPath(new URL(`../docs/api/${file}`, import.meta.url)),
    );
    for (const path of paths) {
      const { responses } = contract.paths[path].get;
      const hidden = ajv.compile(
        responses["404"].content["application/json"].schema,
      );
      assertValidExample(hidden, { message: "not found" });
      assert.equal(hidden({ message: "not found", attachmentId: "hidden" }), false);
      for (const [mediaType, data] of [
        ["text/csv", "name,quantity\nwidget,2"],
        ["text/tab-separated-values", "name\tquantity\nwidget\t2"],
      ]) {
        const representation = responses["200"].content[mediaType];
        assert.ok(representation, `${path} must document ${mediaType}`);
        assertValidExample(ajv.compile(representation.schema), data);
      }
      const unavailable = responses["503"];
      assert.ok(unavailable, `${path} must document a busy verifier`);
      assertValidExample(
        ajv.compile(unavailable.content["application/json"].schema),
        {
          code: "EXECUTOR_UNAVAILABLE",
          message: "runtime object response verification is busy; retry the read",
          details: { reason: "command_in_progress" },
        },
      );
    }
  }
});

test("Product publication and task handoff examples obey their request discriminants", () => {
  const ajv = addFormats(new Ajv({ strict: false }));
  const operations = readContract("../docs/api/external/operations.openapi.yaml");
  const publication =
    operations.paths["/api/v1/ext/runs/{runId}/product-artifacts"].post.requestBody
      .content["application/json"];
  const validatePublication = ajv.compile(
    operations.components.schemas.ProductArtifactPublication,
  );
  assert.equal(validatePublication(publication.example), true);
  assert.equal(
    validatePublication({ ...publication.example, resultId: crypto.randomUUID() }),
    false,
  );

  const web = readContract("../docs/api/web.openapi.yaml");
  const handoff = web.paths["/api/projects/{slug}/task-material"].post
    .requestBody.content["application/json"];
  const validateHandoff = ajv.compile(
    web.components.schemas.ProductTaskMaterialRequest,
  );
  assert.equal(validateHandoff(handoff.example), true);
  const { revisionId: _revision, ...withoutSelection } = handoff.example;
  assert.equal(validateHandoff(withoutSelection), false);
  assert.equal(
    validateHandoff({
      ...handoff.example,
      destination: { kind: "attach", title: "Unexpected creation" },
    }),
    false,
  );
});

test("Stage C rejects an incomplete or effect-duplicating workspace replay fixture", () => {
  const profile = readContract("../docs/api/stage-c-workspace.schema.yaml");
  const examples = readContract("../docs/api/stage-c-workspace-examples.yaml");
  const { stageCPrepare, ...rest } = examples.operationCases;
  assert.throws(
    () => validateStageCWorkspaceExamples(profile, { ...examples, operationCases: rest }),
    /cover each operation/,
  );
  assert.throws(
    () => validateStageCWorkspaceExamples(profile, {
      ...examples,
      operationCases: {
        ...examples.operationCases,
        stageCPrepare: {
          ...stageCPrepare,
          replay: { ...stageCPrepare.replay, newEffects: 1 },
        },
      },
    }),
    /stageCPrepare: replay must retain/,
  );
});

test("Stage C rejects dropping a required operation from both inputs", () => {
  const profile = readContract("../docs/api/stage-c-workspace.schema.yaml");
  const examples = readContract("../docs/api/stage-c-workspace-examples.yaml");
  delete profile["x-operations"].stageCPrepare;
  delete examples.operationCases.stageCPrepare;

  assert.throws(() => validateStageCWorkspaceExamples(profile, examples), /required operations/);
});

test("Stage C rejects a malformed command time even when replay agrees", () => {
  const profile = readContract("../docs/api/stage-c-workspace.schema.yaml");
  const examples = readContract("../docs/api/stage-c-workspace-examples.yaml");
  const prepare = examples.operationCases.stageCPrepare;
  prepare.request = structuredClone(prepare.request);
  prepare.request.command.issuedAt = "2026-02-30T12:00:00Z";
  prepare.replay.request = structuredClone(prepare.request);

  assert.throws(() => validateStageCWorkspaceExamples(profile, examples), /date-time/);
});

test("Stage C refuses a mismatched status, code and reason", () => {
  const profile = readContract("../docs/api/stage-c-workspace.schema.yaml");
  const examples = readContract("../docs/api/stage-c-workspace-examples.yaml");
  examples.operationCases.stageCPrepare.refusal = {
    status: 404,
    body: {
      code: "EXECUTOR_UNAVAILABLE",
      message: "Wrong refusal",
      details: { reason: "request_too_large" },
    },
    newEffects: 0,
  };

  assert.throws(() => validateStageCWorkspaceExamples(profile, examples), /refusal status, code and reason/);
});

test("Stage C preserves the legacy workspace lookup while introducing the addressed route", () => {
  const profile = readContract("../docs/api/stage-c-workspace.schema.yaml");
  const examples = readContract("../docs/api/stage-c-workspace-examples.yaml");
  profile["x-operations"].stageCGetWorkspace.path = "/workspaces/{id}";

  assert.throws(
    () => validateStageCWorkspaceExamples(profile, examples),
    /distinct from legacy operations/,
  );
});

test("Stage C cancellation replay binds the command ID in the URL", () => {
  const profile = readContract("../docs/api/stage-c-workspace.schema.yaml");
  const examples = readContract("../docs/api/stage-c-workspace-examples.yaml");
  examples.operationCases.stageCCancelWorkload.replay.target =
    examples.conflictExamples.differentCancelTarget.target;

  assert.throws(
    () => validateStageCWorkspaceExamples(profile, examples),
    /exact command and resolved target/,
  );
});

test("Stage C refuses a terminal checkout receipt without its exact result", () => {
  const profile = readContract("../docs/api/stage-c-workspace.schema.yaml");
  const examples = readContract("../docs/api/stage-c-workspace-examples.yaml");
  delete examples.operationCases.stageCGetCommandReceipt.response.result;

  assert.throws(
    () => validateStageCWorkspaceExamples(profile, examples),
    /WorkspaceCommandReceipt example validity mismatch/,
  );
});

async function withBrokenLibrarianStream(mutate, callback) {
  const document = readContract(
    "../docs/api/async/librarian-stream.asyncapi.yaml",
  );
  mutate(document.components.schemas);
  return withContractFile("yaml", YAML.stringify(document), callback);
}

test("librarian stream contract rejects a frame that carries a message body", async () => {
  await assert.rejects(
    withBrokenLibrarianStream(
      (schemas) => {
        schemas.LibrarianMessageEvent.properties.body = { type: "string" };
      },
      (file) => validateAsyncApi(file, { log: false }),
    ),
    /LibrarianMessageEvent must not carry a message body/,
  );
});

test("librarian stream contract rejects a heartbeat that carries a frame id", async () => {
  await assert.rejects(
    withBrokenLibrarianStream(
      (schemas) => {
        schemas.LibrarianHeartbeatEvent.properties.id = {
          type: "string",
          pattern: "^(0|[1-9][0-9]{0,18})$",
        };
      },
      (file) => validateAsyncApi(file, { log: false }),
    ),
    /LibrarianHeartbeatEvent must not carry a frame id/,
  );
});

test("librarian work invalidation cannot carry a replay cursor", async () => {
  await assert.rejects(
    withBrokenLibrarianStream(
      (schemas) => {
        schemas.LibrarianWorkEvent.properties.seq = { type: "string" };
      },
      (file) => validateAsyncApi(file, { log: false }),
    ),
    /LibrarianWorkEvent must contain only type and reason/,
  );
});

function schemaValidator(document, namespace, component) {
  const ajv = new Ajv({
    strict: false,
    allErrors: true,
    validateFormats: false,
  });

  ajv.addSchema(document, namespace);
  const validate = ajv.getSchema(
    `${namespace}#/components/schemas/${component}`,
  );

  assert.ok(validate, `missing schema ${component}`);
  return validate;
}

test("workspace lesson submissions preserve project and private owner contracts", () => {
  const web = readContract("../docs/api/web.openapi.yaml");
  const project = schemaValidator(web, "project-lesson", "WorkspaceLessonSelection");
  const personal = schemaValidator(web, "personal-lesson", "WorkspacePersonalLessonSelection");
  const decision = schemaValidator(web, "scratch-decision", "LibrarianCardDecisionBody");
  const candidateId = "a".repeat(64);
  const base = { previewToken: "token", idempotencyKey: "selection-1" };
  const selected = { candidateId, target: { kind: "personal", id: "item", revision: 1 } };

  assertValidExample(project, { ...base, selected: [{ candidateId }] });
  assertValidExample(personal, { ...base, selected: [selected] });
  assertValidExample(decision, { decision: "accept", expectedRevision: 1, edits: { candidateVersion: 2, target: null } });
  assert.equal(project({ ...base, selected: [selected] }), false);
  assert.equal(personal({ ...base, selected: [{ candidateId: "not-a-digest" }] }), false);
  assert.equal(decision({ decision: "accept", expectedRevision: "1" }), false);
  assert.equal(decision({ decision: "accept", expectedCandidateVersion: 2 }), false);
});

test("Space credentials are documented on all five native Knowledge read routes", () => {
  const contract = readContract("../docs/api/external/operations.openapi.yaml");

  for (const suffix of ["", "/{recordId}", "/folders", "/{recordId}/connections", "/results/{runId}/{revision}"])
    assert.deepEqual(
      contract.paths[`/api/v1/ext/knowledge${suffix}`].get.security.find((entry) =>
        Object.hasOwn(entry, "spaceLibrarianTurnToken"),
      ),
      { spaceLibrarianTurnToken: [] },
    );
});

test("note edits attach exact sources and repository selections pin an indexed snapshot", () => {
  const web = readContract("../docs/api/web.openapi.yaml");
  const valid = schemaValidator(web, "topic-source", "KnowledgeSourceSelection");
  const edit = schemaValidator(web, "edit-topic-source", "DirectKnowledgeUpdateInput");
  const section = { kind: "repository_section", id: "section", snapshotDigest: "a".repeat(64) };

  assertValidExample(valid, { kind: "knowledge", id: "note", revision: 2 });
  assertValidExample(edit, { expectedRevision: 2, reason: "Attach the reviewed section", idempotencyKey: "attach-source-1", sourceSelections: [section] });
  assert.equal(valid({ kind: "repository_section", id: "section" }), false);
  assert.equal(valid({ kind: "run_result", id: "run" }), false);
  assert.equal(valid({ kind: "run", id: "run", revision: 2 }), false);
  assert.equal(valid({ kind: "personal", id: "private", revision: 1 }), false);
});

test("web and external attachment grants agree with the agent authority rules", () => {
  for (const [file, name] of [
    ["web", "AgentToolAuthorityOverride"],
    ["external/operations", "AssistantAgentToolAuthorityOverride"],
  ]) {
    const valid = schemaValidator(readContract(`../docs/api/${file}.openapi.yaml`), file, name);
    for (const allowedTools of [undefined, [], ["Read"]]) {
      for (const allowedMcpServers of [undefined, [], ["design"]]) {
        for (const strictEnforcement of [undefined, false, true]) {
          const grant = { allowedTools, allowedMcpServers, strictEnforcement };

          assert.equal(valid(grant), agentAuthorityInputError(grant) === null, JSON.stringify({ file, grant }));
        }
      }
    }
  }
});

test("external agent catalog and binding inputs allow null overrides and validate non-null settings", () => {
  const external = readContract("../docs/api/external/operations.openapi.yaml");
  const binding = { installRevision: "install", linkId: "link", expectedRevision: 1, schedulesRevision: 0 };
  const impactDigest = "a".repeat(64);
  const view = {
    agentId: "team:dev", name: "Developer", sourceRevision: "source", installed: true, attached: true,
    installRevision: binding.installRevision, effectiveRevision: "effective", linkId: binding.linkId,
    linkRevision: binding.expectedRevision, schedulesRevision: binding.schedulesRevision,
    enabled: true, triggers: [], inputs: [], configuration: [], placement: "ready", allowedActions: [], blockers: [],
    taskParticipation: "off", maxConcurrentRuns: null, selectedSkillPins: null, nativeSubagentPolicy: "inherited",
    taskAssignmentEligibility: { eligible: true, canParticipate: false, blockers: [] },
  };

  for (const [component, base] of [
    ["AssistantAgentView", view],
    ["AssistantAgentBinding", { installRevision: binding.installRevision, impactDigest, expectedAbsent: true, enabled: true }],
    ["AssistantAgentChange", { ...binding, impactDigest }],
    ["AssistantBindingPreview", { ...binding, action: "update" }],
  ]) {
    const valid = schemaValidator(external, "agent-overrides", component);

    assertValidExample(valid, { ...base, toolAuthorityOverride: null, deliveryPolicyOverride: null });
    assertValidExample(valid, {
      ...base,
      toolAuthorityOverride: { allowedTools: ["Read"], strictEnforcement: true },
      deliveryPolicyOverride: { strategy: "pull_request", targetBranch: null },
    });
    assert.equal(valid({ ...base, toolAuthorityOverride: { allowedTools: [] } }), false, component);
    assert.equal(valid({ ...base, deliveryPolicyOverride: { strategy: "unknown" } }), false, component);
  }
});

test("external binding previews require the same pins and settings as the reviewed action", () => {
  const external = readContract("../docs/api/external/operations.openapi.yaml");
  const preview = schemaValidator(external, "binding-preview", "AssistantBindingPreview");
  const mutation = {
    attach: schemaValidator(external, "binding-attach", "AssistantAgentBinding"),
    update: schemaValidator(external, "binding-update", "AssistantAgentChange"),
    detach: schemaValidator(external, "binding-detach", "AssistantBindingDetach"),
  };
  const installRevision = "install";
  const pinned = { installRevision, linkId: "link", expectedRevision: 1, schedulesRevision: 0 };
  const impactDigest = "a".repeat(64);
  const changes = {
    enabled: false, runnerOverrideId: null, taskParticipation: "manual", maxConcurrentRuns: null,
    selectedSkillPins: null, toolAuthorityOverride: null, nativeSubagentPolicy: "inherited",
    deliveryPolicyOverride: null, configuration: [],
  };

  function check(action, body, accepted) {
    const command = { ...body, impactDigest, ...(action === "attach" && { expectedAbsent: true }) };
    const input = { action, ...body };

    assert.equal(preview(input), accepted, JSON.stringify(input));
    assert.equal(mutation[action](command), accepted, JSON.stringify(command));
  }

  check("attach", { installRevision, enabled: false }, true);
  check("attach", { installRevision }, false);
  check("attach", { installRevision, enabled: true, runnerOverrideId: null }, false);
  check("attach", { installRevision, enabled: true, clearAssignedTasks: false }, false);
  check("update", pinned, false);
  check("update", { ...pinned, enabled: false, clearAssignedTasks: true }, false);
  check("detach", pinned, true);
  check("detach", { ...pinned, clearAssignedTasks: false }, true);
  for (const [field, value] of Object.entries(changes)) {
    check("update", { ...pinned, [field]: value }, true);
    check("detach", { ...pinned, [field]: value }, false);
  }
  for (const field of ["linkId", "expectedRevision", "schedulesRevision"]) {
    const { [field]: value, ...missingPin } = pinned;

    check("attach", { installRevision, enabled: false, [field]: value }, false);
    check("update", { ...missingPin, enabled: true }, false);
    check("detach", missingPin, false);
  }
});

test("external questions keep legacy triage separate from assigned continuations", () => {
  const external = readContract("../docs/api/external/operations.openapi.yaml");
  const validate = schemaValidator(draft7Schema(external), "task-ask", "ExtHumanAskBody");
  const base = {
    question: "Which target?",
    schema: { schemaVersion: 1, fields: [{ name: "target", type: "string" }] },
  };
  const assigned = { ...base, continuationVersion: 1, requestKey: "turn-1" };

  assertValidExample(validate, { ...base, reTriggerMode: "triage" });
  assertValidExample(validate, { ...assigned, continuationDisposition: "record_only" });
  for (const invalid of [
    { ...base, continuationVersion: 1 },
    { ...base, continuationDisposition: "resume" },
    { ...assigned, requestKey: " " },
    { ...assigned, continuationInstruction: " \n " },
    { ...assigned, reTriggerMode: "triage" },
    { ...base, requestKey: "turn", reTriggerMode: "triage", continuationDisposition: "resume" },
    { ...base, requestKey: "turn", reTriggerMode: "triage", continuationInstruction: "Continue" },
  ]) assert.equal(validate(invalid), false, JSON.stringify(invalid));
});

test("interactive runner drafts remain exclusive to the browser contract", () => {
  const web = readContract("../docs/api/web.openapi.yaml");
  const external = readContract("../docs/api/external/operations.openapi.yaml");
  const base = {
    taskId: "task-1",
    expectedTaskRevision: 0,
    expectedSettingsToken: "token-1",
  };
  const draft = {
    flowRevisionId: "revision-1",
    slots: { "session:reviewer": "runner-2" },
  };
  const browser = schemaValidator(web, "browser-draft", "InteractiveTaskLaunchBody");
  const legacy = schemaValidator(web, "legacy-draft", "TaskLaunchBody");
  const bearer = schemaValidator(external, "bearer-draft", "TaskLaunchBody");

  assertValidExample(browser, { ...base, flowRunnerDraft: draft });
  assert.equal(legacy({ ...base, flowRunnerDraft: draft }), false);
  assert.equal(bearer({ ...base, flowRunnerDraft: draft }), false);
  assert.equal(browser({ ...base, flowRunnerDraft: draft, runnerId: "runner-1" }), false);
  assert.equal(browser({ ...base, flowRunnerDraft: { flowRevisionId: "revision-1" } }), false);
});

function assertValidExample(validate, body) {
  assert.equal(validate(body), true, JSON.stringify(validate.errors));
}

// Translate OpenAPI 3.0's boolean flags to the numeric Draft 7 exclusive bounds.
function draft7Schema(schema) {
  return JSON.parse(JSON.stringify(schema), (_key, value) => {
    if (value?.exclusiveMinimum === true) {
      const { minimum, ...rest } = value;
      return { ...rest, exclusiveMinimum: minimum };
    }
    if (value?.exclusiveMaximum === true) {
      const { maximum, ...rest } = value;
      return { ...rest, exclusiveMaximum: maximum };
    }
    return value;
  });
}

test("qualification source failures preserve neutral model-start uncertainty in Web and external contracts", () => {
  const schemas = [];

  for (const [namespace, file] of [
    ["web", "../docs/api/web.openapi.yaml"],
    ["external", "../docs/api/external/operations.openapi.yaml"],
  ]) {
    const document = readContract(file);
    const validate = schemaValidator(
      document,
      namespace,
      "TaskQualificationSummary",
    );
    const summary = {
      required: true,
      mode: "required",
      inputRevision: 2,
      qualificationRevision: null,
      qualificationId: null,
      decision: null,
      publicationState: null,
      freshness: "unassessed",
      blockedReason: "qualification_source_failed",
      nextActions: [],
      candidate: null,
      sourceFailure: {
        runId: "qualifier-run",
        stage: null,
        causeCode: null,
        modelStarted: null,
      },
    };

    assertValidExample(validate, summary);
    assertValidExample(validate, {
      ...summary,
      sourceFailure: {
        ...summary.sourceFailure,
        stage: "baseline",
        causeCode: "ENOENT",
        modelStarted: false,
      },
    });
    for (const details of [
      { stage: "baseline" },
      { causeCode: "ENOENT" },
      { stage: "baseline", causeCode: "ENOENT" },
    ]) {
      assert.equal(
        validate({
          ...summary,
          sourceFailure: { ...summary.sourceFailure, ...details },
        }),
        false,
        "neutral source failure cannot claim proven preparation details",
      );
    }
    assert.equal(
      validate({
        ...summary,
        sourceFailure: { ...summary.sourceFailure, modelStarted: true },
      }),
      false,
    );
    assert.equal(
      validate({
        ...summary,
        sourceFailure: {
          ...summary.sourceFailure,
          privateSource: "not public",
        },
      }),
      false,
    );
    schemas.push(
      document.components.schemas.TaskQualificationSummary.properties
        .sourceFailure,
    );
  }

  assert.deepEqual(schemas[1], schemas[0]);
});

test("HITL respond reason enums agree with the TypeScript contract", () => {
  for (const file of [
    "../docs/api/web.openapi.yaml",
    "../docs/api/external/operations.openapi.yaml",
  ]) {
    const document = readContract(file);

    assert.deepEqual(
      document.components.schemas.HitlRespondReason.enum,
      [...HITL_RESPOND_REASONS],
      file,
    );
  }
});

test("catalog delivery and scoped ask examples satisfy their published operation and status", () => {
  for (const [file, operations] of [
    [
      "../docs/api/web.openapi.yaml",
      [
        "searchDraftCatalog",
        "previewDraftCatalog",
        "applyDraftCatalog",
        "readDraftCatalogOperation",
        "setAttachmentMcpScope",
        "answerLibrarianQuestion",
      ],
    ],
    [
      "../docs/api/external/operations.openapi.yaml",
      ["createPrivateTurnQuestion", "createFlowAttemptQuestion"],
    ],
    ["../docs/api/supervisor.openapi.yaml", ["prepareAssignedMcp"]],
  ]) {
    const document = readContract(file);
    const ajv = new Ajv({
      strict: false,
      allErrors: true,
      validateFormats: false,
    });
    const handlers = Object.values(document.paths).flatMap((path) =>
      Object.values(path),
    );

    for (const id of operations) {
      const handler = handlers.find((entry) => entry.operationId === id);
      assert.ok(handler, id);
      const bodies = Object.entries(handler.responses)
        .filter(([status]) => status.startsWith("2"))
        .map(([, reply]) => reply.content["application/json"]);
      if (handler.requestBody)
        bodies.push(handler.requestBody.content["application/json"]);
      for (const body of bodies) {
        assert.ok(
          Object.hasOwn(body, "example"),
          `${id}: missing JSON example`,
        );
        const validate = ajv.compile(draft7Schema({
          ...body.schema,
          components: document.components,
        }));
        assertValidExample(validate, body.example);
      }
    }
  }
});

test("ordinary Flow answers require their identity at acceptance and preserve legacy permission receipts", () => {
  const web = readContract("../docs/api/web.openapi.yaml");
  const route =
    web.paths["/api/runs/{runId}/hitl/{hitlRequestId}/respond"].post;
  const ajv = new Ajv({ strict: false, validateFormats: false });
  const accepted = ajv.compile(
    route.responses["202"].content["application/json"].schema,
  );
  const delivered = ajv.compile(
    route.responses["200"].content["application/json"].schema,
  );
  const receipt = {
    ok: true,
    questionId: "question-1",
    runStatus: "NeedsInputIdle",
    state: "accepted",
  };

  assertValidExample(accepted, receipt);
  assert.equal(accepted({ ok: true, state: "accepted" }), false);
  assert.equal(delivered(receipt), false);
  assertValidExample(delivered, { ...receipt, state: "delivered" });
  assertValidExample(delivered, { ok: true, state: "delivered" });
});

test("HITL refusal examples satisfy real JSON Schema validation", () => {
  for (const [file, route, namespace, prefix] of [
    [
      "../docs/api/web.openapi.yaml",
      "/api/runs/{runId}/hitl/{hitlRequestId}/respond",
      "web",
      "HitlRespond",
    ],
    [
      "../docs/api/external/operations.openapi.yaml",
      "/api/v1/ext/runs/{runId}/hitl/{hitlRequestId}/respond",
      "external",
      "ExtHitlRespond",
    ],
  ]) {
    const document = readContract(file);
    const responses = document.paths[route].post.responses;
    const examples = [
      ["410", "permission-not-pending", `${prefix}TerminalError`],
      ["410", "permission-delivery-rejected", `${prefix}TerminalError`],
      ["503", "answer-saved", `${prefix}SavedError`],
      ["409", "session-ended", `${prefix}ErrorBody`],
    ];

    if (namespace === "web")
      examples.push(["409", "resume-owns-delivery", `${prefix}ErrorBody`]);
    for (const [status, name, component] of examples) {
      const value =
        responses[status].content["application/json"].examples[name].value;
      const validate = schemaValidator(document, namespace, component);

      assertValidExample(validate, value);
      assert.equal(
        validate({ ...value, details: { reason: "not_a_public_reason" } }),
        false,
        `${component} must reject an unknown reason`,
      );
      assert.equal(
        validate({
          ...value,
          details: { ...value.details, privateSessionId: "secret" },
        }),
        false,
        `${component} must reject private detail fields`,
      );
    }
  }
});

test("company workspace OpenAPI requires an exclusive owner and isolated directory", () => {
  const document = readContract("../docs/api/supervisor.openapi.yaml");
  const validate = schemaValidator(document, "company-workspace", "AdoptWorkspacePayload");
  const payload = document.components.schemas.AdoptWorkspacePayload.example;

  assertValidExample(validate, payload);
  const { owner, ...missingOwner } = payload;

  for (const value of [missingOwner, { ...payload, owner: { ...owner, permission: "all" } }, { ...payload, projectSlug: "demo" }, { ...payload, kind: "repo_checkout", repoPath: "/repo" }, { ...payload, contextMounts: [] }])
    assert.equal(validate(value), false, JSON.stringify(value));
  assertValidExample(validate, { runId: "legacy-run", projectSlug: "demo", kind: "directory", path: "/workspace" });
  const record = schemaValidator(document, "company-workspace-record", "WorkspaceRecord");
  const value = { executionWorkspaceId: `ws_${"a".repeat(32)}`, runId: payload.runId, projectSlug: payload.projectSlug, owner, kind: "directory", adoptedAt: "2026-11-06T00:00:00.000Z", releasedAt: null };

  assertValidExample(record, value);
  const { owner: omitted, ...unowned } = value;

  assert.equal(record(unowned), false);
});

test("external HITL inbox example includes every required read-state field", () => {
  const document = readContract("../docs/api/external/operations.openapi.yaml");
  const body =
    document.paths["/api/v1/ext/hitl"].get.responses["200"].content[
      "application/json"
    ].examples.default.value;
  const validate = schemaValidator(draft7Schema(document), "external", "ExtHitlInboxItem");

  assert.equal(body.count, body.items.length);
  for (const item of body.items) assertValidExample(validate, item);
  assert.equal(validate({ ...body.items[0], answerState: undefined }), false);
});

test("external HITL success and pending bodies accept the shipped runStatus variants", () => {
  const document = readContract("../docs/api/external/operations.openapi.yaml");
  const delivered = schemaValidator(
    document,
    "external",
    "ExtHitlRespondResponse",
  );
  const pending = schemaValidator(
    document,
    "external",
    "ExtHitlRespondAccepted",
  );

  for (const body of [
    { ok: true, state: "delivered" },
    { ok: true, state: "delivered", runStatus: "Done" },
  ])
    assertValidExample(delivered, body);
  for (const body of [
    { ok: true, state: "delivery-in-progress" },
    { ok: true, state: "resume-in-progress", runStatus: "NeedsInputIdle" },
  ])
    assertValidExample(pending, body);
  assert.equal(pending({ ok: true, state: "delivered" }), false);
});

test("task launch request contracts preserve complete delivery and execution settings without accepting client authority", () => {
  const request = {
    taskId: "task-fixture",
    expectedTaskRevision: 0,
    expectedSettingsToken: "resolution-fixture",
    flowId: "flow-fixture",
    runnerId: "runner-fixture",
    baseBranch: "main",
    baseCommit: "a".repeat(40),
    targetBranch: "main",
    deliveryPolicy: {
      strategy: "pull_request",
      push: "on_success",
      trigger: "auto_on_ready",
      targetBranch: null,
    },
    executionPolicy: {
      preset: "assisted",
      overrides: {
        reworkExhaustion: "escalate",
        crashRetry: "auto_retry",
        checks: "strict",
        permissions: "ask",
        humanGate: "stop",
        onStuck: "escalate",
        promotion: "manual",
        commits: "keep_all",
        dirtyResolve: "ask",
        onBudgetBreach: "terminate_restorable",
        budget: {
          run: {
            maxTokens: 1000,
            hardMaxTokens: 2000,
            consecutiveFailures: 2,
            wallClockMinutes: 3,
            warnAtPct: 80,
          },
          task: { maxTokens: null },
          tree: {},
        },
      },
    },
    autoPromote: true,
  };

  for (const file of [
    "../docs/api/web.openapi.yaml",
    "../docs/api/external/operations.openapi.yaml",
  ]) {
    const document = readContract(file);
    const launch = schemaValidator(
      document,
      `launch-request-${file}`,
      "TaskLaunchBody",
    );
    const replace = schemaValidator(
      document,
      `replace-request-${file}`,
      "TaskLaunchReplaceBody",
    );
    const cancel = schemaValidator(
      document,
      `cancel-request-${file}`,
      "TaskLaunchCancelBody",
    );

    assertValidExample(launch, request);
    const agentRequest = {
      taskId: request.taskId,
      expectedTaskRevision: request.expectedTaskRevision,
      expectedSettingsToken: request.expectedSettingsToken,
      agentId: "core:implementer",
      workspace: "none",
      runnerId: "codex-sol",
    };

    assertValidExample(launch, agentRequest);
    assertValidExample(replace, { ...agentRequest, expectedStateVersion: 1 });
    assert.equal(launch({ ...request, agentId: agentRequest.agentId }), false);
    assert.equal(launch({ ...request, workspace: "none" }), false);
    assert.equal(launch({ ...agentRequest, workspace: "invalid" }), false);
    assertValidExample(replace, { ...request, expectedStateVersion: 1 });
    assertValidExample(cancel, { expectedStateVersion: 1 });
    assert.equal(launch({ ...request, mode: "manual" }), false);
    assert.equal(launch({ ...request, baseCommit: "invalid-ref" }), false);
    assert.equal(
      launch({ ...request, expectedTaskRevision: Number.MAX_SAFE_INTEGER + 1 }),
      false,
    );
    assert.equal(
      launch({
        ...request,
        executionPolicy: {
          preset: "assisted",
          overrides: { budget: { run: { maxTokens: 0 } } },
        },
      }),
      false,
    );
    assert.equal(
      launch({
        ...request,
        executionPolicy: {
          preset: "assisted",
          overrides: { skipProtection: true },
        },
      }),
      false,
    );
    assert.equal(replace(request), false);
    assert.equal(cancel({ expectedStateVersion: 0 }), false);
    assert.equal(
      cancel({ expectedStateVersion: 1, actorUserId: "forged" }),
      false,
    );
  }
});

test("task launch receipts validate their real examples and distinguish Flow and repository-free agent snapshots", () => {
  for (const file of [
    "../docs/api/web.openapi.yaml",
    "../docs/api/external/operations.openapi.yaml",
  ]) {
    const document = readContract(file);
    const validate = schemaValidator(
      document,
      `launch-${file}`,
      "TaskLaunchReceipt",
    );
    const example = document.components.schemas.TaskLaunchReceipt.example;
    const error = schemaValidator(
      document,
      `launch-error-${file}`,
      "TaskLaunchError",
    );
    const conflict = {
      code: "CONFLICT",
      message: "This task already has accepted delivery work",
      details: {
        reason: "launch_already_reserved",
        existing: {
          intentId: "earlier-intent",
          runId: null,
          basis: "automatic",
        },
      },
    };

    assertValidExample(error, conflict);
    const enforcement = {
      code: "CONFIG",
      message: "The selected runner cannot strictly enforce this Flow setting",
      details: {
        reason: "flow_settings_enforcement_refused",
        nodeId: "policy",
        capabilityClass: "skills",
        capabilityAgent: "claude",
        declared: "strict",
        capability: "instructed",
      },
    };

    assertValidExample(error, enforcement);
    for (const details of [
      { reason: enforcement.details.reason },
      { ...enforcement.details, nodeId: "policy\nprivate" },
      { ...enforcement.details, nodeId: "x".repeat(257) },
      { ...enforcement.details, nodeId: "private/path" },
      { ...enforcement.details, nodeId: "constructor" },
      { ...enforcement.details, capabilityClass: "untrusted-setting" },
      { ...enforcement.details, source: "private content" },
    ]) {
      assert.equal(error({ ...enforcement, details }), false);
    }
    assertValidExample(error, {
      code: "EXECUTOR_UNAVAILABLE",
      message: "Assign an available runner to the indicated Flow slot",
      details: {
        reason: "flow_runner_unresolved",
        slotKey: "session:implementation",
        label: "Implementation",
      },
    });
    if (file.includes("/external/")) {
      assertValidExample(error, {
        code: "UNAUTHORIZED",
        message: "insufficient scope",
        details: { requiredScope: "runs:launch" },
      });
      assertValidExample(error, {
        code: "UNAUTHORIZED",
        message: "owner role does not allow launch",
        details: { requiredAction: "launchRun" },
      });
      assertValidExample(error, {
        code: "CONFLICT",
        message: "effect already succeeded",
        details: {
          reason: "duplicate_of_operation",
          operationId: "existing-operation",
        },
      });
    }
    assert.equal(
      error({
        ...conflict,
        details: {
          ...conflict.details,
          existing: { intentId: null, runId: null, basis: "manual" },
        },
      }),
      false,
    );
    assert.equal(
      error({
        ...conflict,
        details: {
          ...conflict.details,
          existing: { ...conflict.details.existing, token: "private" },
        },
      }),
      false,
    );

    assertValidExample(validate, example);
    assert.equal(
      validate({
        ...example,
        snapshot: { ...example.snapshot, baseCommit: null },
      }),
      false,
    );
    const agent = {
      ...example,
      snapshot: {
        ...example.snapshot,
        kind: "agent",
        workspace: "none",
        agentId: "fixture-agent",
        flowId: null,
        flowRevisionId: null,
        baseCommit: null,
      },
    };
    assertValidExample(validate, agent);
    assert.equal(
      validate({
        ...agent,
        snapshot: { ...agent.snapshot, workspace: "repo_read" },
      }),
      false,
    );
  }
});

// Exercise the public command so an unregistered examples file cannot pass by
// testing a standalone helper that CI never invokes.
test("CT-CBX-05 contract command enforces nested examples and public schema parity", () => {
  const directory = mkdtempSync(join(tmpdir(), "maister-company-contract-"));
  const command = new URL("./validate-contracts.mjs", import.meta.url);
  try {
    cpSync(new URL("../docs/api", import.meta.url), join(directory, "docs/api"), { recursive: true });
    cpSync(new URL("../docs/error-taxonomy.md", import.meta.url), join(directory, "docs/error-taxonomy.md"));
    const examplesFile = join(directory, "docs/api/company-brain-examples.yaml");
    const examples = YAML.parse(readFileSync(examplesFile, "utf8"));
    const nested = examples.cases.find((entry) => entry.id === "assignment-question-preserves-nested-native-form");
    nested.value.schema.fields[0].fields[0].type = "shell";
    writeFileSync(examplesFile, YAML.stringify(examples));
    const invalidExample = spawnSync(process.execPath, [command.pathname], { cwd: directory, encoding: "utf8" });
    assert.notEqual(invalidExample.status, 0, "unvalidated nested example must fail the actual contract command");
    assert.match(invalidExample.stderr, /assignment-question-preserves-nested-native-form/);
    cpSync(new URL("../docs/api/company-brain-examples.yaml", import.meta.url), examplesFile);
    const externalFile = join(directory, "docs/api/external/operations.openapi.yaml");
    const external = YAML.parse(readFileSync(externalFile, "utf8"));
    external.components.schemas.CBInputUpdate.properties.input.maxLength = 9000;
    writeFileSync(externalFile, YAML.stringify(external));
    const mismatched = spawnSync(process.execPath, [command.pathname], { cwd: directory, encoding: "utf8" });
    assert.notEqual(mismatched.status, 0, "divergent public schema must fail the actual contract command");
    assert.match(mismatched.stderr, /CBInputUpdate.*parity/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("AV-15 vault examples agree across HTTP surfaces and distinguish commands from receipts", () => {
  const documents = [
    readContract("../docs/api/web.openapi.yaml"),
    readContract("../docs/api/external/operations.openapi.yaml"),
  ];
  const [web, external] = documents;
  const components = external.components.schemas;

  for (const name of Object.keys(components).filter((key) => key.startsWith("AgentVault"))) {
    if (web.components.schemas[name]) {
      assert.deepEqual(web.components.schemas[name], components[name], name);
    }
  }

  const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
  ajv.addSchema(web, "web");
  ajv.addSchema(external, "external");
  const validate = (surface, schema, value, expected) => {
    const validator = ajv.getSchema(`${surface}#/components/schemas/${schema}`);
    assert.ok(validator, schema);
    assert.equal(validator(value), expected, JSON.stringify(validator.errors));
  };
  const create = {
    command: "create",
    path: "/memories/index.md",
    file_text: "# Notes",
    ifRevisionId: null,
    ifHash: null,
    requestKey: "create-01",
  };

  validate("web", "AgentVaultBrowserCommand", create, true);
  validate("external", "AgentVaultCommand", create, true);
  validate("external", "AgentVaultCommand", { ...create, path: "/etc/group" }, false);
  validate("external", "AgentVaultCommand", { ...create, vaultId: "supplied-owner" }, false);
  validate("external", "AgentVaultPending", {
    status: "pending",
    operationId: "op-01",
    proposalId: "proposal-01",
  }, true);
  validate("external", "AgentVaultApplied", { status: "pending", operationId: "op-01", proposalId: "proposal-01" }, false);
  validate("web", "AgentVaultReviewResults", {
    results: [
      { status: "applied", replayed: false, receiptId: "effect-01" },
      { status: "unavailable", replayed: false, receiptId: null },
    ],
  }, true);
  validate("web", "AgentVaultReviewBatch", { items: [] }, false);

  const validateCardReceipt = ajv.getSchema(
    "external#/paths/~1api~1v1~1ext~1librarian~1cards/post/responses/201/content/application~1json/schema",
  );
  assert.ok(validateCardReceipt);
  const receipt = {
    cardId: "eaa02fc8-c1c1-43b7-a8a0-0e59994ea8b1",
    status: "pending",
  };
  assertValidExample(validateCardReceipt, receipt);
  assert.equal(validateCardReceipt({ card: receipt }), false);
});

test("AV-13 review-only attention tick preserves the old cursor and omits project detail", () => {
  const contract = readContract("../docs/api/async/attention-stream.asyncapi.yaml");
  const ajv = new Ajv({ strict: false, validateFormats: false });
  const validate = ajv.compile(contract.components.schemas.AttentionTickEvent);
  const oldTick = {
    type: "attention.tick",
    id: "412",
    occurredAt: "2026-11-19T09:00:00Z",
    decisions: 3,
    updates: 11,
    changed: [],
    projectIds: [],
  };

  assert.equal(validate(oldTick), true);
  const reviewOnly = {
    ...oldTick,
    reviews: 4,
    reviewVersion: "a".repeat(64),
    changed: ["reviews"],
  };

  assert.equal(validate(reviewOnly), true);
  assert.equal(validate({ ...reviewOnly, reviewVersion: undefined }), false);
  assert.equal(validate({ ...reviewOnly, reviews: -1 }), false);
  assert.equal(validate({ ...reviewOnly, notePath: "/memories/index.md" }), false);
});

test("workspace integrity diagnostics preserve exact measurements and historical compatibility", () => {
  const surfaces = ["docs/api/web.openapi.yaml", "docs/api/external/operations.openapi.yaml"];
  const schemas = surfaces.map((file) => YAML.parse(readFileSync(file, "utf8")).components.schemas);
  for (const name of ["WorkspaceIntegrityLimit", "OperationalPreparationFailure"])
    assert.deepEqual(schemas[0][name], schemas[1][name]);
  for (const name of ["continuationAttention", "cleanupIntegrityLimit"])
    assert.deepEqual(schemas[0].OperationalOutcome.properties[name], schemas[1].OperationalOutcome.properties[name]);

  const receipt = {
    stage: "baseline",
    causeChain: [{ name: "MaisterError", code: "PRECONDITION" }],
    integrityLimit: {
      reason: "operational_integrity_limit", stage: "baseline", resource: "primary",
      limitAxis: "bytes", unit: "B", observed: 268737798, maximum: 268435456,
      observedEntries: 9266, observedBytes: 268737798, elapsedMs: 10354,
    },
  };
  for (const surface of schemas) {
    const ajv = new Ajv({ strict: false });
    const document = { components: { schemas: surface }, $ref: "#/components/schemas/OperationalPreparationFailure" };
    const validate = ajv.compile(document);
    assert.equal(validate(receipt), true);
    assert.equal(validate({ causeChain: receipt.causeChain }), true);
    assert.equal(validate({ ...receipt, integrityLimit: { ...receipt.integrityLimit, unit: "ms" } }), false);
  }
});

test("CT-EDGE-SPC-06 CT-EDGE-SDS-04 Spaces OpenAPI request/response schemas enforce bounds, closed objects, and examples", () => {
  const web = readContract("../docs/api/web.openapi.yaml");
  const operations = readContract("../docs/api/external/operations.openapi.yaml");
  const ajv = addFormats(new Ajv({ strict: false, allErrors: true }));
  ajv.addSchema(web, "web");
  ajv.addSchema(operations, "external");

  const validateSpaceCreate = ajv.getSchema("web#/components/schemas/SpaceCreateBody");
  assert.ok(validateSpaceCreate);
  assert.equal(
    validateSpaceCreate(web.paths["/api/spaces"].post.requestBody.content["application/json"].example),
    true,
  );
  assert.equal(
    validateSpaceCreate({
      slug: "ok-space",
      name: "Space",
      projectIds: Array.from({ length: 51 }, () => crypto.randomUUID()),
    }),
    false,
  );
  assert.equal(validateSpaceCreate({ slug: "ok-space", name: "Space", extra: true }), false);

  const validateMsgCreate = ajv.getSchema("web#/components/schemas/SpaceDiscussionMessageCreateBody");
  assert.ok(validateMsgCreate);
  assert.equal(
    validateMsgCreate(
      web.paths["/api/space-discussions/{discussionId}/messages"].post.requestBody.content["application/json"].example,
    ),
    true,
  );
  assert.equal(
    validateMsgCreate({ expectedScopeGeneration: 1, body: "a".repeat(20001) }),
    false,
  );

  const validateProposalConfirm = ajv.getSchema("web#/components/schemas/SpaceProposalConfirmBody");
  assert.ok(validateProposalConfirm);
  assert.equal(
    validateProposalConfirm(
      web.paths["/api/space-discussions/{discussionId}/proposals/{proposalId}/confirm"].post.requestBody.content["application/json"].example,
    ),
    true,
  );
  assert.equal(
    validateProposalConfirm({ expectedRevision: 1, expectedScopeGeneration: 1, payloadDigest: "bad" }),
    false,
  );

  const validateReleaseCreate = ajv.getSchema("web#/components/schemas/SpaceReleaseSetCreateBody");
  assert.ok(validateReleaseCreate);
  const platformPin = {
    projectId: crypto.randomUUID(),
    commitSha: "a".repeat(40),
    engineVersion: "4.2.0",
  };
  const packagePin = {
    projectId: crypto.randomUUID(),
    commitSha: "b".repeat(40),
    packageName: "atlas",
    packageTag: "atlas/v4.2.0",
    peeledSha: "b".repeat(40),
    materialDigest: "c".repeat(64),
  };
  const baselineTuple = { pins: [platformPin, packagePin] };
  const candidateTuple = {
    pins: [{ ...platformPin, commitSha: "d".repeat(40) }, packagePin],
  };
  const releaseRequest = {
    expectedAgreementRevision: 1,
    environmentTier: "staging",
    contractVersion: "4.2.0",
    baselineTuple,
    candidateTuple,
    steps: [{
      targetId: crypto.randomUUID(),
      stepKind: "native_package_adopt",
      expectedRef: packagePin.peeledSha,
      expectedDigest: packagePin.materialDigest,
    }],
  };
  assert.equal(validateReleaseCreate(releaseRequest), true);
  assert.equal(
    validateReleaseCreate({
      ...releaseRequest,
      baselineTuple: { pins: [platformPin] },
    }),
    false,
  );
  assert.equal(
    validateReleaseCreate({
      ...releaseRequest,
      baselineTuple: { pins: [...baselineTuple.pins, { ...platformPin, projectId: crypto.randomUUID() }] },
    }),
    false,
  );
  assert.equal(validateReleaseCreate({ ...releaseRequest, steps: [] }), false);
  assert.equal(
    validateReleaseCreate({
      expectedAgreementRevision: 1,
      environmentTier: "staging",
      contractVersion: "4.2.0",
      steps: [{ targetId: crypto.randomUUID(), stepKind: "native_package_adopt", expectedRef: "v4.2.0" }],
    }),
    false,
  );

  const validateReleaseDetail = ajv.getSchema("web#/components/schemas/SpaceReleaseSetDetail");
  assert.ok(validateReleaseDetail);
  assert.equal(
    validateReleaseDetail({
      releaseSetId: crypto.randomUUID(),
      spaceId: crypto.randomUUID(),
      initiativeId: crypto.randomUUID(),
      agreementRevision: 1,
      environmentTier: "staging",
      contractVersion: "4.2.0",
      qualificationGeneration: 1,
      qualificationRequestedAt: null,
      baselineTuple,
      candidateTuple,
      tupleDigest: "e".repeat(64),
      status: "qualified",
      selectedOrder: ["maister", "maister-plugins"],
      transitionSafetySummary: {
        targetPassed: true,
        safeIntermediateCount: 1,
        evaluatedIntermediateCount: 2,
        heldReason: null,
      },
      matrixCells: [
        {
          cellKey: "candidate/candidate",
          cellRole: "target",
          outcome: "passed",
          combinationDigest: "f".repeat(64),
          summary: "Compatible",
        },
      ],
      steps: [],
    }),
    true,
  );

  const validateSpaceConflict = ajv.getSchema("web#/components/schemas/SpaceConflictBody");
  assert.ok(validateSpaceConflict);
  assert.equal(
    validateSpaceConflict({
      code: "CONFLICT",
      message: "Scope changed mid-turn.",
      details: { reason: "stale_scope" },
    }),
    true,
  );
  assert.equal(
    validateSpaceConflict({
      code: "CONFLICT",
      message: "Source access revoked.",
      details: { reason: "source_access_revoked" },
    }),
    true,
  );
  assert.equal(
    validateSpaceConflict({
      code: "CONFLICT",
      message: "Must reject space_not_found.",
      details: { reason: "space_not_found" },
    }),
    false,
  );

  const validateProposalDetail = ajv.getSchema("web#/components/schemas/SpaceProposalDetail");
  assert.ok(validateProposalDetail);
  const validProposal = {
    proposalId: crypto.randomUUID(),
    spaceId: crypto.randomUUID(),
    discussionId: crypto.randomUUID(),
    revision: 2,
    sourceMessageId: crypto.randomUUID(),
    coverageKind: "release_coupled",
    status: "draft",
    title: "Engine 4.2 warning",
    outcomeSummary: "Warn before launch when engine is older than 4.2.",
    criteria: [{ criterionId: "crit-1", summary: "Pre-launch warning shown" }],
    items: [{ itemId: "item-1", projectId: crypto.randomUUID(), title: "Core check", summary: "Check engine" }],
    edges: [{ fromItemId: "item-1", toItemId: "item-2", kind: "blocks", reason: "Platform first" }],
    diff: {
      previousRevision: 1,
      addedCriteria: [],
      removedCriteria: [],
      addedItems: [],
      updatedItems: ["item-1"],
      removedItems: [],
      addedEdges: [],
      removedEdges: [],
      summary: "Updated minimum engine version to 4.2.",
    },
    changeLog: [
      {
        revision: 2,
        sourceMessageId: crypto.randomUUID(),
        changeKind: "clarification",
        summary: "Set atlas minimum to 4.2.",
        createdAt: "2026-11-29T12:00:00Z",
      },
    ],
    payloadDigest: "a".repeat(64),
    nativeTaskPublicationRequiredItemIds: ["item-1"],
  };
  assert.equal(validateProposalDetail(validProposal), true);
  assert.equal(
    validateProposalDetail({
      ...validProposal,
      edges: [{ fromItemId: "item-1", toItemId: "item-2", kind: "relates_to", reason: "Invalid" }],
    }),
    false,
  );

  const validateConfirmation = ajv.getSchema("web#/components/schemas/SpaceProposalConfirmBody");
  const publication = {
    expectedRevision: 2, contextEpoch: 1, previewId: "consent",
    expectedScopeGeneration: 1,
    payloadDigest: "a".repeat(64),
    taskPublications: [{ itemId: "item-1", projectId: crypto.randomUUID(), title: "Project statement", summary: "" }],
  };
  assert.equal(validateConfirmation(publication), true);
  assert.equal(validateConfirmation({ ...publication, taskPublications: [{ ...publication.taskPublications[0], title: "" }] }), false);

  const validateMessage = ajv.getSchema("web#/components/schemas/SpaceDiscussionMessageCreateBody");
  const message = { expectedScopeGeneration: 1, body: "x".repeat(20_000) };
  assert.equal(validateMessage(message), true);
  assert.equal(validateMessage({ ...message, body: `${message.body}x` }), false);
  assert.equal(validateMessage({ ...message, body: "" }), false);
  assert.equal(validateMessage({ ...message, refProjectIds: Array.from({ length: 21 }, () => crypto.randomUUID()) }), false);

  const validateRelationCreate = ajv.getSchema("web#/components/schemas/SpaceTaskRelationCreateBody");
  assert.ok(validateRelationCreate);
  assert.equal(validateRelationCreate({fromTaskId:crypto.randomUUID(),toTaskId:crypto.randomUUID(),kind:"parent_of"}),false);
  assert.equal(
    validateRelationCreate({
      expectedScopeGeneration: 1,
      fromTaskId: crypto.randomUUID(),
      toTaskId: crypto.randomUUID(),
      kind: "parent_of",
    }),
    true,
  );
  assert.equal(
    validateRelationCreate({
      expectedScopeGeneration: 1,
      fromTaskId: crypto.randomUUID(),
      toTaskId: crypto.randomUUID(),
      kind: "relates_to",
    }),
    false,
  );

  const validateDiscussionCreateResult = ajv.getSchema("web#/components/schemas/SpaceDiscussionCreateResult");
  assert.ok(validateDiscussionCreateResult);
  const discSummary = {
    id: crypto.randomUUID(),
    scopeKind: "space",
    spaceId: crypto.randomUUID(),
    projectId: null,
    title: "Atlas compatibility",
    status: "open",
    scopeGeneration: 1,
    contextEpoch: 1,
    lastEventSeq: "1",
    archived: false,
    readThroughSeq: "0",
  };
  assert.equal(
    validateDiscussionCreateResult({
      discussion: discSummary,
      activeTurn: null,
      currentProposalId: null,
      currentProposalRevision: null,
      canSend: true,
      canBind: false,
      message: {
        id: crypto.randomUUID(),
        discussionId: discSummary.id,
        seq: "1",
        role: "user",
        authorUserId: crypto.randomUUID(),
        turnId: null,
        scopeGeneration: 1,
        contextEpoch: 1,
        body: "Question about atlas",
        restricted: false,
        citations: [],
        createdAt: "2026-11-29T12:00:00Z",
      },
      turn: {
        turnId: crypto.randomUUID(),
        discussionId: discSummary.id,
        attemptSeq: 1,
        retriedFromTurnId: null,
        status: "queued",
        scopeGeneration: 1,
        contextEpoch: 1,
        errorReason: null,
        createdAt: "2026-11-29T12:00:00Z",
      },
    }),
    true,
  );

  const validateTurnAction = ajv.getSchema("web#/components/schemas/SpaceDiscussionTurnActionBody");
  assert.ok(validateTurnAction);
  assert.equal(
    validateTurnAction({ action: "retry", expectedAttemptId: crypto.randomUUID() }),
    true,
  );
  assert.equal(validateTurnAction({ action: "retry" }), false);

  const validateSpacePatch = ajv.getSchema("web#/components/schemas/SpacePatchBody");
  assert.ok(validateSpacePatch);
  assert.equal(
    validateSpacePatch({
      action: "orphan_owner_recovery",
      targetUserId: crypto.randomUUID(),
      reason: "Sole owner deactivated.",
    }),
    true,
  );
  assert.equal(validateSpacePatch({ action: "orphan_owner_recovery" }), false);

  const validateInitiativeDetail = ajv.getSchema("web#/components/schemas/SpaceInitiativeDetail");
  assert.ok(validateInitiativeDetail);
  assert.equal(
    validateInitiativeDetail({
      initiative: {
        initiativeId: crypto.randomUUID(),
        spaceId: crypto.randomUUID(),
        keySeq: 1,
        title: "Engine 4.2 warning",
        coverageKind: "release_coupled",
        status: "ready_for_review",
        currentAgreementRevision: 1,
        currentReviewGeneration: 2,
      },
      outcomeSummary: "Warn before launch.",
      originDiscussionId: crypto.randomUUID(),
      originMessageId: crypto.randomUUID(),
      participatingProjectIds: [crypto.randomUUID()],
      tasks: [
        {
          itemId: "item-1",
          taskId: crypto.randomUUID(),
          projectId: crypto.randomUUID(),
          projectSlug: "maister",
          taskKey: "MAI-12",
          title: "Show pre-launch engine version",
          stage: "Promoted",
          state: "active",
          blocked: false,
          available: true,
        },
      ],
      releaseSetId: crypto.randomUUID(),
      releaseSummary: {
        releaseSetId: crypto.randomUUID(),
        status: "qualified",
        selectedOrder: ["maister", "maister-plugins"],
        verifiedStepCount: 2,
        totalStepCount: 2,
        holdReason: null,
      },
      reviewBasis: {
        reviewBasisId: crypto.randomUUID(),
        initiativeId: crypto.randomUUID(),
        agreementRevision: 1,
        reviewGeneration: 2,
        coverageKind: "release_coupled",
        releaseSetId: crypto.randomUUID(),
        status: "open",
        eligibleToDecide: true,
        evidence: [],
        priorDecisions: [
          {
            decisionId: crypto.randomUUID(),
            reviewBasisId: crypto.randomUUID(),
            agreementRevision: 1,
            reviewGeneration: 1,
            decision: "return",
            reviewerUserId: crypto.randomUUID(),
            comment: "Add old-engine version number.",
            decidedAt: "2026-11-29T11:30:00Z",
          },
        ],
      },
    }),
    true,
  );

  // Negative contract guard assertions for SpaceRefusalReason & TaskRelationKind
  assert.doesNotThrow(() => validateSpacesOpenApiContract(web, "docs/api/web.openapi.yaml"));
  assert.doesNotThrow(() =>
    validateSpacesOpenApiContract(operations, "docs/api/external/operations.openapi.yaml"),
  );

  const orphanReasonDoc = structuredClone(web);
  orphanReasonDoc.components.schemas.SpaceRefusalReason.enum.push("undocumented_reason");
  assert.throws(
    () => validateSpacesOpenApiContract(orphanReasonDoc, "docs/api/web.openapi.yaml"),
    /undocumented\/orphan values/,
  );

  const unwiredConflictDoc = structuredClone(web);
  unwiredConflictDoc.components.responses.SpaceConflict.content["application/json"].schema = {
    $ref: "#/components/schemas/MaisterErrorBody",
  };
  assert.throws(
    () => validateSpacesOpenApiContract(unwiredConflictDoc, "docs/api/web.openapi.yaml"),
    /must reference #\/components\/schemas\/SpaceRefusalReason/,
  );

  const missingExtScopeDoc = structuredClone(operations);
  missingExtScopeDoc.paths["/api/v1/ext/spaces/{spaceId}/release-steps/{stepId}/observations"].post.security = [
    { projectToken: [] },
  ];
  assert.throws(
    () =>
      validateSpacesOpenApiContract(
        missingExtScopeDoc,
        "docs/api/external/operations.openapi.yaml",
      ),
    /spaces:release:observe/,
  );

  const validateObsCookie = ajv.getSchema("web#/components/schemas/SpaceReleaseObservationCreateBody");
  assert.ok(validateObsCookie);
  assert.equal(
    validateObsCookie({
      sourceKind: "external_observer",
      leaseEpoch: 1,
      verdict: "verified",
      observedRef: "atlas/v4.2.0",
      summary: "The external observer independently verified the release.",
    }),
    true,
  );
  assert.equal(
    validateObsCookie({
      sourceKind: "external_observer",
      leaseEpoch: 1,
      verdict: "verified",
      observedRef: "atlas/v4.2.0",
      summary: "   ",
    }),
    false,
  );

  const validateObsExt = ajv.getSchema("external#/components/schemas/SpaceExternalReleaseObservationBody");
  assert.ok(validateObsExt);
  assert.equal(
    validateObsExt(
      operations.paths["/api/v1/ext/spaces/{spaceId}/release-steps/{stepId}/observations"].post.requestBody.content["application/json"].example,
    ),
    true,
  );
  assert.equal(
    validateObsExt({
      ...operations.paths["/api/v1/ext/spaces/{spaceId}/release-steps/{stepId}/observations"].post.requestBody.content["application/json"].example,
      unexpected: "leak",
    }),
    false,
  );
});

test("CT-SDS-09 space discussions AsyncAPI enforces pointer-only frames and rejects body leaks or heartbeat ids", async () => {
  const contract = readContract("../docs/api/async/space-discussions.asyncapi.yaml");
  const ajv = addFormats(new Ajv({ strict: false, allErrors: true }));

  const validateChanged = ajv.compile(contract.components.schemas.DiscussionChangedFrame);
  const validateReset = ajv.compile(contract.components.schemas.DiscussionResetFrame);
  const validateHeartbeat = ajv.compile(contract.components.schemas.DiscussionHeartbeatFrame);
  assert.ok(validateChanged);
  assert.ok(validateReset);
  assert.ok(validateHeartbeat);

  assert.equal(validateChanged(contract.components.schemas.DiscussionChangedFrame.example), true);
  assert.equal(validateReset(contract.components.schemas.DiscussionResetFrame.example), true);
  assert.equal(validateHeartbeat(contract.components.schemas.DiscussionHeartbeatFrame.example), true);

  assert.equal(
    validateChanged({ ...contract.components.schemas.DiscussionChangedFrame.example, body: "secret" }),
    false,
  );
  assert.equal(
    validateChanged({ ...contract.components.schemas.DiscussionChangedFrame.example, id: "01" }),
    false,
  );
  assert.equal(
    validateHeartbeat({ ...contract.components.schemas.DiscussionHeartbeatFrame.example, id: "99" }),
    false,
  );

  const leaked = structuredClone(contract);
  leaked.components.schemas.DiscussionChangedFrame.properties.body = { type: "string" };
  await assert.rejects(
    withContractFile("yaml", YAML.stringify(leaked), (file) => validateAsyncApi(file, { log: false })),
    /must not carry body/,
  );

  const badHeartbeat = structuredClone(contract);
  badHeartbeat.components.schemas.DiscussionHeartbeatFrame.properties.id = { type: "string" };
  await assert.rejects(
    withContractFile("yaml", YAML.stringify(badHeartbeat), (file) => validateAsyncApi(file, { log: false })),
    /DiscussionHeartbeatFrame must not carry a frame id/,
  );
});

const projectAgentPath = "/api/projects/{slug}/agents/{agentId}";
const conversationPath = projectAgentPath + "/conversations/{conversationId}";

test("project agent conversations block alias routes and external exposure", async () => {
  const contract = {
    openapi: "3.0.3",
    info: { title: "Alias", version: "1.0.0" },
    components: {},
    paths: {
      "/api/v1/ext/private": {
        get: {
          operationId: "getProjectAgentConversation",
          responses: { 200: { description: "Private history" } },
        },
      },
    },
  };
  await assert.rejects(
    withContractFile("yaml", YAML.stringify(contract), (file) => validateOpenApi(file, { log: false })),
    /unexpected private operation/,
  );
});

test("project agent conversations reject a content-bearing SSE channel even in a contract copy", async () => {
  const stream = {
    asyncapi: "2.6.0",
    info: { title: "Private stream", version: "1.0.0" },
    channels: {
      [conversationPath + "/stream"]: {
        parameters: Object.fromEntries(["slug", "agentId", "conversationId"].map(
          (key) => [key, { schema: { type: "string" } }],
        )),
        subscribe: {
          message: { payload: { type: "object", properties: { answer: { type: "string" } } } },
        },
      },
    },
  };
  await assert.rejects(
    withContractFile("yaml", YAML.stringify(stream), (file) => validateAsyncApi(file, { log: false })),
    /private conversation stream/,
  );
});

test("project agent conversations enforce the private route, replay and refusal contracts", () => {
  const file = "docs/api/web.openapi.yaml";
  const web = readContract("../" + file);
  const validate = (doc) => validateProjectAgentConversationsOpenApiContract(doc, file);
  validate(web);

  const responses = structuredClone(web.components.responses);
  responses.ProjectAgentConversationNotFound.content["application/json"].schema = {
    $ref: "#/components/schemas/ProjectAgentConversationErrorBody",
  };
  assert.throws(
    () => validate({ ...web, components: { ...web.components, responses } }),
    /ProjectAgentConversationNotFoundBody/,
  );

  const create = projectAgentPath + "/conversations";
  for (const [reason, change] of [
    [/missing.*getProjectAgentConversationSource/, (paths) => delete paths[conversationPath + "/turns/{turnId}/sources/{handle}"]],
    [/unexpected private operation/, (paths) => { paths[create].put = paths[create].post; }],
    [/sessionCookie/, (paths) => { paths[conversationPath].get.security.push({}); }],
    [/statuses/, (paths) => delete paths[create].post.responses["202"]],
    [/statuses/, (paths) => delete paths[create].post.responses["413"]],
    [/ProjectAgentConversationNotFound/, (paths) => { paths[create].post.responses["404"] = paths[create].post.responses["403"]; }],
    [/Idempotency-Key/, (paths) => {
      paths[create].post.parameters = paths[create].post.parameters.filter((param) =>
        web.components.parameters[param.$ref?.split("/").at(-1)]?.name !== "Idempotency-Key");
    }],
    [/invalid example/, (paths) => {
      paths[create].post.requestBody.content["application/json"].example.ownerId = "forged";
    }],
    [/stream.*text\/event-stream/, (paths) => {
      delete paths[conversationPath + "/stream"].get.responses["200"].content["text/event-stream"];
    }],
  ]) {
    const paths = structuredClone(web.paths);
    change(paths);
    assert.throws(() => validate({ ...web, paths }), reason);
  }

  for (const [reason, change] of [
    [/refusal reasons/, (schemas) => schemas.ProjectAgentConversationRefusalReason.enum.push("orphan")],
    [/concealment/, (schemas) => {
      schemas.ProjectAgentConversationNotFoundBody.properties.details.properties.reason.enum.push("account_inactive");
    }],
    [/closed object/, (schemas) => { schemas.ProjectAgentWorkSearchRequest.additionalProperties = true; }],
    [/nullable/, (schemas) => {
      schemas.ProjectAgentWorkSearchRequest.properties.cursor =
        { nullable: true, allOf: [{ type: "string" }] };
    }],
  ]) {
    const schemas = structuredClone(web.components.schemas);
    change(schemas);
    assert.throws(() => validate({ ...web, components: { ...web.components, schemas } }), reason);
  }

  const external = { paths: { ["/api/v1/ext" + conversationPath.slice(4)]: {
    get: { operationId: "externalLookup" },
  } } };
  assert.throws(
    () => validateProjectAgentConversationsOpenApiContract(external, "docs/api/external/operations.openapi.yaml"),
    /unexpected private operation/,
  );
});

test("project agent conversations reject untrusted authority, ambiguous updates and invalid boundaries per request", () => {
  const web = readContract("../docs/api/web.openapi.yaml");
  const ajv = addFormats(new Ajv({ strict: false }));
  ajv.addSchema({ components: { schemas: web.components.schemas } }, "web");
  const invalid = {
    searchProjectAgentWork: { limit: 101 },
    previewProjectAgentConversation: { scope: { kind: "completed_attempt", taskId: "task42" } },
    createProjectAgentConversation: { proof: "" },
    cancelProjectAgentConversationTurn: { expectedVersion: "02" },
    searchProjectAgentConversations: { ownerId: "other-user" },
    appendProjectAgentConversationTurn: {
      intent: { kind: "retry", retryOfTurnId: "turn1", expectedVersion: "3", question: "replacement" },
    },
    updateProjectAgentConversation: { action: "delete" },
    previewProjectAgentChange: { action: "vault_edit", base: null },
    confirmProjectAgentChange: { approvedBy: "admin" },
  };
  for (const item of Object.values(web.paths)) {
    for (const operation of Object.values(item)) {
      const id = operation.operationId;
      if (!Object.hasOwn(invalid, id)) continue;
      const media = operation.requestBody.content["application/json"];
      const validate = ajv.getSchema("web" + media.schema.$ref);
      assert.equal(validate({ ...media.example, ...invalid[id] }), false, id);
      delete invalid[id];
    }
  }
  assert.deepEqual(Object.keys(invalid), [], "missing request coverage");
});

test("project agent conversations validate wire data and replay IDs against the subscribed frames", () => {
  const file = "docs/api/async/project-agent-conversations.asyncapi.yaml";
  const stream = readContract("../" + file);
  validateProjectAgentConversationsStreamContract(stream, file);
  for (const [reason, change] of [
    [/channel/, (doc) => { doc.channels = {}; }],
    [/frames/, (doc) => { doc.channels[conversationPath + "/stream"].subscribe.message.oneOf.pop(); }],
    [/fields/, ({ components }) => {
      components.schemas.ConversationChangedFrame.properties.citations = { type: "array" };
    }],
    [/fields/, ({ components }) => {
      components.schemas.ConversationHeartbeatFrame.properties.id = { type: "string" };
    }],
    [/reasons/, ({ components }) => {
      components.schemas.ConversationResetFrame.properties.reason.enum.push("hidden_count");
    }],
    [/SSE example/, ({ components }) => {
      const message = components.messages.ConversationChanged;
      message["x-sse-example"] = message["x-sse-example"].replace(/^id: .+$/m, "id: 00");
    }],
  ]) {
    const invalid = structuredClone(stream);
    change(invalid);
    assert.throws(() => validateProjectAgentConversationsStreamContract(invalid, file), reason);
  }
});

test("project agent conversations require negotiated diagnostics and verified denials for successful smoke", () => {
  const file = "docs/api/supervisor.openapi.yaml";
  const supervisor = readContract("../" + file);
  validateProjectAgentConversationsOpenApiContract(supervisor, file);
  for (const [reason, change] of [
    [/negotiation/, (doc) => {
      doc.paths["/diagnostics"].get.parameters.find((p) => p.name === "X-MAIster-Conversation-Diagnostics").required = true;
    }],
    [/optional/, (doc) => {
      const item = doc.components.schemas.SupervisorDiagnosticsResponse.properties.adapters.items;
      item.properties.smoke.required.push("conversationV1");
    }],
    [/mcpDenied/, (doc) => {
      delete doc.components.schemas.ConversationSmokeV1.oneOf[0].properties.mcpDenied;
    }],
  ]) {
    const invalid = structuredClone(supervisor);
    change(invalid);
    assert.throws(() => validateProjectAgentConversationsOpenApiContract(invalid, file), reason);
  }
});

test("R1-02 Structured Ask declarations use the same public grammar on both HTTP surfaces", () => {
  const input = {
    kind: "structured_ask",
    version: 1,
    sections: [
      {
        title: "Rollout",
        questions: [
          {
            id: "region",
            type: "lookup",
            label: "Region",
            required: true,
            mode: "single",
            source: { kind: "static", options: [{ id: "eu", label: "Europe" }] },
            recommended: "eu",
          },
          { id: "notify", type: "boolean", label: "Notify the owner", required: true },
        ],
      },
    ],
  };
  for (const filename of [
    "../docs/api/web.openapi.yaml",
    "../docs/api/external/operations.openapi.yaml",
  ]) {
    const document = readContract(filename);
    const { StructuredAsk } = document.components.schemas;
    const ajv = new Ajv({ strict: false, validateFormats: false });
    const validate = ajv.compile({ ...StructuredAsk, components: document.components });
    assertValidExample(validate, input);
    assert.equal(validate({ ...input, version: 2 }), false);
    assert.equal(validate({ ...input, visibleWhen: true }), false);
    assert.equal(validate({ ...input, supervisorSessionId: "private" }), false);
  }
});

test("CT-MQ-01 qualified question owners and Run transcript share the v2 media grammar", () => {
  const input = {
    kind: "structured_ask",
    version: 2,
    contextRefs: [{ kind: "workspace_file", path: "README.md" }],
    sections: [{ title: "Review", questions: [
      {
        id: "approve", type: "boolean", label: "Ship?", required: true,
        contextRefs: [{ kind: "hunk", path: "index.ts", startLine: 1, endLine: 5 }],
        attachments: [{ kind: "run_attachment", attachmentId: "30d520b0-52f8-48de-9682-ae3f6ee56d88" }],
      },
      { id: "correction", type: "image", label: "Correction", required: false },
    ] }],
  };
  const web = readContract("../docs/api/web.openapi.yaml");
  const ext = readContract("../docs/api/external/operations.openapi.yaml");
  const grammar = (body) => body.content["application/json"].schema.properties.schema;
  const owners = [
    [web, web.components.schemas.TranscriptStructuredAsk.properties.schema],
    [ext, ext.components.schemas.ExtHitlInboxItem.properties.structuredAsk],
    [ext, ext.components.schemas.ExtHitlRequestDTO.properties.structuredAsk],
    [ext, grammar(ext.paths["/api/v1/ext/flow-node/human-asks"].post.requestBody)],
    [ext, grammar(ext.paths["/api/v1/ext/scratch/human-asks"].post.requestBody)],
  ];
  for (const [document, schema] of owners) {
    const ajv = new Ajv({ strict: false, validateFormats: false });
    const validate = ajv.compile(draft7Schema({ ...schema, components: document.components }));
    assertValidExample(validate, input);
    const invalid = structuredClone(input);
    invalid.sections[0].questions[0].attachments[0].path = "/private/file";
    assert.equal(validate(invalid), false);
  }
});
