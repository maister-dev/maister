import "server-only";

import type { Workspace } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";

import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import pino from "pino";

import {
  readAddressedWorkspaceChangePreview,
  readAddressedWorkspaceStatus,
  sealReworkFile,
} from "@/lib/execution-host/workspace-preparation";
import { atomicWriteBuffer } from "@/lib/atomic";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "rework-claim-produces",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ReworkProducesDeclaration = {
  id: string;
  kind: string;
  path?: string;
  requiredFor?: readonly ("review" | "merge")[] | null;
  visibility?: "shared" | "internal";
  retention?: "run" | "ephemeral";
};

export type CapturedReworkFileArtifact = {
  artifactDefId: string;
  kind: string;
  path: string;
  origin: "worktree" | "runDir" | "supervisor";
  objectId?: string;
  sha256: string;
  sizeBytes: number;
  requiredFor?: ("review" | "merge")[];
  visibility: "shared" | "internal";
  retention: "run" | "ephemeral";
};

export type CapturedReworkInlineArtifact = {
  artifactDefId: string;
  kind: string;
  text: string;
  requiredFor?: ("review" | "merge")[];
  visibility: "shared" | "internal";
  retention: "run" | "ephemeral";
};

export const DEFAULT_MAX_PRODUCED_FILE_BYTES = 8 * 1024 * 1024;

export type CaptureReworkProducesArgs = {
  runId: string;
  nodeId: string;
  worktreePath: string;
  runDir: string;
  summary: string | null;
  produces: readonly ReworkProducesDeclaration[];
  maxBytes?: number;
};

export type CaptureReworkProducesResult = {
  files: CapturedReworkFileArtifact[];
  inlineSummaryArtifacts: CapturedReworkInlineArtifact[];
};

function appendInlineOutput(
  args: Pick<CaptureReworkProducesArgs, "runId" | "nodeId">,
  spec: ReworkProducesDeclaration,
  trimmedSummary: string,
  inlineSummaryArtifacts: CapturedReworkInlineArtifact[],
): void {
  if (spec.kind === "diff" || spec.kind === "commit_set") {
    return;
  }

  if (trimmedSummary.length === 0) {
    log.warn(
      {
        runId: args.runId,
        nodeId: args.nodeId,
        artifactId: spec.id,
        kind: spec.kind,
      },
      "[rework-produces] non-path produces entry missing human summary",
    );
    throw new MaisterError(
      "PRECONDITION",
      `Artifact "${spec.id}" (${spec.kind}) requires a non-empty summary when completing the node manually.`,
      {
        details: {
          reason: "missing_produced_artifact",
          artifactId: spec.id,
        },
      },
    );
  }

  inlineSummaryArtifacts.push({
    artifactDefId: spec.id,
    kind: spec.kind,
    text: trimmedSummary.slice(0, 1024 * 1024),
    requiredFor: spec.requiredFor ? [...spec.requiredFor] : undefined,
    visibility: spec.visibility ?? "internal",
    retention: spec.retention ?? "run",
  });
}

export async function captureAddressedReworkOutputs(
  db: Db,
  workspace: Workspace,
  head: string,
  args: Pick<
    CaptureReworkProducesArgs,
    "runId" | "nodeId" | "summary" | "produces"
  >,
): Promise<CaptureReworkProducesResult> {
  const base = workspace.baseCommit;
  if (!base)
    throw new MaisterError("PRECONDITION", "Rework needs a pinned base commit");
  const files: CapturedReworkFileArtifact[] = [];
  const inlineSummaryArtifacts: CapturedReworkInlineArtifact[] = [];
  const signal = AbortSignal.timeout(60_000);
  const { sourceWitness } = await readAddressedWorkspaceChangePreview(
    db,
    workspace,
    {
      base,
      mode: "changes",
      limit: 1,
    },
  );
  for (const spec of args.produces) {
    if (spec.path === undefined) {
      appendInlineOutput(
        args,
        spec,
        (args.summary ?? "").trim(),
        inlineSummaryArtifacts,
      );
      continue;
    }
    const seal = await sealReworkFile(
      db,
      workspace,
      {
        base,
        path: spec.path,
        side: "worktree",
        sourceWitness,
      },
      signal,
      DEFAULT_MAX_PRODUCED_FILE_BYTES,
    );
    files.push({
      ...seal,
      artifactDefId: spec.id,
      kind: spec.kind,
      path: spec.path,
      origin: "supervisor",
      requiredFor: spec.requiredFor ? [...spec.requiredFor] : undefined,
      visibility: spec.visibility ?? "internal",
      retention: spec.retention ?? "run",
    });
  }
  const current = await readAddressedWorkspaceStatus(db, workspace);
  if (
    current.workingTree !== "clean" ||
    current.workspace.observedCommit !== head
  )
    throw new MaisterError(
      "CONFLICT",
      "The checkout changed while sealing the declared outputs",
    );
  return { files, inlineSummaryArtifacts };
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);

  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function assertLexicallyConfined(
  root: string,
  relPath: string,
  artifactId: string,
): string {
  if (!relPath || relPath.includes("\0") || path.isAbsolute(relPath)) {
    log.warn(
      { artifactId, relPath },
      "[rework-produces] rejected non-relative or invalid produces.path",
    );
    throw new MaisterError(
      "PRECONDITION",
      `Produced artifact "${artifactId}" path "${relPath}" must stay inside the run workspace.`,
      {
        details: {
          reason: "invalid_produced_path",
          artifactId,
          path: relPath,
        },
      },
    );
  }

  const resolvedRoot = path.resolve(root);
  const candidate = path.resolve(resolvedRoot, relPath);

  if (!isInsideRoot(resolvedRoot, candidate)) {
    log.warn(
      { artifactId, relPath, resolvedRoot },
      "[rework-produces] rejected lexical path traversal in produces.path",
    );
    throw new MaisterError(
      "PRECONDITION",
      `Produced artifact "${artifactId}" path "${relPath}" escapes the allowed directory.`,
      {
        details: {
          reason: "invalid_produced_path",
          artifactId,
          path: relPath,
        },
      },
    );
  }

  return candidate;
}

async function resolveConfinedExistingFile(
  rootDir: string,
  relPath: string,
  artifactId: string,
  maxBytes: number,
): Promise<string | null> {
  const candidate = assertLexicallyConfined(rootDir, relPath, artifactId);

  let entryStats;

  try {
    entryStats = await lstat(candidate);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }

  const realRoot = await realpath(rootDir);
  let realCandidate: string;

  try {
    realCandidate = await realpath(candidate);
  } catch (err) {
    if (entryStats.isSymbolicLink()) {
      log.warn(
        { artifactId, relPath, rootDir },
        "[rework-produces] rejected dangling symlink in produces.path",
      );
      throw new MaisterError(
        "PRECONDITION",
        `Produced artifact "${artifactId}" path "${relPath}" is a symlink outside the allowed directory.`,
        {
          details: {
            reason: "invalid_produced_path",
            artifactId,
            path: relPath,
          },
        },
      );
    }
    throw err;
  }

  if (!isInsideRoot(realRoot, realCandidate)) {
    log.warn(
      { artifactId, relPath, realRoot, realCandidate },
      "[rework-produces] rejected symlink escape in produces.path",
    );
    throw new MaisterError(
      "PRECONDITION",
      `Produced artifact "${artifactId}" path "${relPath}" escapes the allowed directory via symlink.`,
      {
        details: {
          reason: "invalid_produced_path",
          artifactId,
          path: relPath,
        },
      },
    );
  }

  const targetStats = await stat(realCandidate);

  if (!targetStats.isFile()) {
    throw new MaisterError(
      "PRECONDITION",
      `Produced artifact "${artifactId}" path "${relPath}" is not a regular file.`,
      {
        details: {
          reason: "missing_produced_file",
          artifactId,
          path: relPath,
        },
      },
    );
  }

  if (targetStats.size > maxBytes) {
    log.warn(
      { artifactId, relPath, sizeBytes: targetStats.size, maxBytes },
      "[FIX:ADR-228] rejected produced file exceeding size cap",
    );
    throw new MaisterError(
      "PRECONDITION",
      `Produced artifact "${artifactId}" path "${relPath}" exceeds the maximum allowed size (${maxBytes} bytes).`,
      {
        details: {
          reason: "invalid_produced_path",
          artifactId,
          path: relPath,
        },
      },
    );
  }

  return realCandidate;
}

async function assertConfinedWriteDestination(
  runDir: string,
  relPath: string,
  artifactId: string,
): Promise<string> {
  const dest = assertLexicallyConfined(runDir, relPath, artifactId);
  const resolvedRunDir = path.resolve(runDir);
  let realRunDir: string | null = null;

  try {
    realRunDir = await realpath(resolvedRunDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  // Walk every ancestor under runDir via lstat first (catches dangling symlinks
  // whose realpath would throw ENOENT), then verify realpath confinement.
  let probe = path.dirname(dest);

  while (probe !== resolvedRunDir && probe.length > 0) {
    try {
      const probeStat = await lstat(probe);

      if (probeStat.isSymbolicLink()) {
        log.warn(
          { artifactId, relPath, probe },
          "[FIX:ADR-228] rejected symlink ancestor under runDir",
        );
        throw new MaisterError(
          "PRECONDITION",
          `Produced artifact "${artifactId}" destination "${relPath}" traverses a symlink in the run directory.`,
          {
            details: {
              reason: "invalid_produced_path",
              artifactId,
              path: relPath,
            },
          },
        );
      }

      if (!probeStat.isDirectory()) {
        throw new MaisterError(
          "PRECONDITION",
          `Produced artifact "${artifactId}" destination "${relPath}" has a non-directory ancestor.`,
          {
            details: {
              reason: "invalid_produced_path",
              artifactId,
              path: relPath,
            },
          },
        );
      }

      if (realRunDir !== null) {
        const realProbe = await realpath(probe);

        if (realProbe !== realRunDir && !isInsideRoot(realRunDir, realProbe)) {
          log.warn(
            { artifactId, relPath, realRunDir, realProbe },
            "[rework-produces] destination ancestor escapes runDir via symlink",
          );
          throw new MaisterError(
            "PRECONDITION",
            `Produced artifact "${artifactId}" destination "${relPath}" escapes the run directory.`,
            {
              details: {
                reason: "invalid_produced_path",
                artifactId,
                path: relPath,
              },
            },
          );
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    const parent = path.dirname(probe);

    if (parent === probe) break;
    probe = parent;
  }

  // If destination already exists, reject any symlink (including dangling) or
  // non-regular-file (e.g. directory) before any write occurs.
  try {
    const existingStat = await lstat(dest);

    if (existingStat.isSymbolicLink()) {
      log.warn(
        { artifactId, relPath, dest },
        "[FIX:ADR-228] rejected symlink destination in runDir",
      );
      throw new MaisterError(
        "PRECONDITION",
        `Produced artifact "${artifactId}" destination "${relPath}" is a symlink in the run directory.`,
        {
          details: {
            reason: "invalid_produced_path",
            artifactId,
            path: relPath,
          },
        },
      );
    }

    if (!existingStat.isFile()) {
      throw new MaisterError(
        "PRECONDITION",
        `Produced artifact "${artifactId}" destination "${relPath}" is not a regular file.`,
        {
          details: {
            reason: "invalid_produced_path",
            artifactId,
            path: relPath,
          },
        },
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  return dest;
}

/**
 * ADR-228 (REQ-FC12): Validate and stage `output.produces` entries for a
 * `complete_node` rework return before any DB mutation occurs.
 *
 * Two-pass execution (`#validate-before-mutate`):
 * - Pass 1 validates EVERY declared output (confinement, size cap, destination
 *   safety, non-empty summary for non-path artifacts) and reads source bytes
 *   without touching `runDir`.
 * - Pass 2 atomically writes staged worktree files into `runDir` only once all
 *   declarations have passed validation.
 */
export async function captureReworkProducedFiles(
  args: CaptureReworkProducesArgs,
): Promise<CaptureReworkProducesResult> {
  const files: CapturedReworkFileArtifact[] = [];
  const inlineSummaryArtifacts: CapturedReworkInlineArtifact[] = [];
  const pendingWrites: Array<{ dest: string; content: Buffer }> = [];
  const trimmedSummary = (args.summary ?? "").trim();
  const maxBytes = args.maxBytes ?? DEFAULT_MAX_PRODUCED_FILE_BYTES;

  // Pass 1: validate and read all produces before mutating runDir.
  for (const spec of args.produces) {
    if (spec.path !== undefined) {
      const wtFile = await resolveConfinedExistingFile(
        args.worktreePath,
        spec.path,
        spec.id,
        maxBytes,
      );

      if (wtFile !== null) {
        const dest = await assertConfinedWriteDestination(
          args.runDir,
          spec.path,
          spec.id,
        );
        const content = await readFile(/* turbopackIgnore: true */ wtFile);
        const sha256 = createHash("sha256").update(content).digest("hex");
        const sizeBytes = content.byteLength;

        pendingWrites.push({ dest, content });
        files.push({
          artifactDefId: spec.id,
          kind: spec.kind,
          path: spec.path,
          origin: "worktree",
          sha256,
          sizeBytes,
          requiredFor: spec.requiredFor ? [...spec.requiredFor] : undefined,
          visibility: spec.visibility ?? "internal",
          retention: spec.retention ?? "run",
        });
        continue;
      }

      const runDirFile = await resolveConfinedExistingFile(
        args.runDir,
        spec.path,
        spec.id,
        maxBytes,
      );

      if (runDirFile !== null) {
        const content = await readFile(/* turbopackIgnore: true */ runDirFile);
        const sha256 = createHash("sha256").update(content).digest("hex");
        const sizeBytes = content.byteLength;

        log.debug(
          {
            runId: args.runId,
            nodeId: args.nodeId,
            artifactId: spec.id,
            path: spec.path,
            origin: "runDir",
            sha256,
            sizeBytes,
          },
          "[rework-produces] captured existing runDir file",
        );

        files.push({
          artifactDefId: spec.id,
          kind: spec.kind,
          path: spec.path,
          origin: "runDir",
          sha256,
          sizeBytes,
          requiredFor: spec.requiredFor ? [...spec.requiredFor] : undefined,
          visibility: spec.visibility ?? "internal",
          retention: spec.retention ?? "run",
        });
        continue;
      }

      log.warn(
        {
          runId: args.runId,
          nodeId: args.nodeId,
          artifactId: spec.id,
          path: spec.path,
        },
        "[rework-produces] required produced file missing from worktree and runDir",
      );
      throw new MaisterError(
        "PRECONDITION",
        `Required produced file "${spec.path}" for artifact "${spec.id}" was not found in the worktree or run directory.`,
        {
          details: {
            reason: "missing_produced_file",
            artifactId: spec.id,
            path: spec.path,
          },
        },
      );
    }

    appendInlineOutput(args, spec, trimmedSummary, inlineSummaryArtifacts);
  }

  // Pass 2: stage all validated worktree files atomically into runDir.
  if (pendingWrites.length > 0) {
    await mkdir(args.runDir, { recursive: true });

    for (const write of pendingWrites) {
      await atomicWriteBuffer(write.dest, write.content);
    }

    for (const f of files) {
      if (f.origin === "worktree") {
        log.debug(
          {
            runId: args.runId,
            nodeId: args.nodeId,
            artifactId: f.artifactDefId,
            path: f.path,
            origin: f.origin,
            sha256: f.sha256,
            sizeBytes: f.sizeBytes,
          },
          "[rework-produces] staged worktree file into runDir",
        );
      }
    }
  }

  return { files, inlineSummaryArtifacts };
}
