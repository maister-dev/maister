import { strict as assert } from "node:assert";

const SHA256_RE = /^[a-f0-9]{64}$/u;
const GIT_SHA_RE = /^[a-f0-9]{40}$/u;
const ALLOWED_TRANSPORTS = new Set(["wss", "httpsPoll", "direct"]);
const ALLOWED_PROFILES = new Set(["none", "repo_read", "worktree", "company_none"]);
const PREDECESSOR_REFUSAL_REASONS = new Set([
  "workspace_protocol_unsupported",
  "operational_integrity_unsupported",
]);
const SECRET_OR_PATH_LEAK_RE =
  /(?:Bearer\s+[A-Za-z0-9._-]+|\bmai_[A-Za-z0-9_-]{8,}|\bsk-[A-Za-z0-9_-]{10,}|\bghp_[A-Za-z0-9]{10,}|\/Users\/|\/var\/lib\/maister|\/private\/var\/db\/|C:\\Users\\)/u;

function requireNonEmptyString(value, message) {
  assert(
    typeof value === "string" && value.trim().length > 0 && value.length <= 512,
    message,
  );
}

/**
 * Shared fail-closed validator for remote operational qualification proof bundles
 * (used by both `web/scripts/stage-d-run-proof.ts` and `scripts/stage-d-qualification.mjs`).
 *
 * Rejects synthetic receipts, HTTP-only outbound transports, wrong host/store identity,
 * missing canonical integrity observations, surviving child processes, or unredacted
 * secrets/paths.
 */
export function validateRemoteOperationalProof(proof, expected = {}) {
  assert(proof && typeof proof === "object", "Remote operational proof bundle is required");
  assert.equal(proof.schemaVersion, 1, "Remote operational proof must use schemaVersion 1");
  assert.equal(
    proof.evidence,
    "installed-remote-operational",
    "Remote operational proof must declare installed-remote-operational evidence",
  );
  assert.notEqual(
    proof.synthetic,
    true,
    "Synthetic or fixture-only receipts cannot qualify remote operational execution",
  );
  requireNonEmptyString(proof.candidateSha, "Candidate SHA is required");
  assert.match(proof.candidateSha, GIT_SHA_RE, "Candidate SHA must be a 40-hex commit");
  if (expected.candidateSha) {
    assert.equal(
      proof.candidateSha,
      expected.candidateSha,
      "Remote operational proof candidate SHA mismatch",
    );
  }
  requireNonEmptyString(proof.webBuildId, "Web build ID is required");
  if (expected.webBuildId) {
    assert.equal(
      proof.webBuildId,
      expected.webBuildId,
      "Remote operational proof webBuildId mismatch",
    );
  }
  requireNonEmptyString(proof.artifactBuild, "Supervisor artifact build ID is required");
  if (expected.artifactBuild) {
    assert.equal(
      proof.artifactBuild,
      expected.artifactBuild,
      "Remote operational proof artifactBuild mismatch",
    );
  }

  const serialized = JSON.stringify(proof);
  assert.doesNotMatch(
    serialized,
    SECRET_OR_PATH_LEAK_RE,
    "Remote operational proof bundle contains unredacted secrets or host OS paths",
  );

  assert(
    Array.isArray(proof.runs) && proof.runs.length > 0,
    "Remote operational proof requires at least one observed run",
  );

  const expectedHosts = expected.artifacts
    ? new Map(expected.artifacts.map((a) => [a.hostId, a.storeId]))
    : null;
  const observedProfiles = new Set();
  const observedTransports = new Set();

  for (const run of proof.runs) {
    assert(run && typeof run === "object", "Observed operational run must be an object");
    assert.notEqual(
      run.synthetic,
      true,
      "Synthetic run receipt is forbidden in remote operational proof",
    );
    requireNonEmptyString(run.runId, "Observed run requires runId");
    requireNonEmptyString(run.hostId, "Observed run requires hostId");
    requireNonEmptyString(run.storeId, "Observed run requires storeId");
    assert(
      ALLOWED_PROFILES.has(run.profile),
      `Unsupported operational profile: ${String(run.profile)}`,
    );
    assert(
      ALLOWED_TRANSPORTS.has(run.transport),
      `Unsupported execution transport: ${String(run.transport)}`,
    );

    if (run.transport === "wss" || run.transport === "httpsPoll") {
      requireNonEmptyString(
        run.transportOrigin,
        `Outbound ${run.transport} run requires an HTTPS transportOrigin`,
      );
      assert(
        run.transportOrigin.startsWith("https://"),
        `HTTP-only transport is forbidden for outbound ${run.transport} qualification: ${run.transportOrigin}`,
      );
    }

    if (expectedHosts) {
      const knownStore = expectedHosts.get(run.hostId);
      assert(
        knownStore !== undefined,
        `Observed hostId ${run.hostId} is not in the verified artifact catalog`,
      );
      assert.equal(
        run.storeId,
        knownStore,
        `Observed storeId mismatch for host ${run.hostId}`,
      );
    }
    if (expected.hostId) {
      assert.equal(run.hostId, expected.hostId, "Observed hostId does not match expected host");
    }
    if (expected.storeId) {
      assert.equal(run.storeId, expected.storeId, "Observed storeId does not match expected store");
    }

    // Correlated real supervisor SQLite + PostgreSQL receipt (never synthetic)
    const receipt = run.receipt;
    assert(receipt && typeof receipt === "object", "Observed run requires correlated receipt");
    assert.equal(
      receipt.source,
      "supervisor_sqlite",
      "Receipt must originate from real supervisor SQLite command_receipts",
    );
    requireNonEmptyString(receipt.commandId, "Receipt requires commandId");
    requireNonEmptyString(receipt.terminalSequence, "Receipt requires terminalSequence");
    requireNonEmptyString(receipt.terminalEventId, "Receipt requires terminalEventId");

    // Canonical integrity observations (capture + advance + verify)
    assert(
      Array.isArray(run.integrityObservations) && run.integrityObservations.length >= 3,
      `Observed run ${run.runId} is missing required capture/advance/verify integrity observations`,
    );
    const stages = new Set();
    for (const obs of run.integrityObservations) {
      assert(obs && typeof obs === "object", "Integrity observation must be an object");
      requireNonEmptyString(obs.stage, "Integrity observation requires stage");
      requireNonEmptyString(obs.verdict, "Integrity observation requires verdict");
      assert.match(
        String(obs.receiptDigest ?? ""),
        SHA256_RE,
        "Integrity observation requires 64-hex receiptDigest",
      );
      assert.match(
        String(obs.baselineDigest ?? ""),
        SHA256_RE,
        "Integrity observation requires 64-hex baselineDigest",
      );
      stages.add(obs.stage);
    }
    for (const requiredStage of ["capture", "advance", "verify"]) {
      assert(
        stages.has(requiredStage),
        `Observed run ${run.runId} is missing canonical ${requiredStage} integrity observation`,
      );
    }

    // Positive quiescence: zero surviving child processes / obligations
    assert.equal(
      run.activeProcessObligations,
      0,
      `Observed run ${run.runId} has surviving activeProcessObligations (${String(run.activeProcessObligations)})`,
    );
    assert.equal(
      run.survivingProcessCount,
      0,
      `Observed run ${run.runId} left surviving child processes (${String(run.survivingProcessCount)})`,
    );

    observedProfiles.add(run.profile);
    observedTransports.add(run.transport);
  }

  if (expected.requireFullProfiles) {
    for (const profile of ["none", "repo_read", "company_none"]) {
      assert(
        observedProfiles.has(profile),
        `Full remote operational qualification requires profile ${profile}`,
      );
    }
  }

  if (expected.requirePredecessorRefusal) {
    const refusal = proof.predecessorRefusal;
    assert(
      refusal && typeof refusal === "object",
      "Remote operational qualification requires explicit predecessor refusal proof",
    );
    requireNonEmptyString(refusal.predecessorBuildId, "Predecessor build ID is required");
    assert.notEqual(
      refusal.predecessorBuildId,
      proof.artifactBuild,
      "Predecessor refusal build ID must be distinct from the candidate artifactBuild",
    );
    assert(
      PREDECESSOR_REFUSAL_REASONS.has(refusal.reason),
      `Unexpected predecessor refusal reason: ${String(refusal.reason)}`,
    );
    assert.equal(
      refusal.executedRemoteWorkload,
      false,
      "Predecessor supervisor must not execute an unsupported remote operational workload",
    );
  }

  return {
    verified: true,
    runCount: proof.runs.length,
    profiles: [...observedProfiles].sort(),
    transports: [...observedTransports].sort(),
    predecessorRefused: Boolean(proof.predecessorRefusal),
  };
}
