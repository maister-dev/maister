import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { readConfinedWorkspaceFile } from "../prompt-confinement";
import { captureWorkspaceFileRoot } from "../workspace-file-root";

// Native install runs this with the installed helper. Use a junction on
// Windows so the test does not require the symbolic-link privilege.
it("reads a deep workspace file with distinct change metadata and refuses redirected parents", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "confined read ")));
  try {
    const root = await captureWorkspaceFileRoot(dir);
    const parent = Array<string>(4).fill("nested".repeat(12)).join("/");
    const relativePath = parent + "/notes.txt";
    const file = join(dir, relativePath);
    const bytes = Buffer.from("workspace notes");
    const modified = new Date("2001-01-01T00:00:00Z");

    await mkdir(join(dir, parent), { recursive: true });
    await writeFile(file, bytes);
    await utimes(file, modified, modified);
    const result = await readConfinedWorkspaceFile({ root, relativePath });

    expect(result.bytes).toEqual(bytes);
    expect(result.mtimeNs).toBe(String(BigInt(modified.getTime()) * 1_000_000n));
    expect(BigInt(result.ctimeNs)).toBeGreaterThan(BigInt(result.mtimeNs));

    await symlink(join(dir, parent), join(dir, "alias"), process.platform === "win32" ? "junction" : "dir");
    for (const name of ["alias/notes.txt", "absent", parent]) {
      await expect(readConfinedWorkspaceFile({ root, relativePath: name })).rejects.toMatchObject({
        code: "PRECONDITION", details: { reason: "invalid_file_reference" },
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
