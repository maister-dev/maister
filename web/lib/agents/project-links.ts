import "server-only";

import type { ActivityReader } from "./activity-queries";
import type {
  AgentSelectedSkillPin,
  AgentToolAuthorityOverride,
  NativeSubagentPolicy,
} from "./capability-controls-schema";
import type { AttachedAgentScheduleView } from "./project-link-schedules";
import type { AgentExecutionPolicyRecommendation } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { DeliveryPolicyOverride } from "@/lib/runs/delivery-policy";
import type { AgentTaskParticipation } from "@/lib/tasks/execution-target";

import { eq } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { agentProjectLinks, agents, agentSchedules } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  lockProjectReadGrant,
  lockProjectRepositoryReadGrant,
} from "@/lib/project-action-authority";

import {
  getAgentActivitySummaries,
  sessionActivityRunIds,
} from "./activity-queries";
import { readBindingImpacts } from "./binding-review";
import { listEnabledPackageRefs } from "./effective";
import { scheduleToView } from "./project-link-schedules";

export { validateAgentMcpGrants } from "./project-link-capabilities";
export {
  attachAgent,
  detachAgent,
  updateAgentLink,
  updateAgentPromptInTransaction,
} from "./project-link-mutations";
export {
  normalizeSchedule,
  type AgentScheduleInput,
} from "./project-link-schedules";
export {
  resolveAttachmentDeliveryOverride,
  validateRunnerOverride,
} from "./project-link-validation";

export type AttachedAgentView = {
  agent: Record<string, unknown>;
  linkId: string;
  linkRevision: number;
  enabled: boolean;
  runnerOverrideId: string | null;
  // (ADR-106) Per-instance overrides; null → fall back to the agent
  // `recommended` (then project/platform default). Effective resolution +
  // launch snapshot live in lib/agents/execution-policy.ts (Phase 5).
  branchBase: string | null;
  executionPolicyOverride: AgentExecutionPolicyRecommendation | null;
  // (ADR-111) Per-instance config values; null → all declared defaults.
  config: Record<string, unknown> | null;
  // ADR-122 (T5.3): per-link Project Brain axes. `can_read_brain` gates
  // memory_recall, `can_write_brain` gates memory_retain (separate axis — read
  // never grants write; memory-poisoning guard). Both default false.
  canReadBrain: boolean;
  canWriteBrain: boolean;
  // ADR-152: per-link agent-memory axis. A SEPARATE store from Brain — neither
  // Brain axis implies it. Seeded on attach from the effective definition's
  // `memory:` field, effective thereafter.
  memoryEnabled: boolean;
  memoryWritePolicy: "auto" | "review";
  // ADR-156: per-link cross-project reach grant. On an ENABLED link it admits an
  // agent token minted for ANOTHER project, bounded by CROSS_PROJECT_AGENT_SCOPES.
  crossProjectReach: boolean;
  // ADR-255: explicit opt-in for manual or automatic task assignment.
  taskParticipation: AgentTaskParticipation;
  // ADR-255 (P2): optional positive integer cap on concurrent project
  // standalone sessions attributed to this link; null inherits pool cap.
  maxConcurrentRuns: number | null;
  // ADR-255 (P4/DAR-01): nullable per-project routing guidance replacement.
  routeWhenOverride: string | null;
  // ADR-255 (P6): sparse capability controls.
  selectedSkillPins: AgentSelectedSkillPin[] | null;
  toolAuthorityOverride: AgentToolAuthorityOverride | null;
  nativeSubagentPolicy: NativeSubagentPolicy;
  // ADR-255 (P7/DAD-07): sparse per-attachment delivery policy override.
  deliveryPolicyOverride: DeliveryPolicyOverride | null;
  schedulesRevision: number;
  schedules: AttachedAgentScheduleView[];
};

export async function getProjectAgentsView(
  projectId: string,
  db?: Db,
): Promise<{
  attached: AttachedAgentView[];
  available: Array<Record<string, unknown>>;
}> {
  const _db = db ?? getDb();

  const linkRows = await _db
    .select({ link: agentProjectLinks, agent: agents })
    .from(agentProjectLinks)
    .innerJoin(agents, eq(agentProjectLinks.agentId, agents.id))
    .where(eq(agentProjectLinks.projectId, projectId));

  const scheduleRows = await _db
    .select()
    .from(agentSchedules)
    .where(eq(agentSchedules.projectId, projectId));

  const attached: AttachedAgentView[] = linkRows.map(({ link, agent }) => ({
    agent,
    linkId: link.id,
    linkRevision: link.linkRevision,
    enabled: link.enabled,
    runnerOverrideId: link.runnerOverrideId,
    branchBase: link.branchBase,
    executionPolicyOverride: link.executionPolicyOverride,
    config: link.config,
    canReadBrain: link.canReadBrain,
    canWriteBrain: link.canWriteBrain,
    memoryEnabled: link.memoryEnabled,
    memoryWritePolicy: link.memoryWritePolicy,
    crossProjectReach: link.crossProjectReach,
    taskParticipation: link.taskParticipation,
    maxConcurrentRuns: link.maxConcurrentRuns,
    routeWhenOverride: link.routeWhenOverride,
    selectedSkillPins: link.selectedSkillPins,
    toolAuthorityOverride: link.toolAuthorityOverride,
    nativeSubagentPolicy: link.nativeSubagentPolicy,
    deliveryPolicyOverride: link.deliveryPolicyOverride,
    schedulesRevision: link.schedulesRevision,
    schedules: scheduleRows
      .filter((s) => s.agentId === agent.id)
      .map(scheduleToView),
  }));

  const linkedIds = new Set(linkRows.map(({ agent }) => agent.id));

  // Attachable = catalog agents whose providing package is attached to THIS
  // project (ADR-106: attachment IS the enable) and that are not already
  // linked here. enabledRefs is the set of attached package names.
  const enabledRefs = await listEnabledPackageRefs(projectId, _db);
  const catalogAgents = await _db.select().from(agents);
  const available = catalogAgents.filter(
    (a) =>
      // Exclude catalog rows disabled by resyncAgents (their `.md` vanished from
      // the newest install) — attaching one would only fail at launch resolution.
      a.enabled !== false &&
      !linkedIds.has(a.id) &&
      enabledRefs.has(a.packageName),
  );

  return { attached, available };
}

export async function reviewedProjectAgents(
  projectId: string,
  reader: ActivityReader,
  db: Db = getDb(),
): Promise<{
  attached: AttachedAgentView[];
  available: Array<Record<string, unknown>>;
  reviews: Awaited<ReturnType<typeof readBindingImpacts>>;
}> {
  return db.transaction(
    async (tx) => {
      const lockGrant = reader.canReadRepoFiles
        ? lockProjectRepositoryReadGrant
        : lockProjectReadGrant;

      if (!(await lockGrant(tx, projectId, reader.userId)))
        throw new MaisterError("UNAUTHORIZED", "Project agent access changed");
      const view = await getProjectAgentsView(projectId, tx);
      const attachedIds = view.attached.map((row) => String(row.agent.id));
      const ids = [
        ...attachedIds,
        ...view.available.map((row) => String(row.id)),
      ];
      const reviews = await readBindingImpacts(tx, projectId, ids);

      if (!attachedIds.length) return { ...view, reviews };

      const permittedRunIds = await sessionActivityRunIds(
        tx,
        projectId,
        attachedIds,
        reader,
      );
      const activity = await getAgentActivitySummaries(
        tx,
        projectId,
        attachedIds,
        permittedRunIds,
      );
      const attached = view.attached.map((row) => ({
        ...row,
        agent: { ...row.agent, activity: activity.get(String(row.agent.id)) },
      }));

      return { attached, available: view.available, reviews };
    },
    // Native knowledge disclosure acquires shared locks on the reader's grants.
    { isolationLevel: "repeatable read" },
  );
}
