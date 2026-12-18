import "server-only";

import type { ExecutionHostTransport } from "./contracts";
import type { Db, ExecutionDbTransaction } from "./db";

import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";

import {
  executionHosts,
  executionRuntimeObjects,
  mediaPublications,
  retainedWorkspaceCaptures,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { workspaceCaptureControl } from "./workspace-capture-control";
import { settleWorkspaceMedia } from "./workspace-media-publication";
import { captureAddressedWorkspaceAttachment } from "./workspace-preparation";
import { confirmCaptureReceiptIdentity, confirmRetainedCaptureOwner, retireUndisclosableCapture } from "./workspace-retained-capture";

const claims = retainedWorkspaceCaptures;
const RETAINED_CAPTURE_SWEEP_BATCH = 20;

type CaptureSweepCursor = Readonly<{ expiresAt: string; commandId: string }>;
const captureSweepPositions = new WeakMap<Db, CaptureSweepCursor>();

/** Close dispatch before contacting the owner. Expiry alone never releases a workspace. */
export async function recoverRetainedCaptures(
  db: Db,
  transport: ExecutionHostTransport,
  now: Date,
  report: (runId: string, error: unknown) => void,
): Promise<void> {
  const cursor = captureSweepPositions.get(db);
  const hostAvailable = sql`(
    ${executionHosts.retiredAt} IS NULL
    AND (
      (${executionHosts.kind} = 'local_direct' AND ${executionHosts.readiness} = 'ready')
      OR (
        ${executionHosts.kind} = 'outbound'
        AND EXISTS (
          SELECT 1 FROM execution_host_delivery d
          WHERE d.host_id = ${executionHosts.id}
            AND d.closed_at IS NULL
            AND d.expires_at > statement_timestamp()
        )
      )
    )
  )`;
  const queryBatch = (after?: CaptureSweepCursor) =>
    db
      .select({
        claim: claims,
        publication: mediaPublications,
        workspace: workspaces,
        objectState: executionRuntimeObjects.state,
      })
      .from(claims)
      .innerJoin(mediaPublications, eq(mediaPublications.id, claims.publicationId))
      .innerJoin(workspaces, eq(workspaces.id, claims.workspaceId))
      .innerJoin(executionHosts, eq(executionHosts.id, claims.executionHostId))
      .innerJoin(executionRuntimeObjects, eq(executionRuntimeObjects.id, claims.objectId))
      .where(
        and(
          isNull(claims.settledAt),
          lte(claims.expiresAt, now),
          hostAvailable,
          ...(after
            ? [
                sql`(${claims.expiresAt}, ${claims.commandId}) > (${after.expiresAt}::timestamptz, ${after.commandId})`,
              ]
            : []),
        ),
      )
      .orderBy(asc(claims.expiresAt), asc(claims.commandId))
      .limit(RETAINED_CAPTURE_SWEEP_BATCH);

  let due = await queryBatch(cursor);
  if (due.length === 0 && cursor) {
    captureSweepPositions.delete(db);
    due = await queryBatch(undefined);
  }
  if (due.length === RETAINED_CAPTURE_SWEEP_BATCH) {
    const last = due[due.length - 1]!.claim;
    captureSweepPositions.set(db, {
      expiresAt: last.expiresAt.toISOString(),
      commandId: last.commandId,
    });
  } else {
    captureSweepPositions.delete(db);
  }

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
