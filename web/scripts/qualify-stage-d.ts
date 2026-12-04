import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { qualifyControlTranscripts } from "../../scripts/stage-d-qualification.mjs";
import { readInstalledHostArtifact } from "./stage-d-installed-run";

type Report = Readonly<{
  evidence: string;
  artifactBuild: string;
  webBuildId: string;
  controlledWorkloadSocket: boolean;
  tls: boolean;
  crossReplicaDiagnostics: boolean;
  proxyRejectedUpgrade: boolean;
  runId?: string;
  polledRunId?: string;
  occupiedPeers?: { id: string; execution_host_id: string }[];
  httpsEnrollment?: { hostId: string; requestId: string; runId: string; mode: "httpsPoll" };
  releasedSlotRunId?: string;
  partitionRecoveryMode?: string;
  directConversion?: { rollbackFence: boolean; restored: boolean; diffSha256: string };
  upgradedHost?: { beforeBuild: string; afterBuild: string };
  answeredQuestion?: { runId: string; questionId: string };
  retainedCheckpoint?: { commandId: string; assignmentId: string };
  lostAcceptanceRecoveryMode?: string;
  runnerAccessRestored?: boolean;
}>;

const { values } = parseArgs({
  options: {
    fixture: { type: "string" }, "evidence-dir": { type: "string" },
    "release-dir": { type: "string" }, "previous-release-dir": { type: "string" },
    "candidate-sha": { type: "string" }, attempt: { type: "string" },
    "verify-downlevel-checkpoints": { type: "boolean" },
  },
});
const releaseDirectory = values["release-dir"] ?? process.env.MAISTER_STAGE_D_CURRENT_RELEASE;
const previousDirectory = values["previous-release-dir"] ?? process.env.MAISTER_STAGE_D_PREVIOUS_RELEASE;
const revision = values["candidate-sha"] ?? process.env.GITHUB_SHA;
const attempt = values.attempt ?? (process.env.GITHUB_RUN_ID && `${process.env.GITHUB_RUN_ID}.${process.env.GITHUB_RUN_ATTEMPT}`);
assert(values.fixture === "production-proxy" && values["evidence-dir"] && releaseDirectory && previousDirectory &&
  revision && /^[a-f0-9]{40}$/u.test(revision) && attempt,
  "Provide --fixture production-proxy, --evidence-dir, both installed releases, the candidate SHA and attempt");

const evidenceDir = resolve(values["evidence-dir"]);
assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), revision,
  "Qualify the checked-out candidate revision");
await mkdir(evidenceDir, { recursive: true });

async function installedRelease(directory: string) {
  const path = resolve(directory);
  const [artifact, checksum] = await Promise.all([
    readInstalledHostArtifact(path), readFile(join(path, "archive.sha256"), "utf8"),
  ]);
  const archiveSha256 = checksum.trim();
  assert(/^[a-f0-9]{64}$/u.test(archiveSha256), "Expected the verified archive checksum from installation");
  return { ...artifact.manifest, archiveSha256 };
}

const [candidate, previous] = await Promise.all([installedRelease(releaseDirectory), installedRelease(previousDirectory)]);
assert.equal(candidate.revision, revision, "The candidate artifact must name the requested source revision");
assert.notEqual(candidate.buildId, previous.buildId);
const webBuildId = (await readFile(".next/BUILD_ID", "utf8")).trim();
const paths: { name: string; sha256: string }[] = [];

async function run(name: string, args: readonly string[]): Promise<Report> {
  const path = join(evidenceDir, `${name}.log`);
  const log = await open(path, "wx", 0o600);
  try {
    await new Promise<void>((done, fail) => {
      const child = spawn(process.execPath, [
        "--import", "tsx", "--import", "./scripts/_register-shim.mjs",
        "./scripts/smoke-stage-d-web-replicas.ts", "--release-dir", resolve(releaseDirectory!), ...args,
      ], { stdio: ["ignore", log.fd, log.fd] });
      child.once("error", fail);
      child.once("close", (code, signal) => {
        if (code === 0) done();
        else fail(new Error(`${name} exited with ${code ?? signal}. See ${path}`));
      });
    });
  } finally {
    await log.close();
  }
  const bytes = await readFile(path);
  const receipts = bytes.toString("utf8").split("\n").filter((line) =>
    line.startsWith('{"evidence":"stage-d-production-web-two-replicas"'));
  assert.equal(receipts.length, 1, `${name} needs one completed fixture`);
  const report: Report = JSON.parse(receipts[0]);
  assert.equal(report.artifactBuild, candidate.buildId);
  assert.equal(report.webBuildId, webBuildId);
  assert(report.tls && report.crossReplicaDiagnostics && report.proxyRejectedUpgrade && report.controlledWorkloadSocket === false);
  assert(report.runId && report.polledRunId);
  paths.push({ name, sha256: createHash("sha256").update(bytes).digest("hex") });
  return report;
}

const mixed = await run("mixed-and-converted", ["--third-host", "--direct-coexistence-release", previousDirectory, "--convert-direct"]);
assert.equal(new Set(mixed.occupiedPeers?.map((peer) => peer.execution_host_id)).size, 2);
assert(mixed.httpsEnrollment && mixed.occupiedPeers?.some((peer) =>
  peer.id === mixed.httpsEnrollment?.runId && peer.execution_host_id === mixed.httpsEnrollment.hostId));
assert(mixed.releasedSlotRunId && mixed.directConversion?.rollbackFence && mixed.directConversion.restored &&
  mixed.partitionRecoveryMode === "httpsPoll");
const verifyDownlevel = values["verify-downlevel-checkpoints"] === true;
const upgraded = await run("same-store-upgrade", ["--third-host", "--previous-release-dir", previousDirectory,
  ...(verifyDownlevel ? ["--verify-checkpoint-placement"] : [])]);
assert.equal(upgraded.upgradedHost?.beforeBuild, previous.buildId);
assert.equal(upgraded.upgradedHost?.afterBuild, candidate.buildId);
assert.equal(upgraded.partitionRecoveryMode, "wss");
const question = await run("https-question", ["--lose-https-acceptance", "--workload-question", "--runner-access-transition",
  ...(verifyDownlevel ? ["--narrow-profile-release-dir", previousDirectory] : [])]);
assert(question.answeredQuestion && question.runnerAccessRestored && question.lostAcceptanceRecoveryMode === "httpsPoll");
if (verifyDownlevel) assert(question.retainedCheckpoint, "A downlevel run must recover the original checkpoint");
const replay = await run("https-to-wss-replay", ["--lose-https-acceptance", "--recover-https-acceptance-over-wss"]);
assert.equal(replay.lostAcceptanceRecoveryMode, "wss");
await run("wss-controls", ["--control-samples", "50", "--control-mode", "wss"]);
await run("https-controls", ["--control-samples", "50", "--control-mode", "httpsPoll"]);
const control = await qualifyControlTranscripts([join(evidenceDir, "wss-controls.log"), join(evidenceDir, "https-controls.log")]);
const summary = { revision, attempt, topology: "productionProxy", webBuildId,
  candidate, previous, downlevelRecoveredCheckpoint: question.retainedCheckpoint,
  controls: control.control, controlLoad: control.load, transcripts: paths };
await writeFile(join(evidenceDir, "production-proxy-summary.json"), JSON.stringify(summary, null, 2) + "\n", { flag: "wx", mode: 0o600 });
console.log(JSON.stringify(summary));
