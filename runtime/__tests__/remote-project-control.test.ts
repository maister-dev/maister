import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
import {
  projectMcpProbeDigest,
  projectMcpProbeRequestDigest,
  readProjectMcpProbe,
  readProjectReceipt,
  readProjectSetupRequest,
  setupMaterialKey,
  setupOperationDigest,
  setupResourceKey,
} from "../execution-host-project-operation.ts";
import { resolveIsolationPolicy } from "../isolation-access-policy.ts";
import { parseIsolationIntent } from "../execution-isolation.ts";
import { normalizeWorkspaceRelativeFilePath } from "../repository-path.ts";
import { workspaceEvidenceDigest } from "../workspace-prepare.ts";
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

test("readProjectSetupRequest enforces owner, target, deadline, and authorityDigest cross-checks", () => {
  const operationId = randomUUID();
  const storeId = randomUUID();
  const deadline = "2026-12-20T11:00:01.000Z";
  const sha = "a".repeat(64);
  const policyRes = resolveIsolationPolicy({
    platform: { required: true, workspace: "none", network: "none" },
    restrictions: [],
    assignedGrants: {},
    demand: { required: true, workspace: "none", network: "none" },
  });
  assert.ok(policyRes.allowed);

  const base = {
    operationId,
    hostId: "host-1",
    storeId,
    authorityDigest: sha,
    projectId: "proj-1",
    deadline,
    grantRevision: "1",
    sourceRevision: "2",
    installGeneration: 1,
    trustRevision: 1,
    physicalKey: setupResourceKey("proj-1", "cap"),
    scriptDigest: sha,
    packageId: "pkg-1",
    memberId: "mem-1",
    memberRef: "cap",
    runnerDigest: sha,
    projection: { objectId: operationId, byteLength: 16, sha256: sha },
  };
  const material = { ...base, materialKey: setupMaterialKey(base) };
  const validIntent = parseIsolationIntent({
    version: 1,
    owner: { kind: "project_setup", operationId, scope: { kind: "project", projectId: "proj-1" } },
    target: {
      hostKey: "eh_0f1e2d3c4b5a69788796a5b4c3d2e1f0",
      storeId,
      bootId: randomUUID(),
      capabilityDigest: sha,
      workspace: null,
    },
    policy: policyRes.policy,
    policyDigest: policyRes.policyDigest,
    authorityDigest: sha,
    expiresAt: deadline,
  });

  const validRequest = {
    ...material,
    isolationIntent: validIntent,
    requestDigest: setupOperationDigest({ ...material, isolationIntent: validIntent }),
  };
  assert.deepEqual(readProjectSetupRequest(validRequest), validRequest);

  for (const badIntent of [
    { ...validIntent, owner: { kind: "mcp_probe" as const, operationId, scope: { kind: "project" as const, projectId: "proj-1" } } },
    { ...validIntent, owner: { ...validIntent.owner, operationId: randomUUID() } },
    { ...validIntent, owner: { ...validIntent.owner, scope: { kind: "project" as const, projectId: "other-proj" } } },
    { ...validIntent, target: { ...validIntent.target, storeId: randomUUID() } },
    { ...validIntent, target: { ...validIntent.target, workspace: { id: "ws_" + "b".repeat(32), generation: 1 } } },
    { ...validIntent, authorityDigest: "b".repeat(64) },
    { ...validIntent, expiresAt: "2026-12-20T12:00:01.000Z" },
  ]) {
    const tampered = {
      ...material,
      isolationIntent: badIntent,
      requestDigest: setupOperationDigest({ ...material, isolationIntent: badIntent }),
    };
    assert.throws(() => readProjectSetupRequest(tampered), /ownership/);
  }
});

test("readProjectMcpProbe and projectMcpProbeDigest preserve isolationIntent while keeping legacy digests unchanged", () => {
  const operationId = randomUUID();
  const storeId = randomUUID();
  const deadline = "2026-12-20T11:00:01.000Z";
  const sha = "a".repeat(64);
  const policyRes = resolveIsolationPolicy({
    platform: { required: true, workspace: "none", network: "none" },
    restrictions: [],
    assignedGrants: {},
    demand: { required: true, workspace: "none", network: "none" },
  });
  assert.ok(policyRes.allowed);

  const probeBase = {
    operationId,
    hostId: "host-1",
    storeId,
    authorityDigest: sha,
    deadline,
    projectId: "proj-1",
    grantRevision: "1",
    sourceRevision: "2",
    runnerId: "runner-1",
    runnerRevision: sha,
    approvedProfile: sha,
    bindingId: "binding-1",
    serverId: "server-1",
    transport: "stdio" as const,
    projection: { objectId: operationId, byteLength: 16, sha256: sha },
  };

  // Legacy digest matches explicit ["project-operation.v1", "mcp_probe", probeBase]
  const legacyDigest = projectMcpProbeDigest(probeBase);
  assert.equal(legacyDigest, workspaceEvidenceDigest(["project-operation.v1", "mcp_probe", probeBase]));
  assert.equal(projectMcpProbeRequestDigest(probeBase), legacyDigest);
  assert.equal(projectMcpProbeDigest({ ...probeBase, isolationIntent: undefined }), legacyDigest);
  const legacyProbe = { ...probeBase, requestDigest: legacyDigest };
  assert.deepEqual(readProjectMcpProbe(legacyProbe), legacyProbe);

  // Isolated probe includes isolationIntent in digest and enforces cross-checks
  const validIntent = parseIsolationIntent({
    version: 1,
    owner: { kind: "mcp_probe", operationId, scope: { kind: "project", projectId: "proj-1" } },
    target: {
      hostKey: "eh_0f1e2d3c4b5a69788796a5b4c3d2e1f0",
      storeId,
      bootId: randomUUID(),
      capabilityDigest: sha,
      workspace: null,
    },
    policy: policyRes.policy,
    policyDigest: policyRes.policyDigest,
    authorityDigest: sha,
    expiresAt: deadline,
  });
  const isolatedDigest = projectMcpProbeDigest({ ...probeBase, isolationIntent: validIntent });
  assert.notEqual(isolatedDigest, legacyDigest);
  assert.equal(projectMcpProbeRequestDigest({ ...probeBase, isolationIntent: validIntent }), isolatedDigest);

  const isolatedProbe = {
    ...probeBase,
    isolationIntent: validIntent,
    requestDigest: isolatedDigest,
  };
  assert.deepEqual(readProjectMcpProbe(isolatedProbe), isolatedProbe);

  // Digest mismatch when isolationIntent is altered or stripped under same requestDigest
  assert.throws(() => readProjectMcpProbe({ ...probeBase, requestDigest: isolatedDigest }));
  assert.throws(() => readProjectMcpProbe({ ...probeBase, isolationIntent: validIntent, requestDigest: legacyDigest }));

  // Ownership cross-checks
  for (const badIntent of [
    { ...validIntent, owner: { kind: "project_setup" as const, operationId, scope: { kind: "project" as const, projectId: "proj-1" } } },
    { ...validIntent, owner: { kind: "mcp_probe" as const, operationId, scope: { kind: "company" as const, companyId: "comp-1" } } },
    { ...validIntent, owner: { ...validIntent.owner, operationId: randomUUID() } },
    { ...validIntent, owner: { ...validIntent.owner, scope: { kind: "project" as const, projectId: "other-proj" } } },
    { ...validIntent, target: { ...validIntent.target, storeId: randomUUID() } },
    { ...validIntent, authorityDigest: "b".repeat(64) },
    { ...validIntent, expiresAt: "2026-12-20T12:00:01.000Z" },
  ]) {
    const tampered = {
      ...probeBase,
      isolationIntent: badIntent,
      requestDigest: projectMcpProbeDigest({ ...probeBase, isolationIntent: badIntent }),
    };
    assert.throws(() => readProjectMcpProbe(tampered), /ownership/);
  }

  // readProjectReceipt accepts mcp_probe isolationApplied and isolationRetirement
  const executionId = randomUUID();
  const applied = {
    version: 1 as const,
    owner: validIntent.owner,
    target: validIntent.target,
    policyDigest: validIntent.policyDigest,
    authorityDigest: validIntent.authorityDigest,
    executionId,
    driver: "darwin_seatbelt" as const,
    class: "isolated" as const,
    appliedAt: "2026-12-20T10:00:01.000Z",
  };
  const retirement = {
    version: 1 as const,
    owner: validIntent.owner,
    target: validIntent.target,
    reason: "scope_empty" as const,
    policyDigest: validIntent.policyDigest,
    evidenceDigest: sha,
    executionId,
    observedAt: "2026-12-20T10:00:02.000Z",
  };
  const probeReceipt = {
    operationId,
    hostId: "host-1",
    storeId,
    requestDigest: isolatedDigest,
    phase: "completed" as const,
    result: { objectId: operationId, sha256: sha, byteLength: 10 },
    isolationApplied: applied,
    isolationRetirement: retirement,
  };
  assert.deepEqual(readProjectReceipt(probeReceipt), probeReceipt);
});
