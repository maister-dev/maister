import "server-only";

import type { AgentMcpServer } from "@/lib/capabilities/agent-map";
import type { CapabilityAgent } from "@/lib/config.schema";
import type { StoredIsolationDecision } from "@/lib/db/isolation-storage-types";
import type {
  IsolationGrants,
  IsolationPolicyDemand,
  IsolationPolicyRestriction,
  IsolationWorkspace,
} from "../../../runtime/isolation-access-policy";
import type { LoadedRunnerIsolationSettings } from "./isolation-settings";

import {
  IsolationPolicyError,
  parseIsolationRestriction,
  resolveIsolationPolicy,
} from "../../../runtime/isolation-access-policy";

import { MaisterError } from "@/lib/errors";

const FLOW_WORKSPACE_CEILING = {
  none: "none",
  read: "repo_read",
  write: "worktree",
} as const;
const SLOT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;

type IsolationAuthority = Readonly<{
  ownerId: string;
  authorityDigest: string;
  grants: IsolationGrants;
}> &
  (
    | Readonly<{ kind: "project"; policy?: never }>
    | Readonly<{
        kind: "company" | "personal";
        policy?: IsolationPolicyRestriction | null;
      }>
  );

export type RunnerIsolationContext = Readonly<{
  settings: LoadedRunnerIsolationSettings;
  authority: IsolationAuthority;
  workload: Readonly<{
    demand: IsolationPolicyDemand;
    restriction?: IsolationPolicyRestriction | null;
    flowWorkspaceAccess?: keyof typeof FLOW_WORKSPACE_CEILING;
    tools?: Readonly<Partial<Record<CapabilityAgent, readonly string[]>>>;
    /** Names from the authorized distribution/materialization result, after withheld MCPs are removed. */
    approvedMcpIds?: readonly AgentMcpServer["name"][];
  }>;
}>;

export function requireIsolationAuthority(
  expected: IsolationAuthority["kind"],
  context: RunnerIsolationContext | undefined,
): void {
  if (context && context.authority.kind !== expected) {
    throw unavailableIsolation(
      "Execution isolation authority does not match the runner owner",
    );
  }
}

function unavailableIsolation(message: string): MaisterError {
  return new MaisterError("PRECONDITION", message, {
    details: { reason: "launch_isolation_unavailable" },
  });
}

function restriction(
  value: IsolationPolicyRestriction | null | undefined,
): IsolationPolicyRestriction | null {
  return value == null ? null : parseIsolationRestriction(value);
}

export function projectRunnerIsolation(
  runner: { readonly id: string; readonly capabilityAgent: string },
  slot: string,
  context: RunnerIsolationContext | undefined,
  assignedWorkspace?: IsolationWorkspace,
  options?: Readonly<{ allowDrain?: boolean }>,
): Readonly<{ isolationDecision?: StoredIsolationDecision }> {
  if (context === undefined) return {};

  const { settings, authority, workload } = context;
  const { project } = settings;
  const selected = settings.runners.get(runner.id);

  if (
    !selected ||
    selected.id !== runner.id ||
    !SLOT.test(slot) ||
    !SHA256.test(authority.authorityDigest)
  ) {
    throw unavailableIsolation(
      "Execution isolation settings or workload authority are incomplete",
    );
  }
  if (
    authority.kind === "project"
      ? project?.id !== authority.ownerId
      : project !== null
  ) {
    throw unavailableIsolation(
      "Execution isolation settings do not match their owner",
    );
  }
  if (
    assignedWorkspace !== undefined &&
    assignedWorkspace !== workload.demand.workspace
  ) {
    throw unavailableIsolation(
      "Execution isolation workspace does not match the assigned workload",
    );
  }

  const approvedMcpIds = workload.approvedMcpIds ?? [];
  const runnerTools = Object.entries(workload.tools ?? {}).find(
    ([agent]) => agent === runner.capabilityAgent,
  )?.[1];
  const toolIds = authority.grants.toolIds?.filter(
    (id) => runnerTools === undefined || runnerTools.includes(id),
  );
  const mcpIds = authority.grants.mcpIds?.filter((id) =>
    approvedMcpIds.includes(id),
  );
  const workspace =
    workload.flowWorkspaceAccess !== undefined
      ? FLOW_WORKSPACE_CEILING[workload.flowWorkspaceAccess]
      : undefined;

  try {
    const decision = resolveIsolationPolicy({
      platform: restriction(settings.platform.policy),
      restrictions: [
        { layer: "runner", restriction: restriction(selected.policy) },
        {
          layer: authority.kind,
          restriction: restriction(
            authority.kind === "project" ? project?.policy : authority.policy,
          ),
        },
        { layer: "workload", restriction: restriction(workload.restriction) },
        {
          layer: "workspace",
          restriction: workspace === undefined ? null : { workspace },
        },
      ],
      assignedGrants: { ...authority.grants, toolIds, mcpIds },
      demand: workload.demand,
    });

    if (!decision.allowed) {
      throw new MaisterError(
        "PRECONDITION",
        "Workload access exceeds the execution isolation ceiling",
        {
          details: {
            reason: "launch_isolation_access_exceeds_ceiling",
            field: decision.field,
            limitingLayer: decision.limitingLayer,
          },
        },
      );
    }
    if (
      decision.required &&
      settings.admissionState !== "active" &&
      !(options?.allowDrain && settings.admissionState === "drain")
    ) {
      throw unavailableIsolation(
        "Protected execution admission is unavailable",
      );
    }

    return {
      isolationDecision: {
        version: 1,
        slot,
        runnerId: runner.id,
        required: decision.required,
        policy: decision.policy,
        policyDigest: decision.policyDigest,
        sourceRevisions: {
          platform: settings.platform.revision,
          project:
            project === null
              ? null
              : { id: project.id, revision: project.revision },
          runner: { id: selected.id, revision: selected.revision },
          authorityDigest: authority.authorityDigest,
        },
      },
    };
  } catch (error) {
    if (error instanceof IsolationPolicyError) {
      throw new MaisterError(
        "PRECONDITION",
        "Execution isolation settings are invalid",
        {
          cause: error,
          details: { reason: "launch_isolation_unavailable" },
        },
      );
    }

    throw error;
  }
}
