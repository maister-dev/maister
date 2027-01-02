import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { projects, taskLaunchRequests } from "@/lib/db/schema";
import type { TaskLaunchPlacementPolicy, TaskLaunchV2Request } from "./launch-schema";

import { databaseNow } from "@/lib/execution-host/enrollment/invitations";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { assertPinnedHostInProjectScope, resolveTaskLaunchPlacement } from "@/lib/execution-host/project-preference";
import { launchRefusal } from "./launch-refusal";

type PlacementProject = typeof projects.$inferSelect;
type PlacementSelection = Pick<TaskLaunchV2Request, "placement" | "executionHostId">;

const sourceWindowMs = 10 * 60_000;

/** Requests and retained agent snapshots can encode a pinned host either way. */
export function explicitLaunchPlacement(input: PlacementSelection): TaskLaunchPlacementPolicy | undefined {
  if (input.placement) return input.placement;
  return input.executionHostId ? { kind: "pinned", executionHostId: input.executionHostId } : undefined;
}

export async function resolvePolicy(
  db: Db,
  project: PlacementProject,
  input: PlacementSelection,
): Promise<TaskLaunchPlacementPolicy> {
  const policy = await previewLaunchPolicy(db, project, input);
  if (policy) return policy;
  throw launchRefusal("host_ineligible", "PRECONDITION");
}

/** A legacy local launch without a selected endpoint requires no managed host slot. */
export async function previewLaunchPolicy(
  db: Db,
  project: PlacementProject,
  input: PlacementSelection,
): Promise<TaskLaunchPlacementPolicy | null> {
  const explicit = explicitLaunchPlacement(input);
  if (explicit) return explicit;
  const pinned = project.defaultExecutionHostId;
  if (pinned) return { kind: "pinned", executionHostId: pinned };
  if (project.executionHostAutoPlacement) return { kind: "anyEligible" };
  const direct = await resolveTaskLaunchPlacement(db, project, undefined);
  if (direct) return { kind: "pinned", executionHostId: direct.selection.effectiveExecutionHostId };
  return null;
}

export function placementToken(metadataToken: string, project: PlacementProject, placement: TaskLaunchPlacementPolicy): string {
  return workspaceEvidenceDigest({
    version: 2,
    metadataToken,
    projectId: project.id,
    preferenceRevision: project.executionHostPreferenceRevision,
    sourceRevision: project.executionHostSourceRevision.toString(),
    placement,
  });
}

export async function assertPinnedPolicyScope(
  db: Db,
  project: PlacementProject,
  policy: TaskLaunchPlacementPolicy,
): Promise<void> {
  if (policy.kind !== "pinned") return;
  await assertPinnedHostInProjectScope(db, project.id, policy.executionHostId);
}

type PendingLaunch = Pick<
  typeof taskLaunchRequests.$inferInsert,
  | "id"
  | "projectId"
  | "taskId"
  | "principalKind"
  | "principalId"
  | "operation"
  | "requestKey"
  | "payloadDigest"
  | "reservationLane"
  | "isolationCaptureVersion"
  | "executionWitness"
  | "requestWitness"
>;

/** Deferred admission and atomic transfers use the same initial database identity. */
export async function pendingLaunchEnvelope(
  tx: Pick<Db, "execute">,
  policy: TaskLaunchPlacementPolicy,
  input: PendingLaunch,
  armedAt?: Date | null,
): Promise<typeof taskLaunchRequests.$inferInsert> {
  const now = await databaseNow(tx);
  const requestedAt = armedAt && armedAt > now ? armedAt : now;

  return {
    ...input,
    state: "pending_source",
    stateVersion: 1n,
    policyVersion: 2,
    policyKind: policy.kind,
    policyHostId: policy.kind === "pinned" ? policy.executionHostId : null,
    requestedAt,
    sourceDeadline: new Date(requestedAt.getTime() + sourceWindowMs),
  };
}
