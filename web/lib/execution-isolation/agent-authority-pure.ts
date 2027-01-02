import "server-only";

import type { LoadedRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import type { RunnerIsolationContext } from "@/lib/acp-runners/isolation-policy";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { EffectiveAgentDefinition } from "@/lib/agents/effective";
import type { StoredIsolationDecision } from "@/lib/db/isolation-storage-types";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { IsolationWorkspace } from "../../../runtime/isolation-access-policy";

import { projectRunnerIsolation } from "@/lib/acp-runners/isolation-policy";
import { agentDefinitionSha256 } from "@/lib/agents/activity-snapshot";
import { retryDigest } from "@/lib/agents/retry-digest";
import { permissionsFromSnapshot } from "@/lib/runs/execution-policy";

export type OfflineAgentAuthority = Pick<
  RunnerIsolationContext,
  "authority" | "workload"
>;

export type OfflineAgentInputs = Readonly<{
  projectId: string;
  agentId: string;
  effective: EffectiveAgentDefinition;
  runner: RunnerSnapshot;
  workspace: IsolationWorkspace;
  packageContentDigest: string;
  attachmentDigest: string;
  configurationDigest: string;
  selectedSkillCount: number;
  effectiveExternalMcps: readonly string[];
}>;

const sha256 = /^[a-f0-9]{64}$/u;

export function isOfflineCodexRunner(runner: RunnerSnapshot): boolean {
  return (
    Boolean(runner.id) &&
    runner.adapter === "codex" &&
    runner.capabilityAgent === "codex" &&
    runner.permissionPolicy === "default" &&
    runner.providerKind === "openai" &&
    runner.provider?.kind === "openai" &&
    Object.keys(runner.provider).length === 1 &&
    Object.keys(runner.env ?? {}).length === 0
  );
}

/** Consume current pinned package and runner facts from their existing owners. */
export function resolveOfflineAgentAuthority(
  input: OfflineAgentInputs,
): OfflineAgentAuthority | null {
  if (
    input.effective.parsed.kind !== "code_delivery" ||
    input.workspace !== "worktree"
  )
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
  const paired =
    parsed.kind === "code_delivery" &&
    parsed.platformMcp &&
    effective.requestedPlatformMcp === true;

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
    input.selectedSkillCount !== 0 ||
    input.effectiveExternalMcps.length > 0 ||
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
        workspace,
        network: "none",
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
