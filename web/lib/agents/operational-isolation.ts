import "server-only";

import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { StoredIsolationCapture } from "@/lib/db/isolation-storage-types";
import type { Db } from "@/lib/execution-host/db";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { LoadedAgentContext } from "./launch-types";
import type { IsolationWorkspace } from "../../../runtime/isolation-access-policy";

import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";

import { isWorkspaceSourceRef } from "../../../runtime/workspace-prepare";

import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { loadRunnerIsolationSettings, readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import { platformAcpRunners, runs, runSessions } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { projectNeedsDependencySetup } from "@/lib/execution-host/project-setup-demand";
import { offlineAgentIsolationDecision, resolveOfflineOperationalAgentAuthority } from "@/lib/execution-isolation/agent-authority";
import {
  loadTaskAgentAttachmentAdditionalMcpRefs,
  taskAgentAttachmentDigest,
  taskAgentPackageContentDigest,
} from "@/lib/tasks/agent-attachment-digest";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";

import { resolveAgentConfig } from "./config";
import {
  loadAgentContext,
  resolveAgentContextExecutionPolicy,
} from "./launch-runtime";
import { assertRemoteOperationalProfileSupported, operationalRequiresSessionResume } from "./operational-remote-launch";
import { retryDigest } from "./retry-digest";
import { resolveCurrentAgentMcps } from "./project-instance-profile";

type OperationalOwner = Readonly<{
  context: LoadedAgentContext;
  runner: RunnerSnapshot;
  executionPolicy: ExecutionPolicy;
  workspace: IsolationWorkspace;
}>;

function isolationUnavailable(): never {
  throw new MaisterError(
    "PRECONDITION",
    "Execution isolation is unavailable for this operational launch",
    { details: { reason: "launch_isolation_unavailable" } },
  );
}

async function operationalAuthority(db: Db, owner: OperationalOwner) {
  const { context, runner, executionPolicy, workspace } = owner;
  const projectId = context.project.id;
  const config = resolveAgentConfig(context.effective.parsed.config, context.link.config ?? null);
  if (
    context.project.sourceKind === "remote" ||
    context.link.contextRepos?.length ||
    context.link.memoryEnabled ||
    context.effective.parsed.memory !== "none" ||
    context.effective.parsed.ambientMemoryEnabled === true ||
    operationalRequiresSessionResume({
      definition: context.effective.parsed,
      executionPolicy,
      resolvedConfig: config,
    }) ||
    (await projectNeedsDependencySetup(db, projectId))
  ) return null;
  const additionalMcpRefs = await loadTaskAgentAttachmentAdditionalMcpRefs(
    db,
    context.link.id,
  );
  return resolveOfflineOperationalAgentAuthority({
    projectId,
    agentId: context.effective.parsed.id,
    effective: context.effective,
    selectedSkillCount: context.link.selectedSkillPins?.length ?? 0,
    effectiveExternalMcps: await resolveCurrentAgentMcps(
      db, context.link, context.effective.parsed.capabilityProfile?.mcps ?? [], additionalMcpRefs,
    ),
    runner,
    workspace,
    configurationDigest: retryDigest(config),
    packageContentDigest: await taskAgentPackageContentDigest(context.effective.installedPath),
    attachmentDigest: taskAgentAttachmentDigest(
      context.link as Parameters<typeof taskAgentAttachmentDigest>[0],
      { additionalMcpRefs },
    ),
  });
}

export async function preflightOperationalIsolation(
  db: Db,
  owner: OperationalOwner,
  options?: Readonly<{ allowDrain?: boolean }>,
) {
  const address = { projectId: owner.context.project.id, runnerIds: [owner.runner.id] };
  const settings = await readRunnerIsolationSettings(address, db);
  const required = settings.platform.policy?.required ||
    settings.project?.policy?.required ||
    settings.runners.get(owner.runner.id)?.policy?.required;
  if (!required) return null;
  if (
    settings.admissionState !== "active" &&
    !(options?.allowDrain && settings.admissionState === "drain")
  )
    isolationUnavailable();
  if (owner.workspace === "repo_read") {
    const { parsed: definition } = owner.context.effective;
    assertRemoteOperationalProfileSupported({ agentId: definition.id, workspace: "repo_read", definition });
    const ref = definition.workspaceRef?.trim() ?? "";
    const sourceRef = ref.startsWith("refs/") ? ref : `refs/heads/${ref}`;
    if (ref === "trigger" || ref === "task_target" || !isWorkspaceSourceRef(sourceRef)) {
      throw new MaisterError("PRECONDITION", "A protected read-only checkout requires a literal branch ref", {
        details: { reason: "source_ref_unapproved" },
      });
    }
  }
  const authorization = await operationalAuthority(db, owner);
  const slot = offlineAgentIsolationDecision(
    settings,
    {
      slotKey: "default",
      runner: owner.runner,
      workspace: owner.workspace,
      authorization,
      executionPolicy: owner.executionPolicy,
    },
    options,
  );
  if (!authorization || !slot?.required) isolationUnavailable();
  const capture: StoredIsolationCapture = { workspace: null, slots: [slot] };
  return { address, settings, capture, authorization };
}

export async function lockOperationalIsolation(
  tx: Db,
  expected: NonNullable<Awaited<ReturnType<typeof preflightOperationalIsolation>>>,
): Promise<StoredIsolationCapture> {
  const settings = await loadRunnerIsolationSettings(expected.address, tx);
  if (!isDeepStrictEqual(settings, expected.settings)) {
    throw new MaisterError("CONFLICT", "Launch settings have changed", {
      details: { reason: "launch_settings_changed" },
    });
  }
  return expected.capture;
}

/** Reopen current project and package authority before an operational session can be created. */
export async function rereadOperationalIsolationAuthority(db: Db, runId: string) {
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  const slot = run?.isolationDecisions?.slots[0];
  if (
    !run?.agentId || !run.projectId || !run.createdByUserId ||
    run.runKind !== "agent" || run.agentKind !== "operational" ||
    !run.agentWorkspace || !slot?.runnerId ||
    !run.executionPolicy || run.isolationCaptureVersion !== 1 || run.persistent ||
    run.triggerSource !== "manual" || run.triggerEventId !== null ||
    run.taskId || run.taskLaunchIntentId || run.parentRunId || run.rootRunId
  ) return null;
  const [session] = await db.select({
    runnerId: runSessions.runnerId,
  }).from(runSessions).where(and(eq(runSessions.runId, run.id), eq(runSessions.sessionName, "default")));
  if (!session || session.runnerId !== slot.runnerId) return null;
  await assertTaskLaunchUserAuthority(db, run.projectId, run.createdByUserId, ["launchRun"]);
  const context = await loadAgentContext(db, {
    agentId: run.agentId, projectId: run.projectId, trigger: { source: "manual" },
  });
  const [row] = await db.select().from(platformAcpRunners).where(eq(platformAcpRunners.id, slot.runnerId));
  if (!row?.enabled) return null;
  const runner = snapshotRunner(runnerCatalogEntry(row));
  const executionPolicy = resolveAgentContextExecutionPolicy(context);
  if (!isDeepStrictEqual(executionPolicy, run.executionPolicy)) return null;
  const expected = await preflightOperationalIsolation(
    db,
    {
      context, runner, executionPolicy, workspace: run.agentWorkspace,
    },
    { allowDrain: true },
  );
  if (!expected || retryDigest(expected.capture) !== retryDigest(run.isolationDecisions)) return null;
  return { ...expected.authorization, runner };
}
