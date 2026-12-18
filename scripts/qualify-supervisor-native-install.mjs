import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { constants, accessSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { arch, release, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { verifySupervisorArchive } from "../runtime/supervisor-release-verification.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const revision = process.argv[2];
const expected = process.argv[3];
const target = `${process.platform}-${arch()}`;
assert.match(revision ?? "", /^[a-f0-9]{40}$/u);
assert.equal(target, expected);
assert.equal(process.env.GITHUB_ACTIONS, "true", "Use a disposable GitHub-hosted native runner");
const manager = process.env.npm_execpath;
assert.ok(manager, "Run the qualification through the root pnpm script");
const scratch = mkdtempSync(join(tmpdir(), "maister-native-candidate-"));
const windows = process.platform === "win32";
const mac = process.platform === "darwin";
const node = windows ? process.execPath : "/opt/maister-native-fixture/bin/node";
const installedPath = windows ? join(process.env.ProgramFiles, "MAIster Supervisor") :
  process.platform === "darwin" ? "/opt/maister-supervisor/bin" : "/usr/local/bin";
const installDirectory = join(scratch, "verified");
const publicKeyPath = join(scratch, "verification.pem");
const candidates = join(scratch, "candidates");
const env = { ...process.env, PATH: installedPath + (windows ? ";" : ":") + process.env.PATH };

function run(command, args, { cwd = repo, admin = false, expectError, timeout = 180_000 } = {}) {
  const result = spawnSync(admin && !windows ? "sudo" : command,
    admin && !windows ? ["-n", command, ...args] : args,
    { encoding: "utf8", input: "", cwd, env, timeout, maxBuffer: 4 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (expectError) {
    assert.notEqual(result.status, 0, `${command} unexpectedly succeeded`);
    assert.match(result.stderr + result.stdout, expectError);
  } else if (result.status !== 0) {
    throw new Error(`${command} exited with ${result.status}\n${result.stderr}\n${result.stdout}`);
  }
  return result.stdout.trim();
}

let managedServices = false;
const cli = windows ? "maister-supervisor.exe" : "maister-supervisor";
try {
  assert.equal(run("git", ["rev-parse", "HEAD"]), revision, "Build the checkout named by the receipt");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privateKeyPath = join(scratch, "signing.pem");
  writeFileSync(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  writeFileSync(publicKeyPath, publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644 });
  run(process.execPath, [manager, "--filter", "@maister/supervisor", "package:release", "--revision", revision,
    "--release", `0.0.1-native.${randomUUID()}`, "--output-dir", candidates, "--signing-key-file", privateKeyPath],
    { timeout: 25 * 60_000 });

  const [buildId] = readdirSync(candidates);
  assert.match(buildId ?? "", /^[a-f0-9-]{36}$/u);
  const candidate = join(candidates, buildId);
  const [archiveName] = readdirSync(candidate).filter((name) => name.endsWith(".tar.gz"));
  const archive = join(candidate, archiveName);
  const digest = await verifySupervisorArchive(archive, publicKeyPath);
  const checksumPath = archive + ".sha256";
  const originalChecksum = readFileSync(checksumPath);
  writeFileSync(checksumPath, "tampered");
  await assert.rejects(verifySupervisorArchive(archive, publicKeyPath));
  writeFileSync(checksumPath, originalChecksum);
  const signaturePath = checksumPath + ".sig";
  const originalSignature = readFileSync(signaturePath);
  const damagedSignature = Buffer.from(originalSignature);
  damagedSignature[0] ^= 1;
  writeFileSync(signaturePath, damagedSignature);
  await assert.rejects(verifySupervisorArchive(archive, publicKeyPath));
  writeFileSync(signaturePath, originalSignature);
  mkdirSync(installDirectory);
  const tar = windows ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  run(tar, ["-xzf", archive, "-C", installDirectory]);
  const main = join(installDirectory, "supervisor", "dist", "main.js");
  const manifest = JSON.parse(run(process.execPath, [main, "--release-info"], { cwd: scratch }));
  assert.equal(manifest.target, target);
  assert.equal(manifest.connectorStateReader, 2);
  assert.equal(manifest.revision, revision);
  assert.equal(manifest.buildId, buildId);
  accessSync(join(installDirectory, "runtime", "supervisor-browser-handoff.mjs"), constants.R_OK);
  accessSync(join(installDirectory, "deploy", "supervisor-browser-parent.mjs"), constants.R_OK);
  if (windows) accessSync(join(installDirectory, "runtime", "maister-supervisor-native.exe"), constants.R_OK);
  else accessSync(join(installDirectory, "runtime", "maister-browser-peer"), constants.X_OK);

  if (!windows) {
    const reader = join(installDirectory, "runtime", "maister-confined-read");
    accessSync(reader, constants.X_OK);
    env.MAISTER_CONFINED_READ_BIN = reader;
    run(process.execPath, [manager, "--filter", "@maister/supervisor", "exec", "vitest", "run",
      "--project", "integration", "src/__tests__/workspace-file-ref.integration.test.ts"]);
    delete env.MAISTER_CONFINED_READ_BIN;
    if (mac) {
      run("chown", ["root", "/opt"], { admin: true });
      run("/bin/chmod", ["go-w", "/opt"], { admin: true });
    } else {
      run("/bin/bash", ["scripts/prepare-supervisor-linux-runner.sh"]);
    }
    run("/usr/bin/install", ["-d", "-m", "0755", "/opt/maister-native-fixture/bin"], { admin: true });
    run("/usr/bin/install", ["-m", "0755", process.execPath, node], { admin: true });
  }
  const launcher = join(installDirectory, "deploy", "maister-supervisor.mjs");
  const installation = [launcher, "install-service", "--release-dir", candidate, "--verification-key", publicKeyPath];
  run(node, [...installation, "--build-id", randomUUID()], { admin: true, expectError: /does not match/u });
  run(node, [...installation, "--build-id", buildId], { admin: true });
  managedServices = true;
  if (windows) {
    // Simulate interruption between SCM starts. Stop must acquire private drain evidence.
    const helper = join(installedPath, "releases", buildId, "runtime", "maister-supervisor-native.exe");
    delete env.MAISTER_CONFINED_READ_BIN;
    env.MAISTER_WINDOWS_NATIVE = helper;
    run(process.execPath, [manager, "--filter", "@maister/supervisor", "exec", "vitest", "run",
      "--project", "integration", "src/__tests__/runtime-publication.integration.test.ts",
      "src/__tests__/workspace-confined-read.integration.test.ts"]);
    delete env.MAISTER_WINDOWS_NATIVE;
    const { ConnectorState } = JSON.parse(run(helper, ["paths"]));
    run(helper, ["verify-state", ConnectorState], { expectError: /requires the connector service identity/u });
    // Each service verifies actual access denial to its peer's state under the SCM token before Running.
    run(helper, ["start", "MAIsterWorkload"]);
    const services = () => JSON.parse(run(cli, ["status"], { cwd: scratch })).services;
    assert.deepEqual(services(), { workload: true, connector: false });
    run(cli, ["service", "stop"], { cwd: scratch });
    assert.deepEqual(services(), { workload: false, connector: false });
    assert.equal(JSON.parse(run(cli, ["status"], { cwd: scratch })).enrollment, "unknown");
    // Exercise the stopped-service update path on the same signed build.
    const shim = join(installedPath, cli);
    writeFileSync(shim, "interrupted install");
    run(node, [...installation, "--build-id", buildId], { admin: true });
    assert.ok(readFileSync(shim).equals(readFileSync(helper)), "reinstall must repair the launcher");
  } else {
    const rebound = node + "-rebound";
    run("/usr/bin/install", ["-m", "0755", process.execPath, rebound], { admin: true });
    run(rebound, [...installation, "--build-id", buildId], { admin: true });
    const current = "/opt/maister-supervisor/current";
    assert.equal(readFileSync(join(current, "node.path"), "utf8").trim(), rebound);
    assert.ok(readFileSync(join(current, "deploy/maister-supervisor-cli"), "utf8").includes(" " + rebound + " "));
  }

  if (process.platform === "darwin")
    assert.equal(readFileSync("/etc/paths.d/maister-supervisor", "utf8").trim(), installedPath);
  const help = run(cli, ["--help"], { cwd: scratch });
  assert.match(help, /pause\|resume/u);
  for (const command of ["set-slots", "prepare-conversion", "enroll"])
    assert.equal(help.includes("|" + command), !windows);
  const startHelp = run(cli, ["start", "--help"], { cwd: scratch });
  assert.match(startHelp, /maister-supervisor start --web HTTPS_ORIGIN/u);
  assert.match(startHelp, /--invitation-stdin/u);
  run(cli, ["start", "--web", "https://maister-native.invalid", "--invitation-stdin"], {
    cwd: scratch, expectError: /Expected a versioned MAIster invitation/u,
  });
  assert.match(run(cli, ["status"], { cwd: scratch }), /"connection"\s*:\s*"disconnected"/u);
  if (process.platform === "linux") {
    const pid = run("systemctl", ["show", "--property=MainPID", "--value", "maister-supervisor-workload.service"]).trim();
    assert.match(pid, /^[1-9][0-9]*$/u);
    // Exercise the actual service mount namespace as the workload user.
    run("nsenter", ["--target", pid, "--mount", "--", "runuser", "-u", "maister-workload", "--", node, "-e",
      "const fs=require('node:fs'); fs.rmdirSync(fs.mkdtempSync('/tmp/maister-smoke-'))"], { admin: true });
  }
  if (!windows) {
    const connectorDir = mac ? "/var/db/maister-supervisor-connector" : "/var/lib/maister-supervisor-connector";
    run("sudo", ["-u", mac ? "_maisterworkload" : "maister-workload", "test", "!", "-r", connectorDir]);
  }
  assert.equal(JSON.parse(run(cli, ["pause"], { cwd: scratch })).paused, true);
  assert.equal(JSON.parse(run(cli, ["resume"], { cwd: scratch })).paused, false);
  run(cli, ["service", "stop"], { cwd: scratch });
  managedServices = false;
  console.log(JSON.stringify({ revision, target, osRelease: release(), node: process.version, buildId, digest,
    installed: true, privateWorkloadBootstrap: true, invitationReadReached: true, enrolled: false }));
} finally {
  try {
    if (managedServices) run(cli, ["service", "stop"], { cwd: scratch });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
