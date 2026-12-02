import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";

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
const key = createPublicKey(await readFile(publicKeyFile));

async function verifyArtifact(candidateDir) {
  const archiveNames = (await readdir(candidateDir)).filter((name) =>
    name.endsWith(".tar.gz"),
  );
  assert.equal(
    archiveNames.length,
    1,
    "Each build must have one supervisor archive",
  );
  const [archiveName] = archiveNames;
  const archive = join(candidateDir, archiveName);
  const checksum = await readFile(archive + ".sha256");
  const signature = await readFile(archive + ".sha256.sig");
  assert.equal(key.asymmetricKeyType, "ed25519");
  assert.ok(
    verify(null, checksum, key, signature),
    "Checksum signature must match the trusted release key",
  );

  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  const sha256 = hash.digest("hex");
  assert.equal(checksum.toString("utf8"), sha256 + "  " + archiveName + "\n");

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
