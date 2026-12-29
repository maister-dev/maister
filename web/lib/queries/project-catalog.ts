import "server-only";

import type { AgentRouteWhenSource } from "@/lib/agents/definition";
import type { FlowYamlV1 } from "@/lib/config.schema";
import type { Db } from "@/lib/execution-host/db";
import type { AgentTaskParticipation } from "@/lib/tasks/execution-witness-types";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { asc, eq, sql } from "drizzle-orm";
import pino from "pino";

import { declaredFlowRunnerUnavailable } from "@/lib/acp-runners/declared-flow-runner";
import { hasReadyPlatformRunner } from "@/lib/acp-runners/ready-runner";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { readProjectFlowSetupOwner } from "@/lib/execution-host/project-setup-owner";
import { distinctFlowRef } from "@/lib/flows/package-flow-ref";
import { readProjectCapabilityRefs } from "@/lib/flows/project-capability-refs";
import { isProjectFlowLaunchable } from "@/lib/flows/project-flow-launchability";
import { evaluateProjectAttachmentsTaskEligibility } from "@/lib/tasks/execution-target";
import { resolveAllowAgentAutoLaunch } from "@/lib/tasks/queue-settings";

const { flowRevisions, flows, packageInstalls, platformAcpRunners, projects } =
  schema;
const log = pino({
  name: "queries-project-catalog",
  level: process.env.LOG_LEVEL ?? "info",
});

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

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

// ADR-255 (DTA-02, DAR-01): one opted-in, eligible project agent attachment
// projected from the shared `tasks/execution-target.ts` eligibility evaluator.
export interface AssignableAgentSummary {
  attachmentId: string;
  agentId: string;
  name: string;
  description: string;
  packageName: string;
  packageVersionLabel: string | null;
  routeWhen: string | null;
  routeWhenSource: AgentRouteWhenSource;
  linkRevision: number;
  taskParticipation: AgentTaskParticipation;
  runnerId: string | null;
}

// ADR-255 (DAR-02): safe launchable Flow summary in the scoped task-targets
// discovery directory. Exposes only routing hints — no raw manifests or drafts.
export interface ExtTaskTargetFlowSummary {
  id: string;
  ref: string;
  label: string;
  summary: string | null;
  routeWhen: string | null;
  labels: string[];
}

// ADR-255 (DAR-02): safe eligible project agent attachment summary in the
// scoped task-targets discovery directory. Deliberately omits runnerId,
// runnerOverrideId, private prompts, tool/MCP config, and credentials.
export interface ExtTaskTargetAgentSummary {
  attachmentId: string;
  agentId: string;
  label: string;
  description: string;
  routeWhen: string | null;
  routeWhenSource: AgentRouteWhenSource;
  taskParticipation: Exclude<AgentTaskParticipation, "off">;
  linkRevision: number;
}

export interface ProjectTaskTargetsCatalog {
  flows: ExtTaskTargetFlowSummary[];
  agents: ExtTaskTargetAgentSummary[];
}

/**
 * ADR-255 (DTA-02): eligible project agent attachments for direct task
 * assignment. Uses the same shared evaluator as settings review, task writes,
 * preview, and launch admission.
 */
export async function listAssignableAgentSummaries(
  projectId: string,
  client: NodePgDatabase<typeof schema> | Db = db(),
): Promise<AssignableAgentSummary[]> {
  const eligibility = await evaluateProjectAttachmentsTaskEligibility(
    projectId,
    client as Db,
    { requireOptIn: true },
  );

  return [...eligibility.values()]
    .filter((entry) => entry.eligible)
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) ||
        a.agentId.localeCompare(b.agentId) ||
        a.linkId.localeCompare(b.linkId),
    )
    .map((entry) => ({
      attachmentId: entry.linkId,
      agentId: entry.agentId,
      name: entry.name,
      description: entry.description,
      packageName: entry.packageName,
      packageVersionLabel: entry.packageVersionLabel,
      routeWhen: entry.routeWhen,
      routeWhenSource: entry.routeWhenSource,
      linkRevision: entry.linkRevision,
      taskParticipation: entry.taskParticipation,
      runnerId: entry.runnerId,
    }));
}

/**
 * ADR-255 (DAR-02): bounded authorized directory of launchable Flows and
 * eligible project agent attachments for task qualification and routing.
 * Discloses only safe ID, label, guidance, permitted participation, and
 * revision — never drafts, private prompts, tool config, credentials, or
 * arbitrary runner choices.
 */
export async function listProjectTaskTargets(
  projectId: string,
  client: NodePgDatabase<typeof schema> | Db = db(),
): Promise<ProjectTaskTargetsCatalog> {
  const [launchableFlows, eligibleAgents, projectRows] = await Promise.all([
    listLaunchableFlowSummaries(
      projectId,
      client as NodePgDatabase<typeof schema>,
    ),
    listAssignableAgentSummaries(projectId, client),
    (client as NodePgDatabase<typeof schema>)
      .select({ taskQueueSettings: projects.taskQueueSettings })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1),
  ]);
  const allowAgentAutoLaunch = resolveAllowAgentAutoLaunch({
    taskQueueSettings: projectRows[0]?.taskQueueSettings ?? null,
  });

  const projectedFlows: ExtTaskTargetFlowSummary[] = launchableFlows.map(
    (flow) => ({
      id: flow.id,
      ref: flow.ref,
      label: flow.metadata?.title ?? flow.ref,
      summary: flow.metadata?.summary ?? null,
      routeWhen: flow.metadata?.route_when ?? null,
      labels: flow.metadata?.labels ?? [],
    }),
  );

  // ADR-255 (P5/DAR-06): project denial reduces automatic participation to manual.
  const projectedAgents: ExtTaskTargetAgentSummary[] = eligibleAgents
    .filter(
      (
        entry,
      ): entry is AssignableAgentSummary & {
        taskParticipation: Exclude<AgentTaskParticipation, "off">;
      } => entry.taskParticipation !== "off",
    )
    .map((entry) => ({
      attachmentId: entry.attachmentId,
      agentId: entry.agentId,
      label: entry.name,
      description: entry.description,
      routeWhen: entry.routeWhen,
      routeWhenSource: entry.routeWhenSource,
      taskParticipation:
        entry.taskParticipation === "automatic" && allowAgentAutoLaunch
          ? "automatic"
          : "manual",
      linkRevision: entry.linkRevision,
    }));

  log.debug(
    {
      projectId,
      flowCount: projectedFlows.length,
      agentCount: projectedAgents.length,
    },
    "project task execution targets projected",
  );

  return {
    flows: projectedFlows,
    agents: projectedAgents,
  };
}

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
        flowRefId: flows.flowRefId,
        packageName: packageInstalls.name,
        manifestName: sql<string | null>`${flows.manifest}->>'name'`,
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
      .leftJoin(packageInstalls, eq(packageInstalls.id, flows.packageInstallId))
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
      const ref = distinctFlowRef(rows, row);

      return metadata
        ? { id: row.id, ref, metadata }
        : { id: row.id, ref };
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
