import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

const exec = promisify(execFile);

it("compiles the native service bootstrap and refuses to bind without a privileged service launcher", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-service-launch-"));
  const binary = join(root, "workload-bootstrap");
  try {
    await exec("cc", [
      "-std=c11",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-o",
      binary,
      new URL("../../../deploy/maister-workload-bootstrap.c", import.meta.url)
        .pathname,
    ]);
    if (process.getuid?.() !== 0) {
      const child = spawn(
        binary,
        [
          join(root, "workload.sock"),
          "1000",
          "1001",
          "1001",
          process.execPath,
          "unused",
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      const exited = once(child, "close");
      let message = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        message += chunk;
      });
      expect(await exited).toEqual([1, null]);
      expect(message).toContain("requires a root service launcher");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
