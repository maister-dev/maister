import "server-only";

import type { LoadedRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import type { RunnerIsolationContext } from "@/lib/acp-runners/isolation-policy";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { EffectiveAgentDefinition } from "@/lib/agents/effective";
import type { StoredIsolationDecision } from "@/lib/db/isolation-storage-types";
import type { Db } from "@/lib/execution-host/db";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { IsolationWorkspace } from "../../../runtime/isolation-access-policy";

import { and, eq, sql } from "drizzle-orm";

import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { projectRunnerIsolation } from "@/lib/acp-runners/isolation-policy";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import { agentDefinitionSha256 } from "@/lib/agents/activity-snapshot";
import {
  resolveAgentConfig,
  validateInstanceConfig,
} from "@/lib/agents/config";
import { retryDigest } from "@/lib/agents/retry-guards";
import { platformAcpRunners, runs, taskLaunchIntents } from "@/lib/db/schema";
import { projectNeedsDependencySetup } from "@/lib/execution-host/project-setup-demand";
import { permissionsFromSnapshot } from "@/lib/runs/execution-policy";

export type OfflineAgentAuthority = Pick<
  RunnerIsolationContext,
  "authority" | "workload"
>;

type OfflineAgentInputs = Readonly<{
  projectId: string;
  agentId: string;
  effective: EffectiveAgentDefinition;
  runner: RunnerSnapshot;
  workspace: IsolationWorkspace;
  packageContentDigest: string;
  attachmentDigest: string;
  configurationDigest: string;
}>;

const sha256 = /^[a-f0-9]{64}$/u;

export function isOfflineCodexRunner(runner: RunnerSnapshot): boolean {
  return Boolean(runner.id) &&
    runner.adapter === "codex" &&
    runner.capabilityAgent === "codex" &&
    runner.permissionPolicy === "default" &&
    runner.providerKind === "openai" &&
    runner.provider?.kind === "openai" &&
    Object.keys(runner.provider).length === 1 &&
    Object.keys(runner.env ?? {}).length === 0;
}

/** Consume current pinned package and runner facts from their existing owners. */
export function resolveOfflineAgentAuthority(
  input: OfflineAgentInputs,
): OfflineAgentAuthority | null {
  if (input.effective.parsed.kind !== "code_delivery" || input.workspace !== "worktree")
    return null;
  return resolveOfflineAuthority(input);
}

/** Project operational runs bind the same package provenance under their own admission. */
export function resolveOfflineOperationalAgentAuthority(
  input: OfflineAgentInputs,
): OfflineAgentAuthority | null {
  if (input.effective.parsed.kind !== "operational") return null;
  return resolveOfflineAuthority(input);
}

function resolveOfflineAuthority(
  input: OfflineAgentInputs,
): OfflineAgentAuthority | null {
  const { effective, projectId, agentId, runner, workspace } = input;
  const { parsed, manifest, packageInstallId, resolvedRevision } = effective;
  const paired = parsed.kind === "code_delivery" && parsed.platformMcp && effective.requestedPlatformMcp === true;

  if (
    !projectId ||
    !packageInstallId ||
    !resolvedRevision ||
    effective.execTrust !== "trusted" ||
    parsed.id !== agentId ||
    parsed.flow !== null ||
    parsed.mode !== "session" ||
    !parsed.triggers.includes("manual") ||
    (parsed.platformMcp !== false && !paired) ||
    parsed.capabilityProfile !== null ||
    parsed.hooks !== null ||
    parsed.specialist !== undefined ||
    parsed.taskQualification !== null ||
    parsed.riskTier === "destructive" ||
    Boolean(manifest?.spec?.capabilities?.length) ||
    parsed.workspace !== workspace ||
    !isOfflineCodexRunner(runner) ||
    ![
      input.packageContentDigest,
      input.attachmentDigest,
      input.configurationDigest,
    ].every((digest) => sha256.test(digest))
  )
    return null;

  const authorityDigest = retryDigest([
    {
      kind: "agent",
      id: agentId,
      owner: projectId,
      revision: retryDigest({
        definition: agentDefinitionSha256(parsed),
        configuration: input.configurationDigest,
        workspace,
      }),
    },
    {
      kind: "attachment",
      id: agentId,
      owner: projectId,
      revision: input.attachmentDigest,
    },
    {
      kind: "package",
      id: packageInstallId,
      owner: projectId,
      revision: retryDigest({
        resolvedRevision,
        content: input.packageContentDigest,
        manifest,
      }),
    },
    {
      kind: "runner",
      id: runner.id,
      owner: "installation",
      revision: retryDigest(runner),
    },
  ]);

  return {
    authority: {
      kind: "project",
      ownerId: projectId,
      authorityDigest,
      grants: paired ? { mcpIds: ["maister"] } : {},
    },
    workload: {
      ...(paired && { approvedMcpIds: ["maister"] }),
      demand: {
        workspace, network: "none",
        ...(paired && { requiredGrants: { mcpIds: ["maister"] } }),
      },
    },
  };
}

/** Use the same bounded authority with the settings under the caller's read or write fence. */
export function offlineAgentIsolationDecision(
  settings: LoadedRunnerIsolationSettings,
  slot: Readonly<{
    slotKey: string;
    runner: Pick<RunnerSnapshot, "id" | "capabilityAgent">;
    workspace: IsolationWorkspace;
    authorization: OfflineAgentAuthority | null;
    executionPolicy: ExecutionPolicy;
  }>,
  options?: Readonly<{ allowDrain?: boolean }>,
): StoredIsolationDecision | null {
  if (!slot.authorization || settings.admissionState === "prepare") return null;

  const { isolationDecision } = projectRunnerIsolation(
    slot.runner,
    slot.slotKey,
    {
      settings,
      ...slot.authorization,
    },
    slot.workspace,
    options,
  );

  if (
    !isolationDecision ||
    (isolationDecision.required &&
      ((settings.admissionState !== "active" &&
        !(options?.allowDrain && settings.admissionState === "drain")) ||
        isolationDecision.policy.hardLimits.length > 0 ||
        permissionsFromSnapshot(slot.executionPolicy) === "auto_approve"))
  )
    return null;

  return isolationDecision;
}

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
  const { taskAgentAttachmentDigest, taskAgentPackageContentDigest } =
    await import("@/lib/tasks/launch-agent-resolution");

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
    attachmentDigest: taskAgentAttachmentDigest(
      context.link as Parameters<typeof taskAgentAttachmentDigest>[0],
    ),
    configurationDigest: retryDigest(configuration),
  });

  return authority ? { ...authority, runner } : null;
}
