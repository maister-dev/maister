import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import Ajv from "ajv";
import addFormats from "ajv-formats";
import YAML from "yaml";
import { validateHostBrowserAuthContract } from "./validate-contracts.mjs";

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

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
  const recovery = examples.Recovery;
  for (const schema of ["Workspace", "Restore"]) {
    const command = { ...examples[schema], recovery };
    assert.equal(check(schema, command), true);
    assert.equal(check(schema, { ...command, recovery: { ...recovery, fence: 0 } }), false);
    assert.equal(check(schema, { ...command, recovery: { ...recovery, expectedTree: undefined } }), false);
    assert.equal(check(schema, { ...command, recovery: { ...recovery, action: "unclaimed" } }), false);
  }
  assert.equal(check("Inspection", { ...examples.Inspection, locator: "file:///etc" }), false);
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
    const result = { ...preserve, dispositionId: "saved", proof: "a".repeat(64) };
    assert.equal(check("PreserveResult", result), false);
    assert.ok(check("PreserveResult", { ...result, ...witness }));
    assert.ok(check("Release", result));
    assert.equal(check("Release", preserve), false);
  }
  assert.equal(check("ReleaseResult", { ...examples.ReleaseResult, removed: false }), false);
  assert.equal(check("AnswerFiles", { answerFiles: [] }), false);
  assert.equal(check("AnswerFiles", examples.AnswerFiles), true);
  assert.equal(check("AnswerFiles", { answerFiles: [{ ...examples.AnswerFiles.answerFiles[0], alias: "bad" }] }), false);
  const { operations } = JSON.parse(read("runtime/execution-host-operations.json"));
  const proposed = Object.keys(spec["x-operations"]).filter((name) => spec["x-operations"][name].scope === "project");
  assert.equal(proposed.length, 17);
  assert.ok(new Set([...Object.keys(operations), ...proposed, ...spec["x-variants"]]).size <= 128);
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
    "getWorkspaceChangeSummary", "getWorkspaceFileMedia", "captureWorkspaceAttachment", "writeSharedMedia",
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
      assert.equal(contract({ ...accepted, queueReason: "unknown" }), false);
      assert.equal(contract({ ...bound, readinessDetail }), false);
    }
  }
});
