import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";

import {
  supervisorArchiveName,
  verifySupervisorArchive,
} from "../runtime/supervisor-release-verification.mjs";

const exec = promisify(execFile);
const [releaseDir, publicKeyFile, sourceRevision] = process.argv.slice(2);
if (
  !releaseDir ||
  !publicKeyFile ||
  !/^[a-f0-9]{40}$/u.test(sourceRevision ?? "")
) {
  throw new Error(
    "Usage: verify-supervisor-release-pair.mjs RELEASE_DIR PUBLIC_KEY SOURCE_REVISION",
  );
}

const root = resolve(releaseDir);
async function verifyProcessGate(installDir) {
  const gate = fork(
    join(installDir, "supervisor/dist/session-process-gate.mjs"),
    {
      cwd: tmpdir(),
      execArgv: [],
      stdio: ["ignore", "pipe", "inherit", "ipc"],
      timeout: 10_000,
    },
  );
  let adapterStarted = false;
  let stdout = "";
  gate.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  gate.on("message", (message) => {
    if (message?.kind === "execution_started") adapterStarted = true;
  });
  const closed = new Promise((resolve, reject) => {
    gate.once("error", reject);
    gate.once("close", (code) => resolve(code));
  });
  gate.send({
    kind: "execute",
    binary: "git",
    arguments: ["--version"],
    environment: { PATH: process.env.PATH },
  });
  assert.equal(await closed, 0, "The archived process gate must start Git");
  assert.ok(adapterStarted, "Process gate must confirm descendant startup");
  assert.match(stdout, /^git version /u);

  await exec(
    process.execPath,
    ["--check", join(installDir, "runtime/native-path-guard.mjs")],
    { cwd: tmpdir(), timeout: 10_000 },
  );
}

async function verifyArtifact(candidateDir) {
  const archiveNames = (await readdir(candidateDir)).filter((name) =>
    supervisorArchiveName.test(name),
  );
  assert.equal(
    archiveNames.length,
    1,
    "Each build must have one supervisor archive",
  );
  const [archiveName] = archiveNames;
  const archive = join(candidateDir, archiveName);
  const sha256 = await verifySupervisorArchive(archive, publicKeyFile);

  const installDir = await mkdtemp(join(tmpdir(), "maister-release-verify-"));
  try {
    await exec("tar", ["-xzf", archive, "-C", installDir], {
      timeout: 120_000,
    });
    const { stdout } = await exec(
      process.execPath,
      [join(installDir, "supervisor/dist/main.js"), "--release-info"],
      { cwd: tmpdir(), timeout: 10_000 },
    );
    const observed = JSON.parse(stdout);
    assert.equal(observed.buildId, basename(candidateDir));
    assert.equal(observed.revision, sourceRevision);
    assert.equal(observed.target, `${process.platform}-${process.arch}`);
    assert.equal(observed.backend.id, "host-process");
    await verifyProcessGate(installDir);
    await exec(
      "pnpm",
      [
        "--filter",
        "@maister/mcp",
        "verify:stdio-contract",
        process.execPath,
        join(installDir, "mcp/dist/main.js"),
        "--stdio",
      ],
      { timeout: 120_000 },
    );
    return { ...observed, sha256 };
  } finally {
    await rm(installDir, { recursive: true, force: true });
  }
}

const builds = (await readdir(root, { withFileTypes: true }))
  .filter((dir) => dir.isDirectory() && !dir.name.startsWith("."))
  .map((dir) => dir.name)
  .sort();
assert.equal(
  builds.length,
  2,
  "Provide two archived builds of the same release",
);
const first = await verifyArtifact(join(root, builds[0]));
const second = await verifyArtifact(join(root, builds[1]));
assert.equal(first.release, second.release);
assert.notEqual(first.buildId, second.buildId);
assert.notEqual(first.sha256, second.sha256);
console.log(JSON.stringify({ builds: [first, second] }));
