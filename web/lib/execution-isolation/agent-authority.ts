import "server-only";

import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { Db } from "@/lib/execution-host/db";
import type { OfflineAgentAuthority } from "./agent-authority-pure";

import { and, eq, sql } from "drizzle-orm";

import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import {
  resolveAgentConfig,
  validateInstanceConfig,
} from "@/lib/agents/config";
import { retryDigest } from "@/lib/agents/retry-digest";
import { platformAcpRunners, runs, taskLaunchIntents } from "@/lib/db/schema";
import { projectNeedsDependencySetup } from "@/lib/execution-host/project-setup-demand";
import { permissionsFromSnapshot } from "@/lib/runs/execution-policy";

import {
  isOfflineCodexRunner,
  offlineAgentIsolationDecision,
  resolveOfflineAgentAuthority,
  resolveOfflineOperationalAgentAuthority,
} from "./agent-authority-pure";

export {
  isOfflineCodexRunner,
  offlineAgentIsolationDecision,
  resolveOfflineAgentAuthority,
  resolveOfflineOperationalAgentAuthority,
  type OfflineAgentAuthority,
};

/** Reopen an existing task-owned source before checking its captured authority. */
export async function rereadTaskAgentIsolationAuthority(
  db: Db,
  owner: Readonly<{ kind: "task_intent" | "run"; id: string }>,
): Promise<
  (OfflineAgentAuthority & Readonly<{ runner: RunnerSnapshot }>) | null
> {
  const query = db
    .select({
      settings: taskLaunchIntents.settingsSnapshot,
      executionWitness: taskLaunchIntents.executionWitness,
      projectId: taskLaunchIntents.projectId,
      taskId: taskLaunchIntents.taskId,
      principalKind: taskLaunchIntents.principalKind,
      launchSource: taskLaunchIntents.launchSource,
      basis: taskLaunchIntents.basis,
    })
    .from(taskLaunchIntents);
  const [intent] =
    owner.kind === "task_intent"
      ? await query.where(eq(taskLaunchIntents.id, owner.id))
      : await query.innerJoin(
          runs,
          and(
            eq(runs.id, owner.id),
            eq(runs.taskLaunchIntentId, taskLaunchIntents.id),
            eq(runs.projectId, taskLaunchIntents.projectId),
            eq(runs.taskId, taskLaunchIntents.taskId),
            eq(runs.runKind, "agent"),
            eq(runs.agentKind, "code_delivery"),
            eq(runs.agentWorkspace, "worktree"),
            eq(
              runs.agentId,
              sql`${taskLaunchIntents.settingsSnapshot}->>'agentId'`,
            ),
          ),
        );

  if (
    !intent ||
    intent.principalKind !== "session_user" ||
    intent.launchSource !== "api" ||
    intent.basis.kind !== "manual" ||
    intent.settings.kind !== "agent" ||
    intent.settings.version !== 2 ||
    !intent.settings.agentSnapshot ||
    intent.settings.agentSnapshot.sharedRoot ||
    intent.settings.serverExecution ||
    permissionsFromSnapshot(intent.settings.executionPolicy) ===
      "auto_approve" ||
    intent.settings.sessions.length !== 1
  )
    return null;
  const [slot] = intent.settings.sessions;

  if (
    slot.sessionName !== "default" ||
    slot.isolationDecision?.required !== true
  )
    return null;

  const { loadAgentContext } = await import("@/lib/agents/launch");
  const context = await loadAgentContext(db, {
    agentId: intent.settings.agentId,
    projectId: intent.projectId,
    taskId: intent.taskId,
    workspace: intent.settings.workspace,
    trigger: { source: "manual" },
  });

  if (
    context.effective.packageInstallId !==
    intent.settings.agentSnapshot.packageInstallId
  )
    return null;

  const [row] = await db
    .select()
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, slot.runnerId));

  if (
    !row?.enabled ||
    (await projectNeedsDependencySetup(db, intent.projectId))
  )
    return null;
  const configuration = resolveAgentConfig(
    context.effective.parsed.config,
    context.link.config ?? null,
  );

  if (validateInstanceConfig(context.effective.parsed.config, configuration))
    return null;
  const {
    loadTaskAgentAttachmentAdditionalMcpRefs,
    taskAgentAttachmentDigest,
    taskAgentPackageContentDigest,
  } = await import("@/lib/tasks/agent-attachment-digest");
  const additionalMcpRefs = await loadTaskAgentAttachmentAdditionalMcpRefs(
    db,
    context.link.id,
  );
  const attachmentDigest = taskAgentAttachmentDigest(
    context.link as Parameters<typeof taskAgentAttachmentDigest>[0],
    { additionalMcpRefs },
  );

  if (
    intent.executionWitness?.role === "primary" &&
    (intent.executionWitness.targetKind !== "agent" ||
      intent.executionWitness.attachmentId !== context.link.id ||
      intent.executionWitness.attachmentDigest !== attachmentDigest)
  )
    return null;

  const runner = snapshotRunner(runnerCatalogEntry(row));
  const authority = resolveOfflineAgentAuthority({
    projectId: context.project.id,
    agentId: intent.settings.agentId,
    effective: context.effective,
    runner,
    workspace: intent.settings.workspace,
    packageContentDigest: await taskAgentPackageContentDigest(
      context.effective.installedPath,
    ),
    attachmentDigest,
    configurationDigest: retryDigest(configuration),
  });

  return authority ? { ...authority, runner } : null;
}
