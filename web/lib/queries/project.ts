import "server-only";

import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { FlowYamlV1 } from "@/lib/config.schema";
import type { Project, RunKind, ScratchDialogStatus } from "@/lib/db/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import {
  and,
  asc,
  countDistinct,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { cache } from "react";
import pino from "pino";

import {
  getActiveAgentExecutions,
  type ActiveAgentExecution,
} from "@/lib/agents/activity-queries";
import { hasReadyPlatformRunner } from "@/lib/acp-runners/ready-runner";
import { enumerateRunnerSlots } from "@/lib/acp-runners/runner-slots";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { readProjectFlowSetupOwner } from "@/lib/execution-host/project-setup-owner";
import {
  declaredRunnerMappings,
  declaredFlowRunnerUnavailable,
} from "@/lib/acp-runners/declared-flow-runner";
import { readProjectCapabilityRefs } from "@/lib/flows/project-capability-refs";
import { isProjectFlowLaunchable } from "@/lib/flows/project-flow-launchability";
import {
  activeSessionAcpSessionId,
  activeSessionCapabilityAgent,
  activeSessionRunnerSnapshot,
} from "@/lib/runs/active-run-session";
import { deriveTtlInfo, type TtlInfo } from "@/lib/gc/ttl";
import { gcAgeDays, gcWarningDays } from "@/lib/instance-config";
import { computeReadinessByRun } from "@/lib/queries/readiness-batch";
import {
  ACTIVE_RUN_STATUSES,
  RETAINED_TTL_STATUSES,
  type PortfolioWorkspace,
  lifecycleActionsForWorkspace,
  presenceForRows,
  relativeTime,
  runStatusToWorkspace,
  scratchActionForWorkspace,
} from "@/lib/queries/portfolio";
import { runnerAgentFromFields } from "@/lib/queries/runner-agent";
import { operationalActiveWorkspacePredicate } from "@/lib/run-results/operational-visibility";
import {
  runIdVisibleToViewerSql,
  scratchRunVisibleSql,
} from "@/lib/scratch-runs/visibility";

const log = pino({
  name: "queries-project",
  level: process.env.LOG_LEVEL ?? "info",
});

const {
  flowRevisions,
  flowRunnerRemaps,
  flows,
  platformAcpRunners,
  platformRuntimeSettings,
  projectMembers,
  projects,
  runs,
  scratchRuns,
  taskLaunchIntents,
  tasks,
  users,
  workspaces,
} = schema;

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

export type ProjectAgent = AdapterId;

// ADR-112: one launchable flow projected for the `flow_list` discovery route.
// Explicit DTO — never the raw `flows` row. Mirrors `ExtFlowSummary`.
export interface ExtFlowSummary {
  id: string;
  ref: string;
  metadata?: {
    title?: string;
    summary?: string;
    route_when?: string;
    labels?: string[];
  };
}

// ADR-112: one enabled platform runner projected for the `runner_list`
// discovery route. Mirrors `ExtRunnerSummary`.
export interface ExtRunnerSummary {
  id: string;
  adapter: string;
  model: string;
  capabilityAgent: string;
  readinessStatus: "Unknown" | "Ready" | "NotReady";
}

export interface ProjectFlow {
  id: string;
  enabled?: boolean;
  launchable?: boolean;
  ref: string;
  source: string;
  version: string;
  stepCount: number;
}

export interface ProjectRunner {
  id: string;
  agent: ProjectAgent;
  label: string;
  readinessStatus: "Unknown" | "Ready" | "NotReady";
  enabled: boolean;
}

export interface ProjectFlowRunnerRemap {
  id: string;
  flowId: string | null;
  flowRef: string;
  flowRevisionId: string;
  slotKey: string;
  declaredRunnerId?: string;
  mappedRunnerId: string | null;
  status: "Pending" | "Mapped";
}

export interface ProjectMemberView {
  initials: string;
  name: string;
  isAdmin: boolean;
}

export type ProjectWorkspace = PortfolioWorkspace &
  Readonly<{
    task: { id: string; key: string; title: string; number: number } | null;
    displayName: string;
    attemptNumber: number | null;
    archived: boolean;
    onDisk: boolean;
    ttlState: TtlInfo["ttlState"];
    runStatus: string;
  }>;

export interface ProjectPageData {
  project: Project;
  flows: ProjectFlow[];
  runners: ProjectRunner[];
  flowRunnerRemaps: ProjectFlowRunnerRemap[];
  members: ProjectMemberView[];
  activeWorkspaces: ProjectWorkspace[];
  executingCount: number;
  activeExecutions: ActiveAgentExecution[];
  defaultRunnerId: string | null;
  effectiveDefaultRunnerId: string | null;
  defaultRunnerSource: "project" | "platform" | null;
  defaultAgent: ProjectAgent | null;
  defaultRunnerLabel: string | null;
}

function initialsOf(name: string | null, email: string | null): string {
  const source = (name ?? email ?? "?").trim();
  const parts = source.split(/[\s@.]+/).filter(Boolean);

  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();

  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function stepCountOf(manifest: unknown): number {
  if (manifest === null || typeof manifest !== "object") return 0;
  const steps = (manifest as { steps?: unknown }).steps;

  return Array.isArray(steps) ? steps.length : 0;
}

export interface ProjectOption {
  id: string;
  name: string;
  slug: string;
}

/** All non-archived projects, for the admin user-list project filter. */
export async function listProjectOptions(): Promise<ProjectOption[]> {
  return db()
    .select({ id: projects.id, name: projects.name, slug: projects.slug })
    .from(projects)
    .where(isNull(projects.archivedAt))
    .orderBy(asc(projects.name));
}

export async function getProjectBySlug(slug: string): Promise<Project | null> {
  const rows = await db()
    .select()
    .from(projects)
    .where(eq(projects.slug, slug));

  return rows[0] ?? null;
}

/**
 * Request-scoped deduplicated lookup so `generateMetadata` and `page.tsx`
 * execute a single DB query per render without altering API route callers.
 */
export const getProjectBySlugCached = cache(getProjectBySlug);

function flowMetadataProjection(
  manifest: unknown,
): ExtFlowSummary["metadata"] | undefined {
  if (manifest === null || typeof manifest !== "object") return undefined;
  const meta = (manifest as { metadata?: unknown }).metadata;

  if (meta === null || typeof meta !== "object") return undefined;
  const { title, summary, route_when, labels } =
    meta as FlowYamlV1["metadata"] & Record<string, unknown>;

  const projected: NonNullable<ExtFlowSummary["metadata"]> = {};

  if (typeof title === "string") projected.title = title;
  if (typeof summary === "string") projected.summary = summary;
  if (typeof route_when === "string") projected.route_when = route_when;
  if (Array.isArray(labels)) projected.labels = labels;

  return Object.keys(projected).length > 0 ? projected : undefined;
}

/**
 * ADR-112 (D9): launchable flows of a project, projected for the `flow_list`
 * discovery route. The projection applies the same complete UI launchability
 * predicate as first-run guidance, so a verdict built from this list cannot
 * select a disabled, untrusted, incompatible, or runner-unready flow.
 */
export async function listLaunchableFlowSummaries(
  projectId: string,
  client: NodePgDatabase<typeof schema> = db(),
): Promise<ExtFlowSummary[]> {
  const [rows, hasReadyRunner, capabilityRefs, setupOwner] = await Promise.all([
    client
      .select({
        id: flows.id,
        ref: flows.flowRefId,
        manifest: flows.manifest,
        enabledRevisionId: flows.enabledRevisionId,
        enablementState: flows.enablementState,
        runnerUnavailable: declaredFlowRunnerUnavailable(flows.id),
        trustStatus: flows.trustStatus,
        engineMax: flowRevisions.engineMax,
        engineMin: flowRevisions.engineMin,
        revisionManifest: flowRevisions.manifest,
        packageStatus: flowRevisions.packageStatus,
        schemaVersion: flowRevisions.schemaVersion,
        setupStatus: flowRevisions.setupStatus,
        execTrust: flowRevisions.execTrust,
      })
      .from(flows)
      .leftJoin(flowRevisions, eq(flowRevisions.id, flows.enabledRevisionId))
      .where(eq(flows.projectId, projectId))
      .orderBy(asc(flows.createdAt)),
    hasReadyPlatformRunner(client),
    readProjectCapabilityRefs(client, [projectId]),
    readProjectFlowSetupOwner(client, projectId),
  ]);

  return rows
    .filter((row) =>
      isProjectFlowLaunchable({
        projectId,
        setupOwner,
        enabledRevisionId: row.enabledRevisionId,
        enablementState: row.enablementState,
        hasReadyRunner: hasReadyRunner && !row.runnerUnavailable,
        capabilityRefs: capabilityRefs.get(projectId),
        revision: row.enabledRevisionId
          ? {
              engineMax: row.engineMax,
              engineMin: row.engineMin,
              manifest: row.revisionManifest,
              packageStatus: row.packageStatus ?? "",
              schemaVersion: row.schemaVersion ?? 0,
              setupStatus: row.setupStatus ?? "",
              execTrust: row.execTrust,
            }
          : null,
        trustStatus: row.trustStatus,
      }),
    )
    .map((row) => {
      const metadata = flowMetadataProjection(row.manifest);

      return metadata
        ? { id: row.id, ref: row.ref, metadata }
        : { id: row.id, ref: row.ref };
    });
}

/**
 * ADR-112: the enabled platform ACP runners, projected for the `runner_list`
 * discovery route. Runners are platform-scoped (not project-scoped) — the
 * caller's project is used only for auth/scope; only `enabled = true` runners
 * are returned.
 */
export async function listEnabledRunnerSummaries(
  client: NodePgDatabase<typeof schema> = db(),
): Promise<ExtRunnerSummary[]> {
  const rows = await client
    .select({
      id: platformAcpRunners.id,
      adapter: platformAcpRunners.adapter,
      model: platformAcpRunners.model,
      capabilityAgent: platformAcpRunners.capabilityAgent,
      readinessStatus: platformAcpRunners.readinessStatus,
      enabled: platformAcpRunners.enabled,
    })
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.enabled, true))
    .orderBy(asc(platformAcpRunners.createdAt));

  return rows.map((row) => ({
    id: row.id,
    adapter: row.adapter,
    model: row.model,
    capabilityAgent: row.capabilityAgent,
    readinessStatus: row.readinessStatus,
  }));
}

export async function getProjectPageData(
  project: Project,
  viewerUserId: string | null = null,
): Promise<ProjectPageData> {
  const client = db();

  const now = new Date();
  const [
    activeExecutions,
    flowRows,
    runnerRows,
    platformRuntimeRows,
    memberRows,
    activeRunRows,
    executingRows,
  ] = await Promise.all([
    getActiveAgentExecutions(client, [project.id]),
    client
      .select({
        id: flows.id,
        ref: flows.flowRefId,
        source: flows.source,
        version: flows.version,
        manifest: flows.manifest,
        enabledRevisionId: flows.enabledRevisionId,
        enablementState: flows.enablementState,
        runnerUnavailable: declaredFlowRunnerUnavailable(flows.id),
        trustStatus: flows.trustStatus,
      })
      .from(flows)
      .where(eq(flows.projectId, project.id))
      .orderBy(asc(flows.createdAt)),
    client
      .select({
        id: platformAcpRunners.id,
        agent: platformAcpRunners.capabilityAgent,
        adapter: platformAcpRunners.adapter,
        model: platformAcpRunners.model,
        readinessStatus: platformAcpRunners.readinessStatus,
        enabled: platformAcpRunners.enabled,
      })
      .from(platformAcpRunners)
      .orderBy(asc(platformAcpRunners.createdAt)),

    client.select().from(platformRuntimeSettings),

    client
      .select({
        name: users.name,
        email: users.email,
        role: projectMembers.role,
      })
      .from(projectMembers)
      .innerJoin(users, eq(users.id, projectMembers.userId))
      .where(eq(projectMembers.projectId, project.id)),

    // Physical working copies require their retained workspace row.
    client
      .select({
        runId: runs.id,
        taskId: tasks.id,
        taskNumber: tasks.number,
        taskTitle: tasks.title,
        attemptNumber: sql<
          number | null
        >`case when jsonb_typeof(${taskLaunchIntents.preparationIdentity}->'taskAttemptNumber') = 'number' then (${taskLaunchIntents.preparationIdentity}->>'taskAttemptNumber')::integer end`,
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
        scheduledRemovalAt: workspaces.scheduledRemovalAt,
        endedAt: runs.endedAt,
        publishedBranch: workspaces.publishedBranch,
        prUrl: workspaces.prUrl,
        promotionState: workspaces.promotionState,
        promotionLane: workspaces.promotionLane,
        prState: workspaces.prState,
        prHasConflicts: workspaces.prHasConflicts,
        startedAt: runs.startedAt,
        scratchDialogStatus: scratchRuns.dialogStatus,
        scratchName: scratchRuns.name,
        agentDisplayName: sql<
          string | null
        >`${runs.agentActivitySnapshot}->>'displayName'`,
      })
      .from(runs)
      .innerJoin(workspaces, eq(workspaces.runId, runs.id))
      .leftJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
      .leftJoin(
        tasks,
        and(eq(tasks.id, runs.taskId), eq(tasks.projectId, project.id)),
      )
      .leftJoin(
        taskLaunchIntents,
        and(
          eq(taskLaunchIntents.id, runs.taskLaunchIntentId),
          eq(taskLaunchIntents.runId, runs.id),
        ),
      )
      .where(
        and(
          eq(runs.projectId, project.id),
          // ADR-209: work that left the rail (finished, TTL-scheduled) stays
          // reachable here until the GC removes its workspace.
          or(
            inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
            and(
              inArray(runs.status, [...RETAINED_TTL_STATUSES]),
              isNotNull(workspaces.scheduledRemovalAt),
            ),
          ),
          operationalActiveWorkspacePredicate(),
          isNull(workspaces.removedAt),
          scratchRunVisibleSql(viewerUserId),
        ),
      )
      .orderBy(desc(runs.startedAt), desc(runs.id)),
    client
      .select({ count: countDistinct(runs.id) })
      .from(runs)
      .where(
        and(
          eq(runs.projectId, project.id),
          eq(runs.status, "Running"),
          runIdVisibleToViewerSql(runs.id, viewerUserId),
        ),
      ),
  ]);

  const enabledRevisionIds = flowRows.flatMap((flow) =>
    flow.enabledRevisionId ? [flow.enabledRevisionId] : [],
  );
  const revisionRows =
    enabledRevisionIds.length > 0
      ? await client
          .select({
            id: flowRevisions.id,
            engineMax: flowRevisions.engineMax,
            engineMin: flowRevisions.engineMin,
            manifest: flowRevisions.manifest,
            packageStatus: flowRevisions.packageStatus,
            schemaVersion: flowRevisions.schemaVersion,
            setupStatus: flowRevisions.setupStatus,
            execTrust: flowRevisions.execTrust,
          })
          .from(flowRevisions)
          .where(inArray(flowRevisions.id, enabledRevisionIds))
      : [];
  const revisionById = new Map(
    revisionRows.map((revision) => [revision.id, revision]),
  );
  const hasReadyRunner = runnerRows.some(
    (runner) => runner.enabled && runner.readinessStatus === "Ready",
  );
  const flowByRevisionId = new Map(
    flowRows
      .filter((flow) => flow.enabledRevisionId)
      .map((flow) => [
        flow.enabledRevisionId as string,
        { id: flow.id, ref: flow.ref },
      ]),
  );

  const capabilityRefs = await readProjectCapabilityRefs(client, [project.id]);
  const projectFlows: ProjectFlow[] = flowRows.map((f) => ({
    id: f.id,
    enabled: f.enabledRevisionId !== null,
    launchable: isProjectFlowLaunchable({
      projectId: project.id,
      placementPolicy: project,
      enabledRevisionId: f.enabledRevisionId,
      enablementState: f.enablementState,
      hasReadyRunner: hasReadyRunner && !f.runnerUnavailable,
      capabilityRefs: capabilityRefs.get(project.id),
      revision: f.enabledRevisionId
        ? (revisionById.get(f.enabledRevisionId) ?? null)
        : null,
      trustStatus: f.trustStatus,
    }),
    ref: f.ref,
    source: f.source,
    version: f.version,
    stepCount: stepCountOf(f.manifest),
  }));

  const projectRunners: ProjectRunner[] = runnerRows.map((runner) => ({
    id: runner.id,
    agent: runner.agent,
    label: `${runner.id} · ${runner.adapter} · ${runner.model}`,
    readinessStatus: runner.readinessStatus,
    enabled: runner.enabled,
  }));
  const remapRows = await client
    .select({
      id: flowRunnerRemaps.id,
      flowRevisionId: flowRunnerRemaps.flowRevisionId,
      slotKey: flowRunnerRemaps.slotKey,
      mappedRunnerId: flowRunnerRemaps.mappedRunnerId,
      status: flowRunnerRemaps.status,
    })
    .from(flowRunnerRemaps)
    .where(eq(flowRunnerRemaps.projectId, project.id))
    .orderBy(asc(flowRunnerRemaps.slotKey));
  const projectFlowRunnerRemaps: ProjectFlowRunnerRemap[] = remapRows.map(
    (remap) => {
      const flow = flowByRevisionId.get(remap.flowRevisionId);

      return {
        id: remap.id,
        flowId: flow?.id ?? null,
        flowRef: flow?.ref ?? remap.flowRevisionId,
        flowRevisionId: remap.flowRevisionId,
        slotKey: remap.slotKey,
        mappedRunnerId: remap.mappedRunnerId,
        status: remap.status as "Pending" | "Mapped",
      };
    },
  );

  const members: ProjectMemberView[] = memberRows.map((m) => ({
    initials: initialsOf(m.name, m.email),
    name: m.name ?? m.email ?? "?",
    isAdmin: m.role === "owner" || m.role === "admin",
  }));
  // T16 (M15, ADR-048): unified readiness per active run via the shared
  // readiness-core SSOT (same classifier the portfolio + board use) — no per-run
  // getRunReadiness, no N+1.
  const readinessByRun = await computeReadinessByRun(
    client,
    activeRunRows.map((row) => row.runId),
  );
  const presence = await presenceForRows(activeRunRows);
  const ttlWindow = {
    nowMs: now.getTime(),
    ageDays: gcAgeDays(),
    warningDays: gcWarningDays(),
  };
  const activeWorkspaces: ProjectWorkspace[] = activeRunRows.map((row) => ({
    runId: row.runId,
    task:
      row.taskId && row.taskNumber !== null && row.taskTitle !== null
        ? {
            id: row.taskId,
            key: project.taskKey,
            title: row.taskTitle,
            number: row.taskNumber,
          }
        : null,
    displayName:
      row.scratchName ??
      row.agentDisplayName ??
      row.agentId ??
      row.branch ??
      row.runId,
    attemptNumber: row.attemptNumber,
    archived: row.archivedBranch !== null,
    ttlState: deriveTtlInfo({ ...row, ...ttlWindow }).ttlState,
    onDisk: row.worktreePath ? presence.get(row.worktreePath) === true : false,
    runStatus: row.status,
    runKind: row.runKind as RunKind,
    branch: row.branch ?? row.agentId ?? "—",
    agentId: row.agentId ?? null,
    triggerSource: row.triggerSource ?? null,
    agent: runnerAgentFromFields({
      capabilityAgent: row.capabilityAgent,
      runnerSnapshot: row.runnerSnapshot,
      context: row.runId,
    }),
    status: runStatusToWorkspace(row.status),
    time: relativeTime(row.startedAt, now),
    href:
      row.runKind === "scratch"
        ? `/scratch-runs/${row.runId}`
        : `/runs/${row.runId}`,
    scratchDialogStatus: row.scratchDialogStatus as ScratchDialogStatus | null,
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
        ? (presence.get(row.worktreePath) ?? false)
        : null,
      publishedBranch: row.workspaceId ? row.publishedBranch : undefined,
      prUrl: row.workspaceId ? row.prUrl : undefined,
      prState: row.prState ?? null,
      promotionState: row.promotionState,
    }),
    // A gate-less run → "ready"; retained Done/Abandoned rows never show it.
    readiness: readinessByRun.get(row.runId) ?? "ready",
    autoPromotedLane: row.promotionLane ?? null,
    prState: row.prState ?? null,
    prHasConflicts: row.prHasConflicts ?? null,
  }));

  const platformDefaultRunnerId =
    platformRuntimeRows[0]?.defaultRunnerId ?? null;
  const effectiveDefaultRunnerId =
    project.defaultRunnerId ?? platformDefaultRunnerId;
  const defaultRunner = effectiveDefaultRunnerId
    ? projectRunners.find((runner) => runner.id === effectiveDefaultRunnerId)
    : undefined;
  const defaultRunnerSource = project.defaultRunnerId
    ? "project"
    : platformDefaultRunnerId
      ? "platform"
      : null;

  log.debug(
    {
      surface: "project_page",
      viewerId: viewerUserId,
      returnedCount: activeWorkspaces.length,
    },
    "project page read model filtered",
  );

  return {
    project,
    flows: projectFlows,
    runners: projectRunners,
    flowRunnerRemaps: [
      ...(await declaredRunnerMappings(client, project.id)),
      ...projectFlowRunnerRemaps,
    ],
    members,
    activeWorkspaces,
    executingCount: executingRows[0]?.count ?? 0,
    activeExecutions,
    defaultRunnerId: project.defaultRunnerId,
    effectiveDefaultRunnerId,
    defaultRunnerSource,
    defaultAgent: defaultRunner?.agent ?? null,
    defaultRunnerLabel: defaultRunner?.label ?? null,
  };
}

export interface FlowRunnerBindingScope {
  remaps: ProjectFlowRunnerRemap[];
  runners: ProjectRunner[];
  slotLabels: Record<string, string>;
}

// M42 (ADR-114): focused loader for the per-flow connect-time binding screen.
// Returns the binding rows scoped to ONE enabled flow revision, the selectable
// platform runners, and friendly slot labels enumerated from the manifest
// (`session:<name>` / `consensus:<node>:<participant>` → readable). The caller
// (the project package detail page) owns authorization.
export async function getFlowRunnerBindingScope(
  projectId: string,
  flowRevisionId: string,
): Promise<FlowRunnerBindingScope> {
  const client = db();
  const [flowRows, remapRows, runnerRows] = await Promise.all([
    client
      .select({
        id: flows.id,
        ref: flows.flowRefId,
        manifest: flows.manifest,
      })
      .from(flows)
      .where(
        and(
          eq(flows.projectId, projectId),
          eq(flows.enabledRevisionId, flowRevisionId),
        ),
      ),
    client
      .select({
        id: flowRunnerRemaps.id,
        flowRevisionId: flowRunnerRemaps.flowRevisionId,
        slotKey: flowRunnerRemaps.slotKey,
        mappedRunnerId: flowRunnerRemaps.mappedRunnerId,
        status: flowRunnerRemaps.status,
      })
      .from(flowRunnerRemaps)
      .where(
        and(
          eq(flowRunnerRemaps.projectId, projectId),
          eq(flowRunnerRemaps.flowRevisionId, flowRevisionId),
        ),
      )
      .orderBy(asc(flowRunnerRemaps.slotKey)),
    client
      .select({
        id: platformAcpRunners.id,
        agent: platformAcpRunners.capabilityAgent,
        adapter: platformAcpRunners.adapter,
        model: platformAcpRunners.model,
        readinessStatus: platformAcpRunners.readinessStatus,
        enabled: platformAcpRunners.enabled,
      })
      .from(platformAcpRunners)
      .orderBy(asc(platformAcpRunners.createdAt)),
  ]);

  const flow = flowRows[0];
  const slotLabels: Record<string, string> = {};

  if (flow?.manifest) {
    try {
      for (const slot of enumerateRunnerSlots(flow.manifest)) {
        slotLabels[slot.slotKey] = slot.label;
      }
    } catch {
      // A manifest that no longer compiles falls back to the raw slot_key label.
    }
  }

  const remaps: ProjectFlowRunnerRemap[] = remapRows.map((remap) => ({
    id: remap.id,
    flowId: flow?.id ?? null,
    flowRef: flow?.ref ?? remap.flowRevisionId,
    flowRevisionId: remap.flowRevisionId,
    slotKey: remap.slotKey,
    mappedRunnerId: remap.mappedRunnerId,
    status: remap.status as "Pending" | "Mapped",
  }));
  const runners: ProjectRunner[] = runnerRows.map((runner) => ({
    id: runner.id,
    agent: runner.agent,
    label: `${runner.id} · ${runner.adapter} · ${runner.model}`,
    readinessStatus: runner.readinessStatus,
    enabled: runner.enabled,
  }));

  return {
    remaps: [
      ...(await declaredRunnerMappings(client, projectId, flowRevisionId)),
      ...remaps,
    ],
    runners,
    slotLabels,
  };
}
