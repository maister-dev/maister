import "server-only";

import type { FlowYamlV1 } from "@/lib/config.schema";
import type { Db } from "@/lib/execution-host/db";
import type { AgentTaskParticipation } from "@/lib/tasks/execution-witness-types";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { asc, eq, sql } from "drizzle-orm";

import { declaredFlowRunnerUnavailable } from "@/lib/acp-runners/declared-flow-runner";
import { hasReadyPlatformRunner } from "@/lib/acp-runners/ready-runner";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { readProjectFlowSetupOwner } from "@/lib/execution-host/project-setup-owner";
import { distinctFlowRef } from "@/lib/flows/package-flow-ref";
import { readProjectCapabilityRefs } from "@/lib/flows/project-capability-refs";
import { isProjectFlowLaunchable } from "@/lib/flows/project-flow-launchability";
import { evaluateProjectAttachmentsTaskEligibility } from "@/lib/tasks/execution-target";

const { flowRevisions, flows, packageInstalls, platformAcpRunners } = schema;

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

// ADR-255 (DTA-02): one opted-in, eligible project agent attachment projected
// from the shared `tasks/execution-target.ts` eligibility evaluator.
export interface AssignableAgentSummary {
  attachmentId: string;
  agentId: string;
  name: string;
  packageName: string;
  linkRevision: number;
  taskParticipation: AgentTaskParticipation;
  runnerId: string | null;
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
      packageName: entry.packageName,
      linkRevision: entry.linkRevision,
      taskParticipation: entry.taskParticipation,
      runnerId: entry.runnerId,
    }));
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
