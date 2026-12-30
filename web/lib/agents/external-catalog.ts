import "server-only";

import type { LoadedAgentContext } from "./launch-types";
import type { TokenActor } from "@/lib/tokens/verify";
import type { Db } from "@/lib/execution-host/db";
import type { AgentConfigParam } from "./definition";
import type { AttachedAgentView } from "./project-links";

import pino from "pino";

import { resolveTokenAgentAccess } from "./activity-access";
import { validateInstanceConfig } from "./config";
import { agentIdentity } from "./admin-shared";
import { projectAgentDefinitionReader, type EffectiveAgentDefinition } from "./effective";
import { getProjectAgentsView } from "./project-links";
import { loadAgentContext, resolveRunnerForAgent } from "./launch-runtime";
import { isAgentLaunchError } from "./launch-types";

import { loadAddressedRunnerCatalog } from "@/lib/acp-runners/catalog";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  interactiveProjectPlacementPolicy,
  selectInteractiveProjectHost,
} from "@/lib/execution-host/project-placement";
import { localHost } from "@/lib/execution-host/resolver";
import {
  previewRetainedHostSlot,
  usesHostCapacityReservations,
} from "@/lib/execution-host/host-capacity";
import { tokenHasExactScope } from "@/lib/tokens/scopes";
import { projectRolesForActions } from "@/lib/authz";
import {
  evaluateProjectAttachmentsTaskEligibility,
  type AttachmentTaskEligibility,
} from "@/lib/tasks/execution-target";

const log = pino({
  name: "agents.external",
  level: process.env.LOG_LEVEL ?? "info",
});

export function publicAgentFields(
  parameters: readonly AgentConfigParam[] | null,
) {
  // Never expose stored values, defaults, descriptions or free-form credential settings.
  return (parameters ?? [])
    .filter(
      (p) =>
        !/(secret|key|token|password|credential|auth|private)/i.test(p.key),
    )
    .map((p) => ({
      name: p.key,
      type:
        p.type === "string" ? "text" : p.type === "enum" ? "choice" : p.type,
      required: p.default === undefined,
      ...(p.type === "enum" && { choices: p.values }),
    }));
}

export function publicAgentConfiguration(
  parameters: AgentConfigParam[] | null,
  values: { name: string; value: string }[],
  existingPrivateFields?: Record<string, unknown>,
) {
  const allowed = publicAgentFields(parameters);
  const pairs = values.map(({ name, value }) => {
    const field = allowed.find((f) => f.name === name);

    if (
      !field ||
      ["__proto__", "constructor", "prototype"].includes(name) ||
      (field.type === "boolean" && !["true", "false"].includes(value)) ||
      (field.type === "number" &&
        (!value.trim() || !Number.isFinite(Number(value))))
    )
      throw new MaisterError("CONFIG", "Invalid agent setting");

    return [
      name,
      field.type === "boolean"
        ? value === "true"
        : field.type === "number"
          ? Number(value)
          : value,
    ] as const;
  });

  const publicConfig = Object.fromEntries(pairs);

  if (Object.keys(publicConfig).length !== pairs.length)
    throw new MaisterError("CONFIG", "Invalid agent configuration");

  const merged = existingPrivateFields
    ? { ...existingPrivateFields, ...publicConfig }
    : publicConfig;

  if (validateInstanceConfig(parameters, merged))
    throw new MaisterError("CONFIG", "Invalid agent configuration");

  return merged;
}

export async function resolveExternalRunner(
  db: Db,
  context: LoadedAgentContext,
  override?: string,
) {
  const policy =
    context.effective.parsed.kind === "code_delivery"
      ? await interactiveProjectPlacementPolicy(db, context.project)
      : null;
  const resolution = await resolveRunnerForAgent(
    db,
    context,
    override,
    context.effective.parsed.workspace,
    policy ? await loadAddressedRunnerCatalog(db) : undefined,
  );

  return { policy, resolution };
}

type Placement = {
  runnerDigest?: string;
  placement: "ready" | "unknown" | "blocked";
  availableSlots?: number;
  runnerId?: string;
  blockers: string[];
};

export async function previewAgentRuntime(
  db: Db,
  projectId: string,
  agentId: string,
  runnerOverride?: string,
): Promise<Placement> {
  let resolvedRunnerId: string | undefined;
  let runnerDigest: string | undefined;

  try {
    const context = await loadAgentContext(db, {
      projectId,
      agentId,
      trigger: { source: "manual" },
    });
    const { policy, resolution } = await resolveExternalRunner(
      db,
      context,
      runnerOverride,
    );
    const { runnerId } = resolution;

    resolvedRunnerId = runnerId;
    runnerDigest = contentDigest(resolution.runnerSnapshot);
    if (policy) {
      const host = await selectInteractiveProjectHost(
        db,
        projectId,
        runnerId,
        policy,
        {
          agentId,
          readOnlyCheckout: context.effective.parsed.workspace === "repo_read",
        },
      );

      return {
        runnerId,
        runnerDigest,
        placement: "ready",
        availableSlots: Math.max(0, host.total - host.occupied),
        blockers: [],
      };
    }
    const host = await db.transaction((tx) =>
      localHost({ db: tx, force: true }),
    );

    if (!usesHostCapacityReservations())
      return { runnerId, runnerDigest, placement: "ready", blockers: [] };
    const slots = await previewRetainedHostSlot(db, host.id);

    return slots
      ? {
          runnerId,
          runnerDigest,
          placement: "ready",
          availableSlots: slots.total - slots.occupied,
          blockers: [],
        }
      : {
          runnerId,
          runnerDigest,
          placement: "blocked",
          availableSlots: 0,
          blockers: ["capacity_unavailable"],
        };
  } catch (error) {
    if (isAgentLaunchError(error))
      return { placement: "blocked", blockers: [error.kind] };
    if (
      !isMaisterError(error) ||
      !["PRECONDITION", "CONFIG", "EXECUTOR_UNAVAILABLE"].includes(error.code)
    )
      throw error;

    return {
      runnerId: resolvedRunnerId,
      runnerDigest,
      placement: "blocked",
      blockers: ["runner_or_host_unavailable"],
    };
  }
}

export function agentLaunchRevision(
  effective: EffectiveAgentDefinition,
  link:
    | Pick<
        AttachedAgentView,
        | "linkId"
        | "linkRevision"
        | "schedulesRevision"
        | "config"
        | "taskParticipation"
      >
    | undefined,
  enabled: boolean,
  runnerId: string | null | undefined,
  runnerDigest?: string,
) {
  return contentDigest({
    install: effective.packageInstallId,
    revision: effective.resolvedRevision,
    definition: effective.parsed,
    linkId: link?.linkId,
    linkRevision: link?.linkRevision,
    taskParticipation: link?.taskParticipation,
    enabled,
    runnerId,
    runnerDigest,
    schedulesRevision: link?.schedulesRevision,
    config: link?.config,
  });
}

async function describeAgent(
  db: Db,
  projectId: string,
  agentId: string,
  actor: TokenActor,
  role: Awaited<ReturnType<typeof resolveTokenAgentAccess>>["role"],
  link: AttachedAgentView | undefined,
  taskAssignment: AttachmentTaskEligibility | undefined,
  effective: EffectiveAgentDefinition,
) {
  const definition = effective.parsed;
  const identity = agentIdentity(definition);
  const enabled =
    !!link?.enabled && link.agent.enabled === true && !link.agent.quarantinedAt;
  const runtime: Placement = enabled
    ? await previewAgentRuntime(db, projectId, agentId)
    : {
        placement: "blocked",
        blockers: [
          !link
            ? "not_attached"
            : link.agent.quarantinedAt
              ? "quarantined"
              : "disabled",
        ],
      };
  const allowedActions = ["read"];

  if (
    role &&
    projectRolesForActions(["editSettings"]).includes(role) &&
    tokenHasExactScope(actor.scopes, "agents:configure")
  )
    allowedActions.push(...(link ? ["update", "detach"] : ["attach"]));
  if (
    role &&
    projectRolesForActions(["launchRun"]).includes(role) &&
    tokenHasExactScope(actor.scopes, "agents:launch") &&
    enabled
  )
    allowedActions.push(
      "preflight",
      ...(runtime.placement === "ready" ? ["launch"] : []),
    );
  const runnerId =
    runtime.runnerId ?? link?.runnerOverrideId ?? definition.runner;
  const { runnerDigest, ...placement } = runtime;
  const effectiveRevision = agentLaunchRevision(
    effective,
    link,
    enabled,
    runnerId,
    runnerDigest,
  );

  return {
    agentId,
    name: identity.name,
    sourceRevision: effective.resolvedRevision ?? effective.versionLabel,
    installed: true,
    attached: !!link,
    installRevision: effective.packageInstallId,
    effectiveRevision,
    ...(link && {
      linkId: link.linkId,
      linkRevision: link.linkRevision,
      schedulesRevision: link.schedulesRevision,
      taskParticipation: link.taskParticipation,
      maxConcurrentRuns: link.maxConcurrentRuns,
      selectedSkillPins: link.selectedSkillPins ?? null,
      toolAuthorityOverride: link.toolAuthorityOverride ?? null,
      nativeSubagentPolicy: link.nativeSubagentPolicy ?? "inherited",
      deliveryPolicyOverride: link.deliveryPolicyOverride ?? null,
      taskAssignmentEligibility: {
        eligible: taskAssignment?.eligible ?? false,
        canParticipate: taskAssignment?.canParticipate ?? false,
        blockers: taskAssignment?.blockers ?? [],
      },
    }),
    enabled,
    ...(runnerId && { runnerId }),
    triggers: identity.triggers,
    inputs: publicAgentFields(definition.config),
    configuration: [],
    allowedActions,
    ...placement,
  };
}

export async function readAgentCatalog(
  db: Db,
  projectId: string,
  actor: TokenActor,
  query: { agentId?: string; cursor?: string; limit: number },
) {
  const { role } = await resolveTokenAgentAccess(db, projectId, actor);
  const { attached, available } = await getProjectAgentsView(projectId, db);
  const links = new Map(attached.map((link) => [String(link.agent.id), link]));
  const ids = [...links.keys(), ...available.map((agent) => String(agent.id))]
    .filter((id) => !query.agentId || id === query.agentId)
    .sort();
  const eligible = [];
  const [assignments, readDefinition] = await Promise.all([
    evaluateProjectAttachmentsTaskEligibility(projectId, db),
    projectAgentDefinitionReader(db, projectId),
  ]);

  for (const id of ids) {
    try {
      const link = links.get(id);

      eligible.push(
        await describeAgent(
          db, projectId, id, actor, role, link,
          link ? assignments.get(link.linkId) : undefined,
          await readDefinition(id),
        ),
      );
    } catch (error) {
      if (
        !isMaisterError(error) ||
        !["PRECONDITION", "CONFIG"].includes(error.code)
      )
        throw error;
      // An untrusted or absent pin cannot establish a visible definition.
      log.warn(
        { projectId, agentId: id, code: error.code },
        "agent definition unavailable",
      );
    }
  }
  const revision = contentDigest({
    projectId,
    tokenId: actor.tokenId,
    items: eligible.map((row) => [row.agentId, row.effectiveRevision]),
  });
  const after = (id: string) => contentDigest([revision, id]);
  const start = query.cursor
    ? eligible.findIndex((row) => after(row.agentId) === query.cursor) + 1
    : 0;

  if (query.cursor && !start)
    throw new MaisterError("CONFLICT", "Refresh the agent catalog", {
      details: { reason: "agent_catalog_changed" },
    });
  const items = eligible.slice(start, start + query.limit);

  log.info(
    { projectId, agentId: query.agentId, revision, eligible: eligible.length },
    "agent catalog read",
  );

  return {
    items,
    ...(start + items.length < eligible.length && {
      nextCursor: after(items[items.length - 1].agentId),
    }),
  };
}
