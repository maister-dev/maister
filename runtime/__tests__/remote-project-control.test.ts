import assert from "node:assert/strict";
import test from "node:test";

import {
  evaluateCiObservation,
  issuedAfterClaim,
} from "../ci-evidence.ts";
import {
  intersectWorkloadProfile,
  validNegotiation,
  type OperationProfile,
} from "../execution-host-profile.ts";
import { normalizeWorkspaceRelativeFilePath } from "../repository-path.ts";
import { overwritesIgnoredPath } from "../workspace-restart.ts";

test("workspace file references have the same literal spelling on Windows and POSIX", () => {
  for (const name of [".git.", ".git ", ".Git..", "GIT~1", "git~2", "file.", "file ",
    "CON", "lpt1.md", "com²", "NUL .txt", "aux", "prn.log", "conout$"]) {
    assert.equal(normalizeWorkspaceRelativeFilePath(`dir/${name}/file`), null, name);
    assert.equal(normalizeWorkspaceRelativeFilePath(`dir/${name}`), null, name);
  }
  for (const name of ["..env", ".gitignore", "LPT10", "console.md", "a b.txt"]) {
    assert.equal(normalizeWorkspaceRelativeFilePath(name), name);
  }
});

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

test("resolveProjectModels requires project.remote-source.v1 during workload profile intersection", () => {
  const remoteSource = "project.remote-source.v1";
  const withVariant: OperationProfile = {
    supportedWireVersions: [1],
    operations: ["health", "resolveProjectModels", "transferProjectWindow", remoteSource],
  };
  const withoutVariant: OperationProfile = {
    supportedWireVersions: [1],
    operations: ["health", "resolveProjectModels", "transferProjectWindow"],
  };
  assert.deepEqual(
    intersectWorkloadProfile(withVariant, withoutVariant)?.operations,
    ["health"],
  );
  assert.deepEqual(
    intersectWorkloadProfile(withVariant, withVariant)?.operations,
    withVariant.operations,
  );
});

test("evaluateCiObservation accepts same-second provider checks and small clock skew while rejecting earlier checks", () => {
  const now = Date.now();
  const baseSec = Math.floor((now - 10_000) / 1000) * 1000;
  const claimedAt = baseSec + 650;
  assert.equal(issuedAfterClaim(baseSec, claimedAt), true);
  assert.equal(issuedAfterClaim(baseSec + 500, claimedAt), false);
  assert.equal(issuedAfterClaim(baseSec - 1000, claimedAt), false);
  assert.equal(issuedAfterClaim(claimedAt, claimedAt), true);
  assert.equal(issuedAfterClaim(Number.NaN, claimedAt), false);

  const sha = "a".repeat(40);
  const target = {
    headSha: sha,
    ref: "refs/heads/main",
    issuer: "github-actions",
    checks: ["ci/test"],
    claimedAt,
  };
  const makeCheck = (issuedAt: string) => ({
    name: "ci/test",
    headSha: sha,
    ref: "refs/heads/main",
    issuer: "github-actions",
    attempt: 1n,
    issuedAt,
    state: "success" as const,
  });

  const sameSecond = evaluateCiObservation(target, {
    complete: true,
    checks: [makeCheck(new Date(baseSec).toISOString().replace(".000Z", "Z"))],
  });
  assert.equal(sameSecond?.outcome, "success");

  const priorSecond = evaluateCiObservation(target, {
    complete: true,
    checks: [makeCheck(new Date(baseSec - 1000).toISOString())],
  });
  assert.equal(priorSecond, null);

  const slightSkew = evaluateCiObservation(target, {
    complete: true,
    checks: [makeCheck(new Date(now + 2_000).toISOString())],
  });
  assert.equal(slightSkew?.outcome, "success");

  const excessiveSkew = evaluateCiObservation(target, {
    complete: true,
    checks: [makeCheck(new Date(now + 30_000).toISOString())],
  });
  assert.equal(excessiveSkew, null);
});

test("overwritesIgnoredPath isolates baseline from target without trailing NUL and checks directory ancestry", () => {
  // Non-NUL-terminated baseline must not merge with the first target entry.
  assert.equal(overwritesIgnoredPath("dist/out.js\0", "dist/out.js", "src/a.ts"), true);
  assert.equal(overwritesIgnoredPath("src/a.ts\0", "dist/out.js", "src/a.ts"), true);
  assert.equal(overwritesIgnoredPath("dist/out.jssrc/a.ts\0", "dist/out.js", "src/a.ts"), false);
  // NUL-terminated git ls-tree output, parent/descendant collisions, trailing-slash ignored dirs.
  assert.equal(overwritesIgnoredPath("cache/\0", "src/a.ts\0", "cache/file.txt\0"), true);
  assert.equal(overwritesIgnoredPath("cache/sub/file.txt\0", "cache\0", ""), true);
  assert.equal(overwritesIgnoredPath("cache/\0", "src/a.ts\0", "docs/b.md\0"), false);
});
