import type { Db } from "@/lib/execution-host/db";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { eq } from "drizzle-orm";
import { expect } from "vitest";

import { readBindingImpact } from "@/lib/agents/binding-review";
import { attachAgent } from "@/lib/agents/project-links";
import { registerPackageAgents } from "@/lib/agents/registry";
import * as fullSchema from "@/lib/db/schema";
import { findActiveLocalHost } from "@/lib/execution-host/hosts";
import { attachPackage, installPackageRevision } from "@/lib/packages/attach";
import { claimNextPromotionInTx } from "@/lib/scheduler/promotion-claim";
import { createTask } from "@/lib/services/tasks";
import { enqueueQualifiedAutomaticTaskLaunch } from "@/lib/tasks/launch-automatic-enqueue";
import {
  loadTaskQualificationInput,
  prepareTaskQualification,
} from "@/lib/tasks/qualification";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import { git, initRepo } from "@/test-support/git-fixture";
import { qualificationFixture } from "@/test-support/task-qualification";

export type SchedulerPromoteContext = {
  db: Db;
  testDatabase: StartedPostgresTestDb;
  tempRoot: string;
};

let pendingRunSeq = 0;

export function nextSchedulerTaskSeq(): number {
  pendingRunSeq += 1;

  return pendingRunSeq;
}

export async function seedProject(db: Db): Promise<string> {
  const projectId = randomUUID();
  const slug = `pp-${projectId.slice(0, 8)}`;

  await db.insert(fullSchema.projects).values({
    id: projectId,
    slug,
    name: `PP ${slug}`,
    repoPath: `/tmp/${slug}`,
    taskKey: `P${projectId.slice(0, 8)}`.toUpperCase(),
  });

  return projectId;
}

export async function seedPendingRun(
  db: Db,
  projectId: string,
  priority: "low" | "normal" | "high" | "urgent",
  startedAt: Date,
): Promise<string> {
  const taskId = randomUUID();
  const runId = randomUUID();
  const number = nextSchedulerTaskSeq();

  await db.insert(fullSchema.tasks).values({
    id: taskId,
    projectId,
    number,
    title: "t",
    prompt: "p",
    priority,
    status: "InFlight",
  });
  await db.insert(fullSchema.runs).values({
    id: runId,
    projectId,
    taskId,
    runKind: "flow",
    status: "Pending",
    flowVersion: "v1",
    flowRevision: "manual",
    startedAt,
  });

  return runId;
}

export async function statusOf(db: Db, runId: string): Promise<string> {
  const rows = await db
    .select({ status: fullSchema.runs.status })
    .from(fullSchema.runs)
    .where(eq(fullSchema.runs.id, runId));

  return rows[0].status;
}

export async function seedAutomaticAgentProject(
  ctx: SchedulerPromoteContext,
  taskQueueSettings: {
    edgeDrain?: boolean;
    maxInFlightAuto?: number;
    allowAgentAutoLaunch?: boolean;
  } | null,
) {
  const { db, testDatabase, tempRoot } = ctx;
  const userId = randomUUID();
  const projectId = randomUUID();
  const slug = `dar08-${projectId.slice(0, 8)}`;
  const repoPath = await initRepo(path.join(tempRoot, slug));
  const headSha = await git(repoPath, "rev-parse", "HEAD");
  const runnerId = `runner-dar08-${projectId.slice(0, 8)}`;

  await db.insert(fullSchema.users).values({
    id: userId,
    email: `dar08-${userId.slice(0, 8)}@example.test`,
    role: "admin",
    accountStatus: "active",
  });
  await db
    .insert(fullSchema.platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "claude"));
  await testDatabase.pool.query(
    `INSERT INTO "platform_runtime_settings" ("id", "default_runner_id")
     VALUES ('singleton', $1)
     ON CONFLICT (id) DO UPDATE SET "default_runner_id" = $1`,
    [runnerId],
  );
  await db.insert(fullSchema.projects).values({
    id: projectId,
    slug,
    name: `DAR08 ${slug}`,
    repoPath,
    taskKey: `A${projectId.slice(0, 7)}`.toUpperCase(),
    defaultRunnerId: runnerId,
    taskQualificationBaseline: "required",
    taskQualificationOverride: "required",
    taskQueueSettings,
  });
  await db.insert(fullSchema.projectMembers).values({
    id: randomUUID(),
    projectId,
    userId,
    role: "owner",
  });

  const pkgName = `dar08-team-${projectId.slice(0, 6)}`;
  const pkgDir = path.join(tempRoot, `pkg-${projectId.slice(0, 8)}`);

  await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
  await writeFile(
    path.join(pkgDir, "maister-package.yaml"),
    `schemaVersion: 1\nname: ${pkgName}\ncompat:\n  engine_min: "3.19.0"\n`,
    "utf8",
  );
  await writeFile(
    path.join(pkgDir, "maister-agents", "dev.md"),
    [
      "---",
      "name: Developer",
      "description: Scoped direct task coder",
      "kind: code_delivery",
      "mode: session",
      "workspace: worktree",
      "triggers: [manual]",
      "risk_tier: standard",
      "route_when: Suitable for scoped implementation tasks.",
      "---",
      "Implement the task.",
    ].join("\n"),
    "utf8",
  );

  const installed = await installPackageRevision({
    source: pkgDir,
    version: `${pkgName}/v1.0.0`,
    trustStatus: "trusted",
    db,
  });

  await attachPackage({
    db,
    projectId,
    projectSlug: slug,
    packageInstallId: installed.id,
    workspaceRoot: tempRoot,
  });
  await registerPackageAgents(installed.id, db);

  const agentId = `${pkgName}:dev`;
  const review = (await readBindingImpact(db, { projectId, agentId })).guard;
  const { linkId } = await attachAgent(
    {
      projectId,
      agentId,
      review,
      enabled: true,
      taskParticipation: "automatic",
    },
    db,
  );

  return { userId, projectId, slug, repoPath, headSha, runnerId, agentId, linkId };
}

export async function seedArmedAgentTask(
  db: Db,
  args: {
    projectId: string;
    userId: string;
    linkId: string;
    title: string;
  },
) {
  const created = await createTask(
    { title: args.title, prompt: "Deliver cleanly" },
    { projectId: args.projectId },
    db,
  );
  const [linkRow] = await db
    .select({ linkRevision: fullSchema.agentProjectLinks.linkRevision })
    .from(fullSchema.agentProjectLinks)
    .where(eq(fullSchema.agentProjectLinks.id, args.linkId));
  const input = await loadTaskQualificationInput(
    db,
    args.projectId,
    created.taskId,
  );
  const prepared = await prepareTaskQualification(db, {
    projectId: args.projectId,
    taskId: created.taskId,
    author: {
      kind: "user",
      identity: `user:${args.userId}`,
      userId: args.userId,
    },
    request: {
      expectedInputRevision: input.inputRevision,
      expectedQualificationRevision: input.currentQualificationRevision,
      requestKey: randomUUID(),
      qualification: qualificationFixture(),
      routing: {
        targetKind: "agent",
        attachmentId: args.linkId,
        expectedLinkRevision: Number(linkRow.linkRevision),
        enqueue: true,
      },
    },
  });

  await db.transaction((tx) => prepared.apply(tx));

  return created.taskId;
}

export async function seedBoundAutomaticAgentRun(
  ctx: SchedulerPromoteContext,
  taskId: string,
): Promise<string> {
  const { db, testDatabase } = ctx;
  const localHost =
    (await findActiveLocalHost(db)) ?? (await seedLocalHost(testDatabase.db));
  const accepted = await enqueueQualifiedAutomaticTaskLaunch(db, taskId);

  expect(accepted?.basis).toBe("automatic");
  const claimed = await claimNextPromotionInTx(db, "agent");

  expect(claimed.decision?.kind).toBe("task_intent");
  if (claimed.decision?.kind !== "task_intent") {
    throw new Error("Expected task_intent claim for automatic agent run");
  }
  const { acceptedTaskAgentLaunchExecution } = await import(
    "@/lib/tasks/launch-agent-execution"
  );
  const { launchAcceptedTaskAgentRun } = await import("@/lib/agents/launch");
  const execution = await acceptedTaskAgentLaunchExecution(
    db,
    claimed.decision.claim,
  );

  await launchAcceptedTaskAgentRun(execution, db);
  const [boundIntent] = await db
    .select({ runId: fullSchema.taskLaunchIntents.runId })
    .from(fullSchema.taskLaunchIntents)
    .where(eq(fullSchema.taskLaunchIntents.id, execution.intent.id));

  expect(localHost.id).toBeTruthy();
  if (!boundIntent?.runId) {
    throw new Error(
      "Expected taskLaunchIntent.runId after launchAcceptedTaskAgentRun",
    );
  }

  return boundIntent.runId;
}
