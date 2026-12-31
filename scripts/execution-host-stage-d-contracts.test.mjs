import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import Ajv from "ajv";
import addFormats from "ajv-formats";
import YAML from "yaml";
import { connectorCapabilities, intersectOperations, MAX_HOST_OPERATIONS, workloadTokens } from "../runtime/execution-host-profile.ts";
import { parseExecutionHostCapabilities } from "../runtime/structured-ask-capability.ts";
import { COMMAND_KINDS } from "../runtime/command-kinds.ts";
import { canReconcileWorkspaceCommand } from "../runtime/workspace-prepare.ts";
import { registrationRefusals } from "../web/lib/registration-refusal.ts";
import { validateExecutionIsolationContract, validateHostBrowserAuthContract } from "./validate-contracts.mjs";

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

test("isolation edits are accepted only on settings owners and runner creation requires revision zero", () => {
  const web = YAML.parse(read("docs/api/web.openapi.yaml"));
  const ajv = new Ajv({ strict: false, validateFormats: false });
  ajv.addSchema({ components: web.components }, "web");
  const settings = web.paths["/api/admin/execution-isolation"];
  const runners = web.paths["/api/admin/acp-runners"];
  const request = operation => operation.requestBody.content["application/json"].schema;
  const response = operation => operation.responses[200].content["application/json"].schema;
  const validate = schema => ajv.compile({ ...schema, components: web.components });
  const { request: edit, responseAddition } = web["x-execution-isolation-v1"].examples.projectEdit;

  assert.ok(settings?.patch && settings.get, "platform settings must be an active path");
  assert.ok(validate(request(settings.patch))(edit.isolation));
  assert.ok(validate(response(settings.get))(responseAddition.isolation));
  assert.ok(validate(request(web.paths["/api/projects/{slug}/settings"].patch))(edit));
  assert.ok(validate(request(web.paths["/api/admin/acp-runners/{runnerId}"].patch))(edit));
  assert.equal(validate(request(runners.patch))(edit), false);
  const create = validate(request(runners.post));
  const runner = { id: "offline", model: "test", adapter: "codex", provider: { kind: "agent_native" } };
  assert.ok(create({ ...runner, isolation: { ...edit.isolation, expectedRevision: 0 } }));
  assert.equal(create({ ...runner, ...edit }), false);
});

test("designed isolation binds all 19 catalog methods and rejects missing or stale evidence", () => {
  const profile = YAML.parse(read("docs/api/execution-isolation.schema.yaml"));
  const supervisor = YAML.parse(read("docs/api/supervisor.openapi.yaml"));
  const catalog = JSON.parse(read("runtime/execution-host-operations.json"));
  const validate = () => validateExecutionIsolationContract(profile, supervisor, catalog);
  assert.equal(validate(), 19);
  const variants = catalog.additionalWorkloadVariants;
  const create = variants.isolationCreate;
  delete variants.isolationCreate;
  assert.throws(validate, /optional variants/);
  variants.isolationCreate = { ...create, required: true };
  assert.throws(validate, /optional variants/);
  variants.isolationCreate = create;
  const { legacyCreate, protectedCreate: pair, stopConfirmed, noStartConfirmed } = profile["x-examples"];
  const body = pair.response.body;
  const proof = body.isolationApplied;
  legacyCreate.response.body.isolationApplied = proof;
  assert.throws(validate, /unsolicited isolationApplied/);
  delete legacyCreate.response.body.isolationApplied;
  noStartConfirmed.isolationRetirement.executionId = proof.executionId;
  assert.throws(validate, /IsolationRetirement/);
  delete noStartConfirmed.isolationRetirement.executionId;
  for (const [record, key, replacement, error] of [
    [profile["x-operations"].createSession, "catalogMethod", "invented", /createSession.*catalog/],
    [pair.capability, "driverVersion", "changed", /capabilityDigest/],
    [pair.authorityDefinitions[0], "revision", 2, /authorityDigest/],
    [pair.request.payload.isolationIntent.policy.limits, "processes", 127, /policyDigest/],
    [pair.event.payload, "createdByCommandId", proof.executionId, /createdByCommandId/],
    [pair.receipt, "commandId", proof.executionId, /receipt: inconsistent commandId/],
    [pair.receipt, "requestSha256", "b".repeat(64), /receipt: inconsistent requestSha256/],
    [pair.receipt.terminal, "sequence", "43", /receipt terminal: inconsistent sequence/],
    [stopConfirmed.isolationRetirement, "executionId", body.sessionId, /stop: inconsistent executionId/],
  ]) {
    const original = record[key];
    record[key] = replacement;
    assert.throws(validate, error);
    record[key] = original;
  }
  // Strip every copy, including those sharing YAML anchors.
  delete body.isolationApplied;
  delete pair.event.payload.isolationApplied;
  assert.throws(validate, /ProtectedCreateResponse/);
});

test("isolation wire mutations invalidate the intended evidence without changing the original receipt", () => {
  const profile = YAML.parse(read("docs/api/execution-isolation.schema.yaml"));
  const supervisor = YAML.parse(read("docs/api/supervisor.openapi.yaml"));
  const expected = {
    missingAppliedProof: ["reconcile_original", /ProtectedCreateResponse/],
    staleAssignment: ["retain_history_without_binding", /session.created: inconsistent assignmentEpoch/],
    wrongPolicyDigest: ["reconcile_original", /isolationApplied: inconsistent policyDigest/],
    wrongAuthorityDigest: ["reconcile_original", /isolationApplied: inconsistent authorityDigest/],
    changedBoot: ["retain_history_without_binding", /session.created: inconsistent hostBootId/],
    staleLeaseReply: ["reject_transport_reply", /reply: inconsistent generation/],
    unsolicitedProtectedField: ["refuse_before_effect", /CreateSessionCommand/],
    oversizedPolicyLimit: ["refuse_before_effect", /IsolationIntent/],
    lostReply: ["reconcile_original_by_receipt", /ProtectedCreateResponse/],
  };
  const mutations = profile["x-mutations"];
  assert.deepEqual(mutations.map(m => m.name).sort(), Object.keys(expected).sort());
  for (const { name, base, patch, outcome } of mutations) {
    const [action, error] = expected[name];
    assert.equal(outcome, action, name);
    // A JSON round trip separates YAML aliases, as on independent transport deliveries.
    const variant = JSON.parse(JSON.stringify(profile));
    const at = path => path.slice(1).split("/").reduce((obj, key) => {
      assert.ok(Object.hasOwn(obj, key), name);
      return obj[key];
    }, variant);
    const path = base + patch.path;
    const target = at(path.slice(0, path.lastIndexOf("/")));
    const field = path.split("/").at(-1);
    assert.ok(["add", "remove", "replace"].includes(patch.op), name);
    assert.equal(Object.hasOwn(target, field), patch.op !== "add", name);
    if (patch.op === "remove") delete target[field];
    else target[field] = patch.valueFrom ? at(patch.valueFrom) : patch.value;
    assert.deepEqual(variant["x-examples"].protectedCreate.receipt, profile["x-examples"].protectedCreate.receipt, name);
    assert.throws(() => validateExecutionIsolationContract(variant, supervisor), error, name);
  }
});

test("P1-10 published OpenAPI, AsyncAPI, and Stage C schemas accept unmodified production isolation payloads and reject incompatible legacy hybrids", () => {
  const profile = YAML.parse(read("docs/api/execution-isolation.schema.yaml"));
  const supervisor = YAML.parse(read("docs/api/supervisor.openapi.yaml"));
  const asyncEvents = YAML.parse(read("docs/api/async/execution-host-events.asyncapi.yaml"));
  const stageC = YAML.parse(read("docs/api/stage-c-workspace.schema.yaml"));
  const stageCExamples = YAML.parse(read("docs/api/stage-c-workspace-examples.yaml"));

  const supAjv = addFormats(new Ajv({ strict: true, strictRequired: false }));
  supAjv.addVocabulary(["components", "example", "paths", "x-designed-execution-isolation-schema", "x-implementation-status"]);
  supAjv.addSchema({ components: supervisor.components, paths: supervisor.paths }, "sup");

  const asyncAjv = addFormats(new Ajv({ strict: false }));
  asyncAjv.addSchema({ components: asyncEvents.components }, "async");

  const stageCAjv = addFormats(new Ajv({ strict: false }));
  stageCAjv.addSchema(stageC);

  const { legacyCreate, protectedCreate, stopConfirmed } = profile["x-examples"];
  const createReqRef = "sup#/paths/~1sessions/post/requestBody/content/application~1json/schema";
  const createResRef = "sup#/paths/~1sessions/post/responses/201/content/application~1json/schema";

  // Live POST /sessions accepts unmodified legacy and protected requests/responses.
  assert.equal(supAjv.validate(createReqRef, legacyCreate.request), true);
  assert.equal(supAjv.validate(createReqRef, protectedCreate.request), true);
  assert.equal(supAjv.validate(createResRef, legacyCreate.response.body), true);
  assert.equal(supAjv.validate(createResRef, protectedCreate.response.body), true);

  // Legacy schemas stay closed against protected payloads and vice versa.
  assert.equal(supAjv.validate("sup#/components/schemas/CreateSessionCommand", protectedCreate.request), false);
  assert.equal(supAjv.validate("sup#/components/schemas/ProtectedCreateSessionCommand", legacyCreate.request), false);
  assert.equal(supAjv.validate("sup#/components/schemas/StartSessionResponse", protectedCreate.response.body), false);
  assert.equal(supAjv.validate("sup#/components/schemas/ProtectedStartSessionResponse", legacyCreate.response.body), false);

  // Incompatible legacy + protected hybrids fail the live POST /sessions operation schemas.
  assert.equal(supAjv.validate(createResRef, { ...protectedCreate.response.body, pid: 12345 }), false);
  assert.equal(
    supAjv.validate(createResRef, {
      ...legacyCreate.response.body,
      isolationApplied: protectedCreate.response.body.isolationApplied,
    }),
    false,
  );
  assert.equal(
    supAjv.validate(createReqRef, {
      ...legacyCreate.request,
      payload: { ...legacyCreate.request.payload, isolationIntent: {} },
    }),
    false,
  );

  // Unmodified maister.session.created.v2 event validates against both OpenAPI and AsyncAPI.
  assert.equal(supAjv.validate("sup#/components/schemas/RuntimeEventEnvelope", protectedCreate.event), true);
  assert.equal(asyncAjv.validate("async#/components/schemas/RuntimeEventEnvelope", protectedCreate.event), true);

  // Follow-up session routes accept SessionIsolationBinding.
  const binding = {
    version: 1,
    createCommandId: protectedCreate.request.command.id,
    executionId: protectedCreate.response.body.isolationApplied.executionId,
    policyDigest: protectedCreate.request.payload.isolationIntent.policyDigest,
  };
  const baseCommand = (kind) => ({
    command: { id: "4c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f", kind, issuedAt: "2026-12-20T10:00:05.000Z" },
    fence: protectedCreate.request.fence,
  });
  assert.equal(
    supAjv.validate("sup#/components/schemas/PromptCommand", {
      ...baseCommand("session.prompt"),
      payload: { stepId: "plan", prompt: "hello", isolationBinding: binding },
    }),
    true,
  );
  assert.equal(
    supAjv.validate("sup#/components/schemas/SteerCommand", {
      ...baseCommand("session.steer"),
      payload: {
        parentCommandId: "5c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f",
        contentBlocks: [{ type: "text", text: "steer" }],
        isolationBinding: binding,
      },
    }),
    true,
  );
  assert.equal(
    supAjv.validate("sup#/components/schemas/InputCommand", {
      ...baseCommand("session.input"),
      payload: {
        kind: "permission",
        action: "cancel",
        requestId: "6c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f",
        isolationBinding: binding,
      },
    }),
    true,
  );
  assert.equal(
    supAjv.validate("sup#/components/schemas/CheckpointCommand", {
      ...baseCommand("session.checkpoint"),
      payload: { isolationBinding: binding },
    }),
    true,
  );

  // Stage C protected workload payload, result, and receipt retirement validate cleanly.
  const workloadCase = stageCExamples.operationCases.stageCRunWorkload;
  const wsOwner = {
    kind: "workspace_command",
    commandId: workloadCase.request.command.id,
    runId: workloadCase.request.owner.runId,
    assignmentId: workloadCase.request.owner.assignmentId,
    assignmentEpoch: workloadCase.request.owner.assignmentEpoch,
  };
  const wsIntent = {
    ...protectedCreate.request.payload.isolationIntent,
    owner: wsOwner,
  };
  const wsApplied = {
    version: 1,
    policyDigest: wsIntent.policyDigest,
    authorityDigest: wsIntent.authorityDigest,
    owner: wsOwner,
    target: wsIntent.target,
    executionId: protectedCreate.response.body.isolationApplied.executionId,
    driver: "darwin_seatbelt",
    class: "isolated",
    appliedAt: protectedCreate.response.body.isolationApplied.appliedAt,
  };
  const wsRetirement = {
    ...stopConfirmed.isolationRetirement,
    owner: wsOwner,
  };
  assert.equal(
    stageCAjv.validate(`${stageC.$id}#/definitions/WorkloadPayload`, {
      ...workloadCase.request.payload,
      isolationIntent: wsIntent,
    }),
    true,
  );
  assert.equal(
    stageCAjv.validate(`${stageC.$id}#/definitions/WorkloadResult`, {
      ...workloadCase.result,
      isolationApplied: wsApplied,
    }),
    true,
  );
  const receiptCase = stageCExamples.operationCases.stageCGetCommandReceipt;
  assert.equal(
    stageCAjv.validate(`${stageC.$id}#/definitions/WorkspaceCommandReceipt`, {
      ...receiptCase.response,
      isolationRetirement: wsRetirement,
    }),
    true,
  );
});

test("R2-12 published OpenAPI and AsyncAPI schemas match production supervisor Zod shapes, v1/v2 event discrimination, and Web/External task launch options", () => {
  const profile = YAML.parse(read("docs/api/execution-isolation.schema.yaml"));
  const supervisor = YAML.parse(read("docs/api/supervisor.openapi.yaml"));
  const asyncEvents = YAML.parse(read("docs/api/async/execution-host-events.asyncapi.yaml"));
  const web = YAML.parse(read("docs/api/web.openapi.yaml"));
  const ext = YAML.parse(read("docs/api/external/operations.openapi.yaml"));

  const supAjv = addFormats(new Ajv({ strict: true, strictRequired: false }));
  supAjv.addVocabulary(["components", "example", "paths", "x-designed-execution-isolation-schema", "x-implementation-status"]);
  supAjv.addSchema({ components: supervisor.components, paths: supervisor.paths }, "sup");

  const asyncAjv = addFormats(new Ajv({ strict: false }));
  asyncAjv.addSchema({ components: asyncEvents.components }, "async");

  const webAjv = addFormats(new Ajv({ strict: false }));
  webAjv.addSchema({ components: web.components, paths: web.paths }, "web");

  const extAjv = addFormats(new Ajv({ strict: false }));
  extAjv.addSchema({ components: ext.components, paths: ext.paths }, "ext");

  // 1. POST /sessions publishes HTTPS-only X-Maister-Workload-Web-Origin header (R4-15).
  const createParams = supervisor.paths["/sessions"].post.parameters ?? [];
  const webOriginParam = createParams.find(
    (p) => p.in === "header" && p.name === "X-Maister-Workload-Web-Origin",
  );
  assert.ok(
    webOriginParam,
    "POST /sessions must publish X-Maister-Workload-Web-Origin header",
  );
  const webOriginPattern = new RegExp(webOriginParam.schema.pattern);
  assert.equal(webOriginPattern.test("https://maister.example.invalid"), true);
  assert.equal(webOriginPattern.test("http://maister.example.invalid"), false);
  assert.equal(webOriginPattern.test("https://maister.example.invalid/path"), false);

  // 2. Production session.create with autoApprovePermissions:false and empty enforcementProfile.tools.allow:[] validates.
  const { legacyCreate, protectedCreate } = profile["x-examples"];
  const createReqRef = "sup#/paths/~1sessions/post/requestBody/content/application~1json/schema";
  assert.equal(
    supAjv.validate(createReqRef, {
      ...protectedCreate.request,
      payload: {
        ...protectedCreate.request.payload,
        autoApprovePermissions: false,
      },
    }),
    true,
    JSON.stringify(supAjv.errors),
  );
  // R4-15: ProtectedCreateSessionCommand admits maister_facade without command and HTTPS http MCPs,
  // while rejecting command/args on maister_facade, generic stdio servers, and http:// URLs.
  assert.equal(
    supAjv.validate(createReqRef, {
      ...protectedCreate.request,
      payload: {
        ...protectedCreate.request.payload,
        mcpServers: [
          {
            name: "maister",
            platformOrigin: "maister_facade",
            transport: "stdio",
            env: { MAISTER_API_BASE_URL: "https://maister.example.invalid" },
          },
          {
            name: "docs",
            transport: "http",
            url: "https://mcp.example.invalid/mcp",
          },
        ],
      },
    }),
    true,
    JSON.stringify(supAjv.errors),
  );
  assert.equal(
    supAjv.validate(createReqRef, {
      ...protectedCreate.request,
      payload: {
        ...protectedCreate.request.payload,
        mcpServers: [
          {
            name: "maister",
            platformOrigin: "maister_facade",
            transport: "stdio",
            command: "/usr/bin/env",
            env: {},
          },
        ],
      },
    }),
    false,
    "protected maister_facade must reject command",
  );
  assert.equal(
    supAjv.validate(createReqRef, {
      ...protectedCreate.request,
      payload: {
        ...protectedCreate.request.payload,
        mcpServers: [
          {
            name: "docs",
            transport: "http",
            url: "http://mcp.example.invalid/mcp",
          },
        ],
      },
    }),
    false,
    "protected http MCP must require https://",
  );
  assert.equal(
    supAjv.validate(createReqRef, {
      ...protectedCreate.request,
      payload: {
        ...protectedCreate.request.payload,
        mcpServers: [
          {
            name: "custom",
            transport: "stdio",
            command: "/usr/local/bin/mcp",
          },
        ],
      },
    }),
    false,
    "protected session must reject generic stdio MCP",
  );
  assert.equal(
    supAjv.validate(createReqRef, {
      ...legacyCreate.request,
      payload: {
        ...legacyCreate.request.payload,
        autoApprovePermissions: false,
        enforcementProfile: {
          enforcedClasses: ["tools"],
          escalationThreshold: 3,
          tools: { allow: [] },
        },
      },
    }),
    true,
    JSON.stringify(supAjv.errors),
  );

  // 3. SendPromptRequest accepts readOnlyTurn and McpProbeRequest accepts requiredTools.
  assert.equal(
    supAjv.validate("sup#/components/schemas/SendPromptRequest", {
      stepId: "plan",
      prompt: "Inspect safely",
      readOnlyTurn: true,
    }),
    true,
    JSON.stringify(supAjv.errors),
  );
  assert.equal(
    supAjv.validate("sup#/components/schemas/McpProbeRequest", {
      transport: "http",
      url: "https://mcp.example.invalid/mcp",
      requiredTools: ["ask_human"],
    }),
    true,
    JSON.stringify(supAjv.errors),
  );

  // 4. RuntimeEventEnvelope strictly discriminates maister.session.created.v2, maister.session.command.v2 (R4-14), and v1 in BOTH OpenAPI and AsyncAPI.
  const v2Event = protectedCreate.event;
  const v2MissingProof = {
    ...v2Event,
    payload: { ...v2Event.payload },
  };
  delete v2MissingProof.payload.isolationApplied;
  const v2NullSession = { ...v2Event, hostSessionId: null };
  const v1WithProof = { ...v2Event, payloadSchema: "maister.session.created.v1" };
  const v1WithoutProof = {
    ...v2MissingProof,
    payloadSchema: "maister.session.created.v1",
  };
  const validCmdV2Reject = {
    ...v2Event,
    eventId: "22222222-2222-4222-8222-222222222222",
    sequence: "2",
    hostSessionId: null,
    eventType: "session.command",
    payloadSchema: "maister.session.command.v2",
    payload: {
      commandId: protectedCreate.request.command.id,
      kind: "session.create",
      phase: "rejected",
      sourceCommandId: protectedCreate.request.command.id,
      requestSchema: "maister.command.request.v2",
      requestSha256: protectedCreate.receipt.requestSha256,
      terminal: {
        outcomeVersion: 2,
        status: "failed",
        eventId: "22222222-2222-4222-8222-222222222222",
        streamId: v2Event.streamId,
        sequence: "2",
        result: null,
        error: {
          code: "PRECONDITION",
          message: "Protected create refused before process start",
          details: { reason: "isolation_unavailable" },
        },
      },
    },
  };
  const legacyFlatCmdV2 = {
    ...validCmdV2Reject,
    payload: {
      commandId: protectedCreate.request.command.id,
      kind: "session.create",
      phase: "rejected",
      httpStatus: 409,
      requestSha256: protectedCreate.receipt.requestSha256,
      result: null,
      error: { code: "PRECONDITION", message: "Flat legacy payload" },
    },
  };

  for (const [label, ajv, ref] of [
    ["supervisor.openapi", supAjv, "sup#/components/schemas/RuntimeEventEnvelope"],
    ["execution-host-events.asyncapi", asyncAjv, "async#/components/schemas/RuntimeEventEnvelope"],
  ]) {
    assert.equal(ajv.validate(ref, v2Event), true, `${label}: v2 with proof must pass`);
    assert.equal(ajv.validate(ref, v2MissingProof), false, `${label}: v2 without isolationApplied must fail`);
    assert.equal(ajv.validate(ref, v2NullSession), false, `${label}: v2 with null hostSessionId must fail`);
    assert.equal(ajv.validate(ref, v1WithProof), false, `${label}: v1 with isolationApplied must fail`);
    assert.equal(ajv.validate(ref, v1WithoutProof), true, `${label}: v1 without isolationApplied must pass`);
    assert.equal(ajv.validate(ref, validCmdV2Reject), true, `${label}: real session.command.v2 rejection must pass (${JSON.stringify(ajv.errors)})`);
    assert.equal(ajv.validate(ref, legacyFlatCmdV2), false, `${label}: flat v1-style session.command.v2 rejection must fail`);
  }

  // R4-17: Web settings routes expose explicit ExecutionIsolationSettingsError 409 conflict responses.
  const isolationConflict409 = {
    code: "CONFLICT",
    message: "Execution isolation settings have changed",
    details: { reason: "isolation_settings_revision_changed" },
  };
  for (const routeRef of [
    "web#/components/responses/ExecutionIsolationSettingsConflict/content/application~1json/schema",
    "web#/paths/~1api~1admin~1acp-runners/post/responses/409/content/application~1json/schema",
    "web#/paths/~1api~1admin~1acp-runners~1{runnerId}/patch/responses/409/content/application~1json/schema",
    "web#/paths/~1api~1projects~1{slug}~1settings/patch/responses/409/content/application~1json/schema",
  ]) {
    assert.equal(
      webAjv.validate(routeRef, isolationConflict409),
      true,
      `${routeRef}: must accept isolation_settings_revision_changed 409 (${JSON.stringify(webAjv.errors)})`,
    );
  }

  // 5. Web and External TaskLaunchOptions (legacy + V2) accept production host choices, cursor, and isolation preview.
  const isolationPreview = {
    version: 1,
    slots: [
      {
        slotKey: "default",
        class: "legacy",
        eligible: true,
        limitingLayer: null,
        reason: null,
        action: null,
      },
    ],
  };
  const legacyOptionsPayload = {
    taskId: "task-1",
    taskRevision: 2,
    settingsToken: "a".repeat(64),
    qualification: null,
    activeLaunch: null,
    target: null,
    executionHostOptions: {
      defaultExecutionHostId: "host-1",
      hosts: [{ id: "host-1", displayName: "Primary Host" }],
    },
    enrolledChoices: [{ id: "host-2", displayName: "Enrolled Mac" }],
    enrolledChoicesCursor: "cursor-token-1",
    isolation: isolationPreview,
  };
  const v2OptionsPayload = {
    taskId: "task-1",
    taskRevision: 2,
    targetRevision: 0,
    settingsToken: "a".repeat(64),
    placement: { kind: "anyEligible" },
    isolation: isolationPreview,
  };

  assert.equal(
    webAjv.validate("web#/components/schemas/TaskLaunchOptions", legacyOptionsPayload),
    true,
    JSON.stringify(webAjv.errors),
  );
  assert.equal(
    webAjv.validate("web#/components/schemas/TaskLaunchOptionsV2", v2OptionsPayload),
    true,
    JSON.stringify(webAjv.errors),
  );
  assert.equal(
    extAjv.validate("ext#/components/schemas/TaskLaunchOptions", legacyOptionsPayload),
    true,
    JSON.stringify(extAjv.errors),
  );
  assert.equal(
    extAjv.validate(
      "ext#/paths/~1api~1v1~1ext~1task-launch-intents~1options/get/responses/200/content/application~1vnd.maister.task-launch.v2+json/schema",
      v2OptionsPayload,
    ),
    true,
    JSON.stringify(extAjv.errors),
  );
  const { targetRevision, ...missingTarget } = v2OptionsPayload;
  for (const [api, validator] of [["web", webAjv], ["ext", extAjv]]) {
    const schema = `${api}#/components/schemas/TaskLaunchOptionsV2`;
    assert.equal(validator.validate(schema, missingTarget), false);
    assert.equal(validator.validate(schema, { ...missingTarget, targetRevision: targetRevision - 1 }), false);
  }
});

test("remote project design keeps one closed profile separate from live Stage D operations", () => {
  const profile = "remote-project-execution.schema.yaml";
  for (const file of [
    "web.openapi", "supervisor.openapi", "execution-host-channel.openapi",
    "external/operations.openapi", "async/execution-host-channel.asyncapi",
    "async/execution-host-events.asyncapi", "async/execution-host-project-settings.asyncapi",
    "async/execution-host-inventory.asyncapi", "async/web-runs.asyncapi",
  ]) {
    const contract = YAML.parse(read("docs/api/" + file + ".yaml"));
    assert.equal(contract["x-designed-remote-project-profile"], file.includes("/") ? "../" + profile : profile, file);
  }
  const spec = YAML.parse(read("docs/api/" + profile));
  const ajv = addFormats(new Ajv({ strict: false }));
  const isolation = YAML.parse(read("docs/api/execution-isolation.schema.yaml"));
  ajv.addSchema(isolation, new URL("execution-isolation.schema.yaml", spec.$id).href);
  ajv.addSchema(spec);
  const check = (name, value) => ajv.validate(spec.$id + "#/definitions/" + name, value);
  const operationsByName = spec["x-operations"];
  assert.equal(operationsByName.reviewConsent?.method, "GET");
  for (const name of ["reviewConsent", "consent"]) {
    assert.equal(operationsByName[name].authority, "personal-owner");
    assert.equal(operationsByName[name].response, "ConsentReview");
  }
  const ownerView = spec["x-examples"].ConsentReview;
  const { intentId, previewRevision, locatorDigest, consentEpoch } = ownerView;
  assert.ok(check("Consent", { intentId, previewRevision, locatorDigest, consentEpoch, decision: "grant" }));
  assert.equal(check("ConsentReview", { ...ownerView, preview: spec["x-examples"].Preview }), false);
  assert.equal(check("ConsentReview", { ...ownerView, scope: "execute" }), false);
  assert.equal(check("ConsentReview", { ...ownerView, previewRevision: 0 }), false);
  assert.equal(check("ConsentReview", { ...ownerView, locatorDigest: undefined }), false);
  for (const field of ["actorName", "actorEmail", "hostLabel"])
    assert.equal(check("ConsentReview", { ...ownerView, [field]: undefined }), false);
  for (const decision of ["declined", "revoked", "expired", "committed", "cancelled"]) {
    assert.ok(check("ConsentReview", { decision }));
    assert.equal(check("ConsentReview", { decision, locator: ownerView.locator }), false);
  }
  const web = YAML.parse(read("docs/api/web.openapi.yaml"));
  const refusal = web.components.schemas.RegistrationRefusal;
  assert.deepEqual(refusal.properties.reason.enum.toSorted(), Object.keys(registrationRefusals).sort());
  for (const [reason, { status }] of Object.entries(registrationRefusals)) {
    assert.ok(spec["x-errors"].some(e => e.reason === reason && e.status === status), reason);
    assert.ok(refusal.properties.status.enum.includes(status), reason);
  }
  for (const [path, resource] of Object.entries(web.paths)) {
    if (!path.startsWith("/api/projects/registrations")) continue;
    for (const [method, operation] of Object.entries(resource)) {
      if (method === "parameters") continue;
      for (const status of method === "post" ? [401, 403, 413, 429] : [401, 403])
        assert.equal(operation.responses[status]?.$ref, "#/components/responses/RegistrationRefusal", path);
    }
  }
  const taxonomy = read("docs/error-taxonomy.md");
  for (const [name, operation] of Object.entries(spec["x-operations"])) {
    for (const field of ["request", "response"]) {
      const schema = operation[field];
      if (!schema) continue;
      const example = spec["x-examples"][schema];
      assert.ok(example, name + " missing " + field);
      assert.ok(check(schema, example), name + " " + ajv.errorsText());
      assert.equal(check(schema, { ...example, token: "forbidden" }), false, name);
    }
  }
  for (const error of spec["x-errors"]) {
    assert.ok(check("Failure", error));
    assert.equal(check("Failure", { ...error, secret: "forbidden" }), false);
    assert.ok(taxonomy.includes("`" + error.reason + "`"));
    assert.equal(check("Failure", { ...error, status: 200 }), false);
  }
  const examples = spec["x-examples"];
  for (const schema of [...Object.values(spec["x-run-fragments"]), ...Object.values(spec["x-events"])]) {
    const value = examples[schema];
    assert.ok(check(schema, value), schema + " " + ajv.errorsText());
    assert.equal(check(schema, { ...value, rawPath: "private" }), false, schema);
  }
  assert.equal(check("Receipt", { ...examples.Receipt, phase: "completed" }), false);
  assert.equal(check("Intent", { ...examples.Intent, state: "cancelled" }), false);
  assert.equal(check("Preview", { ...examples.Preview, manifestState: "absent" }), false);
  assert.equal(check("Register", { ...examples.Register, repoPath: "." }), false);
  assert.equal(check("Register", { ...examples.Register, slug: "Not_Kebab" }), false);
  assert.equal(check("Register", { ...examples.Register, taskKey: "fixture" }), false);
  assert.equal(check("Browse", { ...examples.Browse, sourceRevision: "0" }), true);
  for (const sourceRevision of [0, "00", "-1", "9223372036854775808"]) {
    assert.equal(check("Browse", { ...examples.Browse, sourceRevision }), false);
  }
  assert.equal(check("Browse", { ...examples.Browse, grantRevision: "0" }), false);
  const dirty = { ...examples.Recovery, action: "dirty_resolution", choice: "discard",
    expectedHead: "a".repeat(40), indexDigest: "b".repeat(64) };
  assert.equal(check("Workspace", { ...examples.Workspace, recovery: dirty }), true);
  assert.equal(check("Workspace", { ...examples.Workspace, recovery: { ...dirty, choice: "unknown" } }), false);
  assert.equal(check("Workspace", { ...examples.Workspace, recovery: examples.Recovery }), false);
  assert.equal(check("Restore", { ...examples.Restore, recovery: examples.Recovery }), false);
  for (const schema of ["Workspace", "Restore"]) {
    const recovery = schema === "Workspace" ? { ...examples.Recovery, action: "gate_chat_baseline",
      expectedHead: dirty.expectedHead, indexDigest: dirty.indexDigest } : examples.Recovery;
    if (schema === "Workspace") {
      for (const key of ["expectedHead", "indexDigest"]) {
        assert.equal(check("Recovery", { ...recovery, [key]: undefined }), false);
        assert.equal(check("Recovery", { ...examples.Recovery, [key]: recovery[key] }), false);
      }
      assert.equal(check("Recovery", { ...recovery, choice: "discard" }), false);
    }
    const command = { ...examples[schema], recovery };
    delete command.policy;
    assert.equal(check(schema, { ...command, recovery: { ...recovery, action:
      schema === "Workspace" ? "gate_chat_rollback" : "gate_chat_baseline" } }), false);
    assert.equal(check(schema, command), true);
    if (schema === "Restore")
      assert.ok(check(schema, { ...command, recovery: { ...recovery, action: "gate_chat_rollback" } }));
    assert.equal(check(schema, { ...command, recovery: { ...recovery, fence: 0 } }), false);
    assert.equal(check(schema, { ...command, recovery: { ...recovery, expectedTree: undefined } }), false);
    assert.equal(check(schema, { ...command, recovery: { ...recovery, action: "unclaimed" } }), false);
  }
  for (const locator of ["file:///etc", "file:/etc/passwd", "file:relative", "C:/Windows",
    "C:\\Users\\x", "ext::sh", "https://user@host/repo", "https://host/a\\b", "host:relative",
    "ssh://user:password@host/repo", "https://host/repo#fragment", "git@host:repo?query"]) {
    assert.equal(check("Inspection", { ...examples.Inspection, locator }), false, locator);
  }
  for (const locator of ["git@host:team/repo.git", "ssh://git@host:22/repo", "https://host/" + "a".repeat(4083)]) {
    assert.ok(check("Locator", locator), locator);
  }
  assert.equal(check("Locator", "https://host/" + "a".repeat(4084)), false);
  for (const [schema, key, length] of [
    ["Blob", "path", 1024], ["Browse", "cursor", 512], ["Page", "cursor", 512], ["Diff", "path", 1024],
    ["Preview", "ref", 512], ["Push", "ref", 512], ["Publish", "base", 512],
    ["Range", "etag", 512],
  ]) {
    assert.ok(check(schema, { ...examples[schema], [key]: "a".repeat(length) }), schema);
    assert.equal(check(schema, { ...examples[schema], [key]: "a".repeat(length + 1) }), false, schema);
  }
  for (const schema of ["Checks", "Observation"]) {
    for (const key of ["ref", "baseRef"]) {
      const branch = "refs/heads/" + "a".repeat(255);
      assert.ok(check(schema, { ...examples[schema], [key]: branch }), schema);
      for (const invalid of ["main", branch + "b", "refs/tags/main", "refs/heads/-invalid"]) {
        assert.equal(check(schema, { ...examples[schema], [key]: invalid }), false, schema);
      }
    }
  }
  const defaults = { ...examples.Register, manifestDecision: "defaults" };
  assert.equal(check("Register", defaults), false);
  assert.ok(check("Register", { ...defaults, name: "Fixture" }));
  const { preview, ...intent } = examples.Intent;
  assert.equal(check("Intent", { ...intent, state: "committed" }), false);
  const committed = { ...intent, state: "committed", committedProjectId: "project", projectSlug: "project", binding: "pending" };
  assert.ok(check("Intent", committed));
  assert.equal(check("Intent", { ...committed, manifestName: "private" }), false);
  assert.equal(check("Intent", { ...committed, binding: "revoked" }), false);
  assert.equal(check("Intent", { ...intent, state: "committed", committedProjectId: "project" }), false);
  assert.equal(check("Intent", { ...intent, state: "pending_consent", consentRequired: false }), false);
  assert.equal(check("Intent", { ...examples.Intent, committedProjectId: "project" }), false);
  assert.equal(check("Intent", { ...intent, state: "failed" }), false);
  assert.ok(check("Intent", { ...intent, state: "failed", errorCode: "CONFIG", errorReason: "source_manifest_invalid" }));
  assert.equal(check("Intent", { ...intent, state: "failed", errorCode: "CONFIG", errorReason: "private value" }), false);
  const { branch, ...baseRemote } = examples.Remote;
  const remote = { ...baseRemote, remoteId: "mirror", snapshot: "a".repeat(64) };
  const add = { ...remote, branch, action: "add", expectedHead: null, locator: examples.Inspection.locator };
  assert.ok(check("Remote", add));
  for (const invalid of [{ expectedHead: examples.Remote.expectedHead }, { snapshot: undefined }, { remoteId: "origin" }, { branch: undefined }])
    assert.equal(check("Remote", { ...add, ...invalid }), false);
  assert.equal(check("Remote", { ...remote, branch, action: "replace" }), false);
  assert.equal(check("Remote", { ...remote, action: "push" }), false);
  assert.equal(check("Remote", { ...remote, remoteId: "origin", action: "remove", branch }), false);
  assert.ok(check("Remote", { ...remote, action: "upstream", branch, upstream: "refs/heads/main" }));
  assert.ok(check("Remote", { ...remote, action: "push", branch, expectedHead: null }));
  assert.ok(check("Remote", { ...examples.Remote, action: "inspect" }));
  for (const field of ["physicalKey", "packageId", "memberId"]) {
    assert.equal(check("Setup", { ...examples.Setup, [field]: undefined }), false);
  }
  assert.equal(check("EnvRefProbe", { ...examples.EnvRefProbe, operationId: examples.Remote.operationId }), false);
  assert.equal(check("EnvRefProbe", { ...examples.EnvRefProbe, envRefNames: ["FOO", "FOO"] }), false);
  assert.equal(check("Presence", { ...examples.Presence, present: { FOO: "value" } }), false);
  assert.equal(check("McpProbe", { ...examples.McpProbe, bindingId: undefined }), false);
  for (const ordinal of [0, 29, -1, 30]) {
    assert.equal(check("Block", { type: "workspace_file_ref", relativePath: "file", ordinal }), ordinal >= 0 && ordinal <= 29);
  }
  for (const type of ["resource", "resource_link"]) assert.equal(check("Block", { type, uri: "file:///tmp" }), false);
  assert.equal(check("ChangeSummary", { ...examples.ChangeSummary, base: undefined }), false);
  assert.equal(check("ChangeSummary", { ...examples.ChangeSummary, checkpointId: examples.Remote.operationId }), false);
  assert.equal(check("WorkspaceBase", { ...examples.WorkspaceBase, base: "HEAD" }), false);
  for (const method of ["getWorkspaceReviewFingerprint", "getWorkspaceRepositoryFiles", "getWorkspaceChangeSummary",
    "getWorkspaceChangePreview", "getWorkspaceFileMedia", "getWorkspacePublicationTarget", "getWorkspacePullRequest"]) {
    assert.ok(spec["x-run-fragments"][method], method);
  }
  assert.equal(check("ChangePreview", { ...examples.ChangePreview, mode: "file" }), false);
  const transfer = spec["x-project-transfer"];
  assert.equal(transfer.toHost.method, "GET");
  assert.equal(transfer.fromHost.method, "PUT");
  assert.ok(check(transfer.offer, examples.TransferWindow));
  for (const [schema, field] of [["Preview", "manifest"], ["Page", "entries"], ["Commit", "projection"],
    ["Models", "models"], ["Observation", "proof"], ["Receipt", "result"]]) {
    assert.equal(spec.definitions[schema].properties[field].$ref, "#/definitions/ProjectObject");
  }
  const { ticketId, objectId, etag, generation, representation, byteLength } = examples.Range;
  const next = { ...examples.Blob, offset: 1024, objectId, etag, generation, representation, byteLength };
  assert.equal(check("Blob", { ...examples.Blob, representation: undefined }), true);
  assert.ok(check("Blob", next));
  for (const field of ["objectId", "etag", "generation", "representation", "byteLength"]) {
    assert.equal(check("Blob", { ...next, [field]: undefined }), false, field);
    assert.equal(check("Range", { ...examples.Range, [field]: undefined }), false, field);
  }
  const emptyDigest = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const empty = { objectId, etag, generation, offset: 0, length: 0, byteLength: 0,
    representation: emptyDigest, sha256: emptyDigest };
  assert.ok(check("Range", empty));
  assert.equal(check("Range", { ...empty, ticketId }), false);
  assert.equal(check("Range", { ...empty, sha256: representation }), false);
  assert.equal(check("Range", { ...examples.Range, ticketId: undefined }), false);
  assert.equal(check("Range", { ...examples.Range, length: 0 }), false);
  assert.equal(check("ProjectObject", { ...preview.manifest, byteLength: 8388609 }), false);
  assert.equal(check("ProjectObject", { ...preview.manifest, byteLength: -1 }), false);
  assert.equal(check("TransferWindow", { ...examples.TransferWindow, length: 8388609 }), false);
  assert.equal(check("TransferWindow", { ...examples.TransferWindow, runId: "synthetic" }), false);
  for (const [schema, field] of [["Publish", "priorHead"], ["Push", "expectedRemote"]]) {
    assert.equal(check(schema, { ...examples[schema], [field]: null }), true);
    assert.equal(check(schema, { ...examples[schema], [field]: undefined }), false);
  }
  for (const [disposition, witness] of [
    ["archive", { retainedCommit: "a".repeat(40), retainedRef: "refs/maister/archive/1" }],
    ["clean_verified", { baseline: "b".repeat(40) }],
    ["empty_verified", { empty: true }],
  ]) {
    const preserve = { ...examples.Preserve, disposition };
    assert.ok(check("Preserve", preserve));
    const result = { ...preserve, dispositionId: examples.Release.dispositionId, proof: "a".repeat(64) };
    assert.equal(check("PreserveResult", result), false);
    assert.ok(check("PreserveResult", { ...result, ...witness }));
    assert.ok(check("Release", result));
    assert.equal(check("Release", { ...result, dispositionId: "saved" }), false);
    assert.equal(check("PreserveResult", { ...result, ...witness, dispositionId: "saved" }), false);
    assert.equal(check("Release", preserve), false);
  }
  assert.equal(check("ReleaseResult", { ...examples.ReleaseResult, removed: false }), false);
  assert.equal(check("AnswerFiles", { answerFiles: [] }), false);
  assert.equal(check("AnswerFiles", examples.AnswerFiles), true);
  assert.equal(check("AnswerFiles", { answerFiles: [{ ...examples.AnswerFiles.answerFiles[0], alias: "bad" }] }), false);
  const { operations } = JSON.parse(read("runtime/execution-host-operations.json"));
  const proposed = Object.keys(spec["x-operations"]).filter((name) => spec["x-operations"][name].scope === "project");
  assert.equal(proposed.length, 18);
  assert.equal(operationsByName.settleProjectOperation.method, "POST");
  assert.equal(operations.settleProjectOperation.outcome, "reconcileReceipt");
  assert.equal(check("Settlement", { ...examples.Settlement, purpose: "run" }), false);
  // Conservative union includes even direct-only methods and connector-only offers.
  const capabilities = [...workloadTokens, ...Object.values(connectorCapabilities)];
  assert.equal(new Set(capabilities).size, capabilities.length);
  const supervisor = YAML.parse(read("docs/api/supervisor.openapi.yaml"));
  const repositoryMethods = ["listRepositoryTree", "readRepositoryHistory", "readRepositoryDiff", "readRepositoryBlob"];
  assert.equal(check("Tree", { ...examples.Tree, path: "file" }), false);
  assert.equal(check("Browse", examples.Tree), false);
  for (const method of repositoryMethods) {
    const route = operationsByName[method];
    const endpoint = supervisor.paths[route.path].post;
    assert.equal(endpoint.operationId, method);
    assert.equal(operations[method].authority, "approvedSource");
    assert.equal(endpoint.requestBody.content["application/json"].schema["x-json-schema"], profile + "#/definitions/" + route.request);
    assert.equal(endpoint.responses[200].content["application/json"].schema["x-json-schema"], profile + "#/definitions/" + route.response);
  }
  for (const method of ["transferProjectWindow", "inspectRegistrationSource", ...repositoryMethods]) {
    const profile = [method, "project.remote-source.v1"];
    assert.deepEqual(intersectOperations(profile, profile), profile);
    assert.deepEqual(intersectOperations(profile, [method]), []);
    assert.deepEqual(intersectOperations(profile, [profile[1]]), []);
  }
  const offers = new Set([...Object.keys(operations), ...proposed, ...spec["x-variants"], ...capabilities,
    "acknowledgeRuntimeEvents", "applyProjectBinding", "checkProjectRunner"]);
  assert.ok(offers.has("workspace.git.recovery.v1"));
  assert.ok(workloadTokens.includes("workspace.git.recovery.v1"));
  assert.ok(spec["x-variants"].includes("workspace.artifacts.v1"));
  assert.ok(spec["x-variants"].includes("project.dependency-setup.v1"));
  assert.ok(workloadTokens.includes("project.dependency-setup.v1"));
  assert.equal(spec["x-variants"].length, 12);
  assert.ok(offers.size <= MAX_HOST_OPERATIONS, "profile exceeds 128 tokens");
  const direct = Object.keys(operations).filter((key) => operations[key].profile === "directOnly");
  const preserved = direct.filter((key) => key.includes("Stand") || key === "writeSharedMedia");
  assert.deepEqual(spec["x-remain-direct-only"], ["writeSharedMedia", "*Stand*"]);
  assert.deepEqual(spec["x-transition-from-direct-only"].toSorted(),
    direct.filter((key) => !preserved.includes(key)).toSorted());
});

function hostBrowserContracts() {
  return [
    YAML.parse(read("docs/api/execution-host-channel.openapi.yaml")),
    YAML.parse(read("docs/api/web.openapi.yaml")),
    YAML.parse(read("docs/api/async/execution-host-browser-authorization.asyncapi.yaml")),
    read("docs/error-taxonomy.md"),
  ];
}

test("CT-HBA-12 browser authorization has closed request shapes and advertises protocol negotiation", () => {
  const contracts = hostBrowserContracts();
  assert.doesNotThrow(() => validateHostBrowserAuthContract(...contracts));
  contracts[0].components.schemas.HostBrowserOptionsRequest.additionalProperties = true;
  assert.throws(() => validateHostBrowserAuthContract(...contracts), /closed object/);
  contracts[0].components.schemas.HostBrowserOptionsRequest.additionalProperties = false;
  const review = contracts[1].paths["/api/me/host-authorization/review"].post;
  const fetchSite = review.parameters.find(({ name }) => name === "Sec-Fetch-Site");
  fetchSite.required = false;
  assert.throws(() => validateHostBrowserAuthContract(...contracts), /requires Sec-Fetch-Site/);
  fetchSite.required = true;
  const session = review.parameters.find(({ name }) => name === "X-Maister-Review-Session");
  session.required = false;
  assert.throws(() => validateHostBrowserAuthContract(...contracts), /review session/);
  session.required = true;
  const key = contracts[0].components.schemas.HostBrowserCancelRequest.properties.hostKey;
  const pattern = key.pattern;
  key.pattern = "^[A-Za-z0-9_-]{1,128}$";
  assert.throws(() => validateHostBrowserAuthContract(...contracts), /machine proof/);
  key.pattern = pattern;
  delete contracts[1].components.responses.HostBrowser410.headers["Cache-Control"];
  assert.throws(() => validateHostBrowserAuthContract(...contracts), /private no-store/);
});

test("CT-EDGE-HBA-10 browser authorization event frames reject sensitive fields and heartbeat ids", () => {
  const contracts = hostBrowserContracts();
  const event = contracts[2].components.schemas.HostAuthorizationState;
  event.properties.decisionNonce = { type: "string" };
  assert.throws(() => validateHostBrowserAuthContract(...contracts), /unexpected event field/);
  delete event.properties.decisionNonce;
  const variants = event.oneOf;
  delete event.oneOf;
  assert.throws(() => validateHostBrowserAuthContract(...contracts), /connection evidence/);
  event.oneOf = variants;
  const stream = contracts[2].channels["/api/me/host-authorization/stream"];
  const original = stream.subscribe.message.oneOf[0].payload;
  stream.subscribe.message.oneOf[0].payload = {
    ...event,
    properties: { ...event.properties, userCode: { type: "string" } },
  };
  assert.throws(() => validateHostBrowserAuthContract(...contracts), /unexpected event field/);
  stream.subscribe.message.oneOf[0].payload = original;
  contracts[2].channels["/api/me/host-authorization/stream"]["x-sse-heartbeat"].id = "1";
  assert.throws(() => validateHostBrowserAuthContract(...contracts), /heartbeat/);
});

test("task launch lifecycle keeps settlement and authorized discovery in a separate media type", () => {
  const doc = YAML.parse(read("docs/api/web.openapi.yaml"));
  const media = "application/vnd.maister.task-launch.lifecycle.v1+json";
  const status = doc.paths["/api/task-launch-intents/{intentId}"].get.responses["200"].content;
  const options = doc.paths["/api/task-launch-intents/options"].get.responses["200"].content;
  const components = { schemas: {
    TaskLaunchLifecycleV1: doc.components.schemas.TaskLaunchLifecycleV1,
    TaskLaunchReceiptV2: doc.components.schemas.TaskLaunchReceiptV2,
    TaskLaunchPlacementV2: doc.components.schemas.TaskLaunchPlacementV2,
  } };
  assert.equal(options[media].schema.$ref, "#/components/schemas/TaskLaunchLifecycleOptionsV1");
  const ajv = addFormats(new Ajv({ strict: false }));
  const validate = ajv.compile({ ...status[media].schema, components });
  const validateLegacy = ajv.compile({ ...status["application/vnd.maister.task-launch.v2+json"].schema, components });
  const receipt = {
    schemaVersion: 2, requestId: "request", intentId: "request", stateVersion: 5, kind: "bound",
    acceptedAt: "2026-12-02T10:00:00Z", settingsDigest: "a".repeat(64), placement: { kind: "anyEligible" },
    runId: null, actualExecutionHostId: "supervisor",
  };
  const lifecycle = {
    schemaVersion: 1, receipt, source: { requestedRef: "main", deadline: "2026-12-02T10:10:00Z" },
    settlement: { originalRunId: "removed-run", runId: null, terminalOutcome: "Done" },
  };
  assert.equal(validate(lifecycle), true, JSON.stringify(validate.errors));
  assert.equal(validate({ ...lifecycle, settlement: { runId: null, terminalOutcome: "Done" } }), false);
  assert.equal(validateLegacy(receipt), true, JSON.stringify(validateLegacy.errors));
  assert.equal(validateLegacy(lifecycle), false);
});

test("Stage D inventory covers the complete direct transport and marks operations without outbound delivery", () => {
  const { operations } = JSON.parse(read("runtime/execution-host-operations.json"));
  const direct = read("web/lib/execution-host/contracts.ts")
    .split("export interface ExecutionHostTransport {")[1]
    .split("\n}")[0];
  const methods = [...direct.matchAll(/^  (\w+)\??\(/gm)].map((entry) => entry[1]);
  assert.deepEqual(Object.keys(operations).sort(), methods.sort());
  const directOnly = new Set([
    "writeSharedMedia",
  ]);
  for (const [name, operation] of Object.entries(operations)) {
    assert.ok(operation.authority && operation.owner);
    assert.equal(operation.profile === "directOnly", (/Stand/.test(name) || directOnly.has(name)));
  }
});

test("Stage D machine HTTP and WSS use the same direction-specific frames", () => {
  const http = YAML.parse(read("docs/api/execution-host-channel.openapi.yaml"));
  const socket = YAML.parse(read("docs/api/async/execution-host-channel.asyncapi.yaml"));
  const shared = JSON.parse(read("runtime/execution-host-channel.schema.json"));
  assert.deepEqual(socket.components.schemas, shared);
  for (const [name, schema] of Object.entries(socket.components.schemas)) {
    assert.deepEqual(http.components.schemas[name], schema, name);
  }

  const { ReceiveResponse, SendRequest } = http.components.schemas;
  const channel = socket.channels["/api/execution-host/v1/channel"];
  assert.deepEqual(ReceiveResponse.properties.frames.items, channel.subscribe.message.payload);
  assert.deepEqual(SendRequest.properties.frames.items, channel.publish.message.payload);
  const upgrade = http.paths["/api/execution-host/v1/channel"].get;
  assert.ok(upgrade.parameters.some((parameter) =>
    parameter.name === "Sec-WebSocket-Protocol" && parameter.required &&
    parameter.schema.enum.includes("maister.execution-host.v1")));
});

test("Stage D v2 launch contract keeps source-pending fields distinct from frozen acceptance", () => {
  const ajv = addFormats(new Ajv({ strict: false }));
  const shared = JSON.parse(read("runtime/task-launch-v2.schema.json"));
  const legacy = JSON.parse(read("runtime/task-launch-inputs.schema.json"));
  const legacyLaunch = ajv.compile(legacy.launch);
  const stageDLaunch = ajv.compile(shared.launch);
  const launch = {
    taskId: "task",
    expectedTaskRevision: 1,
    expectedSettingsToken: "settings-v1",
    flowId: "flow",
  };
  assert.equal(legacyLaunch({ ...launch, executionHostId: "legacy-pin" }), true);
  assert.equal(legacyLaunch({ ...launch, placement: { kind: "anyEligible" } }), false);
  assert.equal(stageDLaunch({ ...launch, placement: { kind: "anyEligible" } }), true);
  assert.equal(stageDLaunch({ ...launch, placement: { kind: "pinned" } }), false);
  assert.equal(stageDLaunch({ ...launch, placement: { kind: "anyEligible" }, executionHostId: "legacy-pin" }), false);
  for (const path of ["docs/api/web.openapi.yaml", "docs/api/external/operations.openapi.yaml"]) {
    const doc = YAML.parse(read(path));
    const pathPrefix = path.includes("/external/") ? "/api/v1/ext" : "/api";
    const launches = `${pathPrefix}/task-launch-intents`;
    assert.ok(doc.paths[launches].post.requestBody.content[shared.receiptMediaType]);
    assert.ok(doc.paths[`${launches}/{intentId}`].get.responses["406"]);
    assert.deepEqual(doc.components.schemas.TaskLaunchPlacementV2, shared.placement);
    const documentedDetails = doc.components.schemas.TaskLaunchReceiptV2.oneOf
      .map(({ properties }) => properties.readinessDetail);
    const sharedDetails = shared.receipt.oneOf.map(({ properties }) => properties.readinessDetail);
    assert.deepEqual(documentedDetails, sharedDetails);
    const validate = ajv.compile({
      $ref: "#/components/schemas/TaskLaunchReceiptV2",
      components: { schemas: { TaskLaunchReceiptV2: doc.components.schemas.TaskLaunchReceiptV2 } },
    });
    const pending = {
      schemaVersion: 2,
      requestId: "request",
      stateVersion: 1,
      kind: "pendingSource",
      requestedAt: "2026-12-02T10:00:00Z",
      deadline: "2026-12-02T10:10:00Z",
      placement: { kind: "anyEligible" },
      requestedRef: "main",
      reason: "waiting_for_source_verification",
    };
    assert.equal(validate(pending), true, JSON.stringify(validate.errors));
    assert.equal(validate({ ...pending, settingsDigest: "0".repeat(64) }), false);
    assert.equal(validate({ ...pending, intentId: pending.requestId }), false);
    assert.equal(validate({ ...pending, runId: null }), false);
    assert.equal(validate({ ...pending, kind: "accepted" }), false);
    const accepted = {
      schemaVersion: 2, requestId: "request", stateVersion: 2, kind: "accepted",
      intentId: "request", acceptedAt: pending.requestedAt, settingsDigest: "0".repeat(64),
      placement: pending.placement, runId: null, actualExecutionHostId: null,
      queueReason: "launch_runner_readiness_required", readinessDetail: "runner_smoke_required",
    };
    const { readinessDetail, ...placed } = accepted;
    const bound = { ...placed, kind: "bound", actualExecutionHostId: "host" };
    for (const contract of [validate, ajv.compile(shared.receipt)]) {
      for (const receipt of [pending, accepted, bound])
        assert.equal(contract(receipt), true, JSON.stringify(contract.errors));
      for (const receipt of [placed, bound])
        assert.equal(contract({ ...receipt, queueReason: "launch_attachment_capacity_wait" }), true, JSON.stringify(contract.errors));
      assert.equal(contract({ ...accepted, queueReason: "unknown" }), false);
      assert.equal(contract({ ...bound, readinessDetail }), false);
    }
  }
});

test("IT-SID-12 & IT-EDGE-SID-10: nginx Scratch cutover, deploy separation, and mixed-version compatibility contracts", () => {
  const nginx = read("deploy/maister-web.nginx.conf");

  // Only launch and message ingestion accept the multipart budget.
  const uploadRoutes = [...nginx.matchAll(/location\s+([^{]+?)\s*\{([^}]*)\}/g)]
    .filter(([, , body]) => /client_max_body_size\s+101m;/.test(body));
  assert.deepEqual(uploadRoutes.map(([, path]) => path).sort(), [
    "= /api/scratch-runs",
    "~ ^/api/scratch-runs/[^/]+/messages$",
  ]);

  // 1. Anchored /api/scratch-runs and /api/scratch-runs/<id>/messages blocks allow 101m multipart uploads
  //    and disable buffering without widening limits across other /api/scratch-runs/* JSON routes.
  const assertAnchoredScratchBlock = (source, label, pattern, routeName) => {
    const match = source.match(pattern);
    assert.ok(match, `${label} must define an anchored \`${routeName}\` block`);
    const block = match[1];
    assert.match(block, /proxy_pass\s+http:\/\/127\.0\.0\.1:3000;/);
    assert.match(block, /proxy_http_version\s+1\.1;/);
    assert.match(block, /proxy_set_header\s+Host\s+\$host;/);
    assert.match(block, /proxy_set_header\s+X-Real-IP\s+\$remote_addr;/);
    assert.match(block, /proxy_set_header\s+X-Forwarded-For\s+\$proxy_add_x_forwarded_for;/);
    assert.match(block, /proxy_set_header\s+X-Forwarded-Proto\s+\$scheme;/);
    assert.match(block, /proxy_set_header\s+Connection\s+"";/);
    assert.match(block, /proxy_request_buffering\s+off;/);
    assert.match(block, /proxy_buffering\s+off;/);
    assert.match(block, /proxy_cache\s+off;/);
    assert.match(block, /proxy_read_timeout\s+3600s;/);
    assert.match(block, /client_max_body_size\s+101m;/);
  };

  for (const nginxFile of [
    "deploy/maister-web.nginx.conf",
    "site-docs/operations/execution-hosts.md",
    "site-docs/ru/operations/execution-hosts.md",
  ]) {
    const text = read(nginxFile);
    for (const route of ["transfers", "project-transfers"]) {
      const block = text.match(new RegExp(
        String.raw`location\s+\^~\s+/api/execution-host/v1/${route}/\s*\{([^}]*)\}`,
      ));
      assert.ok(block, `${nginxFile} must route ${route}`);
      assert.match(block[1], /client_max_body_size\s+8m;/);
      assert.match(block[1], /proxy_request_buffering\s+off;/);
      assert.match(block[1], /proxy_buffering\s+off;/);
    }
    assert.doesNotMatch(
      text,
      /location\s+\^~\s+\/api\/scratch-runs\b/,
      `${nginxFile} must not use the broad unanchored ^~ /api/scratch-runs prefix`,
    );
    assertAnchoredScratchBlock(
      text,
      nginxFile,
      /location\s+=\s+\/api\/scratch-runs\s*\{([\s\S]*?)\}/,
      "location = /api/scratch-runs",
    );
    assertAnchoredScratchBlock(
      text,
      nginxFile,
      /location\s+~\s+\^\/api\/scratch-runs\/\[\^\/\]\+\/messages\$\s*\{([\s\S]*?)\}/,
      "location ~ ^/api/scratch-runs/[^/]+/messages$",
    );
  }

  const deploymentDoc = read("docs/deployment.md");
  assert.doesNotMatch(deploymentDoc, /location\s+\^~\s+\/api\/scratch-runs\b/);
  assert.ok(deploymentDoc.includes("location = /api/scratch-runs"));
  assert.ok(deploymentDoc.includes("location ~ ^/api/scratch-runs/[^/]+/messages$"));
  assert.ok(deploymentDoc.includes("client_max_body_size 101m;"));
  assert.ok(deploymentDoc.includes("proxy_request_buffering off;"));
  assert.ok(deploymentDoc.includes("proxy_buffering off;"));
  assert.ok(deploymentDoc.includes("proxy_cache off;"));
  assert.ok(deploymentDoc.includes("proxy_read_timeout 3600s;"));

  // Other routes MUST stay tightly bounded (transfers 8m, receive 4k, send 2m, root unbounded-101m absent)
  const receiveMatch = nginx.match(/location\s+=\s+\/api\/execution-host\/v1\/receive\s*\{([\s\S]*?)\}/);
  assert.ok(receiveMatch);
  assert.match(receiveMatch[1], /client_max_body_size\s+4k;/);
  const sendMatch = nginx.match(/location\s+=\s+\/api\/execution-host\/v1\/send\s*\{([\s\S]*?)\}/);
  assert.ok(sendMatch);
  assert.match(sendMatch[1], /client_max_body_size\s+2m;/);
  const rootMatch = nginx.match(/location\s+\/\s*\{([\s\S]*?)\}/);
  assert.ok(rootMatch);
  assert.doesNotMatch(rootMatch[1], /client_max_body_size\s+101m;/);

  // 2. Deploy separation: enrolled supervisor compose & production Dockerfile
  const compose = YAML.parse(read("deploy/compose.enrolled-supervisor.yml"));
  assert.equal(compose.services.connector.user, "1000:1000");
  assert.equal(compose.services.connector.read_only, true);
  assert.deepEqual(compose.services.connector.cap_drop, ["ALL"]);
  assert.ok(compose.services.connector.security_opt.includes("no-new-privileges:true"));
  assert.ok(compose.services.connector.volumes.includes("workload_ipc:/run/maister-supervisor:ro"));
  assert.equal(compose.services.workload.read_only, true);
  assert.deepEqual(compose.services.workload.cap_drop, ["ALL"]);
  assert.ok(compose.services.workload.security_opt.includes("no-new-privileges:true"));
  assert.ok(Object.hasOwn(compose.services.workload.environment, "MAISTER_STRUCTURED_ASK_FILE_RUNNERS"));
  assert.ok(!Object.hasOwn(compose.services.connector.environment, "MAISTER_STRUCTURED_ASK_FILE_RUNNERS"));
  assert.ok(compose.services.workload.command.includes("/run/maister-supervisor/workload.sock"));

  const dockerfile = read("Dockerfile");
  assert.match(dockerfile, /USER app/);
  assert.match(dockerfile, /test -r \/app\/mcp\/dist\/main\.js/);

  // 3. Mixed-version capability & channel compatibility (optional ADR-245 fields keep legacy peers valid)
  const supervisorApi = YAML.parse(read("docs/api/supervisor.openapi.yaml"));
  const capSchema = supervisorApi.components.schemas.ExecutionHostCapabilities;
  const requiredCaps = new Set(capSchema.required ?? []);
  for (const field of ["hostKey", "bootId", "storeId", "multiWindowUploadV2", "workspaceFileRefV1"]) {
    assert.ok(Object.hasOwn(capSchema.properties, field), `ExecutionHostCapabilities missing ${field}`);
    assert.ok(!requiredCaps.has(field), `${field} must remain optional for mixed-version supervisor compatibility`);
  }
  const channelSchemas = JSON.parse(read("runtime/execution-host-channel.schema.json"));
  assert.ok(Object.hasOwn(channelSchemas, "HostTransferOffer"));
  assert.ok(Object.hasOwn(channelSchemas, "HostWindowOffer"));
  assert.ok(Object.hasOwn(channelSchemas, "HostWindowAck"));

  // Ajv validation of legacy v1 payloads and coupled profile-2 / channel / workspace_file_ref shapes
  const ajv = addFormats(new Ajv({ strict: false }));
  const validateCaps = ajv.compile(capSchema);
  const legacyCaps = {
    dataPlaneVersion: "execution-host-data-plane.v1",
    eventStream: true,
    asyncPrompt: true,
    runtimeObjects: true,
    limits: { maxEventBytes: 1048576, maxObjectBytes: 26214400, maxReplayBatch: 500 },
  };
  assert.equal(validateCaps(legacyCaps), true, JSON.stringify(validateCaps.errors));
  assert.equal(
    validateCaps({
      ...legacyCaps,
      hostKey: "eh_0123456789abcdef",
      bootId: "boot-1",
      storeId: "store-1",
      multiWindowUploadV2: true,
      workspaceFileRefV1: true,
    }),
    true,
    JSON.stringify(validateCaps.errors),
  );
  assert.equal(validateCaps({ ...legacyCaps, multiWindowUploadV2: true }), false);
  assert.equal(validateCaps({ ...legacyCaps, hostKey: "eh_0123456789abcdef", bootId: "boot-1" }), false);
  assert.equal(validateCaps({ ...legacyCaps, unexpectedField: true }), false);

  const channelComponents = { components: { schemas: channelSchemas } };
  const validateToHost = ajv.compile({ $ref: "#/components/schemas/ToHostFrame", ...channelComponents });
  const validateToWeb = ajv.compile({ $ref: "#/components/schemas/ToWebFrame", ...channelComponents });
  const uuid = "11111111-2222-4333-8444-555555555555";
  const sha = "a".repeat(64);
  const legacyTransferOffer = {
    sessionId: uuid,
    generation: "1",
    correlationId: uuid,
    kind: "transfer",
    payload: {
      transferId: uuid,
      operation: "uploadRuntimeObject",
      direction: "toHost",
      length: 1024,
      offset: "0",
      sha256: sha,
      expiresAt: "2026-12-17T12:00:00Z",
    },
  };
  const windowOffer = {
    sessionId: uuid,
    generation: "1",
    correlationId: uuid,
    kind: "window_offer",
    payload: {
      attemptId: uuid,
      transferId: uuid,
      operation: "uploadRuntimeObject",
      direction: "toHost",
      windowIndex: 0,
      offset: "0",
      length: 1024,
      windowSha256: sha,
      totalLength: 1024,
      objectSha256: sha,
      expiresAt: "2026-12-17T12:00:00Z",
      nonce: "0123456789abcdef",
    },
  };
  const windowAck = {
    sessionId: uuid,
    generation: "1",
    correlationId: uuid,
    kind: "window_ack",
    payload: {
      attemptId: uuid,
      transferId: uuid,
      windowIndex: 0,
      offset: "0",
      length: 1024,
      windowSha256: sha,
      status: "accepted",
    },
  };
  assert.equal(validateToHost(legacyTransferOffer), true, JSON.stringify(validateToHost.errors));
  assert.equal(validateToHost(windowOffer), true, JSON.stringify(validateToHost.errors));
  assert.equal(validateToHost(windowAck), false);
  assert.equal(validateToWeb(windowAck), true, JSON.stringify(validateToWeb.errors));
  assert.equal(validateToWeb(windowOffer), false);

  const validatePromptBlock = ajv.compile(
    supervisorApi.components.schemas.SendPromptRequest.properties.contentBlocks.items,
  );
  assert.equal(
    validatePromptBlock({ type: "workspace_file_ref", relativePath: "src/index.ts", ordinal: 0 }),
    true,
    JSON.stringify(validatePromptBlock.errors),
  );
  assert.equal(validatePromptBlock({ type: "workspace_file_ref", relativePath: "src/index.ts" }), false);
  assert.equal(
    validatePromptBlock({ type: "workspace_file_ref", relativePath: "src/index.ts", ordinal: 0, extra: 1 }),
    false,
  );
});

test("remote operational design locks closed integrity, disposal, capability, and company contracts", () => {
  const profile = "remote-operational-execution.schema.yaml";
  for (const file of [
    "web.openapi",
    "supervisor.openapi",
    "execution-host-channel.openapi",
    "external/operations.openapi",
    "async/execution-host-channel.asyncapi",
    "async/execution-host-events.asyncapi",
    "async/execution-host-inventory.asyncapi",
    "async/execution-host-project-settings.asyncapi",
    "async/web-runs.asyncapi",
    "async/operational-lifecycle.asyncapi",
  ]) {
    const contract = YAML.parse(read("docs/api/" + file + ".yaml"));
    assert.equal(
      contract["x-designed-remote-operational-profile"],
      file.includes("/") ? "../" + profile : profile,
      file,
    );
  }
  const spec = YAML.parse(read("docs/api/" + profile));
  const ajv = addFormats(new Ajv({ strict: false }));
  ajv.addSchema(spec);
  const check = (name, value) => ajv.validate(spec.$id + "#/definitions/" + name, value);
  const examples = spec["x-examples"];

  // Every positive example must pass and reject extra top-level fields (additionalProperties: false).
  for (const [name, example] of Object.entries(examples)) {
    assert.ok(check(name, example), `${name}: ${ajv.errorsText()}`);
    assert.equal(check(name, { ...example, unexpectedExtraField: true }), false, `${name} must stay closed`);
  }

  // Required negative counterexamples from T02:
  // 1. Mixed assignment + retained claim rejected
  assert.equal(
    check("IntegrityVerifyRequest", {
      ...examples.IntegrityVerifyRequest,
      owner: {
        ...examples.IntegrityCaptureRequest.owner,
        claimId: examples.IntegrityVerifyCleanupRequest.owner.claimId,
        fence: 1,
      },
    }),
    false,
  );
  // 2. Missing verifyPhase on verify rejected; verifyPhase on capture rejected
  const { verifyPhase: _vp, ...verifyPayloadWithoutPhase } = examples.IntegrityVerifyRequest.payload;
  assert.equal(
    check("IntegrityVerifyRequest", {
      ...examples.IntegrityVerifyRequest,
      payload: verifyPayloadWithoutPhase,
    }),
    false,
  );
  assert.equal(
    check("IntegrityCaptureRequest", {
      ...examples.IntegrityCaptureRequest,
      payload: { ...examples.IntegrityCaptureRequest.payload, verifyPhase: "pre_create" },
    }),
    false,
  );
  // 3. Retained owner forbidden on capture, advance, and non-cleanup verify
  assert.equal(
    check("IntegrityCaptureRequest", {
      ...examples.IntegrityCaptureRequest,
      owner: examples.IntegrityVerifyCleanupRequest.owner,
    }),
    false,
  );
  assert.equal(
    check("IntegrityAdvanceRequest", {
      ...examples.IntegrityAdvanceRequest,
      owner: examples.IntegrityVerifyCleanupRequest.owner,
    }),
    false,
  );
  assert.equal(
    check("IntegrityVerifyRequest", {
      ...examples.IntegrityVerifyRequest,
      owner: examples.IntegrityVerifyCleanupRequest.owner,
    }),
    false,
  );
  assert.ok(check("IntegrityVerifyRequest", examples.IntegrityVerifyCleanupRequest));

  // 4. Generation 0 dispatch / missing expectedBaselineGeneration rejected
  assert.equal(
    check("IntegrityDispatchPrecondition", { baselineVersion: 3, baselineGeneration: 0 }),
    false,
  );
  assert.ok(
    check("IntegrityDispatchPrecondition", { baselineVersion: 3, baselineGeneration: 1 }),
  );
  const { expectedBaselineGeneration: _ebg, ...advancePayloadWithoutGen } =
    examples.IntegrityAdvanceRequest.payload;
  assert.equal(
    check("IntegrityAdvanceRequest", {
      ...examples.IntegrityAdvanceRequest,
      payload: advancePayloadWithoutGen,
    }),
    false,
  );

  // 5. Unknown top-level field on /capabilities or uncoupled operationalWorkspace rejected
  assert.equal(
    check("OperationalCapabilitiesOptIn", { ...examples.OperationalCapabilitiesOptIn, unknownCap: true }),
    false,
  );
  const { storeId: _sid, ...capsWithoutStore } = examples.OperationalCapabilitiesOptIn;
  assert.equal(check("OperationalCapabilitiesOptIn", capsWithoutStore), false);

  // 6. Leaked preservation fields in release receipt rejected
  for (const leaked of [
    { retainedCommit: "a".repeat(40) },
    { retainedRef: "refs/maister/archive/1" },
    { baseline: "a".repeat(40) },
    { empty: true },
    { diagnosticManifestId: examples.DiagnosticArchivePreserveResult.diagnosticManifestId },
    { evidenceObjectIds: examples.DiagnosticArchivePreserveResult.evidenceObjectIds },
    { evidenceDigest: examples.DiagnosticArchivePreserveResult.evidenceDigest },
  ]) {
    assert.equal(
      check("DiagnosticArchiveReleaseResult", { ...examples.DiagnosticArchiveReleaseResult, ...leaked }),
      false,
      `release must reject ${Object.keys(leaked)[0]}`,
    );
  }

  // 7. Company prepare patch forbids repositoryId alongside companyId; branch patch forbids emptyDirectory
  assert.equal(
    check("PrepareCompanyPatch", { ...examples.PrepareCompanyPatch, repositoryId: "repo-1" }),
    false,
  );
  assert.equal(
    check("PrepareOperationalBranchPatch", { ...examples.PrepareOperationalBranchPatch, mode: "emptyDirectory" }),
    false,
  );

  // 8. Every §8B reason code documented in docs/error-taxonomy.md
  const taxonomy = read("docs/error-taxonomy.md");
  for (const err of spec["x-errors"]) {
    assert.ok(check("OperationalFailure", err), `${err.reason}: ${ajv.errorsText()}`);
    assert.ok(taxonomy.includes("`" + err.reason + "`"), `error-taxonomy.md missing \`${err.reason}\``);
  }

  // 9. Capacity budget and live catalog parity: all 4 transport ops + 5 variant tokens exist in runtime/execution-host-operations.json
  const { operations } = JSON.parse(read("runtime/execution-host-operations.json"));
  const direct = Object.keys(operations).filter((key) => operations[key].profile === "directOnly");
  assert.equal(direct.length, 6);
  const transportOps = Object.keys(spec["x-transport-operations"]);
  const variantTokens = spec["x-variants"];
  assert.equal(transportOps.length, 4);
  assert.equal(variantTokens.length, 5);
  for (const op of transportOps) {
    assert.ok(operations[op], `runtime/execution-host-operations.json missing transport op ${op}`);
  }
  for (const token of variantTokens) {
    assert.ok(workloadTokens.includes(token), `workloadTokens missing variant ${token}`);
  }
  const projectedWorkload = new Set([
    ...Object.keys(operations).filter((key) => operations[key].profile !== "directOnly"),
    ...workloadTokens,
  ]);
  const projectedHello = new Set([
    ...projectedWorkload,
    ...Object.values(connectorCapabilities),
  ]);
  assert.ok(projectedWorkload.size <= MAX_HOST_OPERATIONS, `workload ${projectedWorkload.size} > ${MAX_HOST_OPERATIONS}`);
  assert.ok(projectedHello.size <= MAX_HOST_OPERATIONS, `hello ${projectedHello.size} > ${MAX_HOST_OPERATIONS}`);

  // 10. OpenAPI paths parity: every declared operation in remote-operational-execution.schema.yaml exists in web/supervisor OpenAPI
  const webOpenApi = YAML.parse(read("docs/api/web.openapi.yaml"));
  const supervisorOpenApi = YAML.parse(read("docs/api/supervisor.openapi.yaml"));
  for (const [opName, op] of Object.entries(spec["x-operations"])) {
    const doc = op.scope === "web" ? webOpenApi : supervisorOpenApi;
    const methodKey = String(op.method).toLowerCase();
    const declared = doc.paths?.[op.path]?.[methodKey];
    assert.ok(
      declared,
      `${op.scope}.openapi.yaml missing ${op.method} ${op.path} (${opName})`,
    );
  }
});

test("CT-ROI-04 negotiates sendWorkspaceIntegrityCommand, opt-in operationalWorkspace capabilities, 3-way channel parity, and 16384 replyLimit", async () => {
  const opWs = await import("../runtime/operational-workspace.ts");
  assert.equal(opWs.WORKSPACE_INTEGRITY_CAPABILITY, "workspace.integrity.v1");
  assert.equal(opWs.WORKSPACE_RETAINED_DIAGNOSTIC_CAPABILITY, "workspace.retained.diagnostic.v1");
  assert.equal(opWs.OPERATIONAL_DIAGNOSIS_NDJSON_SCHEMA, "maister.operational.diagnosis.ndjson.v1");

  // 1. Command kinds & reconciliation support
  for (const kind of [
    "workspace.integrity.capture",
    "workspace.integrity.advance",
    "workspace.integrity.verify",
  ]) {
    assert.ok(COMMAND_KINDS.includes(kind), `COMMAND_KINDS missing ${kind}`);
    assert.equal(canReconcileWorkspaceCommand(kind), true, `${kind} must be reconcilable`);
  }

  // 2. Closed codecs reject mixed active/retained owner and retained owner outside cleanup
  const uuid1 = "11111111-2222-4333-8444-555555555555";
  const uuid2 = "22222222-3333-4444-8555-666666666666";
  const uuid3 = "33333333-4444-4555-8666-777777777777";
  const sha64 = "a".repeat(64);
  const wsHandle = `ws_${"b".repeat(32)}`;
  const limitsBase = {
    maxSizeMiB: 1024,
    maxDurationSeconds: 120,
    maxEntries: 100000,
    worktreeConfigBytes: 1048576,
    provenance: { maxSizeMiB: "default", maxDurationSeconds: "default", maxEntries: "default" },
    expiresAt: "2026-12-19T12:00:00.000Z",
  };
  const limits = { ...limitsBase, digest: opWs.computeIntegrityLimitsDigest(limitsBase) };
  const activeOwner = {
    kind: "assignment",
    hostKey: "eh_0123456789abcdef",
    runId: "run-1",
    assignmentId: uuid2,
    assignmentEpoch: 1,
  };
  const retainedOwner = {
    kind: "retained",
    hostKey: "eh_0123456789abcdef",
    runId: "run-1",
    workspaceHandle: wsHandle,
    workspaceGeneration: 1,
    claimId: uuid3,
    fence: 1,
    releasedAssignmentId: uuid2,
    releasedEpoch: 1,
  };
  const validCapture = {
    workspaceProtocol: 1,
    command: { id: uuid1, kind: "workspace.integrity.capture", issuedAt: "2026-12-19T11:55:00.000Z" },
    owner: activeOwner,
    payload: {
      workspaceGeneration: 1,
      stage: "capture",
      attempt: 1,
      expectedHead: null,
      ownedBranchRef: null,
      limits,
    },
  };
  assert.doesNotThrow(() => opWs.parseWorkspaceIntegrityRequest(validCapture));

  const validCleanupVerify = {
    workspaceProtocol: 1,
    command: { id: uuid1, kind: "workspace.integrity.verify", issuedAt: "2026-12-19T11:55:00.000Z" },
    owner: retainedOwner,
    payload: {
      workspaceGeneration: 1,
      stage: "verify",
      verifyPhase: "cleanup",
      attempt: 1,
      expectedBaselineGeneration: 1,
      expectedBaselineDigest: sha64,
      limits,
    },
  };
  assert.doesNotThrow(() => opWs.parseWorkspaceIntegrityRequest(validCleanupVerify));

  // Mixed active + retained owner rejected
  assert.throws(() =>
    opWs.parseWorkspaceIntegrityRequest({
      ...validCleanupVerify,
      owner: { ...activeOwner, claimId: uuid3, fence: 1 },
    }),
  );
  // Retained owner forbidden on capture and on non-cleanup verify
  assert.throws(() =>
    opWs.parseWorkspaceIntegrityRequest({ ...validCapture, owner: retainedOwner }),
  );
  assert.throws(() =>
    opWs.parseWorkspaceIntegrityRequest({
      ...validCleanupVerify,
      payload: { ...validCleanupVerify.payload, verifyPhase: "pre_create" },
    }),
  );

  // 3. Partial capability dropped by intersectOperations; directOnly stays 6; ops <= 128
  assert.deepEqual(
    intersectOperations(
      ["sendWorkspaceIntegrityCommand", "workspace.integrity.v1"],
      ["sendWorkspaceIntegrityCommand"],
    ),
    [],
  );
  assert.deepEqual(
    intersectOperations(
      ["sendWorkspaceIntegrityCommand", "workspace.integrity.v1"],
      ["workspace.integrity.v1"],
    ),
    [],
  );
  assert.deepEqual(
    intersectOperations(
      ["sendWorkspaceIntegrityCommand", "workspace.integrity.v1"],
      ["sendWorkspaceIntegrityCommand", "workspace.integrity.v1"],
    ),
    ["sendWorkspaceIntegrityCommand", "workspace.integrity.v1"],
  );
  assert.deepEqual(
    intersectOperations(
      ["sendRetainedWorkspaceCommand", "workspace.retained.v1", "workspace.retained.diagnostic.v1"],
      ["sendRetainedWorkspaceCommand", "workspace.retained.v1"],
    ),
    ["sendRetainedWorkspaceCommand", "workspace.retained.v1"],
  );

  const opsJson = JSON.parse(read("runtime/execution-host-operations.json"));
  assert.ok(opsJson.operations.sendWorkspaceIntegrityCommand);
  assert.equal(opsJson.workloadVariants.sendWorkspaceIntegrityCommand?.token, "workspace.integrity.v1");
  assert.equal(opsJson.workloadVariants.sendWorkspaceIntegrityCommand?.required, true);
  assert.equal(opsJson.additionalWorkloadVariants.retainedDiagnostic?.token, "workspace.retained.diagnostic.v1");
  assert.equal(
    Object.values(opsJson.operations).filter((op) => op.profile === "directOnly").length,
    6,
  );

  // 4. 3-way channel schema includes sendWorkspaceIntegrityCommand in HostCommand and HostReply
  const sharedChannel = JSON.parse(read("runtime/execution-host-channel.schema.json"));
  assert.ok(
    sharedChannel.HostCommand.properties.payload.properties.operation.enum.includes("sendWorkspaceIntegrityCommand"),
  );
  assert.ok(
    sharedChannel.HostReply.properties.payload.properties.operation.enum.includes("sendWorkspaceIntegrityCommand"),
  );

  // 5. GET /capabilities opt-in parsing, legacy safety, unknown field rejection, and SQL strip
  const legacyCaps = {
    dataPlaneVersion: "execution-host-data-plane.v1",
    eventStream: true,
    asyncPrompt: true,
    runtimeObjects: true,
    limits: { maxEventBytes: 1048576, maxObjectBytes: 26214400, maxReplayBatch: 500 },
  };
  assert.equal(parseExecutionHostCapabilities(legacyCaps).ok, true);
  assert.deepEqual(
    parseExecutionHostCapabilities({ ...legacyCaps, unexpectedUnknownKey: 1 }),
    { ok: false, reason: "capabilities_unknown_field" },
  );
  assert.deepEqual(
    parseExecutionHostCapabilities({
      ...legacyCaps,
      workspaceProtocol: [1],
      operationalWorkspace: { version: 1, diagnosticArchive: false, worktreeBranch: false, companyWorkspace: false },
    }),
    { ok: false, reason: "capabilities_identity_incomplete" },
  );
  const fullOptIn = parseExecutionHostCapabilities({
    ...legacyCaps,
    hostKey: "eh_0123456789abcdef",
    bootId: "boot-1",
    storeId: "store-1",
    workspaceProtocol: [1],
    operationalWorkspace: { version: 1, diagnosticArchive: false, worktreeBranch: false, companyWorkspace: false },
  });
  assert.equal(fullOptIn.ok, true);
  if (fullOptIn.ok) {
    assert.deepEqual(fullOptIn.value.operationalWorkspace, {
      version: 1,
      diagnosticArchive: false,
      worktreeBranch: false,
      companyWorkspace: false,
    });
  }

  // All 6 GET /capabilities sites wired cleanly
  const httpApi = read("supervisor/src/http-api/routes-health-capabilities.ts");
  assert.ok(httpApi.includes("OPERATIONAL_WORKSPACE_HEADER"));
  const readDispatch = read("supervisor/src/connector/read-dispatch.ts");
  assert.ok(readDispatch.includes("OPERATIONAL_WORKSPACE_HEADER"));
  const supervisorClient = read("web/lib/supervisor-client.ts");
  assert.ok(supervisorClient.includes("OPERATIONAL_WORKSPACE_HEADER"));
  const capEvidence = read("web/lib/execution-host/capability-evidence.ts");
  assert.ok(capEvidence.includes("'operationalWorkspace'"));

  // 6. Connector enrollment replyLimit raised to 16384 and full workload profile fits safely
  const enrollment = read("supervisor/src/connector/enrollment.ts");
  assert.match(enrollment, /const\s+replyLimit\s*=\s*16384\s*;/);
  const fullProfileBytes = Buffer.byteLength(
    JSON.stringify({
      profileVersion: 1,
      hostKey: "eh_0123456789abcdef",
      storeId: uuid1,
      bootId: uuid2,
      backend: { id: "host-process", version: "1" },
      supervisor: { release: "1.0.0", buildId: "build-1", revision: "a".repeat(40) },
      supportedWireVersions: [1],
      operations: [...Object.keys(opsJson.operations), ...workloadTokens],
      outboxContinuity: { streamId: uuid3, nextSequence: "1", acknowledgedThrough: "0" },
    }),
    "utf8",
  );
  assert.ok(fullProfileBytes < 16384, `workload profile ${fullProfileBytes} >= 16384`);

  // 7. T40 deploy packaging invariants: operational-integrity stays 0o700 workload-only
  //    (unreadable by connector) and MAISTER_WORKSPACE_INTEGRITY_* stays Web-only.
  const directUnit = read("deploy/maister-supervisor.service");
  assert.match(directUnit, /^UMask=0077$/m);
  assert.doesNotMatch(directUnit, /MAISTER_WORKSPACE_INTEGRITY_/);

  const workloadUnit = read("deploy/maister-supervisor-workload.service");
  assert.match(workloadUnit, /^User=maister-workload$/m);
  assert.match(workloadUnit, /^StateDirectoryMode=0700$/m);
  assert.match(workloadUnit, /^UMask=0077$/m);
  assert.doesNotMatch(workloadUnit, /MAISTER_WORKSPACE_INTEGRITY_/);

  const connectorUnit = read("deploy/maister-supervisor-connector.service");
  assert.match(connectorUnit, /^User=maister-connector$/m);
  assert.match(connectorUnit, /^StateDirectoryMode=0700$/m);
  assert.match(connectorUnit, /^UMask=0077$/m);
  assert.doesNotMatch(connectorUnit, /\/var\/lib\/maister-supervisor-workload|workload\.env|MAISTER_WORKSPACE_INTEGRITY_/);

  const releaseDocker = read("deploy/maister-supervisor.release.Dockerfile");
  assert.match(
    releaseDocker,
    /install -d -m 0700 -o maister-workload -g maister-workload \/var\/lib\/maister-workload\/operational-integrity/,
  );
  assert.doesNotMatch(releaseDocker, /MAISTER_WORKSPACE_INTEGRITY_/);

  const enrolledCompose = YAML.parse(read("deploy/compose.enrolled-supervisor.yml"));
  assert.ok(
    !enrolledCompose.services.connector.volumes.some((v) => String(v).includes("workload_state")),
    "connector must never mount workload_state containing operational-integrity/",
  );
  for (const svcName of ["workload", "connector"]) {
    const envKeys = Object.keys(enrolledCompose.services[svcName].environment ?? {});
    assert.ok(
      !envKeys.some((k) => k.startsWith("MAISTER_WORKSPACE_INTEGRITY_")),
      `${svcName} must not accept Web-only MAISTER_WORKSPACE_INTEGRITY_* env vars`,
    );
  }

  for (const installerPath of [
    "deploy/maister-supervisor.mjs",
    "deploy/maister-supervisor-darwin.mjs",
    "deploy/maister-supervisor-workload-darwin.sh",
    "deploy/windows/native_windows.go",
  ]) {
    const text = read(installerPath);
    assert.doesNotMatch(
      text,
      /MAISTER_WORKSPACE_INTEGRITY_/,
      `${installerPath} must keep MAISTER_WORKSPACE_INTEGRITY_* Web-only`,
    );
  }
  const darwinInstaller = read("deploy/maister-supervisor-darwin.mjs");
  assert.match(darwinInstaller, /Umask:\s*0o077/);
  assert.match(darwinInstaller, /mode:\s*0o700/);
  const windowsInstaller = read("deploy/windows/native_windows.go");
  assert.match(windowsInstaller, /SE_DACL_PROTECTED/);
});
