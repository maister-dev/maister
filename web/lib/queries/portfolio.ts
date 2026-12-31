import "server-only";

import type { KnowledgeRecipient } from "@/lib/brain/knowledge-run-disclosure";
import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type {
  GlobalRole,
  ProjectRole,
  RunKind,
  ScratchDialogStatus,
} from "@/lib/db/schema";
import type { ReadinessState } from "@/lib/flows/graph/readiness-core";
import type { HitlItem } from "@/lib/queries/hitl";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { projectSessionRunStructuredAsk } from "@/lib/services/structured-ask-references";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import pino from "pino";

import {
  getActiveAgentExecutions,
  type ActiveAgentExecution,
} from "@/lib/agents/activity-queries";
import { ACTIVE_AGENT_RUN_STATUSES } from "@/lib/agents/activity-status";
import { hasReadyPlatformRunner } from "@/lib/acp-runners/ready-runner";
import { acceptedBacklogPredicate } from "@/lib/tasks/qualification-predicates";
import { getDb } from "@/lib/db/client";
import { getOpenWaitLabels, type OpenWaitLabel } from "@/lib/waits/attention";
import { companyRunOwnershipReadPolicy } from "@/lib/agents/company-run-read-access";
import { authorizeCompanyUserAction } from "@/lib/company/authority";
import { MaisterError } from "@/lib/errors";
import { getVisibleProjectIds } from "@/lib/queries/visible-projects";
import { declaredFlowRunnerUnavailable } from "@/lib/acp-runners/declared-flow-runner";
import { readProjectCapabilityRefs } from "@/lib/flows/project-capability-refs";
import { isProjectFlowLaunchable } from "@/lib/flows/project-flow-launchability";
import { deriveTtlInfo } from "@/lib/gc/ttl";
import {
  derivePortfolioOnboarding,
  type PortfolioOnboarding,
} from "@/lib/portfolio-onboarding";
import {
  activeSessionAcpSessionId,
  activeSessionCapabilityAgent,
  activeSessionRunnerSnapshot,
} from "@/lib/runs/active-run-session";
import { gcAgeDays, gcWarningDays } from "@/lib/instance-config";
import {
  readableKnowledgeRunIds,
  runDisclosureGovernedSql,
  assertRunsKnowledgeDisclosure,
} from "@/lib/brain/knowledge-run-disclosure";
import {
  isInboxVisibleHitlRow,
  mapRowsToHitlItems,
  visibleFlowNodeQuestion,
  visibleScratchQuestion,
} from "@/lib/queries/hitl";
import {
  resolveNodeInterruptMatrices,
  resolveStages,
} from "@/lib/queries/hitl-stage";
import * as schema from "@/lib/db/schema";
import { computeReadinessByRun } from "@/lib/queries/readiness-batch";
import { runnerAgentFromFields } from "@/lib/queries/runner-agent";
import { withProjectRunKind } from "@/lib/runs/run-kind-invariants";
import { worktreePresence } from "@/lib/workbench-git/presence";
import {
  deriveWorkbenchLifecycleActions,
  type WorkbenchLifecycleActionId,
  type WorkbenchRunStatus,
} from "@/lib/workbench-lifecycle/policy";
import { operationalActiveWorkspacePredicate } from "@/lib/run-results/operational-visibility";
import {
  activeAttentionPredicate,
  activeAttentionReason,
  newestAttemptSql,
  taskOpenSql,
  type ActiveAttentionReason,
} from "@/lib/runs/active-attention";
import { runIdVisibleToViewerSql, scratchRunVisibleSql } from "@/lib/scratch-runs/visibility-sql";

const log = pino({
  name: "queries-portfolio",
  level: process.env.LOG_LEVEL ?? "info",
});

const {
  actorIdentities,
  assignments,
  flowRevisions,
  flows,
  hitlRequests,
  platformAcpRunners,
  projectMembers,
  projects,
  runs,
  scratchRuns,
  tasks,
  users,
  workspaces,
} = schema;

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

export const ACTIVE_RUN_STATUSES = [
  "Running",
  "NeedsInput",
  "NeedsInputIdle",
  "Review",
  "Crashed",
  // M11b (ADR-030): a claimed run (manual takeover) is session-less yet holds a
  // worktree + a concurrency slot, so it counts as an active workspace —
  // mirroring lib/board.ts (which buckets HumanWorking into the in-flight set).
  "HumanWorking",
  // M37 (ADR-098): a parked orchestrator (checkpointed, slot released) still
  // holds a worktree → counts as an active workspace.
  "WaitingOnChildren",
  "Waiting",
  // ADR-181 D14: a failed run's worktree is still the operator's work (commit,
  // publish, discard, re-attach) — listed, with its worktree TTL countdown
  // (the GC collects it like a Done one, preserved first — owner, 2026-09-23)
  // and no decision count (decision sources are unchanged).
  "Failed",
] as const;
const ACTIONABLE_ASSIGNMENT_RUN_STATUSES = [
  "NeedsInput",
  "NeedsInputIdle",
  "HumanWorking",
  "Review",
] as const;

// ADR-209: terminal run statuses the project's retained surface lists while
// their surviving workspace carries a GC removal date (the rail no longer does).
export const RETAINED_TTL_STATUSES = ["Abandoned", "Done"] as const;

export type PortfolioStatus = "running" | "idle";
export type AgentRole = AdapterId | "dev";
export type WorkspaceStatus = "running" | "needs" | "queued" | "done";
export type ScratchWorkspaceAction = "open" | "recover" | "discard" | "none";
export type WorkbenchLifecycleAction = WorkbenchLifecycleActionId;

export interface PortfolioMember {
  initials: string;
  name: string;
  role: ProjectRole;
  isAdmin: boolean;
}

export interface PortfolioWorkspace {
  runId: string;
  runKind: RunKind;
  branch: string;
  // M34: standalone agent-run identity — the catalog agent id and the
  // trigger that fired it; null on flow/scratch rows.
  agentId: string | null;
  triggerSource: string | null;
  agent: AgentRole | null;
  status: WorkspaceStatus;
  time: string;
  href: string;
  scratchDialogStatus?: ScratchDialogStatus | null;
  scratchAction?: ScratchWorkspaceAction;
  lifecycleActions: WorkbenchLifecycleAction[];
  // T16 (M15, ADR-048): unified readiness summary for the active workspace,
  // replacing the M16 externalGatePending boolean. Computed per active run over
  // the same bulk-fetched gate_results + artifact_instances + node_attempts via
  // readiness-core.ts (the SSOT shared with board.ts/getRunReadiness/
  // assertEvidenceReady) — byte-equivalent classification, no per-run
  // getRunReadiness, no N+1. Done/Abandoned runs aren't active here so always
  // read "ready" (mirrors board.ts done-zeroing).
  readiness: ReadinessState;
  // ADR-126: the lane class an auto-promotion promoted this run through
  // (workspaces.promotion_lane), driving the "auto" glyph. Non-null only once
  // the sweep promotes (the run then leaves the active set), so this is null on
  // the typical active-workspace row — present for parity with the board card.
  autoPromotedLane: string | null;
  // ADR-140 PR lifecycle: provider PR state + conflict flag from the workspace
  // row. Null until the pr_state_scan records them.
  prState: "open" | "merged" | "closed" | null;
  prHasConflicts: boolean | null;
}

export interface PortfolioRecentMerge {
  branch: string;
  agent: AgentRole | null;
  time: string;
}

export interface PortfolioNeed {
  runId: string;
  prompt: string;
  agent: AgentRole | null;
  branch: string;
}

export interface PortfolioProject {
  id: string;
  slug: string;
  name: string;
  accent: 1 | 2 | 3 | 4;
  status: PortfolioStatus;
  defaultAgent: AgentRole | null;
  flowsCount: number;
  backlogCount: number;
  pendingHitlCount: number;
  humansCount: number;
  agentsCount: number;
  members: PortfolioMember[];
  agents: AgentRole[];
  activeWorkspaces: PortfolioWorkspace[];
  activeExecutions: ActiveAgentExecution[];
  recentMerges: PortfolioRecentMerge[];
  need: PortfolioNeed | null;
  // Portfolio reads no repositories; detail status supplies fresh evidence on demand.
  configPersistence: {
    exportState: "unverified";
    observedAt: null;
    exportRevision: string;
  };
}

export interface Portfolio {
  onboarding: PortfolioOnboarding;
  projects: PortfolioProject[];
  totalActiveWorkspaces: number;
}

export function relativeTime(from: Date, now: Date): string {
  const seconds = Math.max(
    0,
    Math.round((now.getTime() - from.getTime()) / 1000),
  );

  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);

  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);

  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);

  return `${days}d`;
}

function initialsOf(name: string | null, email: string | null): string {
  const source = (name ?? email ?? "?").trim();
  const parts = source.split(/[\s@.]+/).filter(Boolean);

  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();

  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export function runStatusToWorkspace(status: string): WorkspaceStatus {
  if (status === "Running") return "running";
  // HumanWorking is a human-in-the-loop claimed state; surface it like NeedsInput.
  if (
    status === "NeedsInput" ||
    status === "NeedsInputIdle" ||
    status === "WaitingForUser" ||
    status === "HumanWorking"
  ) {
    return "needs";
  }
  if (status === "Pending") return "queued";

  return "done";
}

export function scratchActionForWorkspace(input: {
  runKind: RunKind;
  runStatus: string;
  dialogStatus: ScratchDialogStatus | null;
  acpSessionId: string | null;
}): ScratchWorkspaceAction {
  // M19: a Crashed flow (graph) run gains the same recover/discard affordance
  // scratch runs already had — `recover` when a checkpoint handle survives,
  // else `discard`. Non-crashed flow runs surface no action (`none`). The
  // session id is consumed here as a presence check only — never returned.
  if (input.runKind !== "scratch") {
    if (input.runStatus === "Crashed") {
      return input.acpSessionId ? "recover" : "discard";
    }

    return "none";
  }
  if (input.dialogStatus === "Review") return "open";
  if (input.runStatus === "Crashed") {
    return input.acpSessionId ? "recover" : "discard";
  }
  if (input.dialogStatus === "Done" || input.dialogStatus === "Abandoned") {
    return "none";
  }

  return "open";
}

export function lifecycleActionsForWorkspace(input: {
  agentKind?: "code_delivery" | "operational" | null;
  runKind: RunKind;
  runStatus: string;
  dialogStatus: ScratchDialogStatus | null;
  hasWorkspace: boolean;
  removedAt: Date | null;
  archivedBranch: string | null;
  // ADR-181 D2: explicit, so no caller can forget who is asking. The ADR-160
  // carve-out is a run-detail affordance: the rail, portfolio and board pass
  // `null, null` and keep showing no actions for a HumanWorking row.
  claimOwnerUserId: string | null;
  viewerUserId: string | null;
  // ADR-181 D14 / C32: the row's own facts. Absent = not loaded, which never
  // hides an action; the git panel re-derives with every fact.
  worktreePresent?: boolean | null;
  publishedBranch?: string | null;
  prUrl?: string | null;
  prState?: "open" | "merged" | "closed" | null;
  promotionState?: string | null;
}): WorkbenchLifecycleAction[] {
  if (input.agentKind === "operational") return [];

  return deriveWorkbenchLifecycleActions({
    runKind: input.runKind,
    runStatus: input.runStatus as WorkbenchRunStatus,
    scratchDialogStatus: input.dialogStatus,
    hasWorkspace: input.hasWorkspace,
    workspaceRemoved: input.removedAt !== null,
    workspaceArchived: input.archivedBranch !== null,
    claimOwnerUserId: input.claimOwnerUserId,
    viewerUserId: input.viewerUserId,
    worktreePresent: input.worktreePresent,
    publishedBranch: input.publishedBranch,
    prUrl: input.prUrl,
    prState: input.prState,
    promotionState: input.promotionState,
  })
    .filter((action) => action.enabled)
    .map((action) => action.id);
}

// ADR-181 D14: presence for one page of rows — only rows whose workspace row is
// not removed are stat'ed (a removed row is not usable whatever the disk says).
export async function presenceForRows(
  rows: readonly {
    worktreePath: string | null;
    removedAt: Date | null;
  }[],
): Promise<Map<string, boolean>> {
  return worktreePresence(
    rows
      .filter((row) => row.removedAt === null && row.worktreePath !== null)
      .map((row) => row.worktreePath as string),
  );
}

const ACCENTS: readonly (1 | 2 | 3 | 4)[] = [1, 3, 2, 4];

export async function getPortfolio(
  userId: string,
  globalRole: GlobalRole,
): Promise<Portfolio> {
  const now = new Date();
  const client = db();

  const visibleProjectIds = await getVisibleProjectIds(userId, globalRole);
  const visibleProjects =
    visibleProjectIds.length === 0
      ? []
      : await client
          .select()
          .from(projects)
          .where(inArray(projects.id, visibleProjectIds))
          .orderBy(projects.createdAt);

  if (visibleProjects.length === 0) {
    return {
      onboarding: derivePortfolioOnboarding({
        enabledFlowCount: 0,
        taskFlowRunCount: 0,
        visibleProjectCount: 0,
      }),
      projects: [],
      totalActiveWorkspaces: 0,
    };
  }

  const projectIds = visibleProjects.map((p) => p.id);

  const [
    activeExecutions,
    memberRows,
    flowCountRows,
    taskFlowRunRows,
    backlogRows,
    activeRunRows,
    recentMergeRows,
    assignmentNeedRows,
    legacyNeedRows,
  ] = await Promise.all([
    getActiveAgentExecutions(client, projectIds),
    client
      .select({
        projectId: projectMembers.projectId,
        role: projectMembers.role,
        name: users.name,
        email: users.email,
      })
      .from(projectMembers)
      .innerJoin(users, eq(users.id, projectMembers.userId))
      .where(inArray(projectMembers.projectId, projectIds)),

    client
      .select({ projectId: flows.projectId, value: count() })
      .from(flows)
      .where(inArray(flows.projectId, projectIds))
      .groupBy(flows.projectId),

    client
      .select({ value: count() })
      .from(runs)
      .where(
        and(
          inArray(runs.projectId, projectIds),
          sql`((${runs.executionRole} = 'primary' AND ${runs.primaryAttemptNumber} IS NOT NULL) OR (${runs.executionRole} IS NULL AND ${runs.runKind} = 'flow'))`,
          isNotNull(runs.taskId),
        ),
      ),

    client
      .select({ projectId: tasks.projectId, value: count() })
      .from(tasks)
      .where(
        and(
          inArray(tasks.projectId, projectIds),
          eq(tasks.status, "Backlog"),
          sql`(${tasks.qualificationMode} <> 'execution_child' AND (${tasks.flowId} IS NOT NULL OR ${tasks.assignedAgentLinkId} IS NOT NULL OR ${acceptedBacklogPredicate()}))`,
        ),
      )
      .groupBy(tasks.projectId),

    // Working copies require their retained workspace record.
    client
      .select({
        runId: runs.id,
        projectId: runs.projectId,
        status: runs.status,
        runKind: runs.runKind,
        agentKind: runs.agentKind,
        agentId: runs.agentId,
        triggerSource: runs.triggerSource,
        acpSessionId: activeSessionAcpSessionId(runs.id),
        capabilityAgent: activeSessionCapabilityAgent(runs.id),
        runnerSnapshot: activeSessionRunnerSnapshot(runs.id),
        workspaceId: workspaces.id,
        branch: workspaces.branch,
        worktreePath: workspaces.worktreePath,
        archivedBranch: workspaces.archivedBranch,
        removedAt: workspaces.removedAt,
        publishedBranch: workspaces.publishedBranch,
        prUrl: workspaces.prUrl,
        promotionState: workspaces.promotionState,
        promotionLane: workspaces.promotionLane,
        prState: workspaces.prState,
        prHasConflicts: workspaces.prHasConflicts,
        startedAt: runs.startedAt,
        scratchDialogStatus: scratchRuns.dialogStatus,
      })
      .from(runs)
      .innerJoin(workspaces, eq(workspaces.runId, runs.id))
      .leftJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
      .where(
        and(
          inArray(runs.projectId, projectIds),
          inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
          operationalActiveWorkspacePredicate(),
          isNull(workspaces.removedAt),
          scratchRunVisibleSql(userId),
        ),
      )
      .orderBy(desc(runs.startedAt)),

    client
      .select({
        runId: runs.id,
        projectId: runs.projectId,
        capabilityAgent: activeSessionCapabilityAgent(runs.id),
        runnerSnapshot: activeSessionRunnerSnapshot(runs.id),
        branch: workspaces.branch,
        endedAt: runs.endedAt,
      })
      .from(runs)
      .innerJoin(workspaces, eq(workspaces.runId, runs.id))
      .leftJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
      .where(
        and(
          inArray(runs.projectId, projectIds),
          eq(runs.status, "Done"),
          sql`${runs.agentKind} IS DISTINCT FROM 'operational'`,
          isNull(workspaces.removedAt),
          scratchRunVisibleSql(userId),
        ),
      )
      .orderBy(desc(runs.endedAt)),

    client
      .select({
        projectId: assignments.projectId,
        runId: runs.id,
        prompt: assignments.title,
        kind: hitlRequests.kind,
        storedResponse: sql`CASE WHEN ${hitlRequests.kind} = 'budget_breach' THEN ${hitlRequests.response} END`,
        nativeKnowledge: runDisclosureGovernedSql(runs),
        capabilityAgent: activeSessionCapabilityAgent(runs.id),
        runnerSnapshot: activeSessionRunnerSnapshot(runs.id),
        branch: workspaces.branch,
        createdAt: assignments.createdAt,
        runStatus: runs.status,
      })
      .from(assignments)
      .innerJoin(runs, eq(runs.id, assignments.runId))
      .leftJoin(hitlRequests, and(
        eq(hitlRequests.id, assignments.hitlRequestId),
        eq(hitlRequests.runId, runs.id),
      ))
      .innerJoin(workspaces, eq(workspaces.runId, runs.id))
      .where(
        and(
          inArray(assignments.projectId, projectIds),
          inArray(assignments.status, ["open", "claimed"]),
          or(
            isNull(assignments.hitlRequestId),
            and(isNotNull(hitlRequests.id), visibleFlowNodeQuestion(), visibleScratchQuestion(userId)),
          ),
          inArray(runs.status, [...ACTIONABLE_ASSIGNMENT_RUN_STATUSES]),
          isNull(workspaces.removedAt),
          runIdVisibleToViewerSql(runs.id, userId),
        ),
      )
      .orderBy(desc(assignments.createdAt)),

    client
      .select({
        projectId: runs.projectId,
        runId: runs.id,
        kind: hitlRequests.kind,
        prompt: hitlRequests.prompt,
        nativeKnowledge: runDisclosureGovernedSql(runs),
        storedResponse: hitlRequests.response,
        capabilityAgent: activeSessionCapabilityAgent(runs.id),
        runnerSnapshot: activeSessionRunnerSnapshot(runs.id),
        branch: workspaces.branch,
        createdAt: hitlRequests.createdAt,
        runStatus: runs.status,
      })
      .from(hitlRequests)
      .innerJoin(runs, eq(runs.id, hitlRequests.runId))
      .innerJoin(workspaces, eq(workspaces.runId, runs.id))
      .where(
        and(
          inArray(runs.projectId, projectIds),
          inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
          isNull(hitlRequests.respondedAt),
          visibleFlowNodeQuestion(),
          visibleScratchQuestion(userId),
          isNull(workspaces.removedAt),
          runIdVisibleToViewerSql(runs.id, userId),
        ),
      )
      .orderBy(desc(hitlRequests.createdAt)),
  ]);

  const defaultAgentRows = await client
    .select({
      agent: platformAcpRunners.capabilityAgent,
      id: platformAcpRunners.id,
    })
    .from(platformAcpRunners);
  const [onboardingFlowRows, hasReadyRunner, capabilityRefs] =
    await Promise.all([
      client
        .select({
          projectId: flows.projectId,
          enabledRevisionId: flows.enabledRevisionId,
          enablementState: flows.enablementState,
          runnerUnavailable: declaredFlowRunnerUnavailable(flows.id),
          trustStatus: flows.trustStatus,
          engineMax: flowRevisions.engineMax,
          engineMin: flowRevisions.engineMin,
          manifest: flowRevisions.manifest,
          packageStatus: flowRevisions.packageStatus,
          schemaVersion: flowRevisions.schemaVersion,
          setupStatus: flowRevisions.setupStatus,
          execTrust: flowRevisions.execTrust,
        })
        .from(flows)
        .leftJoin(flowRevisions, eq(flowRevisions.id, flows.enabledRevisionId))
        .where(inArray(flows.projectId, projectIds)),
      hasReadyPlatformRunner(client),
      readProjectCapabilityRefs(client, projectIds),
    ]);
  const placementByProject = new Map(visibleProjects.map((project) => [project.id, project]));
  const launchableFlowCount = onboardingFlowRows.filter((flow) =>
    isProjectFlowLaunchable({
      projectId: flow.projectId,
      placementPolicy: placementByProject.get(flow.projectId),
      enabledRevisionId: flow.enabledRevisionId,
      enablementState: flow.enablementState,
      hasReadyRunner: hasReadyRunner && !flow.runnerUnavailable,
      capabilityRefs: capabilityRefs.get(flow.projectId),
      revision: flow.enabledRevisionId
        ? {
            engineMax: flow.engineMax,
            engineMin: flow.engineMin,
            manifest: flow.manifest,
            packageStatus: flow.packageStatus ?? "",
            schemaVersion: flow.schemaVersion ?? 0,
            setupStatus: flow.setupStatus ?? "",
            execTrust: flow.execTrust,
          }
        : null,
      trustStatus: flow.trustStatus,
    }),
  ).length;

  const defaultRunnerByProject = new Map<string, string | null>();

  for (const p of visibleProjects) {
    defaultRunnerByProject.set(p.id, p.defaultRunnerId ?? null);
  }
  const agentByRunnerId = new Map<string, AgentRole>();

  for (const row of defaultAgentRows) {
    agentByRunnerId.set(row.id, row.agent as AgentRole);
  }

  const membersByProject = new Map<string, PortfolioMember[]>();

  for (const row of memberRows) {
    const list = membersByProject.get(row.projectId) ?? [];
    const role = row.role as ProjectRole;

    list.push({
      initials: initialsOf(row.name, row.email),
      name: row.name ?? row.email ?? "?",
      role,
      isAdmin: role === "owner" || role === "admin",
    });
    membersByProject.set(row.projectId, list);
  }

  const flowsCountByProject = new Map<string, number>();

  for (const row of flowCountRows) {
    flowsCountByProject.set(row.projectId, Number(row.value));
  }

  const backlogByProject = new Map<string, number>();

  for (const row of backlogRows) {
    backlogByProject.set(row.projectId, Number(row.value));
  }

  // T16 (M15, ADR-048): the unified readiness state per active run, replacing
  // the M16 externalGatePending boolean, via the shared computeReadinessByRun
  // (readiness-batch) — the same classifier the board and project pages use,
  // no per-run getRunReadiness call, no N+1.
  const activeRunIds = activeRunRows.map((r) => r.runId);
  const readinessByRun = await computeReadinessByRun(client, activeRunIds);

  const workspacesByProject = new Map<string, PortfolioWorkspace[]>();
  const presence = await presenceForRows(activeRunRows);

  for (const row of activeRunRows) {
    // The query filters by inArray(runs.projectId, projectIds), so a
    // project-less local-package run (ADR-097) never appears; the guard narrows
    // the now-nullable column and is a defensive skip if one ever slips through.
    if (!row.projectId) continue;
    const projectId = row.projectId;
    const list = workspacesByProject.get(projectId) ?? [];

    // A claimed run is human-driven, not agent-driven — surface the `dev` pill
    // instead of the run's executor agent (mirrors lib/board.ts takeover cards).
    const agent: AgentRole | null =
      row.status === "HumanWorking"
        ? "dev"
        : runnerAgentFromFields({
            capabilityAgent: row.capabilityAgent,
            runnerSnapshot: row.runnerSnapshot,
            context: row.runId,
          });

    list.push({
      runId: row.runId,
      runKind: row.runKind as RunKind,
      branch: row.branch ?? row.agentId ?? "—",
      agentId: row.agentId ?? null,
      triggerSource: row.triggerSource ?? null,
      agent,
      status: runStatusToWorkspace(row.status),
      time: relativeTime(row.startedAt, now),
      href:
        row.runKind === "scratch"
          ? `/scratch-runs/${row.runId}`
          : `/runs/${row.runId}`,
      scratchDialogStatus:
        row.scratchDialogStatus as ScratchDialogStatus | null,
      scratchAction: scratchActionForWorkspace({
        runKind: row.runKind as RunKind,
        runStatus: row.status,
        dialogStatus: row.scratchDialogStatus as ScratchDialogStatus | null,
        acpSessionId: row.acpSessionId,
      }),
      lifecycleActions: lifecycleActionsForWorkspace({
        agentKind: row.agentKind,
        runKind: row.runKind as RunKind,
        runStatus: row.status,
        dialogStatus: row.scratchDialogStatus as ScratchDialogStatus | null,
        hasWorkspace: Boolean(row.workspaceId),
        removedAt: row.removedAt,
        archivedBranch: row.archivedBranch,
        claimOwnerUserId: null,
        viewerUserId: null,
        worktreePresent: row.worktreePath
          ? row.worktreePath !== null && presence.get(row.worktreePath) === true
          : null,
        publishedBranch: row.workspaceId ? row.publishedBranch : undefined,
        prUrl: row.workspaceId ? row.prUrl : undefined,
        prState: row.prState ?? null,
        promotionState: row.promotionState,
      }),
      // ACTIVE_RUN_STATUSES excludes Done/Abandoned, so every workspace here is
      // non-terminal; a run with no gates/artifacts rolls up to "ready".
      readiness: readinessByRun.get(row.runId) ?? "ready",
      autoPromotedLane: row.promotionLane ?? null,
      prState: row.prState ?? null,
      prHasConflicts: row.prHasConflicts ?? null,
    });
    workspacesByProject.set(projectId, list);
  }

  const mergesByProject = new Map<string, PortfolioRecentMerge[]>();

  for (const row of recentMergeRows) {
    // Project-scoped query (inArray projectIds) ⇒ non-null; defensive narrow.
    if (!row.projectId || !row.branch) continue;
    const projectId = row.projectId;
    const list = mergesByProject.get(projectId) ?? [];

    if (list.length >= 2) continue;
    list.push({
      branch: row.branch,
      agent: runnerAgentFromFields({
        capabilityAgent: row.capabilityAgent,
        runnerSnapshot: row.runnerSnapshot,
        context: row.runId,
      }),
      time: row.endedAt ? relativeTime(row.endedAt, now) : "—",
    });
    mergesByProject.set(projectId, list);
  }

  const needCountByProject = new Map<string, number>();
  const firstNeedByProject = new Map<string, PortfolioNeed>();
  const needRows = assignmentNeedRows.filter(({ kind, storedResponse }) =>
    kind === null || isInboxVisibleHitlRow({ kind, storedResponse }),
  );
  const assignmentNeedRunIds = new Set(needRows.map((row) => row.runId));
  const recipient = { kind: "user" as const, userId };
  const readableNeeds = await readableKnowledgeRunIds(
    client,
    recipient,
    [...needRows, ...legacyNeedRows]
      .filter((row) => row.nativeKnowledge)
      .map((row) => row.runId),
  );
  const effectiveNeedRows = [
    ...needRows,
    ...legacyNeedRows.filter(
      (row) =>
        !assignmentNeedRunIds.has(row.runId) && isInboxVisibleHitlRow(row),
    ),
  ].filter((row) => !row.nativeKnowledge || readableNeeds.has(row.runId));

  for (const row of effectiveNeedRows) {
    // Project-scoped query (inArray projectIds) ⇒ non-null; defensive narrow.
    if (!row.projectId) continue;
    const projectId = row.projectId;

    needCountByProject.set(
      projectId,
      (needCountByProject.get(projectId) ?? 0) + 1,
    );
    if (!firstNeedByProject.has(projectId)) {
      firstNeedByProject.set(projectId, {
        runId: row.runId,
        prompt: row.prompt,
        agent:
          row.runStatus === "HumanWorking"
            ? "dev"
            : runnerAgentFromFields({
                capabilityAgent: row.capabilityAgent,
                runnerSnapshot: row.runnerSnapshot,
                context: row.runId,
              }),
        branch: row.branch ?? "",
      });
    }
  }

  let totalActiveWorkspaces = 0;

  const enriched: PortfolioProject[] = visibleProjects.map((p, idx) => {
    const members = membersByProject.get(p.id) ?? [];
    const humansCount = members.length;
    const activeWorkspaces = workspacesByProject.get(p.id) ?? [];
    const agentSet = new Set<AgentRole>();

    for (const ws of activeWorkspaces) {
      if (ws.agent && ws.agent !== "dev") agentSet.add(ws.agent);
    }
    const agents = [...agentSet];
    const defaultRunnerId = defaultRunnerByProject.get(p.id) ?? null;
    const defaultAgent = defaultRunnerId
      ? (agentByRunnerId.get(defaultRunnerId) ?? null)
      : null;
    const pendingHitlCount = needCountByProject.get(p.id) ?? 0;

    totalActiveWorkspaces += activeWorkspaces.length;

    return {
      id: p.id,
      slug: p.slug,
      name: p.name,
      accent: ACCENTS[idx % ACCENTS.length],
      status: activeWorkspaces.some((ws) => ws.status === "running")
        ? "running"
        : "idle",
      defaultAgent,
      flowsCount: flowsCountByProject.get(p.id) ?? 0,
      backlogCount: backlogByProject.get(p.id) ?? 0,
      pendingHitlCount,
      humansCount,
      agentsCount: agents.length,
      members,
      agents,
      activeWorkspaces,
      activeExecutions: activeExecutions.filter(
        (run) => run.projectId === p.id,
      ),
      recentMerges: mergesByProject.get(p.id) ?? [],
      need: firstNeedByProject.get(p.id) ?? null,
      configPersistence: {
        exportState: "unverified",
        observedAt: null,
        exportRevision: p.configExportRevision.toString(),
      },
    };
  });

  await assertRunsKnowledgeDisclosure(
    client,
    recipient,
    effectiveNeedRows
      .filter((row) => row.nativeKnowledge)
      .map((row) => row.runId),
  );

  log.debug(
    {
      surface: "portfolio",
      viewerId: userId,
      returnedCount: totalActiveWorkspaces,
    },
    "portfolio read model filtered",
  );

  return {
    onboarding: derivePortfolioOnboarding({
      enabledFlowCount: launchableFlowCount,
      taskFlowRunCount: Number(taskFlowRunRows[0]?.value ?? 0),
      visibleProjectCount: visibleProjects.length,
    }),
    projects: enriched,
    totalActiveWorkspaces,
  };
}

export interface RailWorkspaceData {
  name: string;
  meta: string;
  status: WorkspaceStatus;
  time: string;
  href?: string;
}

export type RailWorkspaceTone =
  "running" | "waiting" | "needs" | "human" | "review" | "crashed";

export type RailTtlState = "active" | "warning" | "due";

// Runner detail for the rail row's runner info chip tooltip
// (agent · model · adapter · provider). Parsed null-safe from
// runs.runner_snapshot — a missing snapshot yields null and the chip hides.
// Never carries the snapshot id, argv, or secret refs.
export interface RailRunnerDetail {
  agent: string;
  model: string;
  adapter: string;
  provider: string;
}

export interface RailWorkspaceRow {
  runId: string;
  runKind: RunKind;
  name: string;
  branch: string;
  executorLabel: string;
  launchedBy: string | null;
  statusLabel: string;
  waitCondition?: OpenWaitLabel;
  statusTone: RailWorkspaceTone;
  // ADR-209: why this Run is in the rail (rows and counter share one rule).
  attentionReason: ActiveAttentionReason;
  time: string;
  href: string;
  latestActivityAt: Date;
  // M19 Phase 5: GC TTL projection for the left-rail removal-countdown badge.
  // Derived from deriveTtlInfo — DTO-only enums/booleans/Date, never raw
  // session ids or worktree paths.
  ttlState: RailTtlState;
  effectiveRemovalAt: Date | null;
  archived: boolean;
  pruned: boolean;
  lifecycleActions: WorkbenchLifecycleAction[];
  // Active-workspaces redesign: ticket-derived identity + linked flow/issue
  // chips + runner tooltip. All null-safe: no task hides the issue chip and
  // falls the name back to the branch, no flow hides the flow chip, no runner
  // snapshot hides the runner chip.
  flowRefLabel: string | null;
  flowVersion: string | null;
  taskKey: string | null;
  taskNumber: number | null;
  issueHref: string | null;
  runnerDetail: RailRunnerDetail | null;
}

export interface RailWorkspaceGroup {
  projectId: string;
  projectSlug: string;
  projectName: string;
  activeCount: number;
  latestActivityAt: Date;
  launchHref: string;
  workspaces: RailWorkspaceRow[];
}

function railStatus(input: {
  runStatus: string;
  runKind: RunKind;
  scratchDialogStatus: ScratchDialogStatus | null;
}): { label: string; tone: RailWorkspaceTone } {
  if (
    input.runKind === "scratch" &&
    input.scratchDialogStatus === "WaitingForUser"
  ) {
    return { label: "WaitingForUser", tone: "waiting" };
  }
  if (input.runStatus === "HumanWorking") {
    return { label: "HumanWorking", tone: "human" };
  }
  if (
    input.runStatus === "NeedsInput" ||
    input.runStatus === "NeedsInputIdle"
  ) {
    return { label: input.runStatus, tone: "needs" };
  }
  if (input.runStatus === "Review") return { label: "Review", tone: "review" };
  if (input.runStatus === "Crashed") {
    return { label: "Crashed", tone: "crashed" };
  }
  // ADR-181 D14: a listed Failed workbench reads as a failure; it owes a git
  // decision, not an answer, so it stays out of the rail's attention labels.
  if (input.runStatus === "Failed") return { label: "Failed", tone: "crashed" };
  // M19 Phase 5: terminal workspaces awaiting GC surface their own (dimmed)
  // status so they read as "winding down", not "Running".
  if (input.runStatus === "Abandoned" || input.runStatus === "Done") {
    return { label: input.runStatus, tone: "review" };
  }

  return { label: "Running", tone: "running" };
}

function executorDisplay(row: {
  capabilityAgent: string | null;
  runnerSnapshot: {
    id: string;
    capabilityAgent: string;
    model: string;
    adapter: string;
    providerKind: string;
    permissionPolicy: string;
  } | null;
  runId: string;
}): string {
  const agent = runnerAgentFromFields({
    capabilityAgent: row.capabilityAgent,
    runnerSnapshot: row.runnerSnapshot,
    context: row.runId,
  });
  const ref = row.runnerSnapshot?.id ?? null;
  const model = row.runnerSnapshot?.model ?? null;

  // Display-only, same contract as `runnerAgentFromFields`: a session row
  // persisted without its runner leaves this label unresolvable, and one
  // incomplete column must not 500 the rail. Each part degrades on its own so
  // a partially-populated snapshot still shows what it does know.
  const parts = [ref, agent, model].filter((part) => part !== null);

  return parts.length > 0 ? parts.join(" · ") : "—";
}

function creatorDisplay(
  row: { name: string | null; email: string | null } | undefined,
): string | null {
  if (!row) return null;

  return row.name ?? row.email ?? null;
}

// Ticket-derived display name for flow / agent runs: `KEY-N title`, or `KEY-N`
// when the task has no title. Returns null when the run resolves no task (the
// caller then falls the name back to the branch).
function ticketName(
  taskKey: string,
  taskNumber: number | null,
  title: string | null,
): string | null {
  if (taskNumber === null) return null;

  const key = `${taskKey}-${taskNumber}`;

  return title ? `${key} ${title}` : key;
}

export async function getRailWorkspaceGroups(
  userId: string,
  globalRole: GlobalRole,
): Promise<RailWorkspaceGroup[]> {
  const now = new Date();
  const client = db();

  const base = client
    .select({
      workspaceId: workspaces.id,
      branch: workspaces.branch,
      projectId: projects.id,
      slug: projects.slug,
      projectName: projects.name,
      taskKey: projects.taskKey,
      capabilityAgent: activeSessionCapabilityAgent(runs.id),
      runnerSnapshot: activeSessionRunnerSnapshot(runs.id),
      status: runs.status,
      runKind: runs.runKind,
      agentKind: runs.agentKind,
      createdByUserId: runs.createdByUserId,
      startedAt: runs.startedAt,
      endedAt: runs.endedAt,
      runId: runs.id,
      flowVersion: runs.flowVersion,
      flowRefId: flows.flowRefId,
      taskNumber: tasks.number,
      taskTitle: tasks.title,
      scratchName: scratchRuns.name,
      scratchDialogStatus: scratchRuns.dialogStatus,
      scratchCreatedByUserId: scratchRuns.createdByUserId,
      scheduledRemovalAt: workspaces.scheduledRemovalAt,
      archivedBranch: workspaces.archivedBranch,
      removedAt: workspaces.removedAt,
      worktreePath: workspaces.worktreePath,
      publishedBranch: workspaces.publishedBranch,
      prUrl: workspaces.prUrl,
      prState: workspaces.prState,
      promotionState: workspaces.promotionState,
      taskOpen: taskOpenSql,
      newestAttempt: newestAttemptSql,
    })
    .from(runs)
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .innerJoin(workspaces, eq(workspaces.runId, runs.id))
    .leftJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    // The run's task is runs.task_id (flow/agent) or scratch_runs.linked_task_id
    // (scratch) — coalesce so exactly one task row can match (single FK each side).
    .leftJoin(
      tasks,
      eq(tasks.id, sql`coalesce(${runs.taskId}, ${scratchRuns.linkedTaskId})`),
    )
    .leftJoin(flows, eq(flows.id, runs.flowId));

  // ADR-209: Rail = Runs that need someone. Finished work (Done/Abandoned, a
  // superseded or closed-task failure) leaves it and stays reachable from the
  // project's retained surface, the task history and /runs.
  const railFilter = and(
    sql`NOT ((${runs.runKind}='agent' OR (${runs.runKind}='flow' AND ${runs.sourceAgentId} IS NOT NULL)) AND ${runs.status} IN ${ACTIVE_AGENT_RUN_STATUSES})`,
    operationalActiveWorkspacePredicate(),
    activeAttentionPredicate(),
    isNull(workspaces.removedAt),
    scratchRunVisibleSql(userId),
  );

  const rows =
    globalRole === "admin"
      ? await base.where(railFilter).orderBy(desc(runs.startedAt))
      : await base
          .innerJoin(
            projectMembers,
            and(
              eq(projectMembers.projectId, runs.projectId),
              eq(projectMembers.userId, userId),
            ),
          )
          .where(railFilter)
          .orderBy(desc(runs.startedAt));

  const creatorIds = [
    ...new Set(
      rows
        .map((row) => row.createdByUserId ?? row.scratchCreatedByUserId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const creatorRows =
    creatorIds.length > 0
      ? await client
          .select({ id: users.id, name: users.name, email: users.email })
          .from(users)
          .where(inArray(users.id, creatorIds))
      : [];
  const creators = new Map(creatorRows.map((row) => [row.id, row]));
  const groups = new Map<string, RailWorkspaceGroup>();
  const nowMs = now.getTime();
  const ageDays = gcAgeDays();
  const warningDays = gcWarningDays();
  const [presence, waitConditions] = await Promise.all([
    presenceForRows(rows),
    getOpenWaitLabels(
      client,
      rows.flatMap((row) => (row.status === "Waiting" ? [row.runId] : [])),
    ),
  ]);

  for (const row of rows) {
    const status = railStatus({
      runStatus: row.status,
      runKind: row.runKind as RunKind,
      scratchDialogStatus:
        row.scratchDialogStatus as ScratchDialogStatus | null,
    });
    const ttl = deriveTtlInfo({
      status: row.status,
      endedAt: row.endedAt,
      scheduledRemovalAt: row.scheduledRemovalAt,
      archivedBranch: row.archivedBranch,
      removedAt: row.removedAt,
      nowMs,
      ageDays,
      warningDays,
    });
    const creatorId = row.createdByUserId ?? row.scratchCreatedByUserId;
    const ticket = ticketName(row.taskKey, row.taskNumber, row.taskTitle);
    const hasTask = row.taskNumber !== null;
    const runnerDetail: RailRunnerDetail | null = row.runnerSnapshot
      ? {
          agent: row.runnerSnapshot.capabilityAgent,
          model: row.runnerSnapshot.model,
          adapter: row.runnerSnapshot.adapter,
          provider: row.runnerSnapshot.providerKind,
        }
      : null;
    const waitCondition = waitConditions.get(row.runId);
    const workspace: RailWorkspaceRow = {
      runId: row.runId,
      runKind: row.runKind as RunKind,
      name: row.scratchName ?? ticket ?? row.branch ?? row.runId,
      branch: row.branch ?? "",
      executorLabel: executorDisplay(row),
      launchedBy: creatorDisplay(
        creatorId ? creators.get(creatorId) : undefined,
      ),
      statusLabel: status.label,
      ...(waitCondition ? { waitCondition } : {}),
      statusTone: status.tone,
      // Non-null by the predicate above; the classifier is its TS twin.
      attentionReason: activeAttentionReason(row.status, {
        taskOpen: row.taskOpen,
        newestAttempt: row.newestAttempt,
      })!,
      time: relativeTime(row.startedAt, now),
      href:
        row.runKind === "scratch"
          ? `/scratch-runs/${row.runId}`
          : `/runs/${row.runId}`,
      latestActivityAt: row.startedAt,
      ttlState: ttl.ttlState,
      effectiveRemovalAt: ttl.effectiveRemovalAt,
      archived: ttl.archived,
      pruned: ttl.pruned,
      lifecycleActions: lifecycleActionsForWorkspace({
        agentKind: row.agentKind,
        runKind: row.runKind as RunKind,
        runStatus: row.status,
        dialogStatus: row.scratchDialogStatus as ScratchDialogStatus | null,
        hasWorkspace: Boolean(row.workspaceId),
        removedAt: row.removedAt,
        archivedBranch: row.archivedBranch,
        claimOwnerUserId: null,
        viewerUserId: null,
        worktreePresent:
          row.worktreePath !== null && presence.get(row.worktreePath) === true,
        publishedBranch: row.publishedBranch,
        prUrl: row.prUrl,
        prState: row.prState ?? null,
        promotionState: row.promotionState,
      }),
      flowRefLabel: row.flowRefId ?? null,
      flowVersion: row.flowRefId !== null ? row.flowVersion : null,
      taskKey: hasTask ? row.taskKey : null,
      taskNumber: row.taskNumber,
      issueHref: hasTask
        ? `/projects/${row.slug}/tasks/${row.taskNumber}`
        : null,
      runnerDetail,
    };
    const group =
      groups.get(row.projectId) ??
      ({
        projectId: row.projectId,
        projectSlug: row.slug,
        projectName: row.projectName,
        activeCount: 0,
        latestActivityAt: row.startedAt,
        launchHref: `/scratch-runs/new?projectId=${row.projectId}`,
        workspaces: [],
      } satisfies RailWorkspaceGroup);

    group.workspaces.push(workspace);
    group.activeCount += 1;
    if (row.startedAt > group.latestActivityAt) {
      group.latestActivityAt = row.startedAt;
    }
    groups.set(row.projectId, group);
  }

  const result = [...groups.values()]
    .map((group) => ({
      ...group,
      workspaces: group.workspaces.sort(
        (a, b) => b.latestActivityAt.getTime() - a.latestActivityAt.getTime(),
      ),
    }))
    .sort((a, b) => {
      const timeDiff =
        b.latestActivityAt.getTime() - a.latestActivityAt.getTime();

      return timeDiff === 0
        ? a.projectName.localeCompare(b.projectName)
        : timeDiff;
    });

  log.debug(
    {
      surface: "rail_workspace_groups",
      viewerId: userId,
      returnedCount: result.reduce((sum, g) => sum + g.workspaces.length, 0),
    },
    "rail workspace groups filtered",
  );

  return result;
}

export async function getRailWorkspaces(
  userId: string,
  globalRole: GlobalRole,
): Promise<RailWorkspaceData[]> {
  const groups = await getRailWorkspaceGroups(userId, globalRole);

  return groups.flatMap((group) =>
    group.workspaces.map((row) => ({
      name: row.name,
      meta: `${group.projectSlug} · ${row.runKind === "scratch" ? "scratch" : row.executorLabel}`,
      status: runStatusToWorkspace(row.statusLabel),
      time: row.time,
      href: row.href,
    })),
  );
}

export type CrossProjectHitlItem = HitlItem &
  (ProjectHitlOwner | CompanyHitlOwner);

type CompanyHitlOwner = {
  companyId: string;
  projectId: null;
  projectSlug: null;
  projectName: null;
  taskId: null;
};

type ProjectHitlOwner = {
  projectId: string;
  projectSlug: string;
  projectName: string;
  // ADR-169 ATN-04 filters the decision queue on the owning task, and a
  // non-`agent_question` HITL row carries a NULL `task_id` by check constraint —
  // so the task is the RUN's, and the id has to ride out here to be filtered on.
  taskId: string | null;
};

export interface CrossProjectHitlInbox {
  items: CrossProjectHitlItem[];
  count: number;
}

const CRITICALITY_RANK: Record<string, number> = {
  critical: 3,
  high: 2,
  medium: 1,
  low: 0,
};

function critRank(c: string | null): number {
  return c !== null ? (CRITICALITY_RANK[c] ?? -1) : -1;
}

/**
 * An explicit project allow-list, INTERSECTED with the reader's visibility and
 * never widening it.
 *
 * It exists so the decision queue's four sources all take the same resolved
 * set. The three list helpers beside this one accept a project array as their
 * first argument; this one resolving its own — wider — set instead is what made
 * a project-scoped `decisions` count report every other project's HITL, and
 * what made a viewer's count include projects they cannot act in. Callers that
 * want the reader's whole inbox pass nothing, exactly as before.
 */
export interface CrossProjectHitlScope {
  recipient?: KnowledgeRecipient;
  scratchAuthorId?: string | null;
  projectIds?: readonly string[];
  /** Explicit project scopes never implicitly widen to company-owned work. */
  companyIds?: readonly string[];
  /** The decisions queue excludes Flow answers already awaiting delivery. */
  flowQuestionState?: "awaiting_answer";
}

export async function getCrossProjectHitlInbox(
  userId: string,
  globalRole: GlobalRole,
  scope: CrossProjectHitlScope = {},
  client: NodePgDatabase<typeof schema> = db(),
): Promise<CrossProjectHitlInbox> {
  const now = new Date();

  const allVisibleIds = await getVisibleProjectIds(userId, globalRole, client);
  const allowed = scope.projectIds;
  const visibleIds =
    allowed === undefined
      ? allVisibleIds
      : allVisibleIds.filter((id) => allowed.includes(id));
  const visibleProjects =
    visibleIds.length === 0
      ? []
      : await client
          .select({
            id: projects.id,
            slug: projects.slug,
            name: projects.name,
          })
          .from(projects)
          .where(inArray(projects.id, visibleIds));

  const projectIds = visibleProjects.map((p) => p.id);
  const recipient = scope.recipient ?? { kind: "user" as const, userId };
  const companyIds =
    scope.companyIds ??
    (scope.projectIds === undefined
      ? (
          await client
            .select({ id: schema.companies.id })
            .from(schema.companies)
        ).map((row) => row.id)
      : []);

  if (projectIds.length === 0 && companyIds.length === 0)
    return { items: [], count: 0 };

  const companyScope = and(
    companyIds.length === 0
      ? sql`false`
      : inArray(runs.companyId, [...companyIds]),
    inArray(runs.runKind, ["flow", "agent"]),
    or(
      ne(hitlRequests.kind, "agent_question"),
      and(
        eq(hitlRequests.activationState, "active"),
        isNotNull(hitlRequests.specialistAssignmentId),
        isNull(hitlRequests.supersededAt),
      ),
    ),
    companyRunOwnershipReadPolicy(),
    sql`EXISTS (SELECT 1 FROM company_grants authority
      WHERE authority.company_id=runs.company_id AND authority.principal_type='user'
        AND authority.principal_id=${userId} AND authority.action='assignments:read' AND authority.revoked_at IS NULL)`,
    sql`EXISTS (SELECT 1 FROM company_grants authority
      WHERE authority.company_id=runs.company_id AND authority.principal_type='user'
        AND authority.principal_id=${userId} AND authority.action='assignments:answer' AND authority.revoked_at IS NULL)`,
  );

  // One batched query: ordinary HITL rows follow their awaiting run; an active
  // task-bound agent question follows its own lifecycle because its source run
  // has already been terminalized before the Inbox assignment is activated.
  const rows = await client
    .select({
      hitlRequestId: hitlRequests.id,
      runId: hitlRequests.runId,
      nativeKnowledge: runDisclosureGovernedSql(runs),
      kind: hitlRequests.kind,
      prompt: hitlRequests.prompt,
      rawSchema: hitlRequests.schema,
      flowNodeAttemptId: hitlRequests.flowNodeAttemptId,
      scratchQuestionSource: hitlRequests.scratchQuestionSource,
      answerAttribution: hitlRequests.answerAttribution,
      additionalNote: hitlRequests.additionalNote,
      storedResponse: hitlRequests.response,
      responseIsNotNull: sql<boolean>`${hitlRequests.response} is not null`,
      humanConfidence: hitlRequests.humanConfidence,
      criticality: hitlRequests.criticality,
      createdAt: hitlRequests.createdAt,
      capabilityAgent: activeSessionCapabilityAgent(runs.id),
      runnerSnapshot: activeSessionRunnerSnapshot(runs.id),
      branch: sql<string>`coalesce(${workspaces.branch}, ${runs.agentId}, ${projects.mainBranch})`,
      flowRef: sql<string>`coalesce(${flows.flowRefId}, 'scratch')`,
      projectId: runs.projectId,
      companyId: runs.companyId,
      runKind: runs.runKind,
      agentKind: runs.agentKind,
      runStatus: runs.status,
      taskId: runs.taskId,
      agentId: runs.agentId,
      parentRunId: runs.parentRunId,
      agentWorkspace: runs.agentWorkspace,
      workspaceId: workspaces.id,
      workspaceRemovedAt: workspaces.removedAt,
      hostOwnedWorkspace: sql<boolean>`${workspaces.ownershipKind} IS NOT DISTINCT FROM 'host_owned'`,
      hasBranchContinuation: sql<boolean>`(${workspaces.branchDelivery}->>'continuationWitness') IS NOT NULL`,
      taskNumber: tasks.number,
      taskKey: projects.taskKey,
      taskTitle: tasks.title,
      stepId: hitlRequests.stepId,
      flowRevisionId: runs.flowRevisionId,
      flowId: runs.flowId,
      assignedQuestionVersion: hitlRequests.assignedQuestionVersion,
      requestedDisposition: hitlRequests.requestedDisposition,
      chosenDisposition: hitlRequests.chosenDisposition,
      continuationOutcome: hitlRequests.continuationOutcome,
      continuationReason: hitlRequests.continuationReason,
      successorRunId: hitlRequests.successorRunId,
      respondedAt: hitlRequests.respondedAt,
    })
    .from(hitlRequests)
    .innerJoin(runs, eq(runs.id, hitlRequests.runId))
    .leftJoin(tasks, eq(tasks.id, runs.taskId))
    .leftJoin(projects, eq(projects.id, runs.projectId))
    .leftJoin(workspaces, eq(workspaces.runId, runs.id))
    .leftJoin(flows, eq(flows.id, runs.flowId))
    .where(
      and(
        or(
          projectIds.length === 0
            ? sql`false`
            : inArray(runs.projectId, projectIds),
          companyScope,
        ),
        or(
          isNull(hitlRequests.respondedAt),
          and(
            eq(hitlRequests.kind, "agent_question"),
            isNotNull(hitlRequests.assignedQuestionVersion),
            eq(hitlRequests.activationState, "active"),
            isNull(hitlRequests.supersededAt),
            eq(runs.status, "NeedsInputIdle"),
            inArray(hitlRequests.continuationOutcome, [
              "refused",
              "pending",
              "skipped",
              "queued",
            ]),
            sql`${hitlRequests.response}->'_agentResume' IS NULL`,
            sql`NOT EXISTS (
              SELECT 1 FROM hitl_requests newer_open
              WHERE newer_open.run_id = ${hitlRequests.runId}
                AND newer_open.responded_at IS NULL
                AND newer_open.superseded_at IS NULL
            )`,
          ),
        ),
        visibleFlowNodeQuestion(),
        runIdVisibleToViewerSql(runs.id, userId),
        visibleScratchQuestion(recipient.kind === "user" ? userId : scope.scratchAuthorId),
        scope.flowQuestionState === "awaiting_answer"
          ? isNull(hitlRequests.flowAnswerAcceptedAt)
          : undefined,
        or(
          inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
          and(
            eq(runs.status, "Running"),
            eq(hitlRequests.kind, "permission"),
            isNotNull(hitlRequests.response),
            isNull(hitlRequests.supersededAt),
          ),
          and(
            eq(hitlRequests.kind, "agent_question"),
            eq(hitlRequests.activationState, "active"),
            isNull(hitlRequests.supersededAt),
          ),
        ),
      ),
    )
    .orderBy(asc(hitlRequests.createdAt));

  const nativeIds = rows
    .filter((row) => row.nativeKnowledge)
    .map((row) => row.runId);
  const readable = await readableKnowledgeRunIds(client, recipient, nativeIds);
  const visibleRows = rows
    .filter((row) => !row.nativeKnowledge || readable.has(row.runId))
    .map(withProjectRunKind)
    .filter(isInboxVisibleHitlRow);

  if (visibleRows.length === 0) {
    return { items: [], count: 0 };
  }

  // Batched assignment + actor lookups (no N+1).
  const hitlIds = visibleRows.map((row) => row.hitlRequestId);
  const assignmentRows = await client
    .select()
    .from(assignments)
    .where(inArray(assignments.hitlRequestId, hitlIds));

  const actorIds = assignmentRows
    .map((a) => a.assigneeActorId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  const actorRows =
    actorIds.length > 0
      ? await client
          .select({
            id: actorIdentities.id,
            label: actorIdentities.label,
            userId: actorIdentities.userId,
          })
          .from(actorIdentities)
          .where(inArray(actorIdentities.id, actorIds))
      : [];

  const actorsById = new Map(actorRows.map((a) => [a.id, a]));
  const assignmentsByHitlId = new Map(
    assignmentRows.map((a) => [a.hitlRequestId, a]),
  );

  // Build project lookup for slug/name.
  const projectById = new Map(
    visibleProjects.map((p) => [p.id, { slug: p.slug, name: p.name }]),
  );

  const stagesByHitlId = await resolveStages(client, visibleRows);
  const nodeInterruptByHitlId = await resolveNodeInterruptMatrices(
    client,
    visibleRows,
  );
  const baseItems = mapRowsToHitlItems(
    visibleRows,
    assignmentsByHitlId,
    actorsById,
    stagesByHitlId,
    now,
    nodeInterruptByHitlId,
  );

  const items: CrossProjectHitlItem[] = await Promise.all(baseItems.map(async (base, idx) => {
    const row = visibleRows[idx];
    const projection = recipient.kind === "user"
      ? await projectSessionRunStructuredAsk(client, userId, row, row.rawSchema, row.storedResponse)
      : undefined;
    const item = { ...base, ...projection };

    if (row.projectId === null) {
      if (row.companyId === null)
        throw new MaisterError("CONFIG", "Inbox company ownership is missing");

      return {
        ...item,
        companyId: row.companyId,
        projectId: null,
        projectSlug: null,
        projectName: null,
        taskId: null,
      };
    }
    const projId = row.projectId;
    const proj = projectById.get(projId);

    if (!proj)
      throw new MaisterError(
        "CONFIG",
        "Inbox project ownership is unavailable",
      );

    return {
      ...item,
      projectId: projId,
      projectSlug: proj.slug,
      projectName: proj.name,
      taskId: visibleRows[idx].taskId ?? null,
    };
  }));

  // Sort: criticality DESC (critical>high>medium>low>null), then createdAt ASC (already asc from DB).
  items.sort((a, b) => {
    const rankDiff = critRank(b.criticality) - critRank(a.criticality);

    return rankDiff !== 0 ? rankDiff : 0; // createdAt order already preserved from DB
  });

  // `count` is the size of THIS inbox list — pending hitl_requests rows in
  // NeedsInput/NeedsInputIdle/Running (for a stored permission answer). It is intentionally narrower than
  // getPortfolio.totalNeeds (the actionable-ASSIGNMENT total, which also counts
  // HumanWorking/Review runs): the home "needs you" headline reflects
  // totalNeeds, while this `count` titles the HITL inbox block specifically.
  await client.transaction(async (tx) => {
    const owners = new Set(
      visibleRows
        .filter((row) => row.projectId === null)
        .map((row) => row.companyId),
    );

    for (const companyId of owners) {
      if (companyId === null)
        throw new MaisterError("CONFIG", "Inbox company ownership is missing");
      await authorizeCompanyUserAction(
        tx,
        userId,
        companyId,
        "assignments:read",
      );
      await authorizeCompanyUserAction(
        tx,
        userId,
        companyId,
        "assignments:answer",
      );
    }
    await assertRunsKnowledgeDisclosure(
      tx,
      recipient,
      visibleRows.filter((row) => row.nativeKnowledge).map((row) => row.runId),
    );
  });

  log.debug(
    {
      surface: "cross_project_hitl_inbox",
      viewerId: userId,
      returnedCount: items.length,
    },
    "cross-project hitl inbox filtered",
  );

  return { items, count: items.length };
}
