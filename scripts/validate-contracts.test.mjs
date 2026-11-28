import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import YAML from "yaml";
import Ajv from "ajv";
import addFormats from "ajv-formats";

import { HITL_RESPOND_REASONS } from "../web/lib/hitl-response-contract.ts";

import {
  validateAsyncApi,
  validateContracts,
  validateOpenApi,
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
        const validate = ajv.compile({
          ...body.schema,
          components: document.components,
        });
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
  const validate = schemaValidator(document, "external", "ExtHitlInboxItem");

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
