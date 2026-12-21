import "server-only";

import type { ScratchAdmission } from "./service";
import type { ScratchBranchRequest } from "./branch-request";

import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { readScratchBranchAttachments } from "./branch-attachments";
import { assertScratchBranchAdmission } from "./branch-authorization";
import { scratchBranchRequestDigest } from "./branch-request";
import { launchCheckpointBranchUntilReady } from "./service";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "./visibility";

import { requireLocalProjectPath } from "@/lib/project-source";
import { getDb } from "@/lib/db/client";
import {
  projects,
  runMessages,
  scratchCapabilityProfiles,
  scratchRuns,
  scratchTurnCheckpoints,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";

type BranchInput = ScratchBranchRequest & {
  userId: string;
  requestId: string;
  onAllocation?: (
    tx: Parameters<ScratchAdmission>[0],
    runId: string,
  ) => Promise<void>;
};
const selectedCapabilities = z.object({
  selectedAgentDefinitionIds: z.array(z.string()).default([]),
  selectedRestrictionIds: z.array(z.string()).default([]),
});

function unavailableCheckpoint(): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "The checkpoint for this message is unavailable",
    {
      details: { reason: "scratch_checkpoint_unavailable" },
    },
  );
}

export async function launchScratchBranch(
  input: BranchInput,
): Promise<{ runId: string }> {
  const db = getDb();
  const auth = await authorizeProjectScratchRun(
    db,
    input.runId,
    input.userId,
    "launchRun",
  );
  const projectId = auth.projectId;

  if (!projectId) throw unavailableScratchRun();
  const existing = await db.transaction(async (tx) => {
    await assertScratchBranchAdmission(tx, {
      projectId,
      sourceRunId: input.runId,
      userId: input.userId,
    });
    const [receipt] = await tx
      .select({
        runId: scratchRuns.runId,
        digest: scratchRuns.launchDigest,
        source: scratchRuns.branchSourceRunId,
      })
      .from(scratchRuns)
      .where(
        and(
          eq(scratchRuns.projectId, projectId),
          eq(scratchRuns.createdByUserId, input.userId),
          eq(scratchRuns.launchKey, input.requestId),
        ),
      );

    if (!receipt) return null;
    if (
      receipt.digest !== scratchBranchRequestDigest(input) ||
      receipt.source !== input.runId
    )
      throw new MaisterError(
        "CONFLICT",
        "The launch key was already used for different input",
      );
    await assertScratchBranchAdmission(tx, {
      projectId,
      sourceRunId: receipt.runId,
      userId: input.userId,
    });

    return { runId: receipt.runId };
  });

  if (existing) return existing;

  const [[source], runner] = await Promise.all([
    db
      .select({
        scratch: scratchRuns,
        profile: scratchCapabilityProfiles,
        worktreePath: workspaces.worktreePath,
        repoPath: projects.repoPath,
      })
      .from(scratchRuns)
      .innerJoin(projects, eq(projects.id, scratchRuns.projectId))
      .innerJoin(
        scratchTurnCheckpoints,
        and(
          eq(scratchTurnCheckpoints.runId, scratchRuns.runId),
          eq(scratchTurnCheckpoints.sourceMessageId, input.messageId),
        ),
      )
      .innerJoin(
        runMessages,
        and(
          eq(runMessages.id, scratchTurnCheckpoints.sourceMessageId),
          eq(runMessages.runId, scratchRuns.runId),
          eq(runMessages.role, "user"),
        ),
      )
      .innerJoin(
        workspaces,
        and(
          eq(workspaces.runId, scratchRuns.runId),
          eq(workspaces.projectId, projectId),
          eq(workspaces.ownershipKind, "legacy_path"),
          isNull(workspaces.removedAt),
        ),
      )
      .innerJoin(
        scratchCapabilityProfiles,
        eq(scratchCapabilityProfiles.runId, scratchRuns.runId),
      )
      .where(eq(scratchRuns.runId, input.runId))
      .limit(1),
    loadActiveRunSession(db, input.runId),
  ]);

  if (!source || !runner?.runnerId) throw unavailableCheckpoint();
  const { scratch, profile } = source;
  const restrictions = selectedCapabilities.parse(profile.restrictions);
  const { attachments, uploadedFiles } = await readScratchBranchAttachments(
    db,
    {
      ...input,
      sourceWorktreePath: source.worktreePath,
      repoPath: requireLocalProjectPath(
        source.repoPath,
        "scratch-runs/branch-launch",
      ),
    },
  );
  const result = await launchCheckpointBranchUntilReady({
    userId: input.userId,
    uploadedFiles,
    onAllocation: input.onAllocation,
    checkpointBranch: {
      sourceRunId: input.runId,
      sourceMessageId: input.messageId,
      attachmentIds: [...input.attachmentIds],
    },
    body: {
      projectId,
      launchKey: input.requestId,
      prompt: input.content,
      attachments,
      productSource: scratch.productSource
        ? {
            revisionId: scratch.productSource.revisionId,
            targetId: scratch.productSource.targetId,
          }
        : undefined,
      baseBranch: scratch.targetBranch ?? scratch.baseBranch,
      runnerId: runner.runnerId,
      planMode: scratch.planMode,
      workMode: scratch.workMode,
      reasoningEffort: scratch.reasoningEffort,
      visibility: scratch.visibility,
      linkedTaskId: scratch.linkedTaskId ?? undefined,
      linkedIssueUrl: scratch.linkedIssueUrl ?? undefined,
      capabilities: {
        mcpIds: profile.selectedMcpIds,
        skillIds: profile.selectedSkillIds,
        ruleIds: profile.selectedRuleIds,
        agentDefinitionIds: restrictions.selectedAgentDefinitionIds,
        restrictionIds: restrictions.selectedRestrictionIds,
      },
    },
  });

  return { runId: result.runId };
}
