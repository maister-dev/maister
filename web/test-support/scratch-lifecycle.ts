import type { Db } from "@/lib/execution-host/db";
import type { buildScratchPreCreateIntent } from "@/lib/scratch-runs/launch-commit";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { scratchEventRun } from "./event-ingest-seed";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import * as schema from "@/lib/db/schema";
import { scratchStepId } from "@/lib/scratch-runs/launch";
import { computeScratchSetupDigest } from "@/lib/scratch-runs/launch-commit";

/** Persisted pre-create boundary. The caller owns lease, deadline and placement. */
export function pendingScratchRun(
  input: Readonly<{
    id: string;
    projectId: string;
    createdByUserId: string;
    startedAt: Date;
  }>,
): typeof schema.runs.$inferInsert {
  return {
    ...scratchEventRun({
      id: input.id,
      projectId: input.projectId,
      status: "Pending",
      flowRevision: "manual",
    }),
    companyId: null,
    taskLaunchIntentId: null,
    currentStepId: scratchStepId(),
    createdByUserId: input.createdByUserId,
    startedAt: input.startedAt,
  };
}

export function pendingScratchSession(
  id: string,
  runId: string,
  runnerSnapshot: schema.RunnerSnapshot,
): typeof schema.runSessions.$inferInsert {
  return {
    id,
    runId,
    sessionName: "default",
    runnerId: runnerSnapshot.id,
    runnerSnapshot,
  };
}

type ScratchSetup = Parameters<typeof buildScratchPreCreateIntent>[0]["setup"];

export function scratchSetupWithoutTools(
  profileDigest: string,
  bundleContentDigest: string,
  capabilityContent: ScratchSetup["capabilityContent"],
): ScratchSetup {
  const inputs = {
    bundleContentDigest,
    capabilityContent,
    mcpServers: [],
    supportedMcps: [],
  };

  return {
    ...inputs,
    bundleFiles: [],
    setupDigest: computeScratchSetupDigest({ ...inputs, profileDigest }),
  };
}

type ScratchProject = Readonly<{
  userId: string;
  projectId: string;
  runnerRow: ReturnType<typeof testPlatformRunnerRow>;
  runnerSnapshot: ReturnType<typeof snapshotRunner>;
}>;

export async function seedScratchLifecycleProject(
  db: Db,
  repoPath: string,
): Promise<ScratchProject> {
  const userId = randomUUID();
  const projectId = randomUUID();
  const runnerRow = testPlatformRunnerRow("p5-codex", "codex");

  await db.insert(schema.users).values({
    id: userId,
    email: "phase5-scratch@example.test",
    name: "Phase 5 Owner",
    role: "admin",
    accountStatus: "active",
    mustChangePassword: false,
  });
  await db.insert(schema.projects).values({
    id: projectId,
    slug: `p5-proj-${projectId.slice(0, 8)}`,
    name: "Phase 5 Project",
    repoPath,
    repoUrl: "https://git.example.test/p5/repo.git",
    mainBranch: "main",
    taskKey: "P5",
  });
  await db.insert(schema.projectMembers).values({
    projectId,
    userId,
    role: "owner",
  });
  await db.insert(schema.platformAcpRunners).values(runnerRow);
  const [platformRunner] = await db
    .select()
    .from(schema.platformAcpRunners)
    .where(eq(schema.platformAcpRunners.id, runnerRow.id));

  if (!platformRunner) throw new Error("Missing pinned fixture runner");
  const runnerSnapshot = snapshotRunner(runnerCatalogEntry(platformRunner));

  await db
    .insert(schema.platformRuntimeSettings)
    .values({ id: "singleton", defaultRunnerId: runnerRow.id })
    .onConflictDoUpdate({
      target: schema.platformRuntimeSettings.id,
      set: { defaultRunnerId: runnerRow.id },
    });

  return { userId, projectId, runnerRow, runnerSnapshot };
}
