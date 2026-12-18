import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import Ajv from "ajv";
import addFormats from "ajv-formats";
import YAML from "yaml";
import { connectorCapabilities, intersectOperations, MAX_HOST_OPERATIONS, workloadTokens } from "../runtime/execution-host-profile.ts";
import { registrationRefusals } from "../web/lib/registration-refusal.ts";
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
