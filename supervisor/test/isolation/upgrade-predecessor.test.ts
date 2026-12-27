import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const current = fileURLToPath(new URL("../../../", import.meta.url));
const worker = fileURLToPath(
  new URL("./upgrade-predecessor-worker.ts", import.meta.url),
);

async function fingerprint(root: string): Promise<Record<string, string>> {
  const entries = await readdir(root, { withFileTypes: true, recursive: true });
  const files = entries.filter((entry) => entry.isFile());

  return Object.fromEntries(
    await Promise.all(
      files.map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        const hash = createHash("sha256")
          .update(await readFile(path))
          .digest("hex");

        return [relative(root, path), hash] as const;
      }),
    ),
  );
}

test(
  "IT-ISO-03 v34 retains predecessor evidence and preserves a new pending hold across v31 refusal",
  { timeout: 45_000 },
  async (t) => {
    const supplied = process.env.MAISTER_SQLITE_PREDECESSOR_ROOT;

    assert.ok(
      supplied,
      "Set MAISTER_SQLITE_PREDECESSOR_ROOT to a trusted local v31 source checkout or archive with installed dependencies",
    );
    const predecessor = await realpath(supplied);
    const candidate = await realpath(
      process.env.MAISTER_SQLITE_CANDIDATE_ROOT ?? current,
    );

    assert.notEqual(
      predecessor,
      candidate,
      "Supply the actual predecessor source tree",
    );
    const fixture = await realpath(
      await mkdtemp(join(tmpdir(), "maister-real-upgrade-")),
    );

    try {
      const run = async (
        phase: "seed" | "upgrade" | "reserve" | "refuse" | "reopen",
        checkout: string,
      ) => {
        const { stdout } = await execute(
          process.execPath,
          ["--import", "tsx", worker, phase, checkout, fixture],
          {
            cwd: join(current, "supervisor"),
            env: {
              PATH: process.env.PATH ?? "/usr/bin:/bin",
              HOME: fixture,
              TMPDIR: fixture,
              LC_ALL: "C",
              LOG_LEVEL: "error",
              TZ: "UTC",
            },
            timeout: 10_000,
          },
        );

        t.diagnostic(stdout.trim());
      };

      await run("seed", predecessor);
      await run("upgrade", candidate);
      await run("reserve", candidate);
      const frozen = await fingerprint(fixture);

      assert.ok(frozen["state/state.sqlite"]);
      assert.ok(frozen["candidate-reservation.json"]);
      assert.ok(
        Object.keys(frozen).some((name) =>
          name.startsWith("state/operational-integrity/"),
        ),
      );
      assert.ok(frozen["run/retained-output.log"]);
      assert.ok(
        !Object.keys(frozen).some((name) =>
          /state\.sqlite-(?:shm|wal)$/u.test(name),
        ),
      );

      await run("refuse", predecessor);
      assert.deepEqual(await fingerprint(fixture), frozen);
      await run("reopen", candidate);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  },
);
