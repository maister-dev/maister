import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { captureDarwinExecutableIdentity, launchDarwinIsolationProbe } from "../../scripts/isolation/darwin-launch";
import { prepareSeatbeltProfile } from "../../src/seatbelt-profile";
import { compileDarwinBinary } from "./darwin-test-binaries";

import {
  proveReplacedWorkspaceRefused,
  proveRestrictedWorktree,
  proveUnrestrictedControl,
  withWorktreeFixture,
} from "./darwin-worktree-fixture";

const execute = promisify(execFile);
const gateSource = fileURLToPath(
  new URL("../../native/maister-seatbelt-exec.c", import.meta.url),
);

test(
  "IT-ISO-06 unrestricted control reaches loopback and edits the assigned linked worktree",
  { timeout: 30_000 },
  async () => {
    await withWorktreeFixture(proveUnrestrictedControl);
  },
);

test(
  "IT-EDGE-ISO-18 concurrent root substitution, symlink/hardlink aliases, sibling runtime objects, Git ref/OID updates, and operational_delivery_forbidden",
  { timeout: 30_000 },
  async () => {
    await withWorktreeFixture(proveReplacedWorkspaceRefused);
  },
);

test(
  "IT-ISO-06 Darwin developer launchd gate applies and retires writable, read-only and absent-workspace scopes",
  { timeout: 45_000 },
  async () => {
    await withWorktreeFixture(async (fixture) => {
      const gatePath = await compileDarwinBinary({
        source: gateSource,
        output: join(fixture.root, "gate"),
        timeoutMs: 10_000,
      });
      await proveRestrictedWorktree(fixture, async (input) => {
        const executableIdentity = await captureDarwinExecutableIdentity(input.executable);
        const profile = await prepareSeatbeltProfile(input.profile);
        const profilePath = join(input.root, `${randomUUID()}.sb`);

        await writeFile(profilePath, profile.source, { mode: 0o600 });
        try {
          const result = await launchDarwinIsolationProbe({
            gatePath,
            fixtureRoot: input.root,
            workingDirectory: input.cwd,
            profilePath,
            executable: input.executable,
            executableIdentity,
            args: input.args,
            env: input.env,
            mode: { kind: "developer" },
            timeoutMs: 8_000,
          });

          assert.equal(result.applied, true);
          assert.equal(result.retired, true);
          assert.equal(result.exitCode, 0, result.stderr);

          return result;
        } catch (cause) {
          fixture.retainRoot();
          throw new Error(
            `Retained Darwin fixture for retirement inspection: ${fixture.root}`,
            { cause },
          );
        }
      });
    });
  },
);

test(
  "IT-ISO-06 Darwin developer Seatbelt enforces linked worktree, read-only and absent workspace grants",
  { timeout: 30_000 },
  async () => {
    await withWorktreeFixture((fixture) =>
      proveRestrictedWorktree(fixture, async (input) => {
        const profile = await prepareSeatbeltProfile(input.profile);
        const profilePath = join(input.root, `${randomUUID()}.sb`);

        await writeFile(profilePath, profile.source, { mode: 0o600 });

        return execute(
          "/usr/bin/sandbox-exec",
          ["-f", profilePath, input.executable, ...input.args],
          {
            cwd: input.cwd,
            env: input.env,
            timeout: 6_000,
            maxBuffer: 32 * 1024,
          },
        );
      }),
    );
  },
);
