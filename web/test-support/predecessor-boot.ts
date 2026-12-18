import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { expect } from "vitest";

const execFileAsync = promisify(execFile);

export async function assertPredecessorCannotBoot(
  databaseUrl: string,
  journal: string,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "maister-stage-d-predecessor-"));
  const dbRoot = join(root, "lib/db");
  const checkMigrationsModule = pathToFileURL(
    resolve("lib/db/check-migrations.ts"),
  ).href;
  const registerShim = pathToFileURL(
    resolve("scripts/_register-shim.mjs"),
  ).href;
  try {
    await mkdir(dbRoot, { recursive: true });
    await symlink(journal, join(dbRoot, "migrations"), "dir");
    await expect(
      execFileAsync(
        process.execPath,
        [
          "--import",
          registerShim,
          "--import",
          import.meta.resolve("tsx"),
          "--input-type=module",
          "--eval",
          `
        import pg from ${JSON.stringify(import.meta.resolve("pg"))};
        import { drizzle } from ${JSON.stringify(import.meta.resolve("drizzle-orm/node-postgres"))};
        import { assertDatabaseNotAheadOfBinary } from ${JSON.stringify(checkMigrationsModule)};
        const pool = new pg.Pool({ connectionString: process.env.DB_URL });
        try {
          await assertDatabaseNotAheadOfBinary(drizzle(pool));
        } finally {
          await pool.end();
        }
      `,
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            DB_URL: databaseUrl,
            TSX_TSCONFIG_PATH: resolve("tsconfig.json"),
          },
        },
      ),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("database is ahead of this binary"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
