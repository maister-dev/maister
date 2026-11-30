import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { isMaisterError } from "@/lib/errors";
import { captureReworkProducedFiles } from "@/lib/runs/rework-claim-produces";

const dirs: string[] = [];

async function makeWorkspace(): Promise<{
  root: string;
  worktreePath: string;
  runDir: string;
  outsidePath: string;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "rwc-produces-"));

  dirs.push(root);
  const worktreePath = path.join(root, "wt");
  const runDir = path.join(root, "run-dir");
  const outsidePath = path.join(root, "outside.txt");

  await mkdir(worktreePath, { recursive: true });
  await mkdir(runDir, { recursive: true });
  await writeFile(outsidePath, "secret\n", "utf8");

  return { root, worktreePath, runDir, outsidePath };
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("T-FC12 ADR-228 — captureReworkProducedFiles confinement & staging", () => {
  it("T-FC12: stages a worktree file atomically into runDir with sha256/sizeBytes, and falls back to runDir when absent in worktree", async () => {
    const { worktreePath, runDir } = await makeWorkspace();
    const reportRel = "reports/summary.md";
    const content = "# Human rework summary\n";

    await mkdir(path.join(worktreePath, "reports"), { recursive: true });
    await writeFile(path.join(worktreePath, reportRel), content, "utf8");

    const existingInRunDir = "existing/plan.md";

    await mkdir(path.join(runDir, "existing"), { recursive: true });
    await writeFile(
      path.join(runDir, existingInRunDir),
      "from runDir\n",
      "utf8",
    );

    const captured = await captureReworkProducedFiles({
      runId: "run-1",
      nodeId: "implement",
      worktreePath,
      runDir,
      summary: "Human completed implementation",
      produces: [
        {
          id: "summary_doc",
          kind: "markdown_doc",
          path: reportRel,
          requiredFor: ["review"],
        },
        {
          id: "plan_doc",
          kind: "markdown_doc",
          path: existingInRunDir,
        },
        {
          id: "diff_art",
          kind: "diff",
          requiredFor: ["review"],
        },
        {
          id: "note_art",
          kind: "human_note",
          requiredFor: ["review"],
        },
      ],
    });

    expect(captured.files).toHaveLength(2);
    const staged = captured.files.find(
      (f) => f.artifactDefId === "summary_doc",
    );

    expect(staged).toMatchObject({
      artifactDefId: "summary_doc",
      kind: "markdown_doc",
      path: reportRel,
      origin: "worktree",
      sizeBytes: Buffer.byteLength(content, "utf8"),
      sha256: createHash("sha256").update(content).digest("hex"),
      requiredFor: ["review"],
    });
    expect(await readFile(path.join(runDir, reportRel), "utf8")).toBe(content);

    const fromRunDir = captured.files.find(
      (f) => f.artifactDefId === "plan_doc",
    );

    expect(fromRunDir).toMatchObject({
      artifactDefId: "plan_doc",
      origin: "runDir",
    });

    expect(captured.inlineSummaryArtifacts).toEqual([
      expect.objectContaining({
        artifactDefId: "note_art",
        kind: "human_note",
        text: "Human completed implementation",
      }),
    ]);
  });

  it("T-FC12: rejects lexical traversal (../) and symlink escapes outside worktree/runDir", async () => {
    const { worktreePath, runDir, outsidePath } = await makeWorkspace();

    // Lexical traversal
    let lexicalErr: unknown = null;

    try {
      await captureReworkProducedFiles({
        runId: "run-1",
        nodeId: "implement",
        worktreePath,
        runDir,
        summary: null,
        produces: [
          { id: "escape", kind: "generic_file", path: "../outside.txt" },
        ],
      });
    } catch (err) {
      lexicalErr = err;
    }

    expect(isMaisterError(lexicalErr)).toBe(true);
    expect(isMaisterError(lexicalErr) ? lexicalErr.code : null).toBe(
      "PRECONDITION",
    );
    expect(isMaisterError(lexicalErr) ? lexicalErr.details?.reason : null).toBe(
      "invalid_produced_path",
    );

    // Symlink escape inside worktree pointing outside
    await symlink(outsidePath, path.join(worktreePath, "link.txt"));

    let symlinkErr: unknown = null;

    try {
      await captureReworkProducedFiles({
        runId: "run-1",
        nodeId: "implement",
        worktreePath,
        runDir,
        summary: null,
        produces: [{ id: "sym", kind: "generic_file", path: "link.txt" }],
      });
    } catch (err) {
      symlinkErr = err;
    }

    expect(isMaisterError(symlinkErr)).toBe(true);
    expect(isMaisterError(symlinkErr) ? symlinkErr.code : null).toBe(
      "PRECONDITION",
    );
    expect(isMaisterError(symlinkErr) ? symlinkErr.details?.reason : null).toBe(
      "invalid_produced_path",
    );
  });

  it("rejects runDir symlink ancestor, dangling symlink destination, existing directory destination, oversized file, and writes zero files on partial failure", async () => {
    const { root, worktreePath, runDir, outsidePath } = await makeWorkspace();
    const outsideDir = path.join(root, "outside-dir");

    await mkdir(outsideDir, { recursive: true });

    // 1. runDir symlink ancestor pointing outside runDir
    await mkdir(path.join(worktreePath, "sub"), { recursive: true });
    await writeFile(path.join(worktreePath, "sub/a.md"), "hello\n", "utf8");
    await symlink(outsideDir, path.join(runDir, "sub"));

    await expect(
      captureReworkProducedFiles({
        runId: "run-1",
        nodeId: "implement",
        worktreePath,
        runDir,
        summary: null,
        produces: [{ id: "a", kind: "markdown_doc", path: "sub/a.md" }],
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: expect.objectContaining({ reason: "invalid_produced_path" }),
    });
    await expect(
      access(path.join(outsideDir, "a.md")),
    ).rejects.toThrow();

    // 2. runDir dangling symlink destination
    await writeFile(path.join(worktreePath, "dangle.md"), "hi\n", "utf8");
    await symlink(
      path.join(outsideDir, "nonexistent.md"),
      path.join(runDir, "dangle.md"),
    );

    await expect(
      captureReworkProducedFiles({
        runId: "run-1",
        nodeId: "implement",
        worktreePath,
        runDir,
        summary: null,
        produces: [{ id: "d", kind: "markdown_doc", path: "dangle.md" }],
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: expect.objectContaining({ reason: "invalid_produced_path" }),
    });
    await expect(
      access(path.join(outsideDir, "nonexistent.md")),
    ).rejects.toThrow();

    // 3. runDir existing directory at target path
    await writeFile(path.join(worktreePath, "dir-collision"), "hi\n", "utf8");
    await mkdir(path.join(runDir, "dir-collision"), { recursive: true });

    await expect(
      captureReworkProducedFiles({
        runId: "run-1",
        nodeId: "implement",
        worktreePath,
        runDir,
        summary: null,
        produces: [{ id: "dir", kind: "generic_file", path: "dir-collision" }],
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: expect.objectContaining({ reason: "invalid_produced_path" }),
    });

    // 4. Oversized file rejected via stat.size before readFile
    await writeFile(path.join(worktreePath, "big.bin"), "0123456789", "utf8");
    await expect(
      captureReworkProducedFiles({
        runId: "run-1",
        nodeId: "implement",
        worktreePath,
        runDir,
        summary: null,
        maxBytes: 4,
        produces: [{ id: "big", kind: "generic_file", path: "big.bin" }],
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: expect.objectContaining({ reason: "invalid_produced_path" }),
    });

    // 5. Two-pass validate-before-mutate: if spec #2 fails, spec #1 is NOT written to runDir!
    await writeFile(path.join(worktreePath, "first.md"), "first\n", "utf8");
    await expect(
      captureReworkProducedFiles({
        runId: "run-1",
        nodeId: "implement",
        worktreePath,
        runDir,
        summary: null,
        produces: [
          { id: "first", kind: "markdown_doc", path: "first.md" },
          { id: "second", kind: "markdown_doc", path: "missing-second.md" },
        ],
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: expect.objectContaining({ reason: "missing_produced_file" }),
    });
    await expect(access(path.join(runDir, "first.md"))).rejects.toThrow();
    expect(outsidePath).toBeTruthy();
  });

  it("T-FC12: refuses missing produced file with PRECONDITION missing_produced_file naming path, and non-path non-git required produces with empty summary as missing_produced_artifact", async () => {
    const { worktreePath, runDir } = await makeWorkspace();

    let fileErr: unknown = null;

    try {
      await captureReworkProducedFiles({
        runId: "run-1",
        nodeId: "implement",
        worktreePath,
        runDir,
        summary: "some note",
        produces: [
          {
            id: "spec_file",
            kind: "markdown_doc",
            path: "docs/missing.md",
            requiredFor: ["review"],
          },
        ],
      });
    } catch (err) {
      fileErr = err;
    }

    expect(isMaisterError(fileErr)).toBe(true);
    expect(isMaisterError(fileErr) ? fileErr.code : null).toBe("PRECONDITION");
    expect(isMaisterError(fileErr) ? fileErr.details : null).toEqual({
      reason: "missing_produced_file",
      artifactId: "spec_file",
      path: "docs/missing.md",
    });

    let inlineErr: unknown = null;

    try {
      await captureReworkProducedFiles({
        runId: "run-1",
        nodeId: "implement",
        worktreePath,
        runDir,
        summary: "   ",
        produces: [
          {
            id: "report_inline",
            kind: "test_report",
            requiredFor: ["review"],
          },
        ],
      });
    } catch (err) {
      inlineErr = err;
    }

    expect(isMaisterError(inlineErr)).toBe(true);
    expect(isMaisterError(inlineErr) ? inlineErr.code : null).toBe(
      "PRECONDITION",
    );
    expect(isMaisterError(inlineErr) ? inlineErr.details : null).toEqual({
      reason: "missing_produced_artifact",
      artifactId: "report_inline",
    });
  });
});
