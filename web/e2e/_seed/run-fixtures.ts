import { z } from "zod";

import { readBrowserFixtureRecord } from "./fixtures";

const id = z.string().uuid();
const text = z.string().min(1);
const decide = z.object({
  projectSlug: text,
  taskTitle: text,
  taskId: id,
  repoPath: text,
});

const records = z.object({
  budgetFork: z.object({
    projectSlug: text,
    projectId: id,
    runId: id,
    hitlRequestId: id,
    taskTitle: text,
  }),
  capabilityEnforcement: z.object({
    projectSlug: text,
    projectId: id,
    runId: id,
    hitlId: id,
    taskTitle: text,
    nodeId: text,
  }),
  m17: z.object({
    project1Slug: text,
    project1Id: id,
    project1RunId: id,
    project1HitlId: id,
    project1Branch: text,
    project2Slug: text,
    project2Id: id,
    project2RunId: id,
    project2HitlId: id,
    project2Branch: text,
  }),
  m18: z.object({
    projectSlug: text,
    repoPath: text,
    mergeRunId: id,
    mergeBranch: text,
    mergeTargetBranch: text,
    conflictRunId: id,
    conflictBranch: text,
    conflictTargetBranch: text,
    prRunId: id,
    prBranch: text,
    prUrl: text,
    prNumber: z.number().int().positive(),
  }),
  m19: z.object({
    projectId: id,
    projectSlug: text,
    repoPath: text,
    crashedRunId: id,
    crashedBranch: text,
    notRecoverableRunId: id,
    notRecoverableBranch: text,
    warningRunId: id,
    warningBranch: text,
    dueRunId: id,
    dueBranch: text,
  }),
  m23: z.object({
    projectId: id,
    projectSlug: text,
    flowId: id,
    nodeId: text,
    scratchRunId: id,
    noCacheProjectSlug: text,
    // ADR-178: one run per settled outcome bucket, and a project-less scratch
    // run for the admin-only Platform row. No queued run: `Pending` is transient —
    // the real scheduler promotes a Pending flow run the moment a slot frees (the
    // cap is 64 here), and a task-less one fails its dispatch ("task not found")
    // and strands as Running.
    deliveredRunId: id,
    prOpenRunId: id,
    resultOnlyRunId: id,
    failedRunId: id,
    abandonedRunId: id,
    crashedRunId: id,
    platformScratchRunId: id,
    thirdTaskId: id,
  }),
  m27: z.object({
    projectSlug: text,
    repoPath: text,
    flowRunId: id,
    scratchRunId: id,
    flowBranch: text,
    scratchBranch: text,
  }),
  m38: z.object({
    route: decide,
    mismatch: decide,
    studio: z.object({ projectSlug: text, capId: id, nodeLabel: text }),
  }),
  m40: z.object({
    projectSlug: text,
    projectId: id,
    repetitionRunId: id,
    repetitionHitlId: id,
    repetitionTaskTitle: text,
    noProgressRunId: id,
    noProgressHitlId: id,
    noProgressTaskTitle: text,
  }),
  workbenchGit: z.object({
    projectSlug: text,
    runId: id,
    taskKey: text,
    publicBranch: text,
    worktreePath: text,
    remotePath: text,
    continuation: z.object({
      predecessorRunId: id,
      runId: id,
      worktreePath: text,
      remoteBranch: text,
      priorHead: text,
      newHead: text,
      mainBaseSha: text,
      prNumber: z.number().int().positive(),
      prUrl: text,
      returnTaskNumber: z.number().int().positive(),
      returnPredecessorRunId: id,
      returnRemoteBranch: text,
      returnPriorHead: text,
      returnPrNumber: z.number().int().positive(),
      returnPrUrl: text,
    }),
  }),
});

export type RunRecords = z.infer<typeof records>;
const schemas: { [K in keyof RunRecords]: z.ZodType<RunRecords[K]> } =
  records.shape;

export function loadRunFixture<K extends keyof RunRecords>(
  key: K,
): RunRecords[K] {
  return schemas[key].parse(readBrowserFixtureRecord(key));
}
