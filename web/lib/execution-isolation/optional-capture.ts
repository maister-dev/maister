import "server-only";

import type { LoadedRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import type {
  StoredIsolationCapture,
  StoredIsolationDecision,
} from "@/lib/db/isolation-storage-types";
import type { Db } from "@/lib/execution-host/db";
import type { projectHostOperations } from "@/lib/db/schema";

type ProjectHostOperationRow = typeof projectHostOperations.$inferSelect;

import {
  IsolationPolicyError,
  isolationPolicyDigest,
  parseIsolationRestriction,
  resolveIsolationPolicy,
  type IsolationPolicyRestriction,
} from "../../../runtime/isolation-access-policy";
import { loadRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { isMaisterError, MaisterError } from "@/lib/errors";

function isolationUnavailable(message?: string): never {
  throw new MaisterError(
    "PRECONDITION",
    message ?? "Execution isolation is unavailable for this launch",
    { details: { reason: "launch_isolation_unavailable" } },
  );
}

function restriction(
  value: IsolationPolicyRestriction | null | undefined,
): IsolationPolicyRestriction | null {
  return value == null ? null : parseIsolationRestriction(value);
}

export function isProtectedSetupOperation(
  row: Pick<
    ProjectHostOperationRow,
    "purpose" | "isolationCaptureVersion" | "isolationDecision"
  >,
): boolean {
  return (
    row.purpose === "dependency_setup" &&
    row.isolationCaptureVersion === 1 &&
    row.isolationDecision?.required === true
  );
}

export function isProtectedProjectOperation(
  row: Pick<
    ProjectHostOperationRow,
    "purpose" | "isolationCaptureVersion" | "isolationDecision"
  >,
): boolean {
  return (
    (row.purpose === "dependency_setup" || row.purpose === "mcp_probe") &&
    row.isolationCaptureVersion === 1 &&
    row.isolationDecision?.required === true
  );
}

function buildOptionalDecision(input: Readonly<{
  slot: string;
  platform: Readonly<{
    revision: number;
    policy: IsolationPolicyRestriction | null;
  }>;
  project: Readonly<{
    id: string;
    revision: number;
    policy: IsolationPolicyRestriction | null;
  }> | null;
  runner: Readonly<{
    id: string;
    revision: number;
    policy: IsolationPolicyRestriction | null;
  }> | null;
  authorityDigest: string;
}>): StoredIsolationDecision {
  const decision = resolveIsolationPolicy({
    platform: restriction(input.platform.policy),
    restrictions: [
      ...(input.runner
        ? [{ layer: "runner" as const, restriction: restriction(input.runner.policy) }]
        : []),
      ...(input.project
        ? [{ layer: "project" as const, restriction: restriction(input.project.policy) }]
        : []),
    ],
    assignedGrants: {},
    demand: { workspace: "none", network: "none" },
  });

  if (!decision.allowed || decision.required) {
    isolationUnavailable("Execution isolation is unavailable for this launch");
  }

  return {
    version: 1,
    slot: input.slot,
    runnerId: input.runner?.id ?? null,
    required: false,
    policy: decision.policy,
    policyDigest: isolationPolicyDigest(decision.policy),
    sourceRevisions: {
      platform: input.platform.revision,
      project: input.project
        ? { id: input.project.id, revision: input.project.revision }
        : null,
      runner: input.runner
        ? { id: input.runner.id, revision: input.runner.revision }
        : null,
      authorityDigest: input.authorityDigest,
    },
  };
}

/**
 * Build a version-1 `required: false` capture for task preview and admission
 * during `active` and `drain` when no layer requires isolation. Returns `null`
 * in `prepare` or whenever any applicable policy requires isolation.
 */
export function buildOptionalTaskIsolationCapture(
  settings: LoadedRunnerIsolationSettings,
  input: Readonly<{
    slots: readonly Readonly<{ slotKey: string; runnerId: string }>[];
    authoritySource: readonly unknown[];
  }>,
): StoredIsolationCapture | null {
  if (settings.admissionState === "prepare" || !settings.project) return null;
  if (
    input.slots.length === 0 ||
    settings.platform.policy?.required ||
    settings.project.policy?.required
  )
    return null;

  const authorityDigest = workspaceEvidenceDigest([
    "optional-task-isolation.v1",
    ...input.authoritySource,
  ]);
  const decisions: StoredIsolationDecision[] = [];

  for (const { slotKey, runnerId } of input.slots) {
    const runner = settings.runners.get(runnerId);

    if (!runner || runner.policy?.required) return null;
    try {
      decisions.push(
        buildOptionalDecision({
          slot: slotKey,
          platform: settings.platform,
          project: settings.project,
          runner,
          authorityDigest,
        }),
      );
    } catch (error) {
      if (error instanceof IsolationPolicyError || isMaisterError(error)) {
        return null;
      }
      throw error;
    }
  }

  return { slots: decisions, workspace: null };
}

/**
 * Capture a version-1 `required: false` isolation record for a Run writer
 * during `active` and `drain` admission modes. Returns `null` in `prepare`,
 * and fails cleanly with `PRECONDITION launch_isolation_unavailable` if any
 * applicable policy layer requires isolation.
 */
export async function captureOptionalRunIsolation(
  tx: Db,
  input: Readonly<{
    projectId: string | null;
    slots: readonly Readonly<{ slotKey: string; runnerId: string }>[];
    authoritySource: readonly unknown[];
  }>,
): Promise<
  | Readonly<{
      isolationCaptureVersion: 1;
      isolationDecisions: StoredIsolationCapture;
    }>
  | Readonly<{
      isolationCaptureVersion?: undefined;
      isolationDecisions?: undefined;
    }>
> {
  const runnerIds = [...new Set(input.slots.map((s) => s.runnerId))];
  const settings = await loadRunnerIsolationSettings(
    { projectId: input.projectId, runnerIds },
    tx,
  );
  const required =
    Boolean(settings.platform.policy?.required) ||
    Boolean(settings.project?.policy?.required) ||
    runnerIds.some((id) => Boolean(settings.runners.get(id)?.policy?.required));

  if (required) isolationUnavailable();
  if (settings.admissionState === "prepare") return {};

  const authorityDigest = workspaceEvidenceDigest([
    "optional-run-isolation.v1",
    ...input.authoritySource,
  ]);
  const slots: StoredIsolationDecision[] = input.slots.map(
    ({ slotKey, runnerId }) => {
      const runner = settings.runners.get(runnerId);

      if (!runner) isolationUnavailable("Runner isolation settings unavailable");

      return buildOptionalDecision({
        slot: slotKey,
        platform: settings.platform,
        project: settings.project,
        runner,
        authorityDigest,
      });
    },
  );

  return {
    isolationCaptureVersion: 1,
    isolationDecisions: { slots, workspace: null },
  };
}

/**
 * Capture a version-1 `required: false` isolation decision for ordinary
 * `dependency_setup` or `mcp_probe` project operations in `active`/`drain`.
 */
export async function captureOptionalProjectOperationIsolation(
  tx: Db,
  input: Readonly<{
    projectId: string;
    purpose: "dependency_setup" | "mcp_probe";
    runnerId: string | null;
    authorityDigest: string;
  }>,
): Promise<
  | Readonly<{
      isolationCaptureVersion: 1;
      isolationDecision: StoredIsolationDecision;
    }>
  | Readonly<{
      isolationCaptureVersion?: undefined;
      isolationDecision?: undefined;
    }>
> {
  const runnerIds = input.runnerId ? [input.runnerId] : [];
  const settings = await loadRunnerIsolationSettings(
    { projectId: input.projectId, runnerIds },
    tx,
  );
  const runner = input.runnerId ? settings.runners.get(input.runnerId) ?? null : null;
  const required =
    Boolean(settings.platform.policy?.required) ||
    Boolean(settings.project?.policy?.required) ||
    Boolean(runner?.policy?.required);

  if (required) {
    throw new MaisterError(
      "PRECONDITION",
      input.purpose === "mcp_probe"
        ? "Protected project MCP probes are not available"
        : "Protected project dependency setup is unavailable",
      { details: { reason: "isolation_unavailable" } },
    );
  }
  if (settings.admissionState === "prepare") return {};
  if (!settings.project || (input.runnerId && !runner)) {
    throw new MaisterError(
      "PRECONDITION",
      "Project operation isolation settings are unavailable",
      { details: { reason: "isolation_unavailable" } },
    );
  }

  return {
    isolationCaptureVersion: 1,
    isolationDecision: buildOptionalDecision({
      slot: input.purpose,
      platform: settings.platform,
      project: settings.project,
      runner,
      authorityDigest: input.authorityDigest,
    }),
  };
}
