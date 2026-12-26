import "server-only";

import type { LoadedRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import type {
  StoredIsolationCapture,
  StoredIsolationDecision,
} from "@/lib/db/isolation-storage-types";

import { z } from "zod";

import {
  ISOLATION_ADMISSION_SLOT,
  isolationPolicyDigest,
} from "../../../runtime/isolation-access-policy";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { MaisterError } from "@/lib/errors";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const owner = z.strictObject({ id: z.string().min(1).max(256), revision });
const decisionWitness = z.strictObject({
  slot: z.string().regex(ISOLATION_ADMISSION_SLOT),
  sourceRevisions: z.strictObject({
    platform: revision,
    project: owner,
    runner: owner.nullable(),
    authorityDigest: digest,
  }),
  decisionDigest: digest,
});

export const taskIsolationWitnessSchema = z.strictObject({
  version: z.literal(1),
  slots: z
    .array(decisionWitness)
    .min(1)
    .max(64)
    .refine(
      (items) => new Set(items.map(({ slot }) => slot)).size === items.length,
    ),
  workspace: decisionWitness
    .extend({ slot: z.literal("workspace_command") })
    .nullable(),
});

export type TaskIsolationWitness = z.infer<typeof taskIsolationWitnessSchema>;

function witnessFor(decision: StoredIsolationDecision) {
  return {
    slot: decision.slot,
    sourceRevisions: decision.sourceRevisions,
    decisionDigest: workspaceEvidenceDigest(decision),
  };
}

export function taskIsolationWitness(
  capture: StoredIsolationCapture,
): TaskIsolationWitness {
  const witness = taskIsolationWitnessSchema.safeParse({
    version: 1,
    slots: capture.slots.map(witnessFor),
    workspace: capture.workspace ? witnessFor(capture.workspace) : null,
  });
  if (!witness.success) throw unavailable();

  return witness.data;
}

export function taskIsolationMetadataToken(
  metadataToken: string,
  capture: StoredIsolationCapture | null,
): string {
  return capture
    ? workspaceEvidenceDigest({
        metadataToken,
        isolationWitness: taskIsolationWitness(capture),
      })
    : metadataToken;
}

function unavailable(): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "Task isolation capture unavailable",
    {
      details: { reason: "launch_isolation_unavailable" },
    },
  );
}

/** Validate the exact admitted owners while their settings rows are locked. */
export function lockedTaskIsolationWitness(
  settings: LoadedRunnerIsolationSettings,
  capture: StoredIsolationCapture | null,
): TaskIsolationWitness | undefined {
  if (!capture && settings.admissionState === "prepare") return undefined;
  if (!capture || !settings.project) throw unavailable();
  const captureRequired =
    capture.slots.some((slot) => slot.required) ||
    Boolean(capture.workspace?.required);
  if (captureRequired && settings.admissionState !== "active")
    throw unavailable();
  for (const decision of [
    ...capture.slots,
    ...(capture.workspace ? [capture.workspace] : []),
  ]) {
    const source = decision.sourceRevisions;
    const runner = decision.runnerId
      ? settings.runners.get(decision.runnerId)
      : undefined;
    if (
      decision.policyDigest !== isolationPolicyDigest(decision.policy) ||
      (!runner && decision !== capture.workspace) ||
      (!decision.required &&
        (settings.platform.policy?.required ||
          settings.project.policy?.required ||
          runner?.policy?.required))
    )
      throw unavailable();
    if (
      source.platform !== settings.platform.revision ||
      source.project?.id !== settings.project.id ||
      source.project?.revision !== settings.project.revision ||
      source.runner?.id !== runner?.id ||
      source.runner?.revision !== runner?.revision
    )
      throw new MaisterError("CONFLICT", "Task isolation settings changed", {
        details: { reason: "launch_settings_changed" },
      });
  }
  return taskIsolationWitness(capture);
}
