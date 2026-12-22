import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { verifySupervisorArchive } from "../runtime/supervisor-release-verification.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));

test("IT-ISO-05 signed Darwin qualification archive contains the reusable native probe", {
  timeout: 25 * 60_000,
}, async (context) => {
  assert.equal(process.platform, "darwin", "Collect this test on Darwin only");
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const scratch = await mkdtemp(join(tmpdir(), "maister-darwin-archive-test-"));
  try {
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
    const runtimeFiles = [
      ["runtime/maister-seatbelt-exec", 0o755],
      ["runtime/maister-darwin-egress-peer", 0o755],
      ["supervisor/dist/protected-mcp-stdio.cjs", 0o644],
    ];
    for (const [entry, mode] of runtimeFiles) {
      const info = await lstat(join(extracted, entry));
      assert.ok(info.isFile(), `Expected regular qualification artifact ${entry}`);
      assert.equal(info.mode & 0o7777, mode, entry);
    }
    await access(join(extracted, "runtime", "maister-darwin-package-probe"), constants.X_OK);
    const probe = join(extracted, "supervisor", "dist", "qualify-darwin-isolation.mjs");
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
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
