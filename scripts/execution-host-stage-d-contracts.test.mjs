import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import Ajv from "ajv";
import addFormats from "ajv-formats";
import YAML from "yaml";

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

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

  const ajv = addFormats(new Ajv({ strict: false, allErrors: true }));
  const validate = (name) => ajv.compile({
    $ref: `#/components/schemas/${name}`,
    components: http.components,
  });

  const toHost = validate("ToHostFrame");
  const toWeb = validate("ToWebFrame");
  const envelope = { sessionId: "session", generation: "2", correlationId: "message" };
  const acknowledgement = {
    ...envelope,
    kind: "eventAck",
    payload: { streamId: "stream", throughSequence: "4" },
  };
  const confirmed = {
    ...envelope,
    kind: "eventAckConfirmed",
    payload: { streamId: "stream", acknowledgedThrough: "4" },
  };

  assert.equal(toHost(acknowledgement), true, JSON.stringify(toHost.errors));
  assert.equal(toWeb(confirmed), true, JSON.stringify(toWeb.errors));
  assert.equal(toWeb(acknowledgement), false);
  assert.equal(toHost(confirmed), false);
  assert.equal(toHost({ ...acknowledgement, generation: 2 }), false);
  assert.equal(toHost({ ...acknowledgement, commandId: "unbound" }), false);
  assert.equal(toWeb({ ...confirmed, payload: { ...confirmed.payload, acknowledgedThrough: "04" } }), false);
  assert.equal(toHost({
    ...envelope,
    kind: "command",
    payload: { operation: "dispatchStandRestart", arguments: [] },
  }), false);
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
    assert.equal(ajv.compile(shared.receipt)(pending), validate(pending));
  }
});
