import { z } from "zod";

import { executionHostWssOperations } from "../../runtime/execution-host-control";
import { SUPPORTED_EXECUTION_HOST_WIRE_VERSIONS } from "../../runtime/execution-host-hello";
import type { SupervisorRelease } from "./release-manifest";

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
  supportedWireVersions: z.array(z.number().int().positive()).min(1).max(16),
  operations: z.array(identifier).max(128),
});

export type WorkloadProfile = z.infer<typeof workloadProfileShape>;
type WorkloadIdentity = Pick<WorkloadProfile, "hostKey" | "storeId" | "bootId">;

export function describeHostProcessWorkload(
  identity: WorkloadIdentity,
  release: SupervisorRelease | null,
): WorkloadProfile {
  return {
    profileVersion: 1,
    ...identity,
    backend: release?.backend ?? { id: "host-process", version: "1" },
    ...(release ? { supervisor: {
      release: release.release,
      buildId: release.buildId,
      revision: release.revision,
    } } : {}),
    supportedWireVersions: [...SUPPORTED_EXECUTION_HOST_WIRE_VERSIONS],
    operations: [...executionHostWssOperations],
  };
}
