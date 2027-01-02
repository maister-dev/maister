import "server-only";

import type { LoadedRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type {
  StoredIsolationCapture,
  StoredIsolationDecision,
} from "@/lib/db/isolation-storage-types";
import type { Db } from "@/lib/execution-host/db";

import { isDeepStrictEqual } from "node:util";

import { projectRunnerIsolation } from "@/lib/acp-runners/isolation-policy";
import {
  loadRunnerIsolationSettings,
  readRunnerIsolationSettings,
} from "@/lib/acp-runners/isolation-settings";
import { MaisterError } from "@/lib/errors";

import { CONVERSATION_PROVIDER_DESTINATION } from "../../../runtime/conversation-session";

import { approvedEgressFromSettings } from "./policy-helpers";

/** Narrow the approved project destinations to one provider. No task grants carry over. */
export async function resolveConversationIsolation(
  db: Db,
  projectId: string,
  runner: RunnerSnapshot,
  authorityDigest: string,
): Promise<StoredIsolationDecision> {
  const settings = await readRunnerIsolationSettings(
    { projectId, runnerIds: [runner.id] },
    db,
  );
  const granted = approvedEgressFromSettings(settings, runner.id);

  if (!granted?.destinationIds.includes(CONVERSATION_PROVIDER_DESTINATION))
    throw new MaisterError(
      "PRECONDITION",
      "Conversation provider access is unavailable",
      {
        details: { reason: "purpose_isolation_unavailable" },
      },
    );
  const grants = { destinationIds: [CONVERSATION_PROVIDER_DESTINATION] };
  const { isolationDecision } = projectRunnerIsolation(
    runner,
    "default",
    {
      settings,
      authority: {
        kind: "project",
        ownerId: projectId,
        authorityDigest,
        grants,
      },
      workload: {
        demand: {
          required: true,
          workspace: "none",
          network: "allowlist",
          requiredGrants: grants,
        },
        restriction: { limits: { timeoutMs: 300_000 } },
      },
    },
    "none",
  );

  if (
    !isolationDecision?.required ||
    isolationDecision.policy.hardLimits.length
  )
    throw new MaisterError(
      "PRECONDITION",
      "Conversation isolation is unavailable",
      {
        details: { reason: "purpose_isolation_unavailable" },
      },
    );

  return isolationDecision;
}

export type StandaloneAgentIsolationOwner = Readonly<{
  projectId: string;
  runner: Pick<RunnerSnapshot, "id" | "capabilityAgent">;
  authorityDigest: string;
}>;

function isolationSettingsAddress(owner: StandaloneAgentIsolationOwner) {
  return { projectId: owner.projectId, runnerIds: [owner.runner.id] };
}

function resolveStandaloneLegacyCapture(
  owner: StandaloneAgentIsolationOwner,
  settings: LoadedRunnerIsolationSettings,
): StoredIsolationCapture | null {
  const required =
    settings.platform.policy?.required ||
    settings.project?.policy?.required ||
    settings.runners.get(owner.runner.id)?.policy?.required;

  if (required) {
    throw new MaisterError(
      "PRECONDITION",
      "Execution isolation is unavailable for this launch",
      {
        details: { reason: "launch_isolation_unavailable" },
      },
    );
  }
  if (settings.admissionState === "prepare") return null;

  const { isolationDecision } = projectRunnerIsolation(
    owner.runner,
    "default",
    {
      settings,
      authority: {
        kind: "project",
        ownerId: owner.projectId,
        authorityDigest: owner.authorityDigest,
        grants: {},
      },
      workload: { demand: { workspace: "none" } },
    },
    "none",
  );

  if (!isolationDecision || isolationDecision.required) {
    throw new MaisterError(
      "PRECONDITION",
      "Execution isolation is unavailable for this launch",
      {
        details: { reason: "launch_isolation_unavailable" },
      },
    );
  }

  return { slots: [isolationDecision], workspace: null };
}

/** Refuse required isolation before ordinary readiness and preparation can run. */
export async function preflightStandaloneAgentIsolation(
  db: Db,
  owner: StandaloneAgentIsolationOwner,
): Promise<LoadedRunnerIsolationSettings> {
  const settings = await readRunnerIsolationSettings(
    isolationSettingsAddress(owner),
    db,
  );

  resolveStandaloneLegacyCapture(owner, settings);

  return settings;
}

/** Recompute under the existing external admission and Run transaction. */
export async function captureStandaloneAgentIsolation(
  tx: Db,
  owner: StandaloneAgentIsolationOwner,
  expected: LoadedRunnerIsolationSettings,
): Promise<StoredIsolationCapture | null> {
  const settings = await loadRunnerIsolationSettings(
    isolationSettingsAddress(owner),
    tx,
  );

  if (!isDeepStrictEqual(settings, expected)) {
    throw new MaisterError("CONFLICT", "Launch settings have changed", {
      details: { reason: "launch_settings_changed" },
    });
  }

  return resolveStandaloneLegacyCapture(owner, settings);
}
