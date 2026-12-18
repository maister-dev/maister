import { strict as assert } from "node:assert";
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sha256 = /^[0-9a-f]{64}$/u;
const gitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const modes = ["wss", "httpsPoll"];
const journeys = [
  "registration", "configuration", "taskAdmission", "checkpoint", "humanInput",
  "children", "workload", "publication", "promotion", "agent", "mcp", "interrupt",
  "offline", "fence", "placement", "cleanup", "coexistence", "scratch",
];
const controls = ["webCheckout", "primaryExecution", "deniedHostExecution", "sharedStorage",
  "supervisorDatabase", "deniedDisclosure", "earlyRelease", "duplicateEffect"];
const required = (value, field) => assert(typeof value === "string" && value.trim(), "Missing " + field);

function checkEnvironment(observed, record, candidate) {
  assert.equal(observed.evidence, "remote-project-journey-v1");
  for (const field of ["revision", "attempt", "topology", "webBuildId", "imageDigest"])
    assert.equal(observed[field], record[field], "Mismatched journey " + field);
  assert.equal(observed.platform, candidate.manifest.target, "Wrong installed platform");
  assert.equal(observed.buildId, candidate.buildId, "Wrong installed build");
  assert.equal(observed.archiveSha256, candidate.sha256, "Wrong installed artifact");
  assert.equal(observed.verdict, "passed", "Journey has not passed");
  for (const key of ["observer", "projectId", "approvalRef", "observationId"]) required(observed[key], key);
  assert(Number.isFinite(Date.parse(observed.verifiedAt)), "Missing verification time");
  assert.match(observed.sourceCommit, gitId);
  assert.equal(observed.sourceKind, "remote");
  assert.equal(observed.repoPath, null, "Web has a checkout for a pathless project");
  for (const name of controls) {
    const sample = observed.controls?.[name];
    assert(sample?.count === 0 && Number.isSafeInteger(sample.positiveControl) && sample.positiveControl > 0,
      "Failed or unmeasured negative control " + name);
  }
}

function checkEffect(observed, effect, owner, seen) {
  for (const field of ["commandId", "intentId", "receiptId", "effectId"]) {
    required(effect[field], field);
    const key = field + "/" + effect[field];
    assert(!seen.has(key), "Reused effect or receipt");
    seen.add(key);
  }
  assert.equal(effect.hostId, owner.hostId, "Effect executed on the wrong host");
  assert.equal(effect.storeId, owner.storeId, "Effect executed in the wrong store");
  assert.equal(effect.executor, "workload", "Expected the installed workload executor");
  assert.equal(effect.operation, observed.operation);
  assert.equal(effect.mode, observed.mode);
  assert.equal(effect.projectId, observed.projectId);
  assert.equal(effect.state, "applied", "An acceptance alone cannot prove an applied result");
  assert.equal(effect.applicationCount, 1, "Duplicate effect");
  assert.match(effect.resultSha256, sha256);
  assert.match(effect.auditSha256, sha256);
  assert(Array.isArray(effect.effectiveOperations) && effect.effectiveOperations.includes(effect.method),
    "No negotiated operation for the observed effect");
  required(effect.method, "method");
  if (["taskAdmission", "checkpoint", "humanInput", "children", "workload", "publication",
       "promotion", "agent", "mcp", "interrupt", "cleanup", "scratch"].includes(observed.operation)) {
    for (const key of ["runId", "attemptId", "assignmentId", "sessionId", "packageRevision",
      "definitionRevision", "runnerId", "adapter", "model", "terminalEventId"]) required(effect[key], key);
    assert(Number.isSafeInteger(effect.epoch) && effect.epoch > 0, "Missing assignment epoch");
    assert(Number.isSafeInteger(effect.generation) && effect.generation > 0, "Missing workspace generation");
    assert.equal(effect.resultValid, true, "Missing valid Run result");
  }
}

function checkReceipt(observed, receipt) {
  assert(receipt, "No matching installed receipt");
  const { audit, result } = receipt;
  const { effect } = observed;
  assert.equal(digest(JSON.stringify(audit)), effect.auditSha256, "Wrong audit digest");
  assert.equal(digest(JSON.stringify(result)), effect.resultSha256, "Wrong result digest");
  for (const key of ["observationId", "revision", "attempt", "archiveSha256"])
    assert.equal(audit[key], observed[key], "Audit identity mismatch " + key);
  for (const key of ["commandId", "intentId", "receiptId", "effectId", "projectId", "hostId", "storeId",
    "executor", "operation", "method", "mode", "applicationCount", "runId", "assignmentId", "epoch"])
    assert.equal(audit[key], effect[key], "Audit mismatch " + key);
  for (const key of ["commandId", "receiptId", "effectId", "runId", "terminalEventId",
    "generation", "resultValid", "state"])
    assert.equal(result[key], effect[key], "Result mismatch " + key);
}

async function readReceipts(path, record) {
  const bytes = await readFile(join(dirname(path), "remote-project-receipts.log"));
  assert.equal(digest(bytes), record.receiptsSha256, "Remote project receipt log digest mismatch");
  const receipts = new Map();
  for (const line of bytes.toString("utf8").trim().split("\n")) {
    const receipt = JSON.parse(line);
    const id = receipt.audit.observationId;
    required(id, "receipt observation");
    assert(!receipts.has(id), "Duplicate receipt observation");
    receipts.set(id, receipt);
  }
  return receipts;
}


function checkJourneyFacts({ facts, effect, operation, sourceCommit }) {
  function matched(left, right, pattern) {
    assert.match(facts[left], pattern, "Invalid " + left);
    assert.equal(facts[right], facts[left], "Mismatched " + right);
  }
  function counts(values) {
    for (const [name, expected] of Object.entries(values))
      assert.equal(facts[name], expected, "Wrong " + name);
  }
  switch (operation) {
    case "registration":
      required(facts.appliedBinding, "applied binding");
      counts({ projectsPerIntent: 1 });
      break;
    case "configuration":
      assert.equal(facts.readCommit, sourceCommit);
      assert.match(facts.publishedCommit, gitId);
      required(facts.setupReceipt, "setup receipt");
      counts({ staleProjections: 0 });
      break;
    case "taskAdmission":
      assert.equal(facts.checkoutCommit, sourceCommit);
      required(facts.taskId, "task");
      assert.match(facts.graphSha256, sha256);
      counts({ staleAdmissions: 0 });
      break;
    case "checkpoint":
      matched("beforeTree", "restoredTree", gitId);
      required(facts.checkpointRef, "checkpoint");
      assert(Array.isArray(facts.attempts) && facts.attempts.length === 2 && new Set(facts.attempts).size === 2,
        "Checkpoint requires two distinct attempts");
      for (const id of facts.attempts) required(id, "attempt ID");
      assert(facts.attempts.includes(effect.attemptId), "Missing observed attempt");
      break;
    case "humanInput":
      required(facts.answerOwner, "answer owner");
      assert.match(facts.feedbackSha256, sha256);
      counts({ continuations: 1 });
      break;
    case "children":
      assert.equal(facts.parentRunId, effect.runId);
      required(facts.childRunId, "child");
      assert.notEqual(facts.childRunId, facts.parentRunId);
      counts({ writers: 1, orphans: 0 });
      break;
    case "workload":
      required(facts.processId, "process identity");
      matched("reportSha256", "fetchedSha256", sha256);
      counts({ exitCode: 0 });
      break;
    case "publication":
      matched("approvedCommit", "providerHead", gitId);
      required(facts.issuer, "publication issuer");
      counts({ advances: 1 });
      break;
    case "promotion":
      matched("reviewedSha256", "appliedSha256", sha256);
      required(facts.deliveryReceipt, "delivery receipt");
      break;
    case "agent":
      required(facts.actor, "agent actor");
      counts({ successors: 1, unauthorizedWrites: 0 });
      break;
    case "mcp":
      for (const field of ["skillRevision", "stdioReceipt", "networkReceipt"]) required(facts[field], field);
      assert.notEqual(facts.stdioReceipt, facts.networkReceipt);
      counts({ untrustedSpawns: 0 });
      break;
    case "interrupt":
      assert.equal(facts.recoveredEpoch, effect.epoch, "Recovery changed the epoch");
      matched("originalRequestSha256", "replayRequestSha256", sha256);
      break;
    case "offline":
      matched("inventoryBefore", "inventoryOffline", sha256);
      assert.equal(facts.resumedHostId, effect.hostId);
      break;
    case "fence":
      required(facts.refusalCode, "refusal code");
      counts({ deniedBytes: 0, deniedEffects: 0 });
      break;
    case "placement":
      assert.equal(facts.pinnedHostId, effect.hostId);
      assert.equal(facts.automaticHostId, effect.hostId);
      counts({ invalidPinsAccepted: 0 });
      break;
    case "cleanup":
      counts({ registeredWorktrees: 0 });
      break;
    case "coexistence":
      matched("beforeSha256", "afterSha256", sha256);
      break;
    case "scratch":
      matched("inputSha256", "deliveredSha256", sha256);
      assert.equal(facts.objectHostId, effect.hostId);
      counts({ injections: 1, holds: 0 });
      break;
    default:
      assert.fail("Unverified journey " + operation);
  }
}

function checkOutcome(observed, physical) {
  checkJourneyFacts(observed);
  const facts = observed.facts;
  if (observed.operation === "registration") {
    assert.equal(facts.initialProjectCount, 0, "Registration requires an unseeded installation");
    assert.equal(facts.uiRegistered, true);
    assert.equal(facts.apiRegistered, true);
    assert.equal(facts.initialCheckoutCount, 0);
    required(facts.registrationReceipt, "registration receipt");
  }
  if (observed.operation === "interrupt") {
    assert.equal(facts.recoveredCommandId, observed.effect.commandId);
    assert.equal(facts.recoveredAssignmentId, observed.effect.assignmentId);
  }
  if (observed.operation === "cleanup") {
    assert.equal(facts.removed, true, "Missing positive disposal proof");
    assert.equal(facts.holds, 0);
    required(facts.disposalReceipt, "disposal receipt");
  }
  if (observed.operation === "coexistence") {
    assert.equal(facts.local, "passed");
    assert.equal(facts.direct, "passed");
  }
  if (physical && observed.effect.runId) {
    assert.equal(facts.adapterExecuted, true, "Physical adapter evidence required");
    required(facts.adapterReceipt, "adapter receipt");
    for (const field of ["adapter", "model"]) {
      required(observed.effect[field], field);
      assert(!/fixture|mock|scripted/i.test(observed.effect[field]), "A physical adapter cannot be a fixture");
    }
  }
  if (physical && ["publication", "promotion", "mcp"].includes(observed.operation)) {
    assert.equal(facts.provider, "external", "Real provider evidence required");
    required(facts.approvedEndpointRef, "provider approval");
    assert.equal(facts.endpointRef, facts.approvedEndpointRef, "Wrong provider endpoint");
    required(facts.providerReceipt, "provider receipt");
    assert.equal(facts.providerResultSha256, observed.effect.resultSha256, "External outcome differs from the receipt");
  }
}

/** Keep this gate separate from the seeded Stage D qualification and immutable v1–v3 reports. */
export async function verifyRemoteProjectRecord(path, stage, candidate, proof) {
  const { operatorKey, physicalMachines, installed, imageDigest, stageSha256 } = proof;
  const bytes = await readFile(path);
  const record = JSON.parse(bytes);
  assert.equal(record.schemaVersion, 1, "Unsupported remote project evidence version");
  assert.equal(record.seeded, false, "Require unseeded remote project registration");
  for (const field of ["revision", "attempt", "topology", "webBuildId"])
    assert.equal(record[field], stage[field], "Remote project record belongs to a different " + field);
  assert.equal(record.stageSha256, stageSha256, "Stage D digest mismatch");
  assert.match(imageDigest, /^sha256:[a-f0-9]{64}$/u, "Supply the independent image digest");
  assert.equal(record.imageDigest, imageDigest, "Production image digest mismatch");
  const physical = stage.topology === "physical";
  if (physical) {
    const key = createPublicKey(await readFile(operatorKey));
    assert(key.asymmetricKeyType === "ed25519" && verify(null, bytes, key, await readFile(path + ".sig")),
      "Missing authorized operator signature on the remote project record");
  }
  if (physical) {
    assert.equal(record.installedSha256, installed.digest, "Wrong installed companion");
    assert.equal(candidate.sha256, installed.archiveSha256, "Different installed supervisor archive");
    assert.equal(imageDigest, installed.imageDigest, "Different installed image digest");
  }
  const roles = ["primary", "selected", "denied"];
  const stores = new Set();
  const hosts = new Set();
  for (const mode of modes) {
    const machines = roles.map((role) => record.machines?.[mode]?.[role]);
    for (const machine of machines) {
      assert(machine, "Missing " + mode + " installation");
      assert.equal(machine.buildId, candidate.buildId, "Wrong installed release");
      assert.equal(machine.archiveSha256, candidate.sha256, "Wrong installed archive");
      assert.equal(machine.transport, mode, "Wrong installed transport");
      for (const [field, seen] of [["hostId", hosts], ["storeId", stores]]) {
        required(machine[field], field);
        assert(!seen.has(machine[field]), "Clean installations require distinct " + field);
        seen.add(machine[field]);
      }
    }
    if (physical) {
      for (const field of ["machineId", "networkId"]) {
        const values = machines.map((machine) => machine[field]);
        for (const id of values) required(id, field);
        assert.equal(new Set(values).size, 3, "A, B and C require distinct " + field);
      }
      for (const machine of machines.slice(1)) {
        assert(physicalMachines.some((receipt) => receipt.machineId === machine.machineId &&
          receipt.networkId === machine.networkId && receipt.buildId === machine.buildId),
        "Missing signed enrolled machine observation");
      }
    }
  }
  const projectModes = new Map();
  assert.equal(record.teardown, "passed", "Teardown was not proven");
  assert.equal(record.pendingEffects, 0);
  assert.equal(record.remainingResources, 0);
  const seen = new Set();
  const reports = await readFile(join(dirname(path), "remote-project-journeys.log"));
  assert.equal(digest(reports), record.transcriptSha256, "Remote project transcript digest mismatch");
  const observations = reports.toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
  const receipts = await readReceipts(path, record);
  const expected = new Set(modes.flatMap((mode) => journeys.map((_, i) =>
    mode + "/J" + String(i + 1).padStart(2, "0"))));
  for (const observed of observations) {
    const key = observed.mode + "/" + observed.journey;
    assert(expected.delete(key), "Duplicate or unknown journey " + key);
    assert.equal(observed.operation, journeys[Number(observed.journey.slice(1)) - 1], "Wrong journey operation");
    assert(!seen.has("observation/" + observed.observationId), "Reused observation");
    seen.add("observation/" + observed.observationId);
    const previousMode = projectModes.get(observed.projectId);
    assert(!previousMode || previousMode === observed.mode, "Clean installations require disjoint project identities");
    projectModes.set(observed.projectId, observed.mode);
    checkEnvironment(observed, record, candidate);
    checkEffect(observed, observed.effect, record.machines[observed.mode].selected, seen);
    checkOutcome(observed, physical);
    checkReceipt(observed, receipts.get(observed.observationId));
    receipts.delete(observed.observationId);
  }
  assert.equal(expected.size, 0, "Missing remote project journeys " + [...expected].join(", "));
  assert.equal(receipts.size, 0, "Receipt log contains unclaimed observations");
  return { schemaVersion: 1, digest: digest(bytes), archiveSha256: candidate.sha256,
    platform: candidate.manifest.target, imageDigest: record.imageDigest, journeys: observations.length,
    installed: "passed", physical: physical ? "passed" : "pending",
    external: physical ? "passed" : "pending" };
}
