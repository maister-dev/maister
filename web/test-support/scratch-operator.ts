import type { Db } from "@/lib/execution-host/db";
import type { launchScratchRun } from "@/lib/scratch-runs/service";
import type { ScratchLaunchInput } from "@/lib/scratch-runs/types";
import type { StartedPostgresTestDb } from "./pg-container";
import type { RealSupervisor } from "./real-supervisor";
import type { SupervisorFaultProxy } from "./supervisor-fault-proxy";

import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { vi } from "vitest";

import { git, initRepo } from "./git-fixture";
import { startPromptOwnerProjection } from "./prompt-owner-projection";
import { startSupervisorFaultProxy } from "./supervisor-fault-proxy";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import * as schema from "@/lib/db/schema";

export async function bindScratchSupervisor(
  resources: AsyncDisposableStack,
  database: StartedPostgresTestDb,
  supervisor: RealSupervisor,
): Promise<SupervisorFaultProxy> {
  const proxy = await startSupervisorFaultProxy(supervisor.url);

  resources.defer(() => proxy.close());
  resources.defer(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("DB_URL", database.container.getConnectionUri());
  vi.stubEnv("MAISTER_RUNTIME_ROOT", join(supervisor.runtimeRoot, "runtime"));
  vi.stubEnv(
    "MAISTER_WORKTREES_ROOT",
    join(supervisor.runtimeRoot, "worktrees"),
  );
  startPromptOwnerProjection(resources, database.db, proxy.url);

  return proxy;
}

export async function scratchRepository(
  supervisor: RealSupervisor,
): Promise<string> {
  const repo = await initRepo(
    await mkdtemp(join(supervisor.runtimeRoot, "repo-")),
  );

  await writeFile(join(repo, "base.txt"), "base\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "base");

  return repo;
}

/** One ordinary operator and the resumable adapter's real project access. */
export async function seedScratchOperator(
  db: Db,
  input: Readonly<{
    userId: string;
    repoPath: string;
    slugPrefix: string;
    name: string;
    taskKey: string;
  }>,
): Promise<string> {
  const projectId = randomUUID();
  const runnerId = randomUUID();
  const { userId, repoPath, name, taskKey, slugPrefix } = input;

  await db.transaction(async (tx) => {
    await tx.insert(schema.users).values({
      id: userId,
      email: `${userId}@maister.local`,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    });
    await tx
      .insert(schema.platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "claude"));
    await tx
      .insert(schema.platformRuntimeSettings)
      .values({ id: "singleton", defaultRunnerId: runnerId });
    await tx.insert(schema.projects).values({
      id: projectId,
      slug: `${slugPrefix}-${projectId.slice(0, 8)}`,
      name,
      repoPath,
      taskKey,
    });
    await tx
      .insert(schema.projectMembers)
      .values({ projectId, userId, role: "member" });
  });

  return projectId;
}

/** Resolve only at the local post-commit boundary. Keep ownership of the
 * driver with the caller even when the adapter holds the first prompt. */
export async function launchOwnedScratch(
  launch: typeof launchScratchRun,
  body: ScratchLaunchInput,
  userId: string,
  timeoutMs: number,
): Promise<
  Readonly<{ runId: string; done: ReturnType<typeof launchScratchRun> }>
> {
  const committed = Promise.withResolvers<string>();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const error = new Error(
      "Scratch launch did not reach the committed spawning stage",
    );

    committed.reject(error);
    controller.abort(error);
  }, timeoutMs);

  try {
    const done = launch(
      { body, userId },
      {
        signal: controller.signal,
        onProgress(event) {
          if (event.stage === "spawning" && event.runId)
            committed.resolve(event.runId);
        },
      },
    );
    const runId = await Promise.race([
      committed.promise,
      done.then(() => {
        throw new Error(
          "Scratch launch finished without the local spawning receipt",
        );
      }),
    ]);

    return { runId, done };
  } finally {
    clearTimeout(timer);
  }
}
