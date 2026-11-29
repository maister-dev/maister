import { createHash } from "node:crypto";
import {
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
