import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { qualifyControlSamples, qualifyControlTranscripts, validateStageDQualification } from "./stage-d-qualification.mjs";

function measurements() {
  return ["wss", "httpsPoll"].flatMap((mode) =>
    ["dispatch", "cancel", "humanInput"].flatMap((operation) =>
      Array.from({ length: 50 }, (_, index) => ({
        mode, operation, commandId: `${mode}/${operation}/${index}`, outcome: "accepted",
        rttMs: 25, elapsedMs: 400,
        bulk: { kind: "range", bytes: 8388608, activeAtAcceptance: true },
      })),
    ),
  );
}

test("rejects missing samples, duplicated receipts and late acceptance while preserving separate mode thresholds", () => {
  const samples = measurements();
  assert.equal(qualifyControlSamples(samples).length, 6);
  assert.throws(() => qualifyControlSamples(samples.slice(1)), /Missing wss\/dispatch/u);
  assert.throws(() => qualifyControlSamples([...samples, samples[0]]), /multiple measurements/u);
  const late = samples.map((sample, index) => index >= 50 && index < 53 ? { ...sample, elapsedMs: 2100 } : sample);
  assert.throws(() => qualifyControlSamples(late), /wss\/cancel exceeds the p95/u);
  const afterBulk = samples.map((sample, index) => index === 50 ? { ...sample, bulk: { ...sample.bulk, activeAtAcceptance: false } } : sample);
  assert.throws(() => qualifyControlSamples(afterBulk), /must overlap/u);
});

test("combines complete production mode transcripts only for the same Web and supervisor builds", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-control-transcripts-"));
  const paths = [join(root, "wss.log"), join(root, "https.log")];
  const samples = measurements();
  const report = (mode, artifactBuild, webBuildId = "web-current") => JSON.stringify({
    evidence: "stage-d-production-web-two-replicas", artifactBuild, webBuildId, controlledWorkloadSocket: false,
    tls: true, proxyRejectedUpgrade: true, crossReplicaDiagnostics: true,
    controlLoad: { fallbackAvailabilityMs: 1000, heldTransfers: 100, maxBufferedBytes: 65536 },
    controlSamples: samples.filter((sample) => sample.mode === mode),
  });
  try {
    await writeFile(paths[0], report("wss", "current"));
    await writeFile(paths[1], report("httpsPoll", "different"));
    await assert.rejects(qualifyControlTranscripts(paths), /same signed build/u);
    await writeFile(paths[1], report("httpsPoll", "current", "web-different"));
    await assert.rejects(qualifyControlTranscripts(paths), /same Web build/u);
    await writeFile(paths[1], report("httpsPoll", "current"));
    assert.equal((await qualifyControlTranscripts(paths)).control.length, 6);
    await writeFile(paths[1], "Fixture stopped before cleanup");
    await assert.rejects(qualifyControlTranscripts(paths), /completed production fixture/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("QL-HIN-03 requires every production and physical report with its candidate, topology and unmodified bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-stage-d-evidence-"));
  const file = join(root, "evidence.json");
  const revision = "a".repeat(40);
  const attempt = "local-1";
  const topology = "physical";
  const pairs = [
    ["D-A", "wss"], ["D-A", "httpsPoll"], ["D-B", "mixed"], ["D-C", "wssToHttps"],
    ["D-C", "httpsToWss"], ["D-D", "mixed"], ["D-E", "httpsPoll"], ["D-F", "physical"],
  ];
  const scenarios = [];
  try {
    for (const [id, mode] of pairs) {
      const directory = join(root, id, mode);
      await mkdir(directory, { recursive: true });
      const bytes = JSON.stringify({
        id, mode, revision, attempt, topology, outcome: "passed",
        productionWeb: true, packagedSupervisors: true,
        artifacts: [1, 2, 3].map((n) => ({
          hostId: `host-${n}`, buildId: `build-${n}`, sha256: "b".repeat(64),
        })),
        machines: [1, 2, 3].map((n) => ({
          hostId: `host-${n}`, machineId: `machine-${n}`, networkId: `network-${n}`,
          inboundBlocked: true, ...(n === 3 ? { mode: "httpsPoll", upgradeBlocked: true } : {}),
        })),
        networkTimings: [1, 2, 3].map((n) => ({ hostId: `host-${n}`, rttMs: 130,
          elapsedMs: 450, mode: n === 3 ? "httpsPoll" : "wss", operation: "dispatch" })),
      });
      await writeFile(join(directory, "report.json"), bytes);
      scenarios.push({ id, mode, sha256: createHash("sha256").update(bytes).digest("hex") });
    }
    const envelope = { schemaVersion: 1, revision, attempt, topology, cleanup: "passed", scenarios, proxyControlSamples: measurements() };
    await writeFile(file, JSON.stringify({ ...envelope, scenarios: scenarios.slice(0, -1) }));
    await assert.rejects(validateStageDQualification(file, revision, attempt), /complete matrix/u);
    await writeFile(file, JSON.stringify(envelope));
    assert.equal((await validateStageDQualification(file, revision, attempt)).topology, "physical");
    await assert.rejects(validateStageDQualification(file, "c".repeat(40), attempt), /another candidate/u);
    await writeFile(join(root, "D-F", "physical", "report.json"), "{}");
    await assert.rejects(validateStageDQualification(file, revision, attempt), /checksum mismatch/u);
    const thirdHostReport = join(root, "D-A", "wss", "report.json");
    const thirdHost = JSON.parse(await readFile(thirdHostReport, "utf8"));
    const incomplete = JSON.stringify({ ...thirdHost, artifacts: thirdHost.artifacts.slice(0, 2) });
    await writeFile(thirdHostReport, incomplete);
    const incompleteReport = { ...scenarios[0], sha256: createHash("sha256").update(incomplete).digest("hex") };
    await writeFile(file, JSON.stringify({ ...envelope, scenarios: [incompleteReport, ...scenarios.slice(1)] }));
    await assert.rejects(validateStageDQualification(file, revision, attempt), /D-A has too few observed artifact hosts/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
