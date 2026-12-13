import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const entry = fileURLToPath(new URL(
  "../../../../deploy/maister-supervisor.mjs", import.meta.url,
));

it("IT-ONB-01 prints installed start help without privileges or a configured service", () => {
  for (const args of [["--help"], ["start", "--help"]]) {
    const result = spawnSync(process.execPath, [entry, ...args], {
      cwd: tmpdir(),
      encoding: "utf8",
      timeout: 3000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("start --web");
    expect(result.stdout).toContain("--invitation-stdin");
    if (args.length === 1) {
      expect(result.stdout).toContain("pause|resume");
      expect(result.stdout.includes("set-slots")).toBe(process.platform !== "win32");
    }
  }
});
