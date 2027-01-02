import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  RunnerCatalogEntry,
  RunnerResolution,
} from "@/lib/acp-runners/resolve";
import type { SqlTransaction } from "@/lib/db/sql-types";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type {
  AgentLaunchRuntime,
  LaunchAgentRunInput,
  LoadedAgentContext,
} from "./launch-types";

import { and, eq } from "drizzle-orm";

import { assertAgentToolAuthority } from "./tool-authority";
import { AgentLaunchError } from "./launch-types";
import {
  assertQualifierSkillSelection,
  effectiveTaskQualificationPolicy,
} from "./qualification-policy";

import { loadAddressedRunnerCatalog, loadProjectRunnerCatalog } from "@/lib/acp-runners/catalog";
import { resolveAgentRunner } from "@/lib/acp-runners/resolve";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { resolveAgentLaunchExecutionPolicy } from "@/lib/agents/execution-policy";
import { runnerCatalogEntry } from "@/lib/agents/runner-catalog";
import { getDb } from "@/lib/db/client";
import {
  agentProjectLinks,
  agents,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  tasks,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

type RuntimeSelectDb = Pick<ExecutionDb, "select">;

function requireExecutionDb(
  db: ExecutionDb | NodePgDatabase | SqlTransaction,
): RuntimeSelectDb {
  if ("select" in db) return db;

  throw new MaisterError(
    "CRASH",
    "Agent launch runtime requires a Drizzle database handle",
  );
}

async function loadProjectAgentLink(
  db: RuntimeSelectDb,
  agentId: string,
  projectId: string,
): Promise<{
  agent: typeof agents.$inferSelect;
  link: typeof agentProjectLinks.$inferSelect;
}> {
  const agentRows = await db
    .select()
    .from(agents)
    .where(eq(agents.id, agentId));
  const agent = agentRows[0];

  if (!agent) {
    throw new AgentLaunchError(
      "not_registered",
      "PRECONDITION",
      `agent "${agentId}" is not registered`,
    );
  }

  const linkRows = await db
    .select()
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.agentId, agentId),
        eq(agentProjectLinks.projectId, projectId),
      ),
    );
  const link = linkRows[0];

  if (!link || !link.enabled) {
    throw new AgentLaunchError(
      "not_attached",
      "PRECONDITION",
      `agent "${agentId}" is not attached (enabled) to project ${projectId}`,
    );
  }

  if (!agent.enabled) {
    throw new AgentLaunchError(
      "disabled",
      "PRECONDITION",
      `agent "${agentId}" is disabled`,
    );
  }

  if (agent.quarantinedAt) {
    throw new AgentLaunchError(
      "quarantined",
      "PRECONDITION",
      `agent "${agentId}" is quarantined; un-quarantine it before launching`,
    );
  }

  return { agent, link };
}

/** Bind a routed task to its project independently of current launch eligibility. */
export async function assertAgentTaskProject(
  db: RuntimeSelectDb,
  projectId: string,
  taskId: string,
): Promise<void> {
  const [task] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));

  if (!task)
    throw new AgentLaunchError(
      "task_mismatch",
      "PRECONDITION",
      `task ${taskId} is not in project ${projectId}`,
    );
}

export async function loadAgentContext(
  dbHandle: ExecutionDb | NodePgDatabase | SqlTransaction,
  input: LaunchAgentRunInput,
): Promise<LoadedAgentContext> {
  const db = requireExecutionDb(dbHandle);
  const { agent, link } = await loadProjectAgentLink(
    db,
    input.agentId,
    input.projectId,
  );

  // ADR-089 rework (RD4): everything below the platform kill-switches guards
  // against the EFFECTIVE definition — the agents/<stem>.md inside THIS
  // project's pinned package revision (enablement+trust gated). A pinned
  // version that lacks the trigger (pin divergence) refuses here even though
  // the index row advertised it to the dispatcher.
  const effective = await resolveEffectiveAgentDefinition(
    { agentId: input.agentId, projectId: input.projectId },
    db,
  );

  if (
    effective.parsed.kind === "operational" &&
    (input.persistent ||
      (input.workspaceMode === "shared" &&
        (input.workspace ?? effective.parsed.workspace) === "worktree") ||
      input.resultContract ||
      input.trigger.payload?.kind === "consensus_draft")
  ) {
    throw new MaisterError(
      "CONFIG",
      "operational agents require finite standalone sessions without shared writable workspaces or delegated result profiles",
      { details: { reason: "operational_combination_unsupported" } },
    );
  }

  if (effective.parsed.riskTier === "destructive") {
    throw new AgentLaunchError(
      "destructive",
      "PRECONDITION",
      `agent "${input.agentId}" is risk_tier=destructive — gated until capability enforcement lands (ADR-041)`,
    );
  }

  if (effective.parsed.mode !== "session") {
    throw new AgentLaunchError(
      "subagent",
      "PRECONDITION",
      `agent "${input.agentId}" is mode=subagent — flow-bound only, not launchable standalone`,
    );
  }

  if (!effective.parsed.triggers.includes(input.trigger.source)) {
    throw new AgentLaunchError(
      "trigger_missing",
      "PRECONDITION",
      `agent "${input.agentId}" does not declare the "${input.trigger.source}" trigger`,
    );
  }

  const projectRows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, input.projectId));
  const project = projectRows[0];

  if (!project || project.archivedAt) {
    throw new AgentLaunchError(
      "project_missing",
      "PRECONDITION",
      `project ${input.projectId} is missing or archived`,
    );
  }

  if (
    effective.parsed.taskQualification &&
    effectiveTaskQualificationPolicy(project) !== "required"
  )
    throw new MaisterError(
      "PRECONDITION",
      "This agent requires project.task_qualification=required",
      { details: { reason: "qualification_policy_required" } },
    );

  if (input.taskId)
    await assertAgentTaskProject(db, input.projectId, input.taskId);

  assertQualifierSkillSelection(effective, link.selectedSkillPins);
  assertAgentToolAuthority(
    effective.parsed.capabilityProfile?.mcps ?? [],
    link.toolAuthorityOverride,
  );

  return { agent, effective, link, project };
}

// Runner resolution is reused by the transactional admission recheck. The
// smoke gate runs only after the launch selects its execution host.
export async function resolveRunnerForAgent(
  dbHandle: ExecutionDb | NodePgDatabase,
  ctx: LoadedAgentContext,
  launchOverrideRunnerId: string | null | undefined,
  workspace: "none" | "repo_read" | "worktree",
  catalog?: readonly RunnerCatalogEntry[],
  preloadedPlatformDefaultRunnerId?: string | null,
): Promise<RunnerResolution> {
  const db: RuntimeSelectDb = dbHandle;
  let platformDefaultRunnerId = preloadedPlatformDefaultRunnerId ?? null;

  if (!platformDefaultRunnerId) {
    const runtimeRows = await db
      .select()
      .from(platformRuntimeSettings)
      .where(eq(platformRuntimeSettings.id, "singleton"));
    const platformRuntime = runtimeRows[0];

    if (!platformRuntime) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "platform default ACP runner is not configured",
      );
    }
    platformDefaultRunnerId = platformRuntime.defaultRunnerId as string;
  }

  const runners =
    catalog ??
    (ctx.project.sourceKind === "remote" &&
    (ctx.effective.parsed.kind === "code_delivery" ||
      ctx.effective.parsed.kind === "operational")
      ? await loadAddressedRunnerCatalog(db)
      : (await db.select().from(platformAcpRunners)).map(runnerCatalogEntry));

  return resolveAgentRunner({
    launchOverrideRunnerId,
    link: { runnerOverrideId: ctx.link.runnerOverrideId },
    agent: {
      runnerId: ctx.effective.parsed.runner,
      mode: ctx.effective.parsed.mode,
      workspace,
    },
    project: { defaultRunnerId: ctx.project.defaultRunnerId },
    platform: { defaultRunnerId: platformDefaultRunnerId },
    runners,
  });
}

export function resolveAgentContextExecutionPolicy(
  ctx: LoadedAgentContext,
): ExecutionPolicy {
  return resolveAgentLaunchExecutionPolicy({
    instanceOverride: ctx.link.executionPolicyOverride,
    recommended: ctx.effective.parsed.recommended?.executionPolicy,
    projectDefault: ctx.project.executionPolicyDefault,
  });
}

export async function resolveAgentLaunchRuntime(
  input: LaunchAgentRunInput,
  catalog?: readonly RunnerCatalogEntry[],
): Promise<AgentLaunchRuntime> {
  const db = input.db ?? getDb();
  const ctx = await loadAgentContext(db, input);
  const workspace = input.workspace ?? ctx.effective.parsed.workspace;
  const resolution = await resolveRunnerForAgent(
    db,
    ctx,
    input.launchOverrideRunnerId,
    workspace,
    catalog ?? await loadProjectRunnerCatalog(db, ctx.project, {
      placement: input.placement ?? undefined,
    }),
  );

  return { ...ctx, resolution };
}
