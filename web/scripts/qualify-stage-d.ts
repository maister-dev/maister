import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, open, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { assertStageDWebBuild, validateStageDQualification } from "../../scripts/stage-d-qualification.mjs";
import { supervisorArchiveName, verifySupervisorArchive } from "../../runtime/supervisor-release-verification.mjs";
import { readInstalledHostArtifact } from "./stage-d-installed-run";
import type { StageDRunProof } from "./stage-d-run-proof";

type CaseProof = Readonly<{ runs: StageDRunProof[]; facts: object }>;
type Artifact = Readonly<{ hostId: string; storeId: string; buildId: string }>;
type Transcript = Readonly<{
  artifactBuild: string;
  webBuildId: string;
  artifacts: Artifact[];
  qualification: Readonly<Record<string, CaseProof>>;
}>;

const { values } = parseArgs({
  options: {
    fixture: { type: "string" }, "evidence-dir": { type: "string" }, "archives-dir": { type: "string" },
    "verification-key": { type: "string" }, "release-dir": { type: "string" }, "previous-release-dir": { type: "string" },
    "narrow-release-dir": { type: "string" }, "incompatible-release-dir": { type: "string" },
    "candidate-sha": { type: "string" }, attempt: { type: "string" },
    "remote-project-probe": { type: "boolean" },
    "remote-operational": { type: "boolean" },
  },
});
const releaseInput = values["release-dir"] ?? process.env.MAISTER_STAGE_D_CURRENT_RELEASE;
const previousDirectory = values["previous-release-dir"] ?? process.env.MAISTER_STAGE_D_PREVIOUS_RELEASE;
const narrowDirectory = values["narrow-release-dir"] ?? process.env.MAISTER_STAGE_D_NARROW_RELEASE;
const incompatibleDirectory = values["incompatible-release-dir"] ?? process.env.MAISTER_STAGE_D_INCOMPATIBLE_RELEASE;
const keyInput = values["verification-key"] ?? process.env.MAISTER_STAGE_D_VERIFICATION_KEY;
const archivesInput = values["archives-dir"] ?? process.env.MAISTER_STAGE_D_ARCHIVES;
const revision = values["candidate-sha"] ?? process.env.GITHUB_SHA;
const runId = process.env.GITHUB_RUN_ID;
const repository = process.env.GITHUB_REPOSITORY;
const attempt = values.attempt ?? (runId && process.env.GITHUB_RUN_ATTEMPT && `${runId}.${process.env.GITHUB_RUN_ATTEMPT}`);
assert(values.fixture === "production-proxy" && values["evidence-dir"] && releaseInput && previousDirectory && narrowDirectory &&
  incompatibleDirectory && keyInput && archivesInput && revision && /^[a-f0-9]{40}$/u.test(revision) && attempt,
  "Supply the production-proxy fixture, evidence and archive directories, verification key, four installed releases, candidate SHA and attempt");

const releaseDirectory = resolve(releaseInput);
const verificationKey = resolve(keyInput);
const archivesDirectory = resolve(archivesInput);
const evidenceDir = resolve(values["evidence-dir"]);
const artifactEvidenceDirectory = join(evidenceDir, "artifacts");
assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), revision,
  "Qualify the checked-out candidate revision");
const webBuildId = (await readFile(".next/BUILD_ID", "utf8")).trim();
assertStageDWebBuild(webBuildId, revision);
await mkdir(artifactEvidenceDirectory, { recursive: true });
await copyFile(verificationKey, join(evidenceDir, "release-verification.pem"));
const names = (await readdir(archivesDirectory)).filter((name) => supervisorArchiveName.test(name));
const digest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

async function installedRelease(directory: string) {
  const path = resolve(directory);
  const [artifact, checksum] = await Promise.all([
    readInstalledHostArtifact(path), readFile(join(path, "archive.sha256"), "utf8"),
  ]);
  const name = names.find((entry) => entry.endsWith(`-${artifact.manifest.buildId}.tar.gz`));
  assert(name, `Installed build ${artifact.manifest.buildId} requires its signed archive`);
  const archive = join(archivesDirectory, name);
  const sha256 = await verifySupervisorArchive(archive, verificationKey);
  assert.equal(sha256, checksum.trim());
  await Promise.all(["", ".sha256", ".sha256.sig"].map((suffix) =>
    copyFile(archive + suffix, join(artifactEvidenceDirectory, name + suffix))));
  return { ...artifact.manifest, name, sha256 };
}

const [candidate, previous, narrow, incompatible] = await Promise.all(
  [releaseDirectory, previousDirectory, narrowDirectory, incompatibleDirectory].map(installedRelease),
);
assert.equal(candidate.revision, revision);
assert.match(narrow.release, /-qualification\.without-checkpoint\./u);
assert.match(incompatible.release, /-qualification\.unsupported-wire\./u);
const builds = new Map([candidate, previous, narrow, incompatible].map((build) => [build.buildId, build]));
assert.equal(builds.size, 4, "Qualification requires four distinguishable signed builds");
const transcripts: { name: string; sha256: string }[] = [];
const scenarios: { id: string; mode: string; sha256: string }[] = [];

async function run(
  name: string,
  args: readonly string[],
  cases: readonly string[] = [],
  evidenceKind:
    | "stage-d-production-web-two-replicas"
    | "installed-remote-operational" = "stage-d-production-web-two-replicas",
): Promise<void> {
  const transcript = `${name}.log`;
  const path = join(evidenceDir, transcript);
  const log = await open(path, "wx", 0o600);
  try {
    await new Promise<void>((done, fail) => {
      const child = spawn(process.execPath, [
        "--import", "tsx", "--import", "./scripts/_register-shim.mjs",
        "./scripts/smoke-stage-d-web-replicas.ts", "--release-dir", releaseDirectory, ...args,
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
  const prefix = `{"evidence":"${evidenceKind}"`;
  const receipts = bytes.toString("utf8").split("\n").filter((line) =>
    line.startsWith(prefix));
  assert.equal(receipts.length, 1, `${name} needs one completed fixture (${evidenceKind})`);
  const report: Transcript = JSON.parse(receipts[0]);
  assert.equal(report.artifactBuild, candidate.buildId);
  assert.equal(report.webBuildId, webBuildId);
  transcripts.push({ name: transcript, sha256: digest(bytes) });
  for (const entry of cases) {
    const [id, mode] = entry.split("/");
    const proof = report.qualification[entry];
    assert(proof, `${name} finished without observing ${entry}`);
    const artifacts = report.artifacts.map((observation) => {
      const build = builds.get(observation.buildId);
      assert(build, `${entry} observed unknown build ${observation.buildId}`);
      return { ...observation, sha256: build.sha256 };
    });
    const target = join(evidenceDir, id, mode);
    const encoded = Buffer.from(JSON.stringify({ id, mode, revision, attempt, topology: "productionProxy", outcome: "passed",
      productionWeb: true, artifacts, transcript, ...proof }, null, 2) + "\n");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "report.json"), encoded, { flag: "wx", mode: 0o600 });
    scenarios.push({ id, mode, sha256: digest(encoded) });
  }
  console.log(`Verified fixture ${name}`);
}

async function verifyBrowserAuthorization(): Promise<void> {
  const expectedPredecessor = process.env.MAISTER_BROWSER_AUTH_PREDECESSOR_REVISION;
  const previousBrowserRelease = process.env.MAISTER_BROWSER_AUTH_PREVIOUS_RELEASE;
  const previousBrowserWeb = process.env.MAISTER_BROWSER_AUTH_PREVIOUS_WEB;
  if (process.env.GITHUB_ACTIONS === "true" || expectedPredecessor) {
    assert(expectedPredecessor && /^[a-f0-9]{40}$/u.test(expectedPredecessor) && expectedPredecessor !== revision &&
      previousBrowserRelease && previousBrowserWeb, "Hosted browser authorization requires a pinned, distinct CLI and Web predecessor");
  }
  const browserOutput = execFileSync(process.execPath, [
    resolve("node_modules/@playwright/test/cli.js"), "test", "--config", "playwright.browser-host-authorization.config.ts",
  ], {
    encoding: "utf8", timeout: 250_000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, MAISTER_STAGE_D_CURRENT_RELEASE: releaseDirectory },
  });
  const receipts = browserOutput.split("\n").filter((line) =>
    line.startsWith('{"evidence":"production-web-browser-host-authorization"'));
  assert.equal(receipts.length, 1, "A Chromium browser authorization case must finish and report its receipt");
  const report = JSON.parse(receipts[0]);
  assert.equal(report.artifactBuild, candidate.buildId);
  assert.equal(report.artifactRevision, revision);
  assert.equal(report.webBuildId, webBuildId);
  if (expectedPredecessor) {
    assert.equal(report.previousArtifactRevision, expectedPredecessor);
    assertStageDWebBuild(report.oldWebBuild, expectedPredecessor);
    assert.equal(report.newCliInvitationOnOldWeb, true);
    assert.equal(report.previousReaderPreservedBrowserIdentity, true);
  }
  await writeFile(join(evidenceDir, "browser-host-authorization.json"), `${receipts[0]}\n`, { flag: "wx", mode: 0o600 });
  console.log("Verified Chromium browser authorization through the production TLS proxy");
}

// Each fixture owns its Web replicas, database, browser and supervisors.
// Run them serially to keep cold starts and control samples within runner capacity.
await run("mixed-and-converted", ["--third-host", "--direct-coexistence-release", resolve(previousDirectory), "--convert-direct"], ["D-A/wss"]);
await run("concurrent-placement", ["--third-host", "--concurrent-host-admission"], ["D-B/mixed"]);
await run("compatibility", ["--third-host", "--previous-release-dir", resolve(narrowDirectory), "--verify-checkpoint-placement",
  "--workload-question", "--narrow-profile-release-dir", resolve(narrowDirectory),
  "--incompatible-release-dir", resolve(incompatibleDirectory)], ["D-D/mixed"]);
await run("https-to-wss-replay", ["--workload-question", "--lost-question-reply", "httpsToWss"], ["D-C/httpsToWss"]);
await run("https-only-third", ["--third-host", "--third-host-https-only"], ["D-A/httpsPoll", "D-E/httpsPoll"]);
await run("wss-to-https-replay", ["--workload-question", "--lost-question-reply", "wssToHttps"], ["D-C/wssToHttps"]);
await run("wss-controls", ["--control-samples", "50", "--control-mode", "wss"]);
await run("https-controls", ["--control-samples", "50", "--control-mode", "httpsPoll"]);
await verifyBrowserAuthorization();
if (values["remote-project-probe"])
  await run("remote-project-probe", ["--rpe-registration", "--rpe-rewind", "--lose-https-acceptance"]);
if (values["remote-operational"]) {
  const remoteOpPredecessor =
    process.env.MAISTER_REMOTE_OPERATIONAL_PREVIOUS_RELEASE ??
    process.env.MAISTER_BROWSER_AUTH_PREVIOUS_RELEASE;
  assert(
    remoteOpPredecessor,
    "Remote operational qualification requires MAISTER_REMOTE_OPERATIONAL_PREVIOUS_RELEASE (or MAISTER_BROWSER_AUTH_PREVIOUS_RELEASE) pointing to a pre-integrity predecessor build",
  );
  await run(
    "remote-operational",
    ["--remote-operational", "--previous-release-dir", resolve(remoteOpPredecessor)],
    [],
    "installed-remote-operational",
  );
}

const source = process.env.GITHUB_ACTIONS === "true" ? { kind: "hosted", repository, runId } : { kind: "local" };
const archives = [...builds.values()].map(({ name, sha256, buildId }) => ({ name, sha256, buildId }));
const evidence = { schemaVersion: 3, revision, attempt, topology: "productionProxy", cleanup: "passed",
  webBuildId, candidateBuildId: candidate.buildId, source, archives, transcripts, scenarios,
  installedBuilds: { current: candidate.buildId, previous: previous.buildId, narrow: narrow.buildId,
    incompatible: incompatible.buildId } };
const evidencePath = join(evidenceDir, "evidence.json");
await writeFile(evidencePath, JSON.stringify(evidence, null, 2) + "\n", { flag: "wx", mode: 0o600 });
const summary = await validateStageDQualification(evidencePath, revision, attempt, {
  topology: "productionProxy", verificationKey, requireRemoteProjectProbe: values["remote-project-probe"],
  requireRemoteOperational: values["remote-operational"],
  ...(source.kind === "hosted" ? { repository, runId } : {}),
});
await writeFile(join(evidenceDir, "production-proxy-summary.json"), JSON.stringify(summary, null, 2) + "\n", { flag: "wx", mode: 0o600 });
console.log(JSON.stringify(summary));
