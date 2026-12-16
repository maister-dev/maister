import "server-only";

import type { ExecutionHostTransport } from "./contracts";
import type { Db, ExecutionDbTransaction } from "./db";

import { and, asc, eq, isNull, lte } from "drizzle-orm";

import { executionRuntimeObjects, mediaPublications, retainedWorkspaceCaptures, workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { workspaceCaptureControl } from "./workspace-capture-control";
import { settleWorkspaceMedia } from "./workspace-media-publication";
import { captureAddressedWorkspaceAttachment } from "./workspace-preparation";
import { confirmCaptureReceiptIdentity, confirmRetainedCaptureOwner, retireUndisclosableCapture } from "./workspace-retained-capture";

const claims = retainedWorkspaceCaptures;

/** Close dispatch before contacting the owner. Expiry alone never releases a workspace. */
export async function recoverRetainedCaptures(
  db: Db,
  transport: ExecutionHostTransport,
  now: Date,
  report: (runId: string, error: unknown) => void,
): Promise<void> {
  const due = await db.select({
    claim: claims, publication: mediaPublications, workspace: workspaces, objectState: executionRuntimeObjects.state,
  }).from(claims)
    .innerJoin(mediaPublications, eq(mediaPublications.id, claims.publicationId))
    .innerJoin(workspaces, eq(workspaces.id, claims.workspaceId))
    .innerJoin(executionRuntimeObjects, eq(executionRuntimeObjects.id, claims.objectId))
    .where(and(isNull(claims.settledAt), lte(claims.expiresAt, now)))
    .orderBy(asc(claims.expiresAt), asc(claims.commandId));

  for (const { claim, publication, workspace, objectState } of due) {
    const { commandId, runId } = claim;
    const authorize = (tx: ExecutionDbTransaction) => confirmRetainedCaptureOwner(tx, publication, claim);
    try {
      if (objectState === "pending") {
        const [held] = await db.update(claims).set({ state: "uncertain" })
          .where(and(eq(claims.commandId, commandId), isNull(claims.settledAt)))
          .returning({ id: claims.commandId });
        if (!held) continue;
        const { arguments: [, request] } = await workspaceCaptureControl(db, claim.executionHostId, {
          operation: "captureWorkspaceAttachment", arguments: [commandId],
        });
        if (!request.receiptOnly)
          throw new MaisterError("CONFLICT", "Retained capture reconciliation requires a receipt query");
        await captureAddressedWorkspaceAttachment(db, workspace, request,
          (tx) => confirmCaptureReceiptIdentity(tx, publication, claim), transport);
      }
      // The canonical event can arrive after a successful receipt. In that
      // case the object remains pending until the next recovery pass.
      if (await db.transaction((tx) => retireUndisclosableCapture(tx, publication, claim))) continue;
      await settleWorkspaceMedia({
        db, publication, authorize, signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      // The transport persists an exact rejection before throwing. A peer
      // may also have settled the same receipt while this worker was reading.
      const [current] = await db.select({ settledAt: claims.settledAt }).from(claims)
        .where(eq(claims.commandId, commandId));
      if (!current?.settledAt) report(runId, error);
    }
  }
}
