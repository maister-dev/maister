import assert from "node:assert/strict";
import test from "node:test";

import {
  intersectWorkloadProfile,
  validNegotiation,
  type OperationProfile,
} from "../execution-host-profile.ts";

const multi = "delivery.object-upload.multi-window.v2";
const runner = "project.runner.smoke-check.v1";
const artifact = {
  supportedWireVersions: [1, 2],
  operations: ["health", "uploadRuntimeObject", multi, "checkProjectRunner", runner],
} satisfies OperationProfile;

test("UT-RPC-01 an older workload can only narrow the artifact's method and variant pairs", () => {
  const older = {
    supportedWireVersions: [1],
    operations: ["health", "uploadRuntimeObject", "checkProjectRunner", "workspace.git.v1"],
  };
  const profile = intersectWorkloadProfile(artifact, older);
  assert.deepEqual(profile, {
    supportedWireVersions: [1],
    operations: ["health", "uploadRuntimeObject"],
  });
  assert.deepEqual(intersectWorkloadProfile(older, artifact), profile);
  assert.equal(intersectWorkloadProfile(artifact, { ...older, supportedWireVersions: [3] }), null);
  assert.deepEqual(intersectWorkloadProfile(artifact, {
    ...older, operations: [multi, runner, "health"],
  })?.operations, ["health"]);
  assert.deepEqual(intersectWorkloadProfile(artifact, artifact), artifact);
});

test("UT-RPC-01 activation may narrow an offer but cannot change wire, detach a token or add authority", () => {
  const offer = { negotiatedWireVersion: 1, effectiveOperations: artifact.operations };
  const selected = (effectiveOperations: string[], negotiatedWireVersion = 1) =>
    validNegotiation(offer, { negotiatedWireVersion, effectiveOperations });
  assert.equal(selected(["health"]), true);
  assert.equal(selected(["health"], 2), false);
  assert.equal(selected(["health", "health"]), false);
  assert.equal(selected(["workspace.git.v1"]), false);
  assert.equal(selected([multi]), false);
  assert.equal(selected(["checkProjectRunner"]), false);
  assert.equal(selected(["uploadRuntimeObject", multi]), true);
  assert.equal(selected(["uploadRuntimeObject"]), true);
  const oversized = Array.from({ length: 129 }, (_, n) => "op" + n);
  const excessive = { negotiatedWireVersion: 1, effectiveOperations: oversized };
  assert.equal(validNegotiation(excessive, excessive), false);
});
