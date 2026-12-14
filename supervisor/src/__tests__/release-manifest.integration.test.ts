import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

const execFileAsync = promisify(execFile);

it("loads the installed build independently of the working directory and package-manager version", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-supervisor-release-"));
  const artifact = join(root, "artifact");
  try {
    await mkdir(artifact);
    const manifestFile = join(artifact, "release-manifest.json");
    const first = {
      schemaVersion: 1,
      release: "2.3.4",
      buildId: "first-artifact",
      revision: "a".repeat(40),
      target: `${process.platform}-${process.arch}`,
      backend: { id: "host-process", version: "1" },
    };
    const entry = new URL("../main.ts", import.meta.url);
    const loader = import.meta.resolve("tsx");
    const run = () =>
      execFileAsync(
        process.execPath,
        [
          "--import",
          loader,
          entry.pathname,
          "--release-info",
          "--release-manifest",
          manifestFile,
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            npm_package_version: "99.0.0",
            NODE_ENV: "production",
            VITEST: "1",
          },
          timeout: 5000,
        },
      );
    await writeFile(manifestFile, "{}");
    await expect(run()).rejects.toMatchObject({
      stderr: expect.stringContaining("invalid supervisor release manifest"),
    });

    for (const manifest of [
      first,
      { ...first, buildId: "rebuilt-artifact", connectorStateReader: 2 },
    ]) {
      await writeFile(manifestFile, JSON.stringify(manifest));
      const { stdout } = await run();
      expect(JSON.parse(stdout)).toEqual(manifest);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
