// Copied by the qualification harness into a pinned checkout. Test-only DB and files.
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";

import { validatePackageCompatibility } from "../../../scripts/validate-package-compatibility";

import { maisterPackageManifestSchema } from "@/lib/config.schema";
import { assertPackageOperationalContracts } from "@/lib/agents/package-contract";
import {
  MAISTER_ENGINE_VERSION,
  isEngineCompatible,
} from "@/lib/flows/engine-version";
import { localDirectoryContentDigest } from "@/lib/flows";
import { installPackageRevision } from "@/lib/packages/attach";
import { loadMaisterPackageManifest } from "@/lib/packages/manifest";

it("executes the pinned platform's manifest, package and native installation contracts", async () => {
  const {
    MAISTER_SPACE_PROBE_ROOT: root,
    MAISTER_SPACE_PROBE_SOURCE: source,
    MAISTER_SPACE_PROBE_TAG: tag,
    MAISTER_SPACE_PROBE_DB: dbUrl,
  } = process.env;

  if (!root || !source || !tag || !dbUrl)
    throw new Error("Controlled probe parameters are required");
  const envCache = vi.spyOn(os, "homedir").mockReturnValue(root);
  const pool = new Pool({ connectionString: dbUrl });
  const packageName = tag.split("/")[0]!;
  const packagePath = join(source, "packages", packageName);

  try {
    const manifest = maisterPackageManifestSchema.parse(
      parseYaml(
        await readFile(join(packagePath, "maister-package.yaml"), "utf8"),
      ),
    );
    const digest = await localDirectoryContentDigest(
      packagePath,
      new Set([".git"]),
    );
    const range = isEngineCompatible(
      manifest.compat?.engine_min,
      manifest.compat?.engine_max,
    );

    if (!range.compatible) {
      await expect(
        installPackageRevision({
          source: packagePath,
          version: tag,
          db: drizzle(pool),
        }),
      ).rejects.toMatchObject({
        code: "CONFIG",
        message: `package ${packageName}: ${range.reason}`,
      });
      expect(
        (await pool.query("SELECT id FROM package_installs")).rows,
      ).toEqual([]);
      await writeFile(
        join(root, "witness.json"),
        JSON.stringify({
          digest,
          packageName,
          engine: MAISTER_ENGINE_VERSION,
          outcome: "guarded_refusal",
          refusal: range.reason,
          nativeInstallId: null,
        }),
        { flag: "wx" },
      );

      return;
    }
    const validation = await validatePackageCompatibility({
      mode: "qualification",
      source,
      tag,
    });

    await assertPackageOperationalContracts(
      packagePath,
      await loadMaisterPackageManifest(packagePath),
    );
    const proof = await installPackageRevision({
      source: packagePath,
      version: tag,
      db: drizzle(pool),
    });

    expect(proof.name).toBe(packageName);
    expect(validation.packageName).toBe(packageName);
    const { rows } = await pool.query(
      "SELECT trust_status, package_status FROM package_installs WHERE id=$1",
      [proof.id],
    );

    expect(rows).toEqual([
      { trust_status: "untrusted", package_status: "Installed" },
    ]);
    await writeFile(
      join(root, "witness.json"),
      JSON.stringify({
        digest,
        packageName,
        engine: MAISTER_ENGINE_VERSION,
        outcome: "passed",
        refusal: null,
        nativeInstallId: proof.id,
        probeId: randomUUID(),
      }),
      { flag: "wx" },
    );
  } finally {
    envCache.mockRestore();
    await pool.end();
  }
});
