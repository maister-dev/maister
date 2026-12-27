import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { verifySupervisorArchive } from "../runtime/supervisor-release-verification.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const runtimeFiles = [
  ["runtime/maister-seatbelt-exec", 0o755],
  ["runtime/maister-darwin-egress-peer", 0o755],
  ["supervisor/dist/protected-mcp-stdio.cjs", 0o644],
];

let sharedFixturePromise;

async function getQualificationFixture() {
  if (!sharedFixturePromise) {
    sharedFixturePromise = (async () => {
      assert.equal(process.platform, "darwin", "Collect this test on Darwin only");
      const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      const scratch = await mkdtemp(join(tmpdir(), "maister-darwin-archive-test-"));
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const signingKey = join(scratch, "signing.pem");
      const verificationKey = join(scratch, "verification.pem");
      await writeFile(signingKey, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
      await writeFile(verificationKey, publicKey.export({ type: "spki", format: "pem" }));
      const output = join(scratch, "output");
      execFileSync("pnpm", ["--filter", "@maister/supervisor", "package:release",
        "--qualification-profile", "darwin-isolation", "--offline", "--revision", revision,
        "--release", "0.0.1-qualification.darwin-isolation." + randomUUID(),
        "--output-dir", output, "--signing-key-file", signingKey],
      { cwd: repo, stdio: "inherit", timeout: 20 * 60_000 });
      const [buildId] = await readdir(output);
      assert.match(buildId, /^[a-f0-9-]{36}$/u);
      const destination = join(output, buildId);
      const archives = (await readdir(destination)).filter((name) => name.endsWith(".tar.gz"));
      assert.equal(archives.length, 1);
      const archive = join(destination, archives[0]);
      const digest = await verifySupervisorArchive(archive, verificationKey);
      assert.match(digest, /^[a-f0-9]{64}$/u);
      const extracted = join(scratch, "extracted");
      await mkdir(extracted);
      execFileSync("/usr/bin/tar", ["-xzf", archive, "-C", extracted], { timeout: 90_000 });
      const probe = join(extracted, "supervisor", "dist", "qualify-darwin-isolation.mjs");
      const manifestPath = join(extracted, "supervisor", "release-manifest.json");
      return {
        revision,
        scratch,
        signingKey,
        verificationKey,
        buildId,
        archive,
        digest,
        extracted,
        probe,
        manifestPath,
      };
    })();
  }
  return sharedFixturePromise;
}

after(async () => {
  if (!sharedFixturePromise) return;
  const fixture = await sharedFixturePromise.catch(() => null);
  if (fixture?.scratch) {
    await rm(fixture.scratch, { recursive: true, force: true });
  }
});

function runProbeFailure(probe, args, cwd, pattern) {
  const result = spawnSync(process.execPath, [probe, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.notEqual(result.status, 0, `Expected probe failure for ${args.join(" ")}`);
  assert.match(result.stderr + result.stdout, pattern);
}

test("IT-ISO-05 signed Darwin qualification archive contains the reusable native probe", {
  timeout: 25 * 60_000,
}, async (context) => {
  const {
    revision,
    scratch,
    verificationKey,
    buildId,
    archive,
    digest,
    extracted,
    probe,
  } = await getQualificationFixture();

  for (const [entry, mode] of runtimeFiles) {
    const info = await lstat(join(extracted, entry));
    assert.ok(info.isFile(), `Expected regular qualification artifact ${entry}`);
    assert.equal(info.mode & 0o7777, mode, entry);
  }
  await access(join(extracted, "runtime", "maister-darwin-package-probe"), constants.X_OK);
  assert.match(execFileSync(process.execPath, [probe, "--help"], {
    cwd: scratch, encoding: "utf8", timeout: 10_000,
  }), /--mode developer\|installed/u);
  const command = [probe, "--mode", "developer", "--revision", revision,
    "--build-id", buildId, "--archive", archive, "--verification-key", verificationKey];
  for (const [entry] of runtimeFiles) {
    const artifact = join(extracted, entry);
    const original = await readFile(artifact);
    try {
      await writeFile(artifact, Buffer.concat([original, Buffer.from([0])]));
      assert.throws(
        () => execFileSync(process.execPath, command, { cwd: scratch, encoding: "utf8", timeout: 60_000 }),
        /Qualification artifact differs from the signed archive/u,
      );
    } finally {
      await writeFile(artifact, original);
    }
  }
  const receipt = JSON.parse(execFileSync(process.execPath, command, {
    cwd: scratch, encoding: "utf8", timeout: 120_000,
  }));
  assert.equal(receipt.installed, false);
  assert.equal(receipt.buildId, buildId);
  assert.equal(receipt.archiveDigest, digest);
  for (const [entry, field] of [
    ["runtime/maister-darwin-egress-peer", "egressPeerSha256"],
    ["supervisor/dist/protected-mcp-stdio.cjs", "mcpStdioSha256"],
  ]) {
    const hash = createHash("sha256").update(await readFile(join(extracted, entry))).digest("hex");
    assert.equal(receipt[field], hash);
  }
  assert.equal(receipt.workloadUid, process.getuid());
  assert.equal(receipt.crossScopeReadDenied, true);
  assert.equal(receipt.siblingRemainedLive, true);
  assert.equal(receipt.scopes.length, 2);
  assert.ok(receipt.scopes.every((scope) => scope.retired === true && scope.exitCode === 137));
  assert.match(receipt.osBuild, /^[0-9]+[A-Z][0-9]+[a-z]?$/u);
  context.diagnostic(JSON.stringify(receipt));
});

test("QL-EDGE-ISO-20 refuses mismatched Darwin architecture in qualification manifest and target check", {
  timeout: 25 * 60_000,
}, async () => {
  const {
    revision,
    scratch,
    verificationKey,
    buildId,
    archive,
    extracted,
    probe,
    manifestPath,
  } = await getQualificationFixture();
  const expectedTarget = `darwin-${process.arch}`;
  const oppositeTarget = process.arch === "arm64" ? "darwin-x64" : "darwin-arm64";

  const entry = join(extracted, "supervisor", "dist", "main.js");
  // The installer queries a cold extraction. Loading the server dependency
  // tree here can exhaust its deadline before the manifest is even read.
  const dependencies = join(extracted, "supervisor", "node_modules");
  const parked = join(scratch, "server-dependencies");
  await rename(dependencies, parked);
  try {
    const releaseInfo = JSON.parse(execFileSync(process.execPath, [entry, "--release-info"], {
      cwd: scratch, encoding: "utf8", timeout: 10_000,
    }));
    assert.equal(releaseInfo.target, expectedTarget);
    assert.equal(releaseInfo.buildId, buildId);
    assert.equal(releaseInfo.revision, revision);
  } finally {
    await rename(parked, dependencies);
  }
  runProbeFailure(entry, ["--unknown-service-mode"], scratch, /Unknown supervisor startup arguments/u);

  const installScript = join(repo, "scripts", "qualify-supervisor-native-install.mjs");
  const targetMismatch = spawnSync(process.execPath, [
    installScript, "--package-isolation", revision, oppositeTarget,
  ], { cwd: repo, encoding: "utf8", timeout: 10_000 });
  assert.notEqual(targetMismatch.status, 0);
  assert.match(targetMismatch.stderr + targetMismatch.stdout, new RegExp(oppositeTarget, "u"));

  const originalManifest = await readFile(manifestPath, "utf8");
  try {
    const parsed = JSON.parse(originalManifest);
    await writeFile(manifestPath, `${JSON.stringify({ ...parsed, target: oppositeTarget }, null, 2)}\n`);
    runProbeFailure(
      probe,
      ["--mode", "developer", "--revision", revision, "--build-id", buildId, "--archive", archive, "--verification-key", verificationKey],
      scratch,
      new RegExp(`${oppositeTarget}|${expectedTarget}`, "u"),
    );
  } finally {
    await writeFile(manifestPath, originalManifest);
  }
});

test("QL-EDGE-ISO-20 refuses tampered qualification artifact digest, signature, and wrong buildId", {
  timeout: 25 * 60_000,
}, async () => {
  const {
    revision,
    scratch,
    verificationKey,
    buildId,
    archive,
    extracted,
    probe,
  } = await getQualificationFixture();

  runProbeFailure(
    probe,
    ["--mode", "developer", "--revision", revision, "--build-id", randomUUID(), "--archive", archive, "--verification-key", verificationKey],
    scratch,
    /ERR_ASSERTION/u,
  );
  runProbeFailure(
    probe,
    ["--mode", "developer", "--revision", "0".repeat(40), "--build-id", buildId, "--archive", archive, "--verification-key", verificationKey],
    scratch,
    /ERR_ASSERTION/u,
  );

  const checksumPath = archive + ".sha256";
  const originalChecksum = await readFile(checksumPath);
  try {
    await writeFile(checksumPath, "tampered");
    await assert.rejects(
      verifySupervisorArchive(archive, verificationKey),
      /supervisor archive checksum signature is invalid/u,
    );
    runProbeFailure(
      probe,
      ["--mode", "developer", "--revision", revision, "--build-id", buildId, "--archive", archive, "--verification-key", verificationKey],
      scratch,
      /supervisor archive checksum signature is invalid/u,
    );
  } finally {
    await writeFile(checksumPath, originalChecksum);
  }

  const signaturePath = checksumPath + ".sig";
  const originalSignature = await readFile(signaturePath);
  try {
    const damagedSignature = Buffer.from(originalSignature);
    damagedSignature[0] ^= 1;
    await writeFile(signaturePath, damagedSignature);
    await assert.rejects(
      verifySupervisorArchive(archive, verificationKey),
      /supervisor archive checksum signature is invalid/u,
    );
  } finally {
    await writeFile(signaturePath, originalSignature);
  }

  const originalArchive = await readFile(archive);
  try {
    const tamperedArchive = Buffer.from(originalArchive);
    tamperedArchive[tamperedArchive.length - 1] ^= 1;
    await writeFile(archive, tamperedArchive);
    await assert.rejects(
      verifySupervisorArchive(archive, verificationKey),
      /archive digest does not match its signed checksum/u,
    );
    runProbeFailure(
      probe,
      ["--mode", "developer", "--revision", revision, "--build-id", buildId, "--archive", archive, "--verification-key", verificationKey],
      scratch,
      /archive digest does not match its signed checksum/u,
    );
  } finally {
    await writeFile(archive, originalArchive);
  }

  for (const entry of ["runtime/maister-seatbelt-exec", "runtime/maister-darwin-package-probe"]) {
    const artifact = join(extracted, entry);
    const original = await readFile(artifact);
    try {
      await writeFile(artifact, Buffer.concat([original, Buffer.from([0])]));
      runProbeFailure(
        probe,
        ["--mode", "developer", "--revision", revision, "--build-id", buildId, "--archive", archive, "--verification-key", verificationKey],
        scratch,
        /Qualification artifact differs from the signed archive/u,
      );
    } finally {
      await writeFile(artifact, original);
    }
  }
});

test("QL-EDGE-ISO-20 refuses non-system user and non-installed probe claims for installed _maisterworkload mode", {
  timeout: 25 * 60_000,
}, async () => {
  const {
    revision,
    scratch,
    verificationKey,
    buildId,
    archive,
    probe,
  } = await getQualificationFixture();

  assert.notEqual(process.getuid(), 0, "Developer account must be non-root");
  runProbeFailure(
    probe,
    ["--mode", "installed", "--disposable", "--revision", revision, "--build-id", buildId, "--archive", archive, "--verification-key", verificationKey],
    scratch,
    /Installed isolation requires an explicitly disposable host and root/u,
  );
  runProbeFailure(
    probe,
    ["--mode", "installed", "--revision", revision, "--build-id", buildId, "--archive", archive, "--verification-key", verificationKey],
    scratch,
    /Installed isolation requires an explicitly disposable host and root/u,
  );
  runProbeFailure(
    probe,
    ["--mode", "developer", "--disposable", "--revision", revision, "--build-id", buildId, "--archive", archive, "--verification-key", verificationKey],
    scratch,
    /Developer qualification requires an unprivileged account/u,
  );
  runProbeFailure(
    probe,
    ["--mode", "installed-worker", "--disposable", "--fixture", scratch],
    scratch,
    /ERR_ASSERTION|ENOENT/u,
  );

  const installScript = join(repo, "scripts", "qualify-supervisor-native-install.mjs");
  const nonDisposable = spawnSync(process.execPath, [
    installScript, revision, `darwin-${process.arch}`, "--isolation",
  ], {
    cwd: repo,
    env: { ...process.env, GITHUB_ACTIONS: "", RUNNER_ENVIRONMENT: "" },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.notEqual(nonDisposable.status, 0);
  assert.match(nonDisposable.stderr + nonDisposable.stdout, /disposable GitHub-hosted/u);
});
