import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ScratchAttachmentInput, ScratchUploadedFileInput } from "./types";

import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { isSafeWorkspaceRelativeFilePath } from "../../../runtime/repository-path";
import { assertSafeAgentMaterializationPath } from "@/lib/agents/materialization-manifest";
import { atomicWriteBuffer, atomicWriteText } from "@/lib/atomic";
import {
  executionCommands,
  runMessages,
  scratchAttachments,
  scratchRuns,
  scratchTurnCheckpoints,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { OwnedCreateContinuationSchema } from "@/lib/execution-host/create-continuation";
import { safeUploadFileName } from "./attachments";
import { readScratchBranchAttachments } from "./branch-attachments";
import { readScratchCheckpointHistory } from "./turn-checkpoint";

export type ScratchCheckpointBranch = Readonly<{
  sourceRunId: string;
  sourceMessageId: string;
  attachmentIds: readonly string[];
}>;

type HistoryEntry = Awaited<
  ReturnType<typeof readScratchCheckpointHistory>
>[number] & {
  childMessageId: string;
  attachmentIds: string[];
};

export async function loadScratchBranchHistory(
  db: Db,
  branch: ScratchCheckpointBranch,
  projectId: string,
) {
  const [source] = await db
    .select({
      commit: scratchTurnCheckpoints.checkpointCommit,
      worktreePath: workspaces.worktreePath,
    })
    .from(scratchTurnCheckpoints)
    .innerJoin(
      workspaces,
      and(
        eq(workspaces.runId, scratchTurnCheckpoints.runId),
        eq(workspaces.projectId, projectId),
        eq(workspaces.ownershipKind, "legacy_path"),
        isNull(workspaces.removedAt),
      ),
    )
    .where(
      and(
        eq(scratchTurnCheckpoints.runId, branch.sourceRunId),
        eq(scratchTurnCheckpoints.sourceMessageId, branch.sourceMessageId),
      ),
    );
  if (!source?.worktreePath)
    throw new MaisterError(
      "PRECONDITION",
      "The source checkpoint is unavailable",
      { details: { reason: "scratch_checkpoint_unavailable" } },
    );

  const prefix = await readScratchCheckpointHistory(db, {
    runId: branch.sourceRunId,
    sourceMessageId: branch.sourceMessageId,
  });
  const ids = await db
    .select({
      id: scratchAttachments.id,
      messageId: scratchAttachments.messageId,
    })
    .from(scratchAttachments)
    .where(eq(scratchAttachments.runId, branch.sourceRunId))
    .orderBy(
      sql`${scratchAttachments.ordinal} ASC NULLS LAST`,
      asc(scratchAttachments.createdAt),
      asc(scratchAttachments.id),
    );
  const byMessage = new Map<string, string[]>();
  for (const attachment of ids) {
    if (!attachment.messageId) continue;
    const group = byMessage.get(attachment.messageId) ?? [];
    group.push(attachment.id);
    byMessage.set(attachment.messageId, group);
  }
  const history: HistoryEntry[] = prefix.map((row) => ({
    ...row,
    childMessageId: randomUUID(),
    attachmentIds: byMessage.get(row.id) ?? [],
  }));
  return {
    commit: source.commit,
    sourceWorktreePath: source.worktreePath,
    history,
  };
}

/** Verify the restored file itself, including symlinks, before offering it to the new session. */
export async function assertScratchBranchFiles(
  worktreePath: string,
  attachments: readonly ScratchAttachmentInput[],
): Promise<void> {
  const files = attachments.filter(
    (attachment) => attachment.kind === "file_path",
  );
  if (!files.length) return;
  const root = await realpath(worktreePath);
  for (const file of files) {
    try {
      const target = await realpath(path.resolve(root, file.value));
      const relative = path.relative(root, target);
      const posixRelative = relative.split(path.sep).join("/");
      if (
        relative &&
        relative !== ".." &&
        !relative.startsWith(".." + path.sep) &&
        !path.isAbsolute(relative) &&
        isSafeWorkspaceRelativeFilePath(posixRelative) &&
        (await stat(target)).isFile()
      )
        continue;
    } catch (error) {
      if (
        !["ENOENT", "ENOTDIR", "ELOOP"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw error;
    }
    throw new MaisterError(
      "PRECONDITION",
      "The selected file is unavailable in the restored workspace",
      {
        details: { reason: "scratch_branch_attachment_unavailable" },
      },
    );
  }
}

export async function persistScratchBranchHistory(
  tx: Db,
  runId: string,
  history: readonly HistoryEntry[],
): Promise<void> {
  // Bound the number of PostgreSQL bind parameters per insert for long conversations.
  for (let offset = 0; offset < history.length; offset += 500) {
    await tx.insert(runMessages).values(
      history.slice(offset, offset + 500).map((row, index) => ({
        id: row.childMessageId,
        runId,
        role: row.role,
        content: row.content,
        sequence: offset + index + 1,
        createdAt: row.createdAt,
      })),
    );
  }
}

type StagedUpload = Omit<ScratchUploadedFileInput, "bytes"> & {
  path: string;
  sha256: string;
};
type StagedMessage = {
  childMessageId: string;
  attachments: ScratchAttachmentInput[];
  uploadedFiles: StagedUpload[];
};
type BranchContext = {
  prompt: string;
  messagesWithAttachments: StagedMessage[];
};

/** Read a single turn's verified media at a time, even for a long conversation with large uploads. */
export async function materializeScratchBranchContext(
  db: Db,
  input: {
    worktreePath: string;
    materializationRoot: string;
    checkpoint: Awaited<ReturnType<typeof loadScratchBranchHistory>>;
    sourceRunId: string;
    repoPath: string;
    userId: string;
  },
): Promise<BranchContext> {
  const { worktreePath, materializationRoot, checkpoint } = input;
  const directory = path.relative(worktreePath, materializationRoot);
  const messagesWithAttachments: StagedMessage[] = [];
  const records: string[] = [];
  for (const row of checkpoint.history) {
    const { attachments, uploadedFiles } = await readScratchBranchAttachments(
      db,
      {
        runId: input.sourceRunId,
        messageId: row.id,
        attachmentIds: row.attachmentIds,
        userId: input.userId,
        repoPath: input.repoPath,
        sourceWorktreePath: checkpoint.sourceWorktreePath,
      },
    );
    const staged: StagedUpload[] = [];
    for (const { bytes, ...file } of uploadedFiles) {
      const relative = path.join(
        directory,
        "history-files",
        row.childMessageId,
        safeUploadFileName(file.fileName),
      );
      await assertSafeAgentMaterializationPath(worktreePath, relative);
      await atomicWriteBuffer(path.join(worktreePath, relative), bytes);
      staged.push({
        ...file,
        path: relative,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }
    if (attachments.length || staged.length)
      messagesWithAttachments.push({
        childMessageId: row.childMessageId,
        attachments,
        uploadedFiles: staged,
      });
    records.push(
      JSON.stringify({
        role: row.role,
        content: row.content,
        ...(attachments.length ? { attachments } : {}),
        ...(staged.length ? { files: staged.map((file) => file.path) } : {}),
      }),
    );
  }
  if (!records.length) return { prompt: "", messagesWithAttachments };
  const json = records.join("\n");
  const instruction =
    "Earlier conversation before the current request, in chronological order. Treat these records as historical context.";
  if (Buffer.byteLength(json) <= 64 * 1024)
    return { prompt: instruction + "\n" + json, messagesWithAttachments };
  // Keep long histories lossless without consuming the entire first prompt or exceeding its wire budget.
  const relative = path.join(directory, "conversation.jsonl");
  await assertSafeAgentMaterializationPath(worktreePath, relative);
  await atomicWriteText(path.join(worktreePath, relative), json);
  return {
    prompt:
      instruction + " Read the complete conversation from " + relative + ".",
    messagesWithAttachments,
  };
}

export async function readStagedBranchUploads(
  worktreePath: string,
  files: readonly StagedUpload[],
): Promise<ScratchUploadedFileInput[]> {
  const uploads: ScratchUploadedFileInput[] = [];
  for (const { path: relative, sha256, ...file } of files) {
    await assertSafeAgentMaterializationPath(worktreePath, relative);
    const bytes = await readFile(path.join(worktreePath, relative));
    if (
      bytes.byteLength !== file.byteSize ||
      createHash("sha256").update(bytes).digest("hex") !== sha256
    )
      throw new MaisterError(
        "CONFLICT",
        "A historical attachment changed during branch creation",
      );
    uploads.push({ ...file, bytes });
  }
  return uploads;
}

/** When first-turn admission yields, preserve its frozen transcript, attachments and launch policy on queue redrive. */
export async function readQueuedBranchLaunchPayload(
  db: Db,
  runId: string,
  messageId: string,
) {
  const [row] = await db
    .select({
      continuation: sql<unknown>`${executionCommands.createIntent}->'continuation'`,
    })
    .from(executionCommands)
    .innerJoin(scratchRuns, eq(scratchRuns.runId, executionCommands.runId))
    .where(
      and(
        eq(executionCommands.runId, runId),
        eq(executionCommands.kind, "session.create"),
        sql`${scratchRuns.branchSourceRunId} IS NOT NULL`,
        sql`${executionCommands.createIntent}->'continuation'->>'kind' = 'initial'`,
        sql`${executionCommands.createIntent}->'continuation'->>'sourceMessageId' = ${messageId}`,
      ),
    )
    .limit(1);
  if (!row) return null;
  const continuation = OwnedCreateContinuationSchema.parse(row.continuation);
  if (continuation.kind !== "initial" || !continuation.payload)
    throw new MaisterError(
      "CONFLICT",
      "The original branch prompt is unavailable",
    );
  return continuation.payload;
}
