import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { verifyRemoteProjectRecord } from "./remote-project-qualification.mjs";
import { validateRemoteOperationalProof } from "./remote-operational-proof.mjs";
import { supervisorArchiveName, verifySupervisorArchive } from "../runtime/supervisor-release-verification.mjs";

async function verifyInstalledCompanion(expected, revision, attempt) {
  requireNonEmpty(expected.installedEvidence, "Supply installed Stage D evidence for physical qualification");
  requireNonEmpty(expected.installedRecord, "Supply the installed remote project record");
  const result = await validateStageDQualification(expected.installedEvidence, revision, attempt, {
    topology: "productionProxy",
    verificationKey: expected.verificationKey,
    remoteProjectRecord: expected.installedRecord,
    imageDigest: expected.imageDigest,
    repository: expected.repository,
    runId: expected.runId,
  });
  assert.equal(result.remoteProject?.installed, "passed");
  return result.remoteProject;
}

const scenarios = {
  "D-A": ["wss", "httpsPoll"],
  "D-B": ["mixed"],
  "D-C": ["wssToHttps", "httpsToWss"],
  "D-D": ["mixed"],
  "D-E": ["httpsPoll"],
};
const modes = ["wss", "httpsPoll"];
const operations = ["dispatch", "cancel", "humanInput"];
const minimumHosts = { "D-A": 3, "D-B": 2, "D-C": 2, "D-D": 2, "D-E": 2, "D-F": 3 };
const sha256 = /^[a-f0-9]{64}$/u;
const revision = /^[a-f0-9]{40}$/u;
const minimumSamples = 50;

function requireNonEmpty(value, field) {
  assert(typeof value === "string" && value.length > 0 && value.length <= 512, field);
}

export function qualifyControlSamples(samples) {
  const summary = [];
  const seenIds = new Set();
  assert(Array.isArray(samples), "Control measurement records are required");
  for (const sample of samples) {
    assert(modes.includes(sample.mode) && operations.includes(sample.operation), "Unknown control measurement mode or operation");
    requireNonEmpty(sample.commandId, "Every control measurement must name its command");
    assert(!seenIds.has(sample.commandId), "A command receipt cannot count as multiple measurements");
    seenIds.add(sample.commandId);
    assert(sample.outcome === "accepted", "A control measurement must prove supervisor acceptance");
    assert(Number.isFinite(sample.rttMs) && sample.rttMs >= 0 && sample.rttMs <= 100, "Control RTT exceeds the qualification profile");
    assert(Number.isFinite(sample.elapsedMs) && sample.elapsedMs >= 0, "Control latency must be measured");
    if (sample.operation !== "dispatch") {
      assert(sample.elapsedMs <= 5000, "Control acceptance exceeds the maximum latency");
      const bulk = sample.bulk;
      assert(bulk?.activeAtAcceptance === true, "Bulk activity must overlap control acceptance");
      assert(
        (bulk.kind === "range" && bulk.bytes >= 8 * 1024 ** 2) ||
        (bulk.kind === "events" && bulk.fullBatch === true),
        "Use a throttled 8 MiB range or a full event batch",
      );
    }
  }
  for (const mode of modes) for (const operation of operations) {
    const observations = samples.filter((sample) => sample.mode === mode && sample.operation === operation)
      .map(({ elapsedMs }) => elapsedMs).sort((a, b) => a - b);
    assert(observations.length >= minimumSamples, `Missing ${mode}/${operation} control measurements`);
    const p95 = observations[Math.ceil(observations.length * 0.95) - 1];
    assert(p95 <= 2000, `${mode}/${operation} exceeds the p95 latency target`);
    summary.push({ mode, operation, samples: observations.length, p95, maxMs: observations.at(-1) });
  }
  return summary;
}

export async function qualifyControlTranscripts(files) {
  assert(files.length > 0, "Supply at least one production control transcript");
  const runs = await Promise.all(files.map(async (file) => {
    const events = (await readFile(file, "utf8")).split("\n").flatMap((line) => {
      if (!line.startsWith('{"evidence":"stage-d-production-web-two-replicas"')) return [];
      return [JSON.parse(line)];
    });
    assert.equal(events.length, 1, `Expected one completed production fixture in ${file}`);
    const [report] = events;
    assert.equal(report.controlledWorkloadSocket, false, "Control qualification requires a packaged native workload");
    assert(report.tls && report.proxyRejectedUpgrade && report.crossReplicaDiagnostics, "The production TLS proxy witness is incomplete");
    requireNonEmpty(report.artifactBuild, "The controls must identify the installed build");
    requireNonEmpty(report.webBuildId, "The controls must identify the production Web build");
    assert(Array.isArray(report.controlSamples), "The production fixture has no control samples");
    const load = report.controlLoad;
    assert(load && Number.isFinite(load.fallbackAvailabilityMs) && load.fallbackAvailabilityMs >= 0 && load.fallbackAvailabilityMs <= 20_000,
      "The TLS proxy must record HTTPS availability within 20 seconds of the first Upgrade refusal");
    assert.equal(load.heldTransfers, report.controlSamples.filter(({ operation }) => operation !== "dispatch").length,
      "Range holds must match the control samples collected during transfer");
    assert(Number.isSafeInteger(load.maxBufferedBytes) && load.maxBufferedBytes >= 0 && load.maxBufferedBytes <= 8 * 1024 ** 2,
      "Record the maximum proxy stream buffering within the range budget");
    return report;
  }));
  assert.equal(new Set(runs.map((run) => run.artifactBuild)).size, 1, "Control transcripts must use the same signed build");
  assert.equal(new Set(runs.map((run) => run.webBuildId)).size, 1, "Control transcripts must use the same Web build");
  return { buildId: runs[0].artifactBuild, webBuildId: runs[0].webBuildId,
    control: qualifyControlSamples(runs.flatMap((run) => run.controlSamples)), load: runs.map((run) => run.controlLoad) };
}

/** Explicit historical mode preserves the meaning of an already archived v1 report. */
export async function validateArchivedStageDQualification(file, expectedRevision, expectedAttempt) {
  assert(revision.test(expectedRevision), "The expected candidate revision must be supplied");
  requireNonEmpty(expectedAttempt, "The expected qualification attempt must be supplied");
  const envelope = JSON.parse(await readFile(file, "utf8"));
  assert.equal(envelope.schemaVersion, 1, "Unknown Stage D evidence version");
  assert.equal(envelope.revision, expectedRevision, "Evidence belongs to another candidate");
  assert.equal(envelope.attempt, expectedAttempt, "Evidence belongs to another qualification attempt");
  const topology = envelope.topology;
  assert(topology === "productionProxy" || topology === "physical", "Invalid qualification topology");
  assert.equal(envelope.cleanup, "passed", "Fixture or physical verification teardown must be recorded");
  const pairs = Object.entries(scenarios).flatMap(([id, expectedModes]) => expectedModes.map((mode) => `${id}/${mode}`));
  if (topology === "physical") pairs.push("D-F/physical");
  assert(Array.isArray(envelope.scenarios), "Scenario reports are required");
  const actual = envelope.scenarios.map(({ id, mode }) => `${id}/${mode}`);
  assert.deepEqual([...actual].sort(), [...pairs].sort(), "Scenario reports must match the complete matrix");
  for (const report of envelope.scenarios) {
    assert(sha256.test(report.sha256), "Each scenario must name its report checksum");
    const path = join(dirname(file), report.id, report.mode, "report.json");
    const bytes = await readFile(path);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), report.sha256, "Scenario checksum mismatch");
    const witness = JSON.parse(bytes.toString("utf8"));
    for (const key of ["id", "mode"]) assert.equal(witness[key], report[key], "Scenario report identity mismatch");
    assert.equal(witness.topology, topology, "Scenario report topology mismatch");
    assert.equal(witness.revision, expectedRevision, "Scenario report revision mismatch");
    assert.equal(witness.attempt, expectedAttempt, "Scenario report attempt mismatch");
    assert.equal(witness.outcome, "passed", "A scenario was skipped or failed");
    assert(witness.productionWeb === true && witness.packagedSupervisors === true, "Scenario must use production Web and packaged supervisors");
    assert(Array.isArray(witness.artifacts), "Artifact identities are required");
    for (const artifact of witness.artifacts) {
      requireNonEmpty(artifact.hostId, "Artifact host identity is required");
      requireNonEmpty(artifact.buildId, "Artifact build identity is required");
      assert(sha256.test(artifact.sha256), "Artifact checksum is required");
    }
    const hostIds = new Set(witness.artifacts.map((artifact) => artifact.hostId));
    assert(hostIds.size >= minimumHosts[report.id], `${report.id} has too few observed artifact hosts`);
    if (report.id === "D-D") {
      assert(new Set(witness.artifacts.map((artifact) => artifact.buildId)).size >= 2, "Mixed versions require distinguishable builds");
    }
    if (report.id === "D-F") {
      assert(Array.isArray(witness.machines) && witness.machines.length === 3, "Three physical machines are required");
      for (const key of ["hostId", "machineId", "networkId"]) {
        assert(witness.machines.every((machine) => typeof machine[key] === "string" && machine[key].length > 0), `Each physical machine requires a ${key}`);
        assert.equal(new Set(witness.machines.map((machine) => machine[key])).size, 3, `Machines must have distinct ${key} values`);
      }
      assert(witness.machines.every((machine) => hostIds.has(machine.hostId)), "Every physical machine must identify its installed artifact");
      assert(witness.machines.every((machine) => machine.inboundBlocked === true), "Physical supervisor inbound blocking must be recorded");
      assert(witness.machines.some((machine) => machine.mode === "httpsPoll" && machine.upgradeBlocked === true), "The physical HTTPS-only path must be demonstrated");
      assert(Array.isArray(witness.networkTimings) && witness.networkTimings.length >= 3, "Physical network timings must be reported separately");
      for (const timing of witness.networkTimings) {
        assert(witness.machines.some((machine) => machine.hostId === timing.hostId), "Physical timings must name a qualified supervisor");
        assert(Number.isFinite(timing.rttMs) && timing.rttMs >= 0, "Physical RTT must be measured");
        assert(Number.isFinite(timing.elapsedMs) && timing.elapsedMs >= 0, "Physical control latency must be measured");
        assert(modes.includes(timing.mode) && operations.includes(timing.operation), "Physical timings must distinguish mode and operation");
      }
    }
  }
  return { topology, revision: expectedRevision, attempt: expectedAttempt, proxyControl: qualifyControlSamples(envelope.proxyControlSamples) };
}

const supportProbe = "project.facade.https-proof.v1";
const closedResultStates = ["Review", "Done", "Failed", "Crashed", "Abandoned"];
const successfulResultStates = ["Review", "Done"];
const reportName = /^[a-z0-9][a-z0-9-]{0,79}\.log$/u;
const stageDWebBuildId = /^stage-d-([a-f0-9]{40})-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export function assertStageDWebBuild(buildId, expectedRevision) {
  assert.equal(typeof buildId === "string" ? stageDWebBuildId.exec(buildId)?.[1] : undefined, expectedRevision,
    "Production Web build must identify the exact candidate revision; rebuild with MAISTER_STAGE_D_BUILD=1");
}

function proveRun(run, artifacts) {
  assert(run && typeof run === "object", "Every scenario needs a Run witness");
  for (const field of ["requestId", "runId", "hostId", "assignmentId", "commandId"])
    requireNonEmpty(run[field], `Run witness is missing ${field}`);
  assert(artifacts.some((artifact) => artifact.hostId === run.hostId), "Run assignment has no observed artifact");
  assert(Number.isSafeInteger(run.epoch) && run.epoch > 0, "Run assignment requires a positive epoch");
  proveReceipt(run.receipt, run);
  assert(run.result?.runId === run.runId && closedResultStates.includes(run.result.status) &&
    run.result.terminalEventId === run.receipt.terminalEventId, "The observed Run result must correlate to the retained receipt");
}

function proveReceipt(receipt, command) {
  assert(receipt?.commandId === command.commandId && receipt.assignmentId === command.assignmentId &&
    receipt.epoch === command.epoch, "The retained receipt must match the command, assignment and epoch");
  assert(Number.isFinite(Date.parse(receipt.acceptedAt)) && typeof receipt.terminalSequence === "string" &&
    /^(0|[1-9]\d*)$/u.test(receipt.terminalSequence),
    "A durable host acceptance time and terminal outbox sequence are required");
  requireNonEmpty(receipt.terminalEventId, "The retained receipt must identify the terminal event");
}

function verifyInstalledBuilds(stage, catalog) {
  const { current, previous, narrow, incompatible } = stage.installedBuilds ?? {};
  const ids = [current, previous, narrow, incompatible];
  assert(ids.every((id) => catalog.has(id)) && new Set(ids).size === 4,
    "The installed fixture needs four distinct signed releases");
  assert.equal(current, stage.candidateBuildId, "The installed build is not the candidate");
  assert.match(catalog.get(narrow).manifest.release, /-qualification\.without-checkpoint\./u);
  assert.match(catalog.get(incompatible).manifest.release, /-qualification\.unsupported-wire\./u);
}

// The Stage D fixture seeds its control project. Its two new registrations and
// checkpoint recoveries qualify the transports independently of J01–J18.
function verifyRemoteProjectProbe(log, stage, catalog) {
  assert(log, "Missing the installed remote project probe");
  const entries = log.bytes.toString("utf8").split("\n")
    .filter((line) => line.startsWith('{"evidence":"stage-d-production-web-two-replicas"'));
  assert.equal(entries.length, 1, "Expected one completed remote project probe");
  const probe = JSON.parse(entries[0]);
  assert.equal(probe.webBuildId, stage.webBuildId);
  assert.equal(probe.artifactBuild, stage.candidateBuildId);
  assert.equal(probe.tls, true);
  assert.equal(probe.controlledWorkloadSocket, false);
  assert(Array.isArray(probe.artifacts) && probe.artifacts.length, "Missing probe artifacts");
  for (const artifact of probe.artifacts) {
    const build = catalog.get(artifact.buildId);
    assert(build && build.sha256 === artifact.sha256, "Unverified remote project probe artifact");
    requireNonEmpty(artifact.hostId, "Missing probe host");
    requireNonEmpty(artifact.storeId, "Missing probe store");
  }
  const projects = new Set();
  const commands = new Set();
  for (const [mode, registration, entry] of [
    ["wss", probe.verifiedRegistration, probe.wssEntry],
    ["httpsPoll", probe.verifiedPollRegistration, probe.polledEntry],
  ]) {
    assert.equal(registration?.mode, mode);
    assert.equal(registration.binding, "applied");
    assert.match(registration.commit, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u, "Invalid registration commit ID");
    requireNonEmpty(registration.projectId, "Missing registered project");
    projects.add(registration.projectId);
    assert(probe.artifacts.some((host) => host.hostId === registration.hostId &&
      host.buildId === stage.candidateBuildId && host.storeId), "Registration must use the installed candidate");
    assert.equal(entry?.mode, mode);
    assert.equal(entry.skillReads, 2);
    assert.match(entry.tree, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u, "Invalid tree ID");
    for (const run of [entry.checkpoint, entry.restore]) {
      proveRun(run, probe.artifacts);
      assert.equal(run.hostId, registration.hostId);
      assert.equal(run.result.status, "Review");
      assert.equal(run.runId, entry.checkpoint.runId);
      assert.equal(run.assignmentId, entry.checkpoint.assignmentId);
      assert.equal(run.epoch, entry.checkpoint.epoch);
      commands.add(run.commandId);
    }
    const dropped = probe.lostGitReplies.filter((loss) => loss.mode === mode);
    assert.equal(dropped.length, mode === "wss" ? 1 : 2);
    requireNonEmpty(dropped[0].correlationId, "Missing lost acceptance correlation");
    assert(dropped.every((loss) => loss.id === entry.checkpoint.commandId &&
      loss.correlationId === dropped[0].correlationId), "Recovery changed the original checkpoint");
  }
  assert.equal(projects.size, 2, "Prove independent registrations on both transports");
  assert.equal(commands.size, 4, "Each checkpoint and restore requires a different command");
}

function requireRun(runs, runId, hostId) {
  const run = runs.find((item) => item.runId === runId && (!hostId || item.hostId === hostId));
  assert(run, "Scenario assertion must name one of its observed Runs and owners");
  return run;
}

function proveScenario(witness, artifacts, controls, catalog) {
  const { id, mode, runs, facts } = witness;
  assert(Array.isArray(runs) && runs.length && facts && typeof facts === "object", "Scenario-specific Run and outcome evidence is required");
  for (const run of runs) proveRun(run, artifacts);
  assert.equal(new Set(runs.map((run) => run.runId)).size, runs.length, "Do not duplicate Run evidence within a scenario");
  switch (id) {
    case "D-A": {
      const run = requireRun(runs, facts.dispatchedRunId, facts.newHostId);
      assert(facts.queuedRequestId === run.requestId && facts.priorOccupiedHostIds?.length >= 2 &&
        new Set(facts.priorOccupiedHostIds).size >= 2 && !facts.priorOccupiedHostIds.includes(run.hostId) &&
        facts.priorOccupiedHostIds.every((id) => artifacts.some((row) => row.hostId === id)) &&
        facts.deliveryMode === mode && facts.inboundBlocked === true, "Third-host enrollment must advance its existing queued request");
      const { inventory } = facts;
      assert(artifacts.some((item) => item.hostId === run.hostId && item.buildId === inventory?.supervisor?.buildId),
        "Inventory must display the enrolled supervisor's signed build");
      const shipped = catalog.get(inventory.supervisor.buildId).manifest;
      assert.equal(inventory.supervisor.release, shipped.release);
      assert.deepEqual(inventory.backend, shipped.backend, "Inventory must report the shipped execution backend");
      for (const environment of [inventory.daemonEnvironment, inventory.executionEnvironment])
        for (const field of ["os", "version", "arch"])
          requireNonEmpty(environment?.[field], "Record both daemon and workload environment at enrollment");
      break;
    }
    case "D-B": {
      assert(Array.isArray(facts.initialRuns) && facts.initialRuns.length === 2 &&
        new Set(facts.initialRuns.map(({ hostId }) => hostId)).size === 2 &&
        facts.concurrencyOverlap === true && facts.excessQueued === true && facts.unauthorizedProjectRefused === true,
      "Prove two concurrent one-slot owners, excess queueing, and project denial");
      for (const item of facts.initialRuns) requireRun(runs, item.runId, item.hostId);
      requireRun(runs, facts.releasedSlotRunId, facts.pinnedHostId);
      const excess = requireRun(runs, facts.excessRunId, facts.pinnedHostId);
      assert(excess.runId !== facts.releasedSlotRunId && excess.requestId === facts.excessRequestId,
        "The excess Auto request must advance after the first host releases a slot");
      break;
    }
    case "D-C": {
      const recovered = requireRun(runs, facts.recoveredRunId, facts.before?.hostId);
      const independent = requireRun(runs, facts.independentRunId);
      const [before, after] = mode === "wssToHttps" ? ["wss", "httpsPoll"] : ["httpsPoll", "wss"];
      assert(facts.before.mode === before && facts.after?.mode === after && facts.before.storeId === facts.after.storeId &&
        facts.before.hostId === facts.after.hostId && facts.before.generation !== facts.after.generation,
      "Record both delivery modes and the same owner and store across recovery");
      assert(independent.hostId !== recovered.hostId && facts.matchedReceiptCommandId === recovered.commandId &&
        facts.lostAcceptanceCommandId === recovered.commandId && facts.executionCount === 1 &&
        facts.resultCount === 1 && facts.humanInput?.runId === recovered.runId && facts.humanInput.delivered === true &&
        sha256.test(facts.diffSha256), "Prove one recovered execution, one result, delivered human input and verified diff on the same Run");
      requireNonEmpty(facts.humanInput.id, "The delivered input request must be identified");
      break;
    }
    case "D-D": {
      const { upgrade, incompatible, revoked } = facts;
      assert(upgrade?.hostId && upgrade.storeId && upgrade.beforeBuild !== upgrade.afterBuild &&
        artifacts.some((row) => row.hostId === upgrade.hostId && row.storeId === upgrade.storeId && row.buildId === upgrade.beforeBuild) &&
        artifacts.some((row) => row.hostId === upgrade.hostId && row.storeId === upgrade.storeId && row.buildId === upgrade.afterBuild),
      "An upgrade must observe distinct signed builds on the same host and store");
      assert(incompatible?.status === 426 && incompatible.noDelivery === true &&
        catalog.get(incompatible.buildId)?.manifest.release.includes("-qualification.unsupported-wire.") &&
        artifacts.some((row) => row.hostId === incompatible.hostId && row.buildId === incompatible.buildId) &&
        revoked?.status === 403 && revoked.noDelivery === true && artifacts.some((row) => row.hostId === revoked.hostId),
      "Verify authenticated protocol and revocation refusals on the observed hosts");
      break;
    }
    case "D-E":
      requireRun(runs, facts.fallbackRunId, facts.fallbackHostId);
      assert(facts.upgradeStatus === 403 && facts.mode === "httpsPoll" && facts.outstandingReceive === true &&
        controls.control.some(({ mode, operation }) => mode === "httpsPoll" && operation === "cancel"),
      "Prove HTTPS-only admission and control under overlapping transfer");
      break;
    case "D-F": {
      const machines = facts.machines;
      assert(Array.isArray(machines) && machines.length === 3, "Three separately attested physical machines are required");
      for (const field of ["hostId", "storeId", "machineId", "networkId"])
        assert(machines.every((machine) => typeof machine[field] === "string" && machine[field].length > 0) &&
          new Set(machines.map((machine) => machine[field])).size === 3, `Physical machines must have distinct ${field}`);
      assert(machines.some((machine) => machine.mode === "httpsPoll" && machine.upgradeBlocked === true),
        "Record an HTTPS-only physical machine");
      for (const machine of machines) {
        requireRun(runs, machine.runId, machine.hostId);
        assert(artifacts.some((row) => row.hostId === machine.hostId && row.storeId === machine.storeId && row.buildId === machine.buildId),
          "Every physical Run must identify the signed build and physical store");
        assert(machine.inboundBlocked === true && machine.webRestartRequired === false && machine.adapterExecuted === true &&
          modes.includes(machine.mode) &&
          Number.isFinite(machine.rttMs) && machine.rttMs >= 0 && Number.isFinite(machine.dispatchMs) && machine.dispatchMs >= 0,
        "Record the observed network boundary, unchanged Web process, adapter execution and timings per physical host");
        requireNonEmpty(machine.operatorReceipt, "Every physical host must name its operator receipt");
      }
      break;
    }
  }
}

function proveNarrowProfile(narrow, artifacts, catalog) {
  assert(Array.isArray(narrow?.operations) && narrow.operations.includes(supportProbe) && !narrow.operations.includes("checkpointSession") &&
    narrow.checkpointRunRefused === true, "The mandatory downlevel checkpoint witness must show capability refusal");
  assert(catalog.get(narrow.buildId)?.manifest.release.includes("-qualification.without-checkpoint.") &&
    artifacts.some((row) => row.buildId === narrow.buildId), "The checkpoint witness must identify the signed narrower build");
}

function proveArchivedScenario(witness, artifacts, catalog) {
  if (witness.id !== "D-D") return;
  const { narrow } = witness.facts;
  proveNarrowProfile(narrow, artifacts, catalog);
  assert(narrow.beforeCommandId === narrow.recoveredCommandId && narrow.beforeAssignmentId === narrow.recoveredAssignmentId,
    "The mandatory downlevel checkpoint witness must retain the same command and assignment");
  requireNonEmpty(narrow.recoveredCommandId, "The recovered checkpoint command is required");
}

function proveReleaseScenario(witness, artifacts, catalog) {
  assert(witness.runs.every((run) => successfulResultStates.includes(run.result.status)),
    "Each required execution must produce a successful Run result");
  if (witness.id === "D-F") {
    assert(witness.facts.machines.every((machine) => catalog.get(machine.buildId)?.manifest.revision === witness.revision),
      "Every physical supervisor must be built from the candidate revision");
  }
  if (witness.id !== "D-D") return;
  const { upgrade, narrow } = witness.facts;
  proveNarrowProfile(narrow, artifacts, catalog);
  const preUpgrade = requireRun(witness.runs, upgrade.compatibleRun?.runId, upgrade.hostId);
  assert.equal(upgrade.compatibleRun.buildId, upgrade.beforeBuild, "The compatible Run must use the signed pre-upgrade build");
  const { waiting, recovered } = narrow;
  requireNonEmpty(waiting?.assignmentId, "A retained checkpoint assignment must be recorded before recovery");
  requireNonEmpty(recovered?.assignmentId, "A recovered checkpoint assignment must be recorded");
  requireNonEmpty(waiting.commandId, "The original checkpoint command is required");
  requireNonEmpty(waiting.hostId, "The checkpoint owner is required");
  const run = requireRun(witness.runs, waiting.runId, waiting.hostId);
  assert(run.runId !== preUpgrade.runId && run.assignmentId === waiting.assignmentId && run.epoch === waiting.epoch &&
    run.commandId !== waiting.commandId, "The retained checkpoint must belong to the successful recovered Run and its original assignment");
  assert(artifacts.some((row) => row.hostId === run.hostId && row.storeId === narrow.storeId && row.buildId === narrow.buildId),
    "The narrower build must be observed on the checkpoint owner and its store");
  assert(waiting.state === "queued" && waiting.reason === "waiting_for_transport_capability" && recovered.state === "succeeded" &&
    ["runId", "hostId", "assignmentId", "epoch", "commandId"].every((field) => waiting[field] === recovered[field]),
    "Checkpoint recovery must retain the original Run, owner, assignment, epoch and command");
  proveReceipt(recovered.receipt, recovered);
  assert.notEqual(recovered.receipt.terminalEventId, run.receipt.terminalEventId,
    "Checkpoint recovery requires its own terminal event");
}

const archivedScenarioEvidence = { schemaVersion: 2, proveScenario: proveArchivedScenario };
const releaseEvidence = { schemaVersion: 3, validateWebBuild: assertStageDWebBuild, proveScenario: proveReleaseScenario };

export async function validateStageDQualification(file, expectedRevision, expectedAttempt, expected = {}) {
  return validateScenarioQualification(file, expectedRevision, expectedAttempt, expected, releaseEvidence);
}

export async function validateArchivedStageDScenarioQualification(file, expectedRevision, expectedAttempt, expected = {}) {
  const summary = await validateScenarioQualification(file, expectedRevision, expectedAttempt, expected, archivedScenarioEvidence);
  return { ...summary, archivedSchemaVersion: archivedScenarioEvidence.schemaVersion };
}

async function validateScenarioQualification(file, expectedRevision, expectedAttempt, expected, contract) {
  assert(revision.test(expectedRevision), "The expected candidate revision must be supplied");
  requireNonEmpty(expectedAttempt, "The expected qualification attempt must be supplied");
  const encoded = await readFile(file);
  const envelope = JSON.parse(encoded);
  assert.equal(envelope.schemaVersion, contract.schemaVersion,
    "Current qualification requires schema v3; use the explicit archived mode to inspect historical evidence");
  const { topology, verificationKey, operatorKey, repository, runId } = expected;
  assert(topology === "productionProxy" || topology === "physical", "Supply the expected qualification topology");
  assert.equal(envelope.topology, topology, "Qualification topology differs from the requested gate");
  assert.equal(envelope.revision, expectedRevision, "Evidence belongs to another candidate");
  contract.validateWebBuild?.(envelope.webBuildId, expectedRevision);
  assert.equal(envelope.attempt, expectedAttempt, "Evidence belongs to another qualification attempt");
  assert.equal(envelope.cleanup, "passed", "Fixture teardown must be recorded");
  if (topology === "productionProxy") {
    assert(envelope.source?.kind === "local" || envelope.source?.kind === "hosted", "The production proxy source must be local or hosted");
  }
  if (envelope.source?.kind === "hosted" || ((repository || runId) && !(topology === "physical" && expected.remoteProjectRecord))) {
    requireNonEmpty(repository, "Supply the independently verified hosted repository");
    requireNonEmpty(runId, "Supply the independently verified hosted run ID");
    assert(envelope.source?.kind === "hosted" && envelope.source.repository === repository &&
      envelope.source.runId === runId, "Evidence belongs to a different hosted workflow");
  }
  if (topology === "physical") {
    requireNonEmpty(operatorKey, "Supply the trusted physical operator verification key");
    const key = createPublicKey(await readFile(operatorKey));
    const signature = await readFile(`${file}.sig`);
    assert(envelope.source?.kind === "operator" && key.asymmetricKeyType === "ed25519" &&
      verify(null, encoded, key, signature), "The physical evidence must be signed by its authorized operator");
  }
  requireNonEmpty(verificationKey, "Supply the pinned artifact verification key");
  const directory = dirname(file);
  const catalog = new Map();
  assert(Array.isArray(envelope.archives) && envelope.archives.length >= 2, "Complete signed build artifacts are required");
  for (const entry of envelope.archives) {
    assert(supervisorArchiveName.test(entry.name) && sha256.test(entry.sha256), "Invalid signed artifact reference");
    const archive = join(directory, "artifacts", entry.name);
    assert.equal(await verifySupervisorArchive(archive, verificationKey), entry.sha256, "Artifact checksum mismatch");
    const manifest = JSON.parse(execFileSync("tar", ["-xOzf", archive, "supervisor/release-manifest.json"], { encoding: "utf8", maxBuffer: 4_096 }));
    assert(manifest.buildId === entry.buildId && !catalog.has(entry.buildId), "Artifact release manifest and build reference differ");
    catalog.set(entry.buildId, { ...entry, manifest });
  }
  assert.equal(catalog.get(envelope.candidateBuildId)?.manifest.revision, expectedRevision, "The signed candidate artifact targets a different SHA");
  const sourceLog = new Map();
  assert(Array.isArray(envelope.transcripts), "List the observed scenario transcripts");
  for (const item of envelope.transcripts) {
    assert(reportName.test(item.name) && sha256.test(item.sha256) && !sourceLog.has(item.name), "Invalid transcript reference");
    const path = join(directory, item.name);
    const bytes = await readFile(path);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), item.sha256, "Transcript checksum mismatch");
    sourceLog.set(item.name, { path, bytes });
  }
  const controls = await qualifyControlTranscripts(["wss-controls.log", "https-controls.log"].map((name) => {
    assert(sourceLog.has(name), "Evidence is missing a required control transcript");
    return sourceLog.get(name).path;
  }));
  assert(controls.buildId === envelope.candidateBuildId && controls.webBuildId === envelope.webBuildId, "Controls were measured on other builds");
  const pairs = Object.entries(scenarios).flatMap(([id, expectedModes]) => expectedModes.map((mode) => `${id}/${mode}`));
  if (topology === "physical") pairs.push("D-F/physical");
  assert(Array.isArray(envelope.scenarios), "Scenario-specific reports are required");
  assert.deepEqual(envelope.scenarios.map(({ id, mode }) => `${id}/${mode}`).sort(), pairs.sort(),
    "Scenario reports must match the complete matrix");
  let physicalMachines;
  for (const reference of envelope.scenarios) {
    const bytes = await readFile(join(directory, reference.id, reference.mode, "report.json"));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), reference.sha256, "Scenario checksum mismatch");
    const witness = JSON.parse(bytes);
    assert(witness.id === reference.id && witness.mode === reference.mode && witness.revision === expectedRevision &&
      witness.attempt === expectedAttempt && witness.topology === topology, "Scenario identity does not match this qualification");
    assert(witness.outcome === "passed" && witness.productionWeb === true, "Scenario must complete on production Web");
    const artifacts = witness.artifacts;
    assert(Array.isArray(artifacts) && new Set(artifacts.map(({ hostId }) => hostId)).size >= minimumHosts[reference.id],
      `${reference.id} has too few signed artifact hosts`);
    for (const artifact of artifacts) {
      requireNonEmpty(artifact.hostId, "Observed artifact host ID is required");
      requireNonEmpty(artifact.storeId, "Observed artifact store ID is required");
      assert(catalog.get(artifact.buildId)?.sha256 === artifact.sha256, "Scenario did not use the verified artifact bytes");
    }
    const transcript = sourceLog.get(witness.transcript);
    assert(transcript, "The observed scenario transcript is required");
    const marker = witness.id === "D-F" ? "stage-d-physical-operator" : "stage-d-production-web-two-replicas";
    const observations = transcript.bytes.toString("utf8").split("\n").filter((line) =>
      line.startsWith(`{"evidence":"${marker}"`));
    assert.equal(observations.length, 1, "Transcript must contain one completed qualification observation");
    const observed = JSON.parse(observations[0]);
    assert.equal(observed.webBuildId, envelope.webBuildId, "Scenario was observed on another Web build");
    assert.deepEqual(observed.artifacts, artifacts.map(({ hostId, storeId, buildId }) => ({ hostId, storeId, buildId })),
      "Scenario build and host identities must come from the source observation");
    assert.deepEqual(observed.qualification?.[`${witness.id}/${witness.mode}`], { runs: witness.runs, facts: witness.facts },
      "Scenario report does not match its source observations");
    proveScenario(witness, artifacts, controls, catalog);
    contract.proveScenario(witness, artifacts, catalog);
    if (witness.id === "D-F") {
      const { machines } = witness.facts;
      physicalMachines = machines;
      assert.equal(new Set(machines.map((machine) => machine.operatorReceipt)).size, 3,
        "Each physical machine requires its own recorded operator observation");
      for (const machine of machines) {
        const attached = sourceLog.get(machine.operatorReceipt);
        assert(attached, "Physical operator receipts must be attached");
        const observations = attached.bytes.toString("utf8").split("\n").filter((line) =>
          line.startsWith('{"evidence":"stage-d-physical-machine"'));
        assert.equal(observations.length, 1, "Attach one completed physical machine observation per receipt");
        const operator = JSON.parse(observations[0]);
        assert(operator.revision === expectedRevision && operator.attempt === expectedAttempt,
          "Physical machine observation belongs to a different qualification");
        assert.deepEqual(operator.machine, machine, "Physical machine observation disagrees with the signed scenario");
      }
    }
  }
  const summary = { topology, revision: expectedRevision, attempt: expectedAttempt, proxyControl: controls.control, source: envelope.source?.kind };
  if (expected.requireRemoteProjectProbe || (expected.remoteProjectRecord && topology === "productionProxy")) {
    assert(contract === releaseEvidence && topology === "productionProxy", "The installed probe requires current production evidence");
    verifyInstalledBuilds(envelope, catalog);
    verifyRemoteProjectProbe(sourceLog.get("remote-project-probe.log"), envelope, catalog);
    summary.remoteProjectProbe = "passed";
  }
  if (expected.requireRemoteOperational) {
    assert(contract === releaseEvidence && topology === "productionProxy", "Remote operational qualification requires current production evidence");
    verifyInstalledBuilds(envelope, catalog);
    const opLog = sourceLog.get("remote-operational.log");
    assert(opLog, "Evidence is missing remote-operational.log transcript");
    const opLines = opLog.bytes.toString("utf8").split("\n").filter((line) =>
      line.startsWith('{"evidence":"installed-remote-operational"'));
    assert.equal(opLines.length, 1, "remote-operational.log must contain one completed proof bundle");
    const opProof = JSON.parse(opLines[0]);
    assert(
      Array.isArray(opProof.artifacts) && opProof.artifacts.length >= 2,
      "remote-operational.log must report verified candidate peer artifacts",
    );
    for (const art of opProof.artifacts) {
      requireNonEmpty(art.hostId, "Remote operational artifact hostId is required");
      requireNonEmpty(art.storeId, "Remote operational artifact storeId is required");
      assert.equal(
        art.buildId,
        envelope.candidateBuildId,
        "Remote operational artifact must come from the signed candidate build",
      );
      assert(catalog.has(art.buildId), "Remote operational artifact buildId must exist in verified catalog");
    }
    assert.notEqual(
      opProof.predecessorRefusal?.predecessorBuildId,
      envelope.candidateBuildId,
      "Remote operational predecessor refusal must come from a build distinct from the candidate build",
    );
    const verifiedOp = validateRemoteOperationalProof(opProof, {
      candidateSha: expectedRevision,
      webBuildId: envelope.webBuildId,
      artifactBuild: envelope.candidateBuildId,
      artifacts: opProof.artifacts,
      requireFullProfiles: true,
      requirePredecessorRefusal: true,
    });
    summary.remoteOperational = verifiedOp;
  }
  if (!expected.remoteProjectRecord) return summary;
  assert.equal(contract, releaseEvidence, "Archived evidence cannot qualify a remote project");
  const installed = topology === "physical" ? await verifyInstalledCompanion(expected, expectedRevision, expectedAttempt) : undefined;
  const remoteProject = await verifyRemoteProjectRecord(expected.remoteProjectRecord, envelope,
    catalog.get(envelope.candidateBuildId), {
      operatorKey, physicalMachines, installed, imageDigest: expected.imageDigest,
      stageSha256: createHash("sha256").update(encoded).digest("hex"),
    });
  return { ...summary, remoteProject };
}

if (import.meta.main) {
  const [, , command] = process.argv;
  let report;
  if (command === "--proxy-controls") report = await qualifyControlTranscripts(process.argv.slice(3));
  else {
    const { positionals: [path, candidate, attempt], values } = parseArgs({ allowPositionals: true, options: {
      topology: { type: "string" }, "verification-key": { type: "string" }, "operator-key": { type: "string" },
      repository: { type: "string" }, "run-id": { type: "string" }, "archived-v1": { type: "boolean" },
      "archived-v2": { type: "boolean" }, "remote-project-record": { type: "string" },
      "require-remote-project-probe": { type: "boolean" },
      "require-remote-operational": { type: "boolean" },
      "image-digest": { type: "string" }, "installed-evidence": { type: "string" },
      "installed-remote-project-record": { type: "string" },
    } });
    assert(path && candidate && attempt, "Usage: node scripts/stage-d-qualification.mjs EVIDENCE_JSON CANDIDATE_SHA ATTEMPT --topology MODE --verification-key PATH");
    assert(!(values["archived-v1"] && values["archived-v2"]), "Choose one historical evidence format");
    if (values["require-remote-project-probe"])
      assert(!values["archived-v1"] && !values["archived-v2"], "Remote project probes require current evidence");
    if (values["require-remote-operational"])
      assert(!values["archived-v1"] && !values["archived-v2"], "Remote operational probes require current evidence");
    const remoteProjectRecord = values["remote-project-record"];
    if (remoteProjectRecord !== undefined) assert(remoteProjectRecord && !values["archived-v1"] && !values["archived-v2"],
      "Supply a current remote project record");
    if (values["image-digest"] || values["installed-evidence"] || values["installed-remote-project-record"])
      assert(remoteProjectRecord, "Supply the remote project record for this release");
    const expected = { remoteProjectRecord, requireRemoteProjectProbe: values["require-remote-project-probe"],
      requireRemoteOperational: values["require-remote-operational"],
      imageDigest: values["image-digest"],
      installedEvidence: values["installed-evidence"], installedRecord: values["installed-remote-project-record"],
      topology: values.topology, verificationKey: values["verification-key"], operatorKey: values["operator-key"],
      repository: values.repository, runId: values["run-id"] };
    if (values["archived-v1"]) report = await validateArchivedStageDQualification(resolve(path), candidate, attempt);
    else if (values["archived-v2"]) report = await validateArchivedStageDScenarioQualification(resolve(path), candidate, attempt, expected);
    else report = await validateStageDQualification(resolve(path), candidate, attempt, expected);
  }
  process.stdout.write(JSON.stringify(report) + "\n");
}
