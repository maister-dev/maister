import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { deterministicRuntimeObjectId } from "./runtime-objects";

export function workspaceWorkloadCommandId(
  input: Readonly<{
    runId: string;
    assignmentId: string;
    operationKey: string;
  }>,
): string {
  return deterministicRuntimeObjectId({
    runId: input.runId,
    sourceKey: `workspace-workload:${input.assignmentId}:${input.operationKey}`,
    sha256: workspaceEvidenceDigest("workspace-workload-v1"),
  });
}
