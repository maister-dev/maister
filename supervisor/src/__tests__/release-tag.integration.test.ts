import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

import { resolveSupervisorReleaseTag } from "../../scripts/release-tag";

const execute = promisify(execFile);

it("binds release packaging to the reviewed tag and refuses changed source", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "maister-supervisor-tag-"));
  const git = (...args: string[]) => execute("git", args, { cwd });
  try {
    await git("init", "--quiet");
    await git(
      "-c",
      "user.name=Release Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "--allow-empty",
      "--quiet",
      "-m",
      "Reviewed source",
    );
    await git("tag", "supervisor-v2.3.4-rc.1");
    const { stdout } = await git("rev-parse", "HEAD");
    expect(resolveSupervisorReleaseTag(cwd, "supervisor-v2.3.4-rc.1")).toEqual({
      release: "2.3.4-rc.1",
      revision: stdout.trim(),
    });

    await writeFile(
      join(cwd, "unexpected-source.ts"),
      "export const unexpected = true;\n",
    );
    expect(() =>
      resolveSupervisorReleaseTag(cwd, "supervisor-v2.3.4-rc.1"),
    ).toThrow("clean checkout");
    await rm(join(cwd, "unexpected-source.ts"));
    await git(
      "-c",
      "user.name=Release Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "--allow-empty",
      "--quiet",
      "-m",
      "Unreviewed source",
    );
    expect(() =>
      resolveSupervisorReleaseTag(cwd, "supervisor-v2.3.4-rc.1"),
    ).toThrow("checked-out commit");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
