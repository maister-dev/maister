import { z } from "zod";

import { PROTECTED_WORKSPACE_INPUTS } from "../../runtime/execution-host-control";
import { EXECUTION_ISOLATION, intersectOperations, MAX_HOST_OPERATIONS, WORKSPACE_ANSWER_FILES } from "../../runtime/execution-host-profile";
import { IsolationCapabilitySchema, type IsolationCapability } from "../../runtime/execution-isolation";
import { supportsProtectedWorkspaceInputs, workspaceShell } from "./workspace-platform";
import { isRuntimeEventWatermark } from "../../runtime/execution-host-reads";
import type { SupervisorRelease } from "./release-manifest";
import type { ExecutionHostOutboxContinuity } from "../../runtime/execution-host-hello";
import { artifactExecutionProfile } from "./artifact-execution-profile";

export const RUNNER_EPOCH_PATH = "/_workload/runner-checks/epoch";
export const RUNNER_EPOCH_HEADER = "x-maister-runner-epoch";
export const WORKLOAD_PROFILE_PATH = "/_workload/profile/v1";
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const version = z.string().min(1).max(128);

export const workloadProfileShape = z.strictObject({
  profileVersion: z.literal(1),
  hostKey: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u),
  storeId: identifier,
  bootId: identifier,
  backend: z.strictObject({ id: identifier, version }),
  supervisor: z.strictObject({
    release: version,
    buildId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u),
    revision: z.string().regex(/^[a-f0-9]{40}$/u),
  }).optional(),
  supportedWireVersions: z.array(z.number().int().min(1).max(65_535)).min(1).max(16)
    .refine((values) => new Set(values).size === values.length),
  operations: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/u)).max(MAX_HOST_OPERATIONS)
    .refine((values) => new Set(values).size === values.length),
  outboxContinuity: z.strictObject({
    streamId: z.uuid(),
    nextSequence: z.string().refine(isRuntimeEventWatermark),
    acknowledgedThrough: z.string().refine(isRuntimeEventWatermark).nullable(),
  }).optional(),
});

export type WorkloadProfile = z.infer<typeof workloadProfileShape>;
type WorkloadIdentity = Pick<WorkloadProfile, "hostKey" | "storeId" | "bootId">;

/** The installed driver must withdraw its observation on quarantine or a build/OS change. */
export type VerifiedIsolationSource = () => IsolationCapability | null;

export function currentIsolationCapability(
  identity: WorkloadIdentity,
  installed: SupervisorRelease | null,
  source?: VerifiedIsolationSource,
): IsolationCapability | undefined {
  if (!installed) return undefined;
  const observation = source?.();
  if (!observation) return undefined;
  const parsed = IsolationCapabilitySchema.safeParse(observation);
  if (!parsed.success || parsed.data.build !== installed.buildId || parsed.data.hostKey !== identity.hostKey ||
      parsed.data.storeId !== identity.storeId || parsed.data.bootId !== identity.bootId)
    return undefined;
  return parsed.data;
}

export function describeHostProcessWorkload(
  identity: WorkloadIdentity,
  release: SupervisorRelease | null,
  outboxContinuity: ExecutionHostOutboxContinuity,
  verifiedIsolation?: VerifiedIsolationSource,
): WorkloadProfile {
  const shell = workspaceShell();
  const protectedInputs = supportsProtectedWorkspaceInputs();
  const isolation = currentIsolationCapability(identity, release, verifiedIsolation);
  const methods = artifactExecutionProfile.operations.filter((name) =>
    (name !== EXECUTION_ISOLATION || isolation !== undefined) &&
    (shell || name !== "sendWorkspaceWorkload") &&
    (protectedInputs || (name !== PROTECTED_WORKSPACE_INPUTS && name !== WORKSPACE_ANSWER_FILES)));
  return workloadProfileShape.parse({
    profileVersion: 1,
    ...identity,
    backend: release?.backend ?? { id: "host-process", version: "1" },
    ...(release ? { supervisor: {
      release: release.release,
      buildId: release.buildId,
      revision: release.revision,
    } } : {}),
    supportedWireVersions: artifactExecutionProfile.supportedWireVersions,
    operations: intersectOperations(artifactExecutionProfile.operations, methods),
    outboxContinuity,
  });
}
