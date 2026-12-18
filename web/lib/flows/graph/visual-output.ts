import "server-only";

import type { FlowDriverClaim } from "./driver-claim";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { ProductPublisher } from "@/lib/product-workspace/artifact-publication";

import { and, eq } from "drizzle-orm";

import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import { assertFlowDriverClaim } from "./driver-claim";
import { nodeAttempts } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { getActiveAssignment } from "@/lib/execution-host/assignments";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { assertWorkspaceRunAuthority } from "@/lib/execution-host/workspace-input-authority";
import { settleWorkspaceMedia } from "@/lib/execution-host/workspace-media-publication";
import { publishFinalFlowVisualOutput } from "@/lib/services/scoped-media-publication";

type VisualOutput = Readonly<{
  runId: string;
  nodeAttemptId: string;
  id: string;
  path: string;
  signal?: AbortSignal;
  driverClaim?: FlowDriverClaim;
}>;

export async function retainAddressedVisualOutput(db: Db, output: VisualOutput) {
  const { runId, nodeAttemptId, id, path } = output;
  const assignment = await getActiveAssignment(db, runId);
  if (!assignment) throw new MaisterError("CONFLICT", "Visual output assignment is unavailable");
  const authorize = async (tx: ExecutionDbTransaction): Promise<void> => {
    if (output.driverClaim) await assertFlowDriverClaim(tx, output.driverClaim);
    const [attempt] = await tx.select({ id: nodeAttempts.id }).from(nodeAttempts)
      .where(and(eq(nodeAttempts.id, nodeAttemptId), eq(nodeAttempts.runId, runId), eq(nodeAttempts.status, "Running")))
      .for("share");
    const current = await getActiveAssignment(tx, runId);
    if (!attempt || current?.id !== assignment.id || current.epoch !== assignment.epoch)
      throw new MaisterError("CONFLICT", "Visual output attempt changed", { details: { reason: "stale_witness" } });
    await assertWorkspaceRunAuthority(tx, runId);
  };
  const claim = output.driverClaim;
  const publisher: ProductPublisher = {
    ...(claim?.scope === "assignment" && { producerAuthority: {
      kind: "driver", tokenDigest: workspaceEvidenceDigest(claim.token),
      ...(claim.specialistOwnerEpoch !== undefined && { specialistOwnerEpoch: claim.specialistOwnerEpoch }),
    } }),
    runId, turnId: nodeAttemptId, assignmentId: assignment.id, assignmentEpoch: assignment.epoch, recheck: authorize,
  };
  const deadline = AbortSignal.timeout(10_000);
  const signal = output.signal ? AbortSignal.any([output.signal, deadline]) : deadline;
  const name = path.split("/").at(-1)!;
  const { publication: initial } = await publishFinalFlowVisualOutput(db, publisher, { id, fileName: name }, signal);

  for (;;) {
    const publication = await settleWorkspaceMedia({ db, publication: initial, authorize, signal });
    if (publication.state === "available" && publication.objectId && publication.sha256 && publication.sizeBytes !== null)
      return { objectId: publication.objectId, sha256: publication.sha256, sizeBytes: Number(publication.sizeBytes), name, authorize };
    if (output.signal?.aborted) output.signal.throwIfAborted();
    if (deadline.aborted)
      throw new MaisterError("EXECUTOR_UNAVAILABLE", "Visual output seal has not been applied", { details: { reason: "visual_output_pending" } });
    await runEventWakeBus.wait(runId, 2_000, signal);
  }
}
