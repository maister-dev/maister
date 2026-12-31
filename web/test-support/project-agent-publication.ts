import type { StartedPostgresTestDb } from "./pg-container";

import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { agentCompletionFixture } from "./agent-completion";
import { insertAssignedTask } from "./assigned-task";
import { addProjectMember } from "./librarian-seed";

import * as schema from "@/lib/db/schema";
import { AGENT_TASK_CONTRACT_SHA256 } from "@/lib/run-results/agent-task-schema";
import { computeRetainedResultDigest } from "@/lib/run-results/retained-result-digest";
import { buildContinuationReceipt } from "@/lib/runs/promote/branch-continuation-claim";
import { buildAndVerifyBranchContinuationWitness } from "@/lib/workbench-git/branch-continuation";

/** Retain the P8 input and P9 confirmation, with neither workspace available for a live scan. */
export async function seedAgentPublication(
  database: StartedPostgresTestDb,
  successorAgent: "developer" | "designer" = "developer",
) {
  const { db } = database;
  const fixture = agentCompletionFixture(database);
  const {
    projectId,
    slug,
    memberId: userId,
    runnerId,
    worktreeAgentId: agentId,
    worktreeLinkId: linkId,
    reportAgentId,
    reportLinkId,
    contract,
  } = await fixture.seedAgentCompletionProject();
  const feedbackSource = {
    projectId: (await fixture.seedAgentCompletionProject()).projectId,
    userId,
  };
  await addProjectMember(db, { ...feedbackSource, role: "member" });
  const taskId = randomUUID();
  const request = { projectId, agentId, taskId, userId };
  const prompt = "Keep public APIs stable";
  const projectAgentProfile = {
    version: 1 as const,
    projectId,
    agentId,
    packageInstallId: "pkg-1",
    prompt,
    promptSha256: createHash("sha256").update(prompt).digest("hex"),
    promptOrigin: "project" as const,
    packageMcpRefs: [],
    mcpTargets: [],
    additionalMcpRefs: [],
    sharedMcps: [],
    linkRevision: 1,
    attachmentLinkRevision: 1,
  };
  const primary = {
    ...request,
    slug,
    taskNumber: 1,
    targetRevision: 1,
    linkId,
    runnerId,
    workspace: "worktree",
    projectAgentProfile,
    deliveryPolicySnapshot: {
      strategy: "pull_request",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      deliveryObligation: "code_delivery",
      resolvesTask: true,
    },
    contract,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  } as const;
  await insertAssignedTask(db, {
    id: taskId,
    projectId,
    number: 1,
    title: "Publish",
    prompt: "Keep the old API",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: linkId,
    targetRevision: 1,
    targetSource: "explicit",
  });
  const runId = await fixture.insertDirectPrimaryAgentRun(primary);
  const value = {
    schemaVersion: 1,
    outcome: "complete",
    summary: "Reported deployment checks",
    work: { summary: "Changed deployment", changedPaths: ["deploy.ts"] },
    verification: { reportedChecks: [] },
    limitations: [],
  };
  const retained = {
    runId,
    revision: 1,
    schemaSha256: AGENT_TASK_CONTRACT_SHA256,
    value,
  };
  await fixture.insertAgentRunResultRow({
    ...retained,
    contract,
    producerRef: agentId,
  });
  const workspaceId = randomUUID();
  const publishedAt = new Date();
  const pr = {
    url: "https://example.test/owner/repo/pull/42",
    number: 42,
    baseBranch: "main",
    headBranch: "feature",
  };
  const priorHead = "a".repeat(40);
  const head = "b".repeat(40);
  const workspace = {
    projectId,
    promotionMode: "pull_request",
    promotionState: "done",
    prNumber: pr.number,
    prUrl: pr.url,
    parentRepoPath: `/tmp/${slug}`,
    targetBranch: pr.baseBranch,
    removedAt: new Date(),
    removalKind: "retention_gc",
  } as const;
  await db.insert(schema.workspaces).values({
    ...workspace,
    id: workspaceId,
    runId,
    branch: "maister/" + runId,
    worktreePath: `/tmp/${slug}/${runId}`,
    publishedAt,
    publishedRemote: "origin",
    publishedBranch: pr.headBranch,
    archivedCommit: priorHead,
    prState: "merged",
    prMergeCommitSha: "e".repeat(40),
  });
  await db.insert(schema.taskActivity).values({
    taskId,
    projectId,
    eventKind: "task_completed",
    actorType: "system",
    payload: { runId, cause: "pr_merged" },
  });
  const [comment] = await db
    .insert(schema.taskComments)
    .values({
      taskId,
      projectId,
      actorType: "user",
      actorId: userId,
      body: "The legacy API needs a second test.",
    })
    .returning();
  const createdAt = comment.createdAt.toISOString();
  const contentSha256 = createHash("sha256")
    .update(
      JSON.stringify({
        id: comment.id,
        body: comment.body,
        actorType: comment.actorType,
        createdAt,
      }),
    )
    .digest("hex");
  const successorId = randomUUID();
  const branchContinuation = buildAndVerifyBranchContinuationWitness({
    preparationRemote: "origin",
    preparationBranch: pr.headBranch,
    preparationCommitSha: priorHead,
    localBranch: "maister/" + successorId,
    localDetached: false,
    logicalRunId: successorId,
    publishedRemote: "origin",
    publishedBranch: pr.headBranch,
    expectedPriorHead: priorHead,
    targetRemote: "origin",
    targetBranch: pr.baseBranch,
    expectedTargetCommit: null,
    protectedBranches: ["main"],
    predecessor: {
      runId,
      workspaceId,
      publicationReceiptKind: "workspace_published",
      publicationGeneration: null,
      repositoryIdentity: "owner/repo",
      publishedAt: publishedAt.toISOString(),
      pr,
    },
  });
  const successor =
    successorAgent === "designer"
      ? { agentId: reportAgentId, linkId: reportLinkId, targetRevision: 2 }
      : { agentId, linkId, targetRevision: 1 };
  if (successor.linkId !== linkId) {
    await db.transaction(async (tx) => {
      await tx
        .update(schema.agents)
        .set({ workspace: "worktree" })
        .where(eq(schema.agents.id, successor.agentId));
      await tx
        .update(schema.tasks)
        .set({ assignedAgentLinkId: successor.linkId, targetRevision: 2 })
        .where(eq(schema.tasks.id, taskId));
      await tx.insert(schema.taskActivity).values({
        projectId,
        taskId,
        actorType: "user",
        actorId: userId,
        eventKind: "execution_target_changed",
        payload: {
          previousTarget: { kind: "agent", attachmentId: linkId },
          nextTarget: { kind: "agent", attachmentId: successor.linkId },
          previousTargetRevision: 1,
          nextTargetRevision: 2,
          targetSource: "explicit",
          viaLegacyFlowId: false,
        },
        agentTargetWitness: {
          version: 1,
          previous: { agentId, linkId },
          next: { agentId: successor.agentId, linkId: successor.linkId },
          previousTargetRevision: 1,
          nextTargetRevision: 2,
        },
      });
    });
  }
  await fixture.insertDirectPrimaryAgentRun({
    ...primary,
    ...successor,
    projectAgentProfile: { ...projectAgentProfile, agentId: successor.agentId },
    runId: successorId,
    correction: {
      predecessorRunId: runId,
      resultSha256: computeRetainedResultDigest(retained),
      inspectQueued: async () => {},
      feedbackReferences: [
        {
          kind: "task_comment",
          id: comment.id,
          updatedAt: createdAt,
          contentSha256,
        },
      ],
      formattedFeedback: comment.body,
      branchContinuation,
    },
  });
  await db
    .update(schema.runs)
    .set({
      status: "Done",
      knowledgeAccess: {
        schemaVersion: 1,
        state: "complete",
        generation: 1,
        restrictions: [
          { kind: "project_context", projectId: feedbackSource.projectId },
        ],
      },
    })
    .where(eq(schema.runs.id, successorId));
  const promotionAttemptId = randomUUID();
  const receipt = buildContinuationReceipt({
    promotionAttemptId,
    commandId: null,
    witness: branchContinuation,
    expectedNewHead: head,
    observedHead: head,
    state: "verified",
    confirmedPrUrl: pr.url,
    confirmedPrNumber: pr.number,
  });
  const delivery = {
    target: { remote: "origin", remoteBranch: pr.headBranch },
    error: null,
    continuationWitness: branchContinuation,
    continuationReceipt: receipt,
  };
  await db.insert(schema.workspaces).values({
    ...workspace,
    id: randomUUID(),
    runId: successorId,
    branch: "maister/" + successorId,
    worktreePath: `/tmp/${slug}/${successorId}`,
    promotionAttemptId,
    archivedCommit: head,
    prState: "open",
    branchDelivery: delivery,
  });

  return {
    request,
    runId,
    priorHead,
    head,
    successorId,
    successorAgentId: successor.agentId,
    comment,
    feedbackSource,
    runnerId,
    delivery,
    linkId,
  };
}
