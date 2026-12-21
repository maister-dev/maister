import type { Logger } from "pino";
import type { OperationalResourceKind } from "../../runtime/operational-integrity";
import type { WorkspaceAssignmentOwner } from "../../runtime/workspace-prepare";
import type { HostState } from "./host-state";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type { RuntimeObjectRegistry } from "./runtime-objects";

import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import pino from "pino";

import { canonicalCommandJson } from "../../runtime/command-json";
import { isMaisterError } from "../../runtime/maister-error";
import {
  captureOperationalBaselineWithMetrics,
  createNodeOperationalIntegrityFs,
  createNodeOperationalIntegrityGit,
} from "../../runtime/operational-integrity";
import {
  OPERATIONAL_DIAGNOSIS_BUDGETS,
  OPERATIONAL_DIAGNOSIS_MANIFEST_NAME,
  OPERATIONAL_DIAGNOSIS_NDJSON_SCHEMA,
} from "../../runtime/operational-workspace";
import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { SupervisorError } from "./types";
import { sealWorkspaceOutput } from "./workspace-output-object";
import { isUnderRoot } from "./workspace-roots";
import {
  executeWorkspaceGitBytes,
  streamWorkspaceGitBytes,
} from "./workspace-source";

export type OperationalDiagnosisBudgets = Readonly<{
  maxInlineFileBytes: number;
  maxPartBytes: number;
  maxSingleFileBytes: number;
  maxTotalEncodedBytes: number;
  maxReflogHeads: number;
}>;

export type DiagnosticArchiveRootSpec = Readonly<{
  resource: "primary" | "context";
  label?: string;
  rootPath: string;
  resourceKind: OperationalResourceKind;
}>;

export type DiagnosticEvidencePackResult = Readonly<{
  diagnosticManifestId: string;
  evidenceObjectIds: readonly string[];
  evidenceDigest: string;
  partCount: number;
  totalBytes: number;
}>;

function createArchiveLogger(logger?: Logger): Logger {
  return (
    logger?.child({ component: "supervisor.operational-archive" }) ??
    pino({
      name: "supervisor.operational-archive",
      level: process.env.LOG_LEVEL ?? "info",
    })
  );
}

export function deterministicDiagnosticObjectId(input: {
  runId: string;
  commandId: string;
  logicalName: string;
  sha256: string;
}): string {
  const digest = createHash("sha256")
    .update(canonicalCommandJson(input), "utf8")
    .digest("hex");

  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export function computeDiagnosticEvidenceDigest(
  diagnosticManifestId: string,
  objects: readonly Readonly<{ objectId: string; sha256: string }>[],
): string {
  return workspaceEvidenceDigest({
    diagnosticManifestId,
    objects: objects.map((entry) => ({
      objectId: entry.objectId,
      sha256: entry.sha256,
    })),
  });
}

function evidenceLimitError(message: string): SupervisorError {
  return new SupervisorError("PRECONDITION", message, {
    details: { reason: "operational_evidence_limit" },
  });
}

function evidenceRaceError(message: string, cause?: unknown): SupervisorError {
  return new SupervisorError("CONFLICT", message, {
    details: { reason: "operational_evidence_race" },
    ...(cause !== undefined ? { cause } : {}),
  });
}

function isErrnoCode(error: unknown, codes: readonly string[]): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;

  return codes.includes(String((error as NodeJS.ErrnoException).code));
}

/**
 * Packs dirty operational workspace (and optional extra roots such as contexts)
 * into bounded, reversible NDJSON runtime objects sealed via sealWorkspaceOutput.
 * Never performs remote Git pushes or exposes host paths in diagnostics.
 */
export async function packOperationalDiagnosticEvidence(args: {
  services: Readonly<{
    objects: RuntimeObjectRegistry;
    events: RuntimeEventPublisher;
    state: HostState;
  }>;
  owner: Pick<
    WorkspaceAssignmentOwner,
    "runId" | "assignmentId" | "assignmentEpoch"
  >;
  commandId: string;
  workspaceHandle: string;
  workspaceGeneration: number;
  workspacePath: string;
  resourceKind: OperationalResourceKind;
  extraRoots?: readonly DiagnosticArchiveRootSpec[];
  budgets?: OperationalDiagnosisBudgets;
  assertOwner: () => void;
  logger?: Logger;
}): Promise<DiagnosticEvidencePackResult> {
  const logger = createArchiveLogger(args.logger);
  const budgets = args.budgets ?? OPERATIONAL_DIAGNOSIS_BUDGETS;
  const fs = createNodeOperationalIntegrityFs();
  const gitAdapter = createNodeOperationalIntegrityGit();
  const sealedParts: Array<{ objectId: string; sha256: string }> = [];
  let pendingLines: string[] = [];
  let pendingBytes = 0;
  let totalEncodedBytes = 0;
  let sharedChunkBuffer: Buffer | null = null;

  const sealPart = async (
    bytes: Buffer,
    logicalName: string,
  ): Promise<{ objectId: string; sha256: string }> => {
    args.assertOwner();
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const objectId = deterministicDiagnosticObjectId({
      runId: args.owner.runId,
      commandId: args.commandId,
      logicalName,
      sha256,
    });
    const sealed = await sealWorkspaceOutput(args.services, args.owner, {
      objectId,
      logicalName,
      mimeType: "application/x-ndjson",
      bytes,
      source: { workspacePreserveCommandId: args.commandId },
    });

    args.assertOwner();

    return { objectId: sealed.objectId, sha256: sealed.sha256 };
  };

  const flushPart = async (): Promise<void> => {
    if (pendingBytes === 0) return;
    const partIndex = sealedParts.length;
    const logicalName = `operational-diagnosis-${partIndex}.ndjson`;
    const bytes = Buffer.from(pendingLines.join(""), "utf8");
    const sealed = await sealPart(bytes, logicalName);

    sealedParts.push(sealed);
    pendingLines = [];
    pendingBytes = 0;
  };

  const appendRecord = async (
    record: Record<string, unknown>,
  ): Promise<void> => {
    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = Buffer.byteLength(line, "utf8");

    if (lineBytes > budgets.maxPartBytes) {
      logger.warn(
        {
          dispositionId: args.commandId,
          workspaceHandle: args.workspaceHandle,
          lineBytes,
          maxPartBytes: budgets.maxPartBytes,
          reason: "operational_evidence_limit",
        },
        "operational diagnostic record exceeds max part size",
      );
      throw evidenceLimitError(
        "Operational diagnosis record exceeds the bounded part size limit",
      );
    }
    totalEncodedBytes += lineBytes;
    if (totalEncodedBytes > budgets.maxTotalEncodedBytes) {
      logger.warn(
        {
          dispositionId: args.commandId,
          workspaceHandle: args.workspaceHandle,
          totalEncodedBytes,
          maxTotalEncodedBytes: budgets.maxTotalEncodedBytes,
          reason: "operational_evidence_limit",
        },
        "operational diagnosis exceeds total encoded byte budget",
      );
      throw evidenceLimitError(
        "Operational diagnosis exceeds the bounded archive limit",
      );
    }
    if (pendingBytes + lineBytes > budgets.maxPartBytes) {
      await flushPart();
    }
    pendingLines.push(line);
    pendingBytes += lineBytes;
  };

  const scanStartedAtMs = Date.now();
  const scanMaxEntries = 500_000;
  const scanMaxDurationMs = 240_000;
  let scannedEntries = 0;
  let scannedBytes = 0;

  const packOneRoot = async (spec: DiagnosticArchiveRootSpec) => {
    const remainingDurationMs = scanMaxDurationMs - (Date.now() - scanStartedAtMs);
    const remainingEntries = scanMaxEntries - scannedEntries;
    const remainingBytes = budgets.maxTotalEncodedBytes - scannedBytes;

    if (
      remainingDurationMs <= 0 ||
      remainingEntries <= 0 ||
      remainingBytes <= 0
    ) {
      throw evidenceLimitError(
        "Operational diagnosis capture exceeded the shared bounded scan limit",
      );
    }

    let captured;

    try {
      captured = await captureOperationalBaselineWithMetrics({
        fs,
        git: gitAdapter,
        cwd: spec.rootPath,
        resourceKind: spec.resourceKind,
        limits: {
          maxEntries: remainingEntries,
          maxSizeBytes: remainingBytes,
          maxDurationMs: remainingDurationMs,
        },
        stage: "evidence_capture",
        resource: spec.resource,
      });
      scannedEntries += captured.metrics.observedEntries;
      scannedBytes += captured.metrics.observedBytes;
    } catch (error) {
      if (isMaisterError(error)) {
        const reason = String(error.details?.reason ?? "");

        if (
          reason === "operational_integrity_limit" ||
          reason === "operational_integrity_limit_exceeded"
        ) {
          logger.warn(
            {
              dispositionId: args.commandId,
              workspaceHandle: args.workspaceHandle,
              resource: spec.resource,
              reason: "operational_evidence_limit",
            },
            "operational diagnostic capture exceeded integrity budget",
          );
          throw evidenceLimitError(
            "Operational diagnosis capture exceeded the bounded scan limit",
          );
        }
        if (
          reason === "operational_integrity_file_race" ||
          reason === "operational_integrity_symlink_race" ||
          reason === "operational_integrity_root_replaced" ||
          reason === "operational_file_race" ||
          reason === "operational_symlink_race" ||
          reason === "file_race" ||
          reason === "symlink_race"
        ) {
          logger.warn(
            {
              dispositionId: args.commandId,
              workspaceHandle: args.workspaceHandle,
              resource: spec.resource,
              reason: "operational_evidence_race",
            },
            "operational diagnostic capture detected concurrent filesystem mutation",
          );
          throw evidenceRaceError(
            "Diagnostic workspace changed during preservation scan",
            error,
          );
        }
      }
      throw error;
    }

    const root = await realpath(spec.rootPath);
    const rootPrefix =
      spec.resource === "primary"
        ? {}
        : { resource: spec.resource, resourceLabel: spec.label ?? "context" };

    for (const entry of captured.baseline.source) {
      args.assertOwner();
      const absolute = path.join(root, entry.path);
      const expectedParent = path.dirname(absolute);
      let realParent: string;

      try {
        realParent = await realpath(expectedParent);
      } catch (error) {
        if (isErrnoCode(error, ["ENOENT", "ENOTDIR", "ELOOP"])) {
          throw evidenceRaceError(
            "Diagnostic source parent disappeared during preservation",
            error,
          );
        }
        throw error;
      }
      if (realParent !== expectedParent || !isUnderRoot(root, absolute)) {
        logger.warn(
          {
            dispositionId: args.commandId,
            workspaceHandle: args.workspaceHandle,
            resource: spec.resource,
            reason: "operational_evidence_race",
          },
          "diagnostic source directory resolved outside root during preservation",
        );
        throw evidenceRaceError(
          "Diagnostic source path changed during preservation",
        );
      }

      if (entry.type === "symlink") {
        let target: string;

        try {
          target = await readlink(absolute);
        } catch (error) {
          if (isErrnoCode(error, ["ENOENT", "EINVAL", "ENOTDIR"])) {
            throw evidenceRaceError(
              "Diagnostic symlink changed during preservation",
              error,
            );
          }
          throw error;
        }
        await appendRecord({ ...rootPrefix, ...entry, target });
      } else if (entry.type === "file") {
        const openFlags =
          fsConstants.O_RDONLY |
          (process.platform === "win32"
            ? 0
            : (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
        let handle;

        try {
          handle = await open(absolute, openFlags);
        } catch (error) {
          if (isErrnoCode(error, ["ENOENT", "ELOOP", "EISDIR", "ENOTDIR"])) {
            throw evidenceRaceError(
              "Diagnostic file changed or became a symlink during preservation",
              error,
            );
          }
          throw error;
        }
        const hash = createHash("sha256");
        let offset = 0;

        try {
          const stat = await handle.stat();

          if (!stat.isFile()) {
            throw evidenceRaceError(
              "Diagnostic file type changed during preservation",
            );
          }
          await appendRecord({ ...rootPrefix, ...entry, record: "file" });
          const buffer = (sharedChunkBuffer ??= Buffer.allocUnsafe(
            budgets.maxInlineFileBytes,
          ));

          while (true) {
            args.assertOwner();
            const read = await handle.read(buffer, 0, buffer.length, null);

            if (!read.bytesRead) break;
            if (offset + read.bytesRead > budgets.maxSingleFileBytes) {
              logger.warn(
                {
                  dispositionId: args.commandId,
                  workspaceHandle: args.workspaceHandle,
                  offset: offset + read.bytesRead,
                  maxSingleFileBytes: budgets.maxSingleFileBytes,
                  reason: "operational_evidence_limit",
                },
                "diagnostic file exceeded single-file preservation budget",
              );
              throw evidenceLimitError(
                "Diagnostic file exceeds single-file preservation limit",
              );
            }
            const slice = buffer.subarray(0, read.bytesRead);

            hash.update(slice);
            await appendRecord({
              ...rootPrefix,
              path: entry.path,
              offset,
              bytes: slice.toString("base64"),
            });
            offset += read.bytesRead;
          }
        } finally {
          await handle.close().catch(() => {});
        }
        if (hash.digest("hex") !== entry.sha256) {
          logger.warn(
            {
              dispositionId: args.commandId,
              workspaceHandle: args.workspaceHandle,
              resource: spec.resource,
              reason: "operational_evidence_race",
            },
            "diagnostic file digest changed during preservation",
          );
          throw evidenceRaceError(
            "Diagnostic bytes changed during preservation",
          );
        }
      } else {
        await appendRecord({ ...rootPrefix, ...entry });
      }
    }

    if (spec.resourceKind !== "plain_directory") {
      const commonGitArgs = [
        "--no-replace-objects",
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "-C",
        root,
      ];
      const git = async (gitArgs: string[]): Promise<string> => {
        args.assertOwner();
        try {
          const bytes = await executeWorkspaceGitBytes(
            [...commonGitArgs, ...gitArgs],
            { maxBuffer: 16 * 1024 * 1024 },
          );

          return bytes.toString("utf8");
        } catch (error) {
          if (isErrnoCode(error, ["ERR_CHILD_PROCESS_STDIO_MAXBUFFER"])) {
            logger.warn(
              {
                dispositionId: args.commandId,
                workspaceHandle: args.workspaceHandle,
                resource: spec.resource,
                reason: "operational_evidence_limit",
              },
              "operational Git inspection output exceeded bounded buffer limit",
            );
            throw evidenceLimitError(
              "Operational Git inspection exceeds the bounded diagnosis limit",
            );
          }
          throw error;
        }
      };

      let reflogRaw = "";

      try {
        reflogRaw = await git(["reflog", "show", "--format=%H", "HEAD"]);
      } catch (error) {
        if (error instanceof SupervisorError) throw error;
        reflogRaw = "";
      }
      const parsedHeads = [
        ...new Set(
          reflogRaw
            .trim()
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean),
        ),
      ];
      const heads =
        parsedHeads.length > 0
          ? parsedHeads
          : captured.baseline.head && GIT_OBJECT_ID.test(captured.baseline.head)
            ? [captured.baseline.head]
            : [];

      if (
        heads.length > budgets.maxReflogHeads ||
        heads.some((sha) => !GIT_OBJECT_ID.test(sha))
      ) {
        logger.warn(
          {
            dispositionId: args.commandId,
            workspaceHandle: args.workspaceHandle,
            reflogHeadCount: heads.length,
            maxReflogHeads: budgets.maxReflogHeads,
            reason: "operational_evidence_limit",
          },
          "operational Git history exceeded bounded diagnosis reflog head limit",
        );
        throw evidenceLimitError(
          "Operational Git history exceeds the bounded diagnosis limit",
        );
      }

      await appendRecord({ ...rootPrefix, record: "git_reflog_heads", heads });

      // Stream patches directly in bounded inline chunks so multi-16 MiB commits
      // within the archive budget never hit child_process maxBuffer and excess
      // output fails cleanly with operational_evidence_limit.
      const streamPatch = async (
        record: string,
        gitArgs: string[],
        sha?: string,
      ): Promise<void> => {
        const chunkLimit = budgets.maxInlineFileBytes;
        let offset = 0;
        let buffered: Buffer[] = [];
        let bufferedBytes = 0;

        const flushPatchChunk = async (force: boolean): Promise<void> => {
          while (bufferedBytes >= chunkLimit || (force && bufferedBytes > 0)) {
            const combined =
              buffered.length === 1 ? buffered[0]! : Buffer.concat(buffered);
            const sliceLen = Math.min(chunkLimit, combined.byteLength);
            const slice = combined.subarray(0, sliceLen);

            await appendRecord({
              ...rootPrefix,
              record,
              ...(sha !== undefined ? { sha } : {}),
              offset,
              bytes: slice.toString("base64"),
            });
            offset += sliceLen;
            if (sliceLen < combined.byteLength) {
              const remainder = combined.subarray(sliceLen);

              buffered = [remainder];
              bufferedBytes = remainder.byteLength;
            } else {
              buffered = [];
              bufferedBytes = 0;
            }
          }
        };

        await streamWorkspaceGitBytes(
          [...commonGitArgs, ...gitArgs],
          async (chunk) => {
            args.assertOwner();
            if (chunk.byteLength === 0) return;
            buffered.push(chunk);
            bufferedBytes += chunk.byteLength;
            if (bufferedBytes >= chunkLimit) {
              await flushPatchChunk(false);
            }
          },
        );
        await flushPatchChunk(true);
      };

      for (const sha of heads) {
        await streamPatch(
          "git_commit_patch",
          [
            "show",
            "--format=fuller",
            "--binary",
            "--no-ext-diff",
            "--no-textconv",
            sha,
            "--",
          ],
          sha,
        );
      }
      await streamPatch("git_index_patch", [
        "diff",
        "--cached",
        "--binary",
        "--no-ext-diff",
        "--no-textconv",
        "--",
      ]);
    }

    const { capturedAt: _capturedAt, ...witness } = captured.baseline;

    return witness;
  };

  try {
    const primaryWitness = await packOneRoot({
      resource: "primary",
      rootPath: args.workspacePath,
      resourceKind: args.resourceKind,
    });
    const extraWitnesses: Array<{
      resource: "primary" | "context";
      label: string;
      witness: Record<string, unknown>;
    }> = [];

    for (const extra of args.extraRoots ?? []) {
      const witness = await packOneRoot(extra);

      extraWitnesses.push({
        resource: extra.resource,
        label: extra.label ?? "context",
        witness,
      });
    }

    await flushPart();

    const manifestPayload = `${JSON.stringify({
      version: 1,
      format: OPERATIONAL_DIAGNOSIS_NDJSON_SCHEMA,
      runId: args.owner.runId,
      workspaceHandle: args.workspaceHandle,
      workspaceGeneration: args.workspaceGeneration,
      commandId: args.commandId,
      witness: primaryWitness,
      ...(extraWitnesses.length > 0 ? { extraWitnesses } : {}),
      parts: sealedParts.map((part) => part.objectId),
    })}\n`;
    const manifestBytes = Buffer.from(manifestPayload, "utf8");

    if (manifestBytes.byteLength > budgets.maxPartBytes) {
      throw evidenceLimitError(
        "Operational diagnosis manifest exceeds the bounded part limit",
      );
    }
    totalEncodedBytes += manifestBytes.byteLength;
    if (totalEncodedBytes > budgets.maxTotalEncodedBytes) {
      throw evidenceLimitError(
        "Operational diagnosis manifest exceeds the bounded archive limit",
      );
    }

    const manifest = await sealPart(
      manifestBytes,
      OPERATIONAL_DIAGNOSIS_MANIFEST_NAME,
    );
    const allObjects = [manifest, ...sealedParts];
    const evidenceObjectIds = allObjects.map((entry) => entry.objectId);
    const evidenceDigest = computeDiagnosticEvidenceDigest(
      manifest.objectId,
      allObjects,
    );

    logger.info(
      {
        dispositionId: args.commandId,
        runId: args.owner.runId,
        workspaceHandle: args.workspaceHandle,
        workspaceGeneration: args.workspaceGeneration,
        diagnosticManifestId: manifest.objectId,
        partCount: sealedParts.length,
        totalBytes: totalEncodedBytes,
      },
      "operational diagnostic_archive sealed",
    );

    return {
      diagnosticManifestId: manifest.objectId,
      evidenceObjectIds,
      evidenceDigest,
      partCount: sealedParts.length,
      totalBytes: totalEncodedBytes,
    };
  } catch (error) {
    if (!(error instanceof SupervisorError)) {
      logger.error(
        {
          dispositionId: args.commandId,
          workspaceHandle: args.workspaceHandle,
          errorName: error instanceof Error ? error.name : typeof error,
        },
        "operational diagnostic_archive pack failed unexpectedly",
      );
    }
    throw error;
  }
}
