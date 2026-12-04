import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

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

export async function validateStageDQualification(file, expectedRevision, expectedAttempt) {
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

if (import.meta.main) {
  const [, , path, candidate, attempt] = process.argv;
  assert(path, "Usage: node scripts/stage-d-qualification.mjs EVIDENCE_JSON CANDIDATE_SHA ATTEMPT");
  const report = path === "--proxy-controls"
    ? await qualifyControlTranscripts(process.argv.slice(3))
    : await validateStageDQualification(resolve(path), candidate, attempt);
  process.stdout.write(JSON.stringify(report) + "\n");
}
