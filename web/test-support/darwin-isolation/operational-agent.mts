import type { Db } from "@/lib/execution-host/db";

import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { and, eq, inArray, sql } from "drizzle-orm";
import { expect } from "vitest";

import { NATIVE_PREPARATION_MS } from "./native-timing.mts";

import { registerPackageAgents } from "@/lib/agents/registry";
import {
  agentProjectLinks,
  executionCommands,
  packageInstalls,
  projectPackageAttachments,
  runs,
} from "@/lib/db/schema";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { poll } from "@/test-support/durable-workers-ledger";

const OPERATIONAL_PREPARATION_POLL_MS = 150;
const OPERATIONAL_PREPARATION_FALLBACK_RECOVERY_MS = 5_000;

export async function waitForNativeOperationalPreparation(db: Db, runId: string): Promise<void> {
  let lastRecoveryAt = 0;

  // Finish each recovery pass before testing the deadline or tearing down its host.
  await poll(async () => {
    const [state] = await db.select({
      status: runs.status,
      ready: workspacePreparationReadySql(sql`${runs.id}`),
    }).from(runs).where(eq(runs.id, runId));

    if (state?.status !== "Pending")
      throw new Error(`Expected pending operational Run ${runId}, got ${state?.status ?? "missing"}`);
    if (state.ready === true) return true;

    const openCommands = await db
      .select({ state: executionCommands.state })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          inArray(executionCommands.state, ["queued", "delivering", "accepted"]),
        ),
      );
    const hasQueued = openCommands.some((command) => command.state === "queued");
    const hasInFlight = openCommands.some(
      (command) => command.state === "delivering" || command.state === "accepted",
    );
    const dueFallback =
      Date.now() - lastRecoveryAt >= OPERATIONAL_PREPARATION_FALLBACK_RECOVERY_MS;

    // Drive recovery only when a workspace command is queued, when no in-flight
    // command is advancing preparation (for example, capture settled and
    // materialization needs to be queued), or on a periodic safety tick.
    // Default graceMs still dispatches unattempted workspace commands immediately
    // without polling receipts for in-flight commands and contending with projection.
    if (hasQueued || !hasInFlight || dueFallback) {
      lastRecoveryAt = Date.now();
      const recovery = await recoverExecutionCommands({ db });

      expect(recovery, `Workspace preparation for ${runId}`).toMatchObject({
        errors: [], impasse: 0, orphaned: 0, turnLost: 0,
      });
    }

    return null;
  }, NATIVE_PREPARATION_MS, `operational workspace preparation for Run ${runId}`, OPERATIONAL_PREPARATION_POLL_MS);
}

export async function installNativeOperationalAgent(
  db: Db,
  root: string,
  project: { projectId: string; runnerId: string },
  workspace: "none" | "repo_read" | "worktree",
  instruction: string,
): Promise<string> {
  const id = randomUUID();
  const name = `native-operational-${id.slice(0, 8)}`;
  const installedPath = join(root, name);
  const prompt = workspace === "none" ? "verify-repository-free" :
    workspace === "repo_read" ? "verify-pinned-repository" : "verify-operational-worktree";
  const definition = `---
name: inspect
description: Verify a protected operational workspace
kind: operational
mode: session
risk_tier: ${workspace === "worktree" ? "standard" : "read_only"}
workspace: ${workspace}
${workspace === "repo_read" ? "workspace_ref: main\n" : ""}memory: none
platform_mcp: false
completion:
  contract: operational_v1
triggers:
  - manual
---
${prompt} ${instruction}
`;

  await mkdir(join(installedPath, "maister-agents"), { recursive: true });
  await writeFile(join(installedPath, "maister-agents", "inspect.md"), definition);
  await db.insert(packageInstalls).values({
    id,
    sourceUrl: `github.com/maister-dev/${name}`,
    name,
    versionLabel: "v1.0.0",
    resolvedRevision: "fixture",
    manifest: { spec: { compat: { engine_min: "3.10.0" } } },
    manifestDigest: createHash("sha256").update(definition).digest("hex"),
    installedPath,
    packageStatus: "Installed",
    trustStatus: "trusted",
  });
  await db.insert(projectPackageAttachments).values({
    id: randomUUID(),
    projectId: project.projectId,
    packageInstallId: id,
    packageName: name,
  });
  await registerPackageAgents(id, db);
  const agentId = `${name}:inspect`;

  await db.insert(agentProjectLinks).values({
    id: randomUUID(),
    agentId,
    projectId: project.projectId,
    enabled: true,
    runnerOverrideId: project.runnerId,
    memoryEnabled: false,
  });
  return agentId;
}
