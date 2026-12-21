import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  qualifyControlSamples, qualifyControlTranscripts, validateArchivedStageDQualification, validateArchivedStageDScenarioQualification,
  validateStageDQualification,
} from "./stage-d-qualification.mjs";
import { validateRemoteOperationalProof } from "./remote-operational-proof.mjs";

test("archived evidence cannot qualify the installed remote project probe", () => {
  for (const archive of ["--archived-v1", "--archived-v2"]) {
    assert.throws(() => execFileSync(process.execPath, [
      fileURLToPath(new URL("./stage-d-qualification.mjs", import.meta.url)),
      "historical.json", "a".repeat(40), "1", archive, "--require-remote-project-probe",
    ], { stdio: "pipe" }), /Remote project probes require current evidence/u);
  }
});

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
    await assert.rejects(validateArchivedStageDQualification(file, revision, attempt), /complete matrix/u);
    await writeFile(file, JSON.stringify(envelope));
    await assert.rejects(validateStageDQualification(file, revision, attempt, { topology }), /historical|archived|scenario-specific/u);
    assert.equal((await validateArchivedStageDQualification(file, revision, attempt)).topology, "physical");
    await assert.rejects(validateArchivedStageDQualification(file, "c".repeat(40), attempt), /another candidate/u);
    await writeFile(join(root, "D-F", "physical", "report.json"), "{}");
    await assert.rejects(validateArchivedStageDQualification(file, revision, attempt), /checksum mismatch/u);
    const thirdHostReport = join(root, "D-A", "wss", "report.json");
    const thirdHost = JSON.parse(await readFile(thirdHostReport, "utf8"));
    const incomplete = JSON.stringify({ ...thirdHost, artifacts: thirdHost.artifacts.slice(0, 2) });
    await writeFile(thirdHostReport, incomplete);
    const incompleteReport = { ...scenarios[0], sha256: createHash("sha256").update(incomplete).digest("hex") };
    await writeFile(file, JSON.stringify({ ...envelope, scenarios: [incompleteReport, ...scenarios.slice(1)] }));
    await assert.rejects(validateArchivedStageDQualification(file, revision, attempt), /D-A has too few observed artifact hosts/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("QL-RPW-12 QL-EDGE-RPW-08 release evidence checks each outcome against signed builds and the scenario's own receipt and result", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "maister-stage-d-release-"));
  const evidence = join(directory, "evidence.json");
  const verificationKey = join(directory, "verification.pem");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const revision = "e".repeat(40);
  const attempt = "observed-1";
  const topology = "productionProxy";
  const buildSuffix = "c6002328-2402-4cd6-8ad6-0cfb9d172c9a";
  const webBuildId = `stage-d-${revision}-${buildSuffix}`;
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
  async function write(name, data) {
    const bytes = JSON.stringify(data);
    await writeFile(join(directory, name), bytes + "\n");
    return { name, sha256: sha(bytes + "\n") };
  }
  const build = "stage-d-current";
  let artifacts;
  try {
    await mkdir(join(directory, "artifacts"));
    await mkdir(join(directory, "supervisor"));
    await writeFile(verificationKey, publicKey.export({ type: "spki", format: "pem" }));
    const archives = [];
    for (const [buildId, release] of [[build, "0.1.0"], ["stage-d-narrow", "0.1.0-qualification.without-checkpoint.fixture"],
      ["stage-d-incompatible", "0.1.0-qualification.unsupported-wire.fixture"], ["stage-d-previous", "0.0.9"]]) {
      await write("supervisor/release-manifest.json", { schemaVersion: 1, revision, buildId, release,
        target: "linux-x64", backend: { id: "host-process", version: "1" } });
      const name = `maister-supervisor-${release}-linux-x64-${buildId}.tar.gz`;
      const path = join(directory, "artifacts", name);
      execFileSync("tar", ["-czf", path, "-C", directory, "supervisor/release-manifest.json"]);
      const sha256 = sha(await readFile(path));
      const checksum = Buffer.from(`${sha256}  ${name}\n`);
      await writeFile(path + ".sha256", checksum);
      await writeFile(path + ".sha256.sig", sign(null, checksum, privateKey));
      archives.push({ name, sha256, buildId });
    }
    artifacts = [1, 2, 3].map((n) => ({ hostId: `host-${n}`, storeId: `store-${n}`, buildId: build, sha256: archives[0].sha256 }));
    artifacts.push({ ...artifacts[0], buildId: archives[1].buildId, sha256: archives[1].sha256 });
    artifacts.push({ ...artifacts[1], buildId: archives[1].buildId, sha256: archives[1].sha256 });
    artifacts.push({ hostId: "protocol-host", storeId: "protocol-store", buildId: archives[2].buildId, sha256: archives[2].sha256 });
    const controlSamples = measurements();
    const writeControls = (buildId) => Promise.all(["wss", "httpsPoll"].map((mode) => write(mode === "wss" ? "wss-controls.log" : "https-controls.log", {
      evidence: "stage-d-production-web-two-replicas", artifactBuild: build, webBuildId: buildId, controlledWorkloadSocket: false,
      tls: true, proxyRejectedUpgrade: true, crossReplicaDiagnostics: true,
      controlSamples: controlSamples.filter((sample) => sample.mode === mode),
      controlLoad: { fallbackAvailabilityMs: 500, heldTransfers: 100, maxBufferedBytes: 65536 },
    })));
    const makeRun = (name, hostId, terminalSequence = "12") => {
      const run = { requestId: `request-${name}`, runId: name, hostId, assignmentId: `assignment-${name}`,
        commandId: `command-${name}`, epoch: 1 };
      return { ...run, receipt: { commandId: run.commandId, assignmentId: run.assignmentId, epoch: 1,
        acceptedAt: "2026-12-04T12:00:00Z", terminalSequence, terminalEventId: `event-${name}` },
      result: { status: "Review", runId: name, terminalEventId: `event-${name}` } };
    };
    const retainedRun = makeRun("checkpointed", "host-2");
    const checkpoint = { runId: retainedRun.runId, hostId: retainedRun.hostId, assignmentId: retainedRun.assignmentId,
      epoch: retainedRun.epoch, commandId: "checkpoint" };
    const cases = [
      ...["wss", "httpsPoll"].map((mode) => ["D-A", mode, [makeRun(mode, "host-3")], {
        newHostId: "host-3", priorOccupiedHostIds: ["host-1", "host-2"], queuedRequestId: `request-${mode}`,
        dispatchedRunId: mode, inboundBlocked: true, deliveryMode: mode,
        inventory: { supervisor: { release: "0.1.0", buildId: build }, backend: { id: "host-process", version: "1" },
          daemonEnvironment: { os: "linux", version: "6.14", arch: "x64" },
          executionEnvironment: { os: "linux", version: "6.14", arch: "x64" } },
      }]),
      ["D-B", "mixed", [makeRun("a", "host-1"), makeRun("b", "host-2"), makeRun("c", "host-1"), makeRun("d", "host-1")], {
        initialRuns: [{ runId: "a", hostId: "host-1" }, { runId: "b", hostId: "host-2" }],
        concurrencyOverlap: true, excessQueued: true, unauthorizedProjectRefused: true, pinnedHostId: "host-1", releasedSlotRunId: "c",
        excessRunId: "d", excessRequestId: "request-d",
      }],
      ...["wssToHttps", "httpsToWss"].map((mode) => ["D-C", mode, [makeRun(mode, "host-1", "0"), makeRun("independent", "host-2")], {
        recoveredRunId: mode, independentRunId: "independent", humanInput: { id: "input-1", runId: mode, delivered: true },
        before: { hostId: "host-1", storeId: "store-1", mode: mode === "wssToHttps" ? "wss" : "httpsPoll", generation: "2" },
        after: { hostId: "host-1", storeId: "store-1", mode: mode === "wssToHttps" ? "httpsPoll" : "wss", generation: "3" },
        lostAcceptanceCommandId: `command-${mode}`, matchedReceiptCommandId: `command-${mode}`,
        executionCount: 1, resultCount: 1, diffSha256: "5".repeat(64),
      }]),
      ["D-D", "mixed", [makeRun("upgrade", "host-1"), retainedRun], {
        upgrade: { hostId: "host-1", storeId: "store-1", beforeBuild: archives[1].buildId, afterBuild: build,
          compatibleRun: { runId: "upgrade", buildId: archives[1].buildId } },
        incompatible: { hostId: "protocol-host", buildId: archives[2].buildId, status: 426, noDelivery: true },
        revoked: { hostId: "host-1", status: 403, noDelivery: true },
        narrow: { buildId: archives[1].buildId, storeId: "store-2", operations: ["project.facade.https-proof.v1"],
          waiting: { ...checkpoint, state: "queued", reason: "waiting_for_transport_capability" },
          recovered: { ...checkpoint, state: "succeeded", receipt: { ...retainedRun.receipt, commandId: checkpoint.commandId,
            terminalEventId: "checkpoint-terminal" } }, checkpointRunRefused: true },
      }],
      ["D-E", "httpsPoll", [makeRun("fallback", "host-2")], {
        fallbackRunId: "fallback", fallbackHostId: "host-2", mode: "httpsPoll", outstandingReceive: true, upgradeStatus: 403,
      }],
    ];
    const installedBuilds = { current: build, previous: archives[3].buildId, narrow: archives[1].buildId,
      incompatible: archives[2].buildId };
    const envelope = { schemaVersion: 3, revision, attempt, topology, cleanup: "passed", webBuildId, installedBuilds,
      candidateBuildId: build, archives, source: { kind: "local" } };
    const probe = {
      evidence: "stage-d-production-web-two-replicas", webBuildId, artifactBuild: build,
      controlledWorkloadSocket: false, tls: true, artifacts: artifacts.slice(0, 1),
      verifiedRegistration: { mode: "wss", commit: revision, projectId: "reg-w", hostId: "host-1", binding: "applied" },
      verifiedPollRegistration: { mode: "httpsPoll", commit: revision, projectId: "reg-h", hostId: "host-1", binding: "applied" },
      lostGitReplies: [],
    };
    for (const [mode, key] of [["wss", "wssEntry"], ["httpsPoll", "polledEntry"]]) {
      const checkpoint = makeRun("rewind-" + mode, "host-1");
      const restore = structuredClone(checkpoint);
      restore.commandId = restore.receipt.commandId = "restore-" + mode;
      restore.receipt.terminalEventId = restore.result.terminalEventId = "restored-" + mode;
      probe[key] = { mode, checkpoint, restore, skillReads: 2, tree: revision };
      const loss = { mode, id: checkpoint.commandId, correlationId: "loss-" + mode };
      probe.lostGitReplies.push(loss);
      if (mode === "httpsPoll") probe.lostGitReplies.push(loss);
    }
    async function publish(suppliedCases = cases, changes = {}) {
      const observedWebBuildId = changes.webBuildId ?? webBuildId;
      const qualification = {};
      const scenarios = [];
      const machineTranscripts = [];
      for (const [id, mode, runs, facts] of suppliedCases) {
        qualification[`${id}/${mode}`] = { runs, facts };
        await mkdir(join(directory, id, mode), { recursive: true });
        const report = await write(`${id}/${mode}/report.json`, {
          id, mode, revision, attempt, topology: changes.topology ?? topology, outcome: "passed", productionWeb: true,
          artifacts, runs, facts, transcript: id === "D-F" ? "physical.log" : "production.log",
        });
        scenarios.push({ id, mode, sha256: report.sha256 });
        if (id === "D-F") {
          machineTranscripts.push(await write("physical.log", { evidence: "stage-d-physical-operator", webBuildId: observedWebBuildId,
            qualification: { "D-F/physical": { runs, facts } },
            artifacts: artifacts.map(({ hostId, storeId, buildId }) => ({ hostId, storeId, buildId })) }));
          for (const machine of facts.machines)
            machineTranscripts.push(await write(machine.operatorReceipt, { evidence: "stage-d-physical-machine", revision, attempt, machine }));
        }
      }
      const transcript = await write("production.log", { evidence: "stage-d-production-web-two-replicas", webBuildId: observedWebBuildId, qualification,
        artifacts: artifacts.map(({ hostId, storeId, buildId }) => ({ hostId, storeId, buildId })) });
      machineTranscripts.push(await write("remote-project-probe.log", probe));
      const controlLogs = await writeControls(observedWebBuildId);
      await write("evidence.json", { ...envelope, ...changes, transcripts: [transcript, ...controlLogs, ...machineTranscripts], scenarios });
    }
    await publish();
    const expected = { topology, verificationKey };
    assert.equal((await validateStageDQualification(evidence, revision, attempt, expected)).source, "local");
    const recordPath = join(directory, "remote-project.json");
    const imageDigest = "sha256:" + sha("production");
    const remote = { ...expected, remoteProjectRecord: recordPath, imageDigest };
    const probeExpected = { ...expected, requireRemoteProjectProbe: true };
    await publish(cases, { installedBuilds: { ...installedBuilds, previous: build } });
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, probeExpected), /four distinct/u);
    probe.verifiedPollRegistration.projectId = probe.verifiedRegistration.projectId;
    await publish();
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, probeExpected), /independent registrations/u);
    probe.verifiedPollRegistration.projectId = "reg-h";
    const originalArtifact = probe.artifacts[0];
    probe.artifacts[0] = { ...originalArtifact, sha256: sha("different archive") };
    await publish();
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, probeExpected), /probe artifact/u);
    probe.artifacts[0] = originalArtifact;
    probe.wssEntry.tree = "a".repeat(41);
    await publish();
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, probeExpected), /tree ID/u);
    probe.wssEntry.tree = "a".repeat(64);
    await publish();
    const checked = await validateStageDQualification(evidence, revision, attempt, probeExpected);
    assert.equal(checked.remoteProjectProbe, "passed");
    assert.equal(checked.remoteProject, undefined);
    await t.test("rejects seeded Stage D evidence as remote project qualification", async () => {
      await write("remote-project.json", { schemaVersion: 1, revision, attempt, seeded: true });
      await assert.rejects(validateStageDQualification(evidence, revision, attempt, remote), /unseeded/u);
    });
    const roles = ["primary", "selected", "denied"];
    const remoteMachines = Object.fromEntries(["wss", "httpsPoll"].map((mode) =>
      [mode, Object.fromEntries(roles.map((role) => [role, {
        hostId: mode + "-host-" + role, storeId: mode + "-store-" + role,
        buildId: build, archiveSha256: archives[0].sha256, transport: mode,
      }]))]));
    const matrix = ["registration", "configuration", "taskAdmission", "checkpoint", "humanInput", "children",
      "workload", "publication", "promotion", "agent", "mcp", "interrupt", "offline", "fence", "placement",
      "cleanup", "coexistence", "scratch"];
    function receiptFor({ observationId, effect, revision, attempt, archiveSha256 }) {
      const { commandId, intentId, receiptId, effectId, projectId, hostId, storeId, executor,
        operation, method, mode, applicationCount, runId, assignmentId, epoch, terminalEventId,
        generation, resultValid, state } = effect;
      return {
        audit: { observationId, revision, attempt, archiveSha256, commandId, intentId, receiptId,
          effectId, projectId, hostId, storeId, executor, operation, method, mode, applicationCount,
          runId, assignmentId, epoch },
        result: { commandId, receiptId, effectId, runId, terminalEventId, generation, resultValid, state },
      };
    }
    const outcomes = ["wss", "httpsPoll"].flatMap((mode) => matrix.map((operation, index) => {
      const key = mode + "-" + operation;
      const effect = {
        commandId: "command-" + key, receiptId: "receipt-" + key, effectId: "applied-" + key,
        intentId: "intent-" + key, ...remoteMachines[mode].selected, executor: "workload", operation, mode,
        projectId: "private-" + mode, state: "applied", applicationCount: 1, epoch: 1,
        effectiveOperations: [operation], method: operation, runId: key, attemptId: "node-" + key,
        assignmentId: "assignment-" + key, sessionId: "session-" + key, packageRevision: revision,
        definitionRevision: revision, runnerId: "selected", adapter: "fixture", model: "fixture",
        generation: 1, terminalEventId: "terminal-" + key, resultValid: true,
      };
      const facts = {
        registration: { initialProjectCount: 0, uiRegistered: true, apiRegistered: true, initialCheckoutCount: 0,
          registrationReceipt: "registered", appliedBinding: "binding", projectsPerIntent: 1 },
        configuration: { readCommit: revision, publishedCommit: revision, setupReceipt: "setup", staleProjections: 0 },
        taskAdmission: { checkoutCommit: revision, taskId: "task", graphSha256: sha("graph"), staleAdmissions: 0 },
        checkpoint: { beforeTree: revision, restoredTree: revision, attempts: ["first", effect.attemptId], checkpointRef: "ref" },
        humanInput: { answerOwner: "owner", feedbackSha256: sha("feedback"), continuations: 1 },
        children: { parentRunId: key, childRunId: "child", writers: 1, orphans: 0 },
        workload: { exitCode: 0, reportSha256: sha("report"), fetchedSha256: sha("report"), processId: "process" },
        publication: { approvedCommit: revision, providerHead: revision, advances: 1, issuer: "approved" },
        promotion: { reviewedSha256: sha("delivery"), appliedSha256: sha("delivery"), deliveryReceipt: "delivery" },
        agent: { actor: "actor", successors: 1, unauthorizedWrites: 0 },
        mcp: { skillRevision: revision, stdioReceipt: "stdio", networkReceipt: "network", untrustedSpawns: 0 },
        interrupt: { recoveredCommandId: effect.commandId, recoveredAssignmentId: effect.assignmentId,
          recoveredEpoch: 1, originalRequestSha256: sha(key), replayRequestSha256: sha(key) },
        offline: { inventoryBefore: sha(key), inventoryOffline: sha(key), resumedHostId: effect.hostId },
        fence: { deniedBytes: 0, deniedEffects: 0, refusalCode: "UNAUTHORIZED" },
        placement: { pinnedHostId: effect.hostId, automaticHostId: effect.hostId, invalidPinsAccepted: 0 },
        cleanup: { removed: true, holds: 0, disposalReceipt: "removed", registeredWorktrees: 0 },
        coexistence: { local: "passed", direct: "passed", beforeSha256: sha(key), afterSha256: sha(key) },
        scratch: { inputSha256: sha(key), deliveredSha256: sha(key), injections: 1, holds: 0, objectHostId: effect.hostId },
      }[operation];
      const receipt = receiptFor({ observationId: key, effect, revision, attempt, archiveSha256: archives[0].sha256 });
      effect.resultSha256 = sha(JSON.stringify(receipt.result));
      effect.auditSha256 = sha(JSON.stringify(receipt.audit));
      return {
        evidence: "remote-project-journey-v1", revision, attempt, topology, webBuildId, imageDigest,
        platform: "linux-x64", buildId: build, archiveSha256: archives[0].sha256, observer: "test",
        mode, journey: "J" + String(index + 1).padStart(2, "0"), operation, observationId: key,
        sourceCommit: revision, sourceKind: "remote", repoPath: null, projectId: effect.projectId,
        approvalRef: "approval", verifiedAt: new Date().toISOString(), verdict: "passed", effect, facts,
        controls: Object.fromEntries(["webCheckout", "primaryExecution", "deniedHostExecution", "sharedStorage",
          "supervisorDatabase", "deniedDisclosure", "earlyRelease", "duplicateEffect"].map((id) =>
          [id, { count: 0, positiveControl: 1 }])),
      };
    }));
    async function publishRemote(rows, extra = {}) {
      const transcript = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
      const receipts = rows.map((row) => JSON.stringify(receiptFor(row))).join("\n") + "\n";
      await writeFile(join(directory, "remote-project-receipts.log"), receipts);
      await writeFile(join(directory, "remote-project-journeys.log"), transcript);
      await write("remote-project.json", { schemaVersion: 1, seeded: false, revision, attempt, topology,
        stageSha256: sha(await readFile(evidence)),
        webBuildId, imageDigest, machines: remoteMachines, teardown: "passed", pendingEffects: 0, remainingResources: 0,
        transcriptSha256: sha(transcript), receiptsSha256: sha(receipts), ...extra });
    }
    await publishRemote(outcomes);
    const installed = await validateStageDQualification(evidence, revision, attempt, remote);
    assert.equal(installed.remoteProject.journeys, 36);
    assert.equal(installed.remoteProject.installed, "passed");
    assert.equal(installed.remoteProject.physical, "pending");
    assert.equal(installed.remoteProject.external, "pending");
    const companion = await mkdtemp(join(tmpdir(), "maister-installed-evidence-"));
    t.after(() => rm(companion, { recursive: true, force: true }));
    await cp(directory, companion, { recursive: true });
    await writeFile(join(directory, "remote-project-receipts.log"), "{}\n");
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, remote), /receipt log digest/u);
    for (const operation of matrix) {
      const rows = structuredClone(outcomes);
      const row = rows.find((item) => item.operation === operation);
      row.facts = {};
      await publishRemote(rows);
      await assert.rejects(validateStageDQualification(evidence, revision, attempt, remote), undefined, operation);
    }
    for (const [mutate, reason] of [
      [(rows) => { rows[2].effect.resultSha256 = sha("substituted"); }, /result digest/u],
      [(rows) => { rows[3].effect.auditSha256 = sha("another"); }, /audit digest/u],
      [(rows) => { rows[3].facts.restoredTree = "a".repeat(40); }, /restoredTree/u],
      [(rows) => { rows[7].facts.providerHead = "a".repeat(40); }, /providerHead/u],
      [(rows) => { rows[11].facts.recoveredEpoch = 2; }, /epoch/u],
      [(rows) => { rows[17].facts.injections = 2; }, /injections/u],
      [(rows) => rows.pop(), /Missing remote project journeys/u],
      [(rows) => { rows[0].facts.initialProjectCount = 1; }, /unseeded/u],
      [(rows) => { rows[7].attempt = "other"; }, /attempt/u],
      [(rows) => { rows[1].archiveSha256 = sha("old"); }, /artifact/u],
      [(rows) => { rows[3].effect.hostId = remoteMachines.wss.denied.hostId; }, /wrong host/u],
      [(rows) => { rows[4].effect.state = "accepted"; }, /acceptance/u],
      [(rows) => { rows[6].effect.executor = "connector"; }, /executor/u],
      [(rows) => { rows[20].effect.receiptId = rows[2].effect.receiptId; }, /Reused effect/u],
      [(rows) => { rows[18].projectId = rows[18].effect.projectId = rows[0].projectId; }, /disjoint/u],
      [(rows) => { rows[5].effect.applicationCount = 2; }, /Duplicate effect/u],
      [(rows) => { rows[8].controls.webCheckout.positiveControl = 0; }, /negative control/u],
      [(rows) => { rows[15].facts.removed = false; }, /disposal/u],
    ]) {
      const changed = structuredClone(outcomes);
      mutate(changed);
      await publishRemote(changed);
      await assert.rejects(validateStageDQualification(evidence, revision, attempt, remote), reason);
    }
    await publishRemote(outcomes, { stageSha256: sha("wrong") });
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, remote), /Stage D digest/u);
    await publishRemote(outcomes);
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, { ...remote, imageDigest: "sha256:" + sha("old") }),
      /image digest/u);
    const sharedStores = structuredClone(remoteMachines);
    sharedStores.httpsPoll.denied.storeId = sharedStores.wss.selected.storeId;
    await publishRemote(outcomes, { machines: sharedStores });
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, remote), /distinct storeId/u);
    await publishRemote(outcomes, { revision: "c".repeat(40) });
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, remote), /revision/u);
    await publish(cases, { source: { kind: "hosted", repository: "stage-d/fixture", runId: "42" } });
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, expected), /independently verified hosted repository/u);
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, { ...expected, repository: "stage-d/fixture", runId: "41" }),
      /different hosted workflow/u);
    assert.equal((await validateStageDQualification(evidence, revision, attempt,
      { ...expected, repository: "stage-d/fixture", runId: "42" })).source, "hosted");
    await publish();
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, { ...expected, topology: "physical" }), /differs/u);
    await publish(cases, { topology: "physical" });
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, { ...expected, topology: "physical" }), /operator verification key/u);
    for (const [mutate, reason] of [
      [(run) => { delete run.assignmentId; }, /assignmentId/u],
      [(run) => { delete run.receipt; }, /must match/u],
      [(run) => { run.receipt.terminalSequence = "00"; }, /terminal outbox sequence/u],
      [(run) => { run.receipt.terminalSequence = 0; }, /terminal outbox sequence/u],
      [(run) => { delete run.result; }, /result must correlate/u],
      [(_run, facts) => { delete facts.before.mode; }, /both delivery modes/u],
      [(_run, facts) => { delete facts.diffSha256; }, /verified diff/u],
    ]) {
      const modified = structuredClone(cases);
      mutate(modified[3][2][0], modified[3][3]);
      await publish(modified);
      await assert.rejects(validateStageDQualification(evidence, revision, attempt, expected), reason);
    }
    await t.test("refuses a failed Run in the third-host scenario", async () => {
      const modified = structuredClone(cases);
      modified[0][2][0].result.status = "Failed";
      await publish(modified);
      await assert.rejects(validateStageDQualification(evidence, revision, attempt, expected), /successful Run/u);
    });
    await t.test("refuses a checkpoint witness without assignment IDs", async () => {
      const modified = structuredClone(cases);
      delete modified[5][3].narrow.waiting.assignmentId;
      delete modified[5][3].narrow.recovered.assignmentId;
      await publish(modified);
      await assert.rejects(validateStageDQualification(evidence, revision, attempt, expected), /checkpoint assignment/u);
    });
    await t.test("refuses a completed Run unrelated to mixed-version recovery", async () => {
      const modified = structuredClone(cases);
      modified[5][2] = [makeRun("unrelated", "host-2")];
      await publish(modified);
      await assert.rejects(validateStageDQualification(evidence, revision, attempt, expected), /observed Runs and owners/u);
    });
    await t.test("refuses a changed checkpoint epoch or a missing receipt", async () => {
      const modified = structuredClone(cases);
      const { recovered } = modified[5][3].narrow;
      recovered.epoch += 1;
      await publish(modified);
      await assert.rejects(validateStageDQualification(evidence, revision, attempt, expected), /original Run, owner, assignment, epoch and command/u);
      recovered.epoch -= 1;
      delete recovered.receipt;
      await publish(modified);
      await assert.rejects(validateStageDQualification(evidence, revision, attempt, expected), /retained receipt must match/u);
    });
    await t.test("refuses evidence from a foreign or unbound Web build", async () => {
      for (const wrongBuild of [`stage-d-${"a".repeat(40)}-${buildSuffix}`, "ordinary-next-build"]) {
        await publish(cases, { webBuildId: wrongBuild });
        await assert.rejects(validateStageDQualification(evidence, revision, attempt, expected), /Web build.*revision/u);
      }
    });
    await t.test("reads v2 only in historical mode", async () => {
      const historical = structuredClone(cases);
      const { narrow } = historical[5][3];
      Object.assign(narrow, { beforeCommandId: checkpoint.commandId, recoveredCommandId: checkpoint.commandId,
        beforeAssignmentId: checkpoint.assignmentId, recoveredAssignmentId: checkpoint.assignmentId });
      await publish(historical, { schemaVersion: 2, webBuildId: "archived-web" });
      await assert.rejects(validateStageDQualification(evidence, revision, attempt, expected), /schema v3/u);
      assert.equal((await validateArchivedStageDScenarioQualification(evidence, revision, attempt, expected)).archivedSchemaVersion, 2);
    });
    const missingNarrow = structuredClone(cases);
    delete missingNarrow[5][3].narrow;
    await publish(missingNarrow);
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, expected), /mandatory downlevel/u);
    const operator = generateKeyPairSync("ed25519");
    const operatorKey = join(directory, "operator.pem");
    await writeFile(operatorKey, operator.publicKey.export({ type: "spki", format: "pem" }));
    const machines = artifacts.slice(0, 3).map(({ hostId, storeId, buildId }, index) => ({
      hostId, storeId, buildId, machineId: `mac-${index}`, networkId: `network-${index}`, runId: `physical-${index}`,
      mode: index === 2 ? "httpsPoll" : "wss", upgradeBlocked: index === 2, inboundBlocked: true,
      webRestartRequired: false, adapterExecuted: true, rttMs: 120, dispatchMs: 700, operatorReceipt: `network-${index}.log`,
    }));
    const physical = [...cases, ["D-F", "physical", machines.map((machine) => makeRun(machine.runId, machine.hostId)), { machines }]];
    const attestation = { topology: "physical", source: { kind: "operator" } };
    const physicalExpectation = { topology: "physical", verificationKey, operatorKey };
    await publish(physical, attestation);
    await writeFile(evidence + ".sig", sign(null, await readFile(evidence), operator.privateKey));
    assert.equal((await validateStageDQualification(evidence, revision, attempt, physicalExpectation)).source, "operator");
    const full = { ...physicalExpectation, imageDigest, remoteProjectRecord: recordPath,
      installedEvidence: join(companion, "evidence.json"), installedRecord: join(companion, "remote-project.json") };
    const physicalInstallations = structuredClone(remoteMachines);
    for (const installation of Object.values(physicalInstallations)) {
      for (const [i, role] of roles.entries()) {
        Object.assign(installation[role], {
          machineId: machines[i].machineId, networkId: machines[i].networkId,
          storeId: "physical-" + installation[role].storeId,
        });
      }
    }
    const physicalRows = structuredClone(outcomes);
    for (const row of physicalRows) {
      row.topology = "physical";
      row.effect.storeId = physicalInstallations[row.mode].selected.storeId;
      row.effect.auditSha256 = sha(JSON.stringify(receiptFor(row).audit));
      row.effect.adapter = "claude";
      row.effect.model = "approved-model";
      Object.assign(row.facts, { adapterExecuted: true, adapterReceipt: "adapter-" + row.observationId,
        provider: "external", endpointRef: "approved", approvedEndpointRef: "approved",
        providerReceipt: "provider-" + row.observationId, providerResultSha256: row.effect.resultSha256 });
    }
    async function attest(rows, overrides = {}) {
      await publishRemote(rows, { topology: "physical", installedSha256: installed.remoteProject.digest,
        machines: physicalInstallations, ...overrides });
      await writeFile(recordPath + ".sig", sign(null, await readFile(recordPath), operator.privateKey));
    }
    await attest(physicalRows);
    const final = await validateStageDQualification(evidence, revision, attempt, full);
    assert.equal(final.remoteProject.physical, "passed");
    assert.equal(final.remoteProject.external, "passed");
    for (const [mutate, reason] of [
      [(rows) => { rows[7].facts.endpointRef = "unapproved"; }, /Wrong provider endpoint/u],
      [(rows) => { rows[10].facts.provider = "mock"; }, /Real provider/u],
      [(rows) => { rows[6].effect.adapter = "mock"; }, /cannot be a fixture/u],
    ]) {
      const changed = structuredClone(physicalRows);
      mutate(changed);
      await attest(changed);
      await assert.rejects(validateStageDQualification(evidence, revision, attempt, full), reason);
    }
    await attest(physicalRows, { installedSha256: sha("different") });
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, full), /Wrong installed companion/u);
    const differentHosts = structuredClone(physicalInstallations);
    differentHosts.wss.selected.machineId = "unrelated";
    await attest(physicalRows, { machines: differentHosts });
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, full), /signed enrolled machine/u);
    await publishRemote(outcomes);
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, full), /topology/u);
    machines[1].networkId = machines[0].networkId;
    await publish(physical, attestation);
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, physicalExpectation), /signed by its authorized operator/u);
    await writeFile(evidence + ".sig", sign(null, await readFile(evidence), operator.privateKey));
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, physicalExpectation), /distinct networkId/u);
    artifacts[0].sha256 = "f".repeat(64);
    await publish();
    await assert.rejects(validateStageDQualification(evidence, revision, attempt, expected), /verified artifact bytes/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("T43: validateRemoteOperationalProof rejects synthetic receipts, HTTP-only transport, wrong host/store, missing integrity observations, surviving processes, and leaks", async () => {
  for (const archive of ["--archived-v1", "--archived-v2"]) {
    assert.throws(() => execFileSync(process.execPath, [
      fileURLToPath(new URL("./stage-d-qualification.mjs", import.meta.url)),
      "historical.json", "a".repeat(40), "1", archive, "--require-remote-operational",
    ], { stdio: "pipe" }), /Remote operational probes require current evidence/u);
  }

  const candidateSha = "a".repeat(40);
  const digest = "b".repeat(64);
  const makeRun = (profile, transport) => ({
    runId: `run-${profile}-${transport}`,
    profile,
    transport,
    transportOrigin: transport === "direct" ? "http://127.0.0.1:7777" : "https://maister-stage-d.example.test",
    hostId: "host-b",
    storeId: "store-b",
    receipt: {
      source: "supervisor_sqlite",
      commandId: `cmd-${profile}`,
      terminalSequence: "4",
      terminalEventId: `ev-${profile}`,
    },
    integrityObservations: [
      { stage: "capture", verdict: "clean", receiptDigest: digest, baselineDigest: digest },
      { stage: "advance", verdict: "clean", receiptDigest: digest, baselineDigest: digest },
      { stage: "verify", verdict: "clean", receiptDigest: digest, baselineDigest: digest },
    ],
    activeProcessObligations: 0,
    survivingProcessCount: 0,
  });

  const validProof = {
    schemaVersion: 1,
    evidence: "installed-remote-operational",
    candidateSha,
    webBuildId: `stage-d-${candidateSha.slice(0, 12)}`,
    artifactBuild: "build-candidate-1",
    runs: [
      makeRun("none", "wss"),
      makeRun("repo_read", "httpsPoll"),
      makeRun("company_none", "wss"),
    ],
    predecessorRefusal: {
      predecessorBuildId: "463493c303dbd252338c1a7f5f17c514cd3d55ce",
      reason: "operational_integrity_unsupported",
      executedRemoteWorkload: false,
    },
  };

  const summary = validateRemoteOperationalProof(validProof, {
    candidateSha,
    webBuildId: validProof.webBuildId,
    artifactBuild: validProof.artifactBuild,
    artifacts: [{ hostId: "host-b", storeId: "store-b" }],
    requireFullProfiles: true,
    requirePredecessorRefusal: true,
  });
  assert.deepEqual(summary, {
    verified: true,
    runCount: 3,
    profiles: ["company_none", "none", "repo_read"],
    transports: ["httpsPoll", "wss"],
    predecessorRefused: true,
  });

  assert.throws(
    () => validateRemoteOperationalProof({ ...validProof, synthetic: true }),
    /Synthetic/u,
  );
  const badReceipt = structuredClone(validProof);
  badReceipt.runs[0].receipt.source = "synthetic_mock";
  assert.throws(() => validateRemoteOperationalProof(badReceipt), /supervisor SQLite/u);

  const httpOnly = structuredClone(validProof);
  httpOnly.runs[0].transportOrigin = "http://maister-stage-d.example.test";
  assert.throws(() => validateRemoteOperationalProof(httpOnly), /HTTP-only transport is forbidden/u);

  const wrongHost = structuredClone(validProof);
  wrongHost.runs[1].hostId = "wrong-host";
  assert.throws(
    () =>
      validateRemoteOperationalProof(wrongHost, {
        artifacts: [{ hostId: "host-b", storeId: "store-b" }],
      }),
    /not in the verified artifact catalog/u,
  );

  const wrongStore = structuredClone(validProof);
  wrongStore.runs[1].storeId = "wrong-store";
  assert.throws(
    () =>
      validateRemoteOperationalProof(wrongStore, {
        artifacts: [{ hostId: "host-b", storeId: "store-b" }],
      }),
    /storeId mismatch/u,
  );

  const missingIntegrity = structuredClone(validProof);
  missingIntegrity.runs[0].integrityObservations = missingIntegrity.runs[0].integrityObservations.slice(0, 2);
  assert.throws(
    () => validateRemoteOperationalProof(missingIntegrity),
    /missing required capture\/advance\/verify/u,
  );

  const survivingChild = structuredClone(validProof);
  survivingChild.runs[2].survivingProcessCount = 1;
  assert.throws(
    () => validateRemoteOperationalProof(survivingChild),
    /surviving child processes/u,
  );

  const leakedSecret = structuredClone(validProof);
  leakedSecret.runs[0].receipt.commandId = "Bearer secret-token-12345";
  assert.throws(
    () => validateRemoteOperationalProof(leakedSecret),
    /unredacted secrets or host OS paths/u,
  );

  const samePredecessor = structuredClone(validProof);
  samePredecessor.predecessorRefusal.predecessorBuildId = validProof.artifactBuild;
  assert.throws(
    () =>
      validateRemoteOperationalProof(samePredecessor, {
        requirePredecessorRefusal: true,
      }),
    /distinct from the candidate artifactBuild/u,
  );

  // C-1 & P2-C3/P2-C4 regression checks across the Stage D remote operational qualification scripts & CI wiring
  const remoteOpHelper = await readFile("web/scripts/stage-d-remote-operational.ts", "utf8");
  assert.doesNotMatch(remoteOpHelper, /\/agents\/[^`]+\/run\b/u, "must use canonical /launch route");
  assert.doesNotMatch(remoteOpHelper, /specialist_assignment_runs/u, "must query specialist_run_links");
  assert.match(remoteOpHelper, /specialist_run_links/u);
  assert.match(remoteOpHelper, /maister-agents/u);
  assert.match(remoteOpHelper, /execution_host_delivery/u);
  assert.match(remoteOpHelper, /\/launch`/u);
  assert.match(remoteOpHelper, /owner:\s*\{\s*kind:\s*"company"/u);
  assert.match(remoteOpHelper, /const bundle = \{\s*evidence:\s*"installed-remote-operational"/u);

  const runProofHelper = await readFile("web/scripts/stage-d-run-proof.ts", "utf8");
  assert.match(runProofHelper, /FROM session_process_obligations WHERE run_id=\? AND phase <> 'released'/u);
  assert.match(runProofHelper, /command\.payload->>'verifyPhase' = 'terminal'/u);
  assert.match(runProofHelper, /run\.status = 'Done'/u);
  assert.doesNotMatch(runProofHelper, /::int\s+AS\s+active\s+FROM\s+process_obligations/u);

  const qualifyScript = await readFile("web/scripts/qualify-stage-d.ts", "utf8");
  assert.match(qualifyScript, /"installed-remote-operational"/u);
  assert.match(qualifyScript, /MAISTER_REMOTE_OPERATIONAL_PREVIOUS_RELEASE/u);

  const smokeReplicas = await readFile("web/scripts/smoke-stage-d-web-replicas.ts", "utf8");
  assert.match(smokeReplicas, /values\["remote-operational"\]/u);
  assert.match(smokeReplicas, /seedInstalledRemoteOperationalFixtures/u);

  const splitUsers = await readFile("web/scripts/smoke-production-split-users.ts", "utf8");
  assert.doesNotMatch(splitUsers, /install -d -m 0700 \/s53\/host\/state\/operational-integrity/u);
  assert.match(splitUsers, /stat -c '%u:%a' \/s53\/host\/state\/operational-integrity/u);

  const ciYaml = await readFile(".github/workflows/ci.yml", "utf8");
  assert.match(ciYaml, /--remote-project-probe\s+--remote-operational/u);
  assert.match(ciYaml, /MAISTER_REMOTE_OPERATIONAL_PREVIOUS_RELEASE/u);
  assert.doesNotMatch(ciYaml, /pnpm --filter @maister\/supervisor lint\b/u);
});
