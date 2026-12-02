import "server-only";

import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { ProductPublisher } from "@/lib/product-workspace/artifact-publication";

import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { isPublicChangePath } from "../../../runtime/workspace-change-preview";

import {
  flowRevisions,
  mediaPublications,
  nodeAttempts,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { namedVisualEvidence } from "@/lib/media-review/visual-evidence";
import { mediaIntentKey, scopedMediaPublicationInput } from "./workspace-media";
import { readAddressedWorkspaceChangePreview } from "@/lib/execution-host/workspace-preparation";
import { settleWorkspaceMedia } from "@/lib/execution-host/workspace-media-publication";
import { captureAddressedWorkspaceMedia } from "@/lib/execution-host/workspace-review";

type Declaration = z.infer<typeof scopedMediaPublicationInput>;
const outputDeclaration = z.object({
  nodes: z.array(
    z.object({
      id: z.string(),
      output: z
        .object({
          produces: z
            .array(z.object({ id: z.string(), path: z.string().optional(), visual_evidence: namedVisualEvidence.optional() }))
            .optional(),
        })
        .optional(),
    }),
  ),
});

function unavailable(): never {
  throw new MaisterError("PRECONDITION", "Declared run output is unavailable", {
    details: { reason: "resource_unavailable" },
  });
}

async function findDeclaringNodeOutput(
  tx: Db,
  publisher: ProductPublisher,
  outputName: string,
) {
  const [owner] = await tx
    .select({
      kind: runs.runKind,
      nodeId: nodeAttempts.nodeId,
      manifest: flowRevisions.manifest,
    })
    .from(runs)
    .innerJoin(
      nodeAttempts,
      and(
        eq(nodeAttempts.runId, runs.id),
        eq(nodeAttempts.id, publisher.turnId),
      ),
    )
    .innerJoin(flowRevisions, eq(flowRevisions.id, runs.flowRevisionId))
    .where(eq(runs.id, publisher.runId));
  if (owner?.kind !== "flow") unavailable();
  const manifest = outputDeclaration.safeParse(owner.manifest);
  if (!manifest.success) unavailable();
  const outputs = manifest.data.nodes
    .find(({ id }) => id === owner.nodeId)
    ?.output?.produces?.filter(({ id }) => id === outputName);
  const output = outputs?.length === 1 ? outputs[0] : undefined;
  const path = output?.path;
  if (!path || !isPublicChangePath(path)) unavailable();

  return { path, visualEvidence: output?.visual_evidence };
}

async function readScopedIntent(
  tx: ExecutionDbTransaction,
  publisher: ProductPublisher,
  intentKey: string,
) {
  await publisher.recheck(tx);
  const [publication] = await tx
    .select()
    .from(mediaPublications)
    .where(
      and(
        eq(mediaPublications.runId, publisher.runId),
        eq(mediaPublications.producerScope, `turn:${publisher.turnId}`),
        eq(mediaPublications.intentKey, intentKey),
      ),
    );

  return publication ?? null;
}

export async function readScopedRunMedia(
  db: Db,
  publisher: ProductPublisher,
  intentKey: string,
  signal: AbortSignal,
) {
  if (!mediaIntentKey.safeParse(intentKey).success) unavailable();
  const publication = await db.transaction((tx) =>
    readScopedIntent(tx, publisher, intentKey),
  );
  if (!publication) unavailable();

  return settleWorkspaceMedia({
    db,
    publication,
    authorize: publisher.recheck,
    signal,
  });
}

export async function publishScopedRunMedia(
  db: Db,
  publisher: ProductPublisher,
  declaration: Declaration,
  signal: AbortSignal,
) {
  const { runId, turnId } = publisher;
  const { source, intentKey, name: displayName } = declaration;
  const previous = await db.transaction((tx) =>
    readScopedIntent(tx, publisher, intentKey),
  );
  if (previous) {
    const bound = previous.sourceWitness;
    const equivalent =
      source.kind === "named_output"
        ? bound.outputName === source.name
        : bound.workspaceId === source.workspaceId &&
          bound.witness === source.witness &&
          bound.path === source.path &&
          bound.side === source.side;
    if (
      previous.sourceKind !== source.kind ||
      bound.displayName !== displayName ||
      !equivalent
    )
      throw new MaisterError(
        "CONFLICT",
        "Media intent conflicts with an existing publication",
        { details: { reason: "intent_conflict" } },
      );
    const settled = await settleWorkspaceMedia({
      db,
      publication: previous,
      authorize: publisher.recheck,
      signal,
    });
    if (settled.state === "available")
      return { publication: settled, replayed: true };
  }
  const candidates = await db
    .select()
    .from(workspaces)
    .where(
      and(
        eq(workspaces.runId, runId),
        source.kind === "workspace_capture"
          ? eq(workspaces.id, source.workspaceId)
          : undefined,
      ),
    );
  const retained = candidates.filter(
    ({ removedAt, preparationAssignmentId }) =>
      !removedAt && preparationAssignmentId === publisher.assignmentId,
  );
  const workspace = retained.length === 1 ? retained[0] : undefined;
  if (!workspace?.baseCommit) unavailable();
  const named = source.kind === "named_output"
    ? await db.transaction(async (tx) => {
          await publisher.recheck(tx);

          return findDeclaringNodeOutput(tx, publisher, source.name);
        }) : undefined;
  const path = source.kind === "workspace_capture" ? source.path : named?.path;
  if (!path) unavailable();
  const side = source.kind === "workspace_capture" ? source.side : "worktree";
  const witness =
    source.kind === "workspace_capture"
      ? source.witness
      : typeof previous?.sourceWitness.witness === "string"
        ? previous.sourceWitness.witness
        : (
            await readAddressedWorkspaceChangePreview(db, workspace, {
              base: workspace.baseCommit,
              mode: "changes",
              limit: 1,
            })
          ).sourceWitness;
  const { publication, seal, replayed } = await captureAddressedWorkspaceMedia({
    db,
    workspace,
    signal,
    authorize: publisher.recheck,
    producerScope: `turn:${turnId}`,
    selection: { path, side, witness, intentKey, displayName },
    ...(source.kind === "named_output"
      ? { producer: { attemptId: turnId, outputName: source.name,
          ...(named?.visualEvidence && { visualEvidence: named.visualEvidence }),
        } }
      : {}),
  });

  return {
    publication: await settleWorkspaceMedia({
      db,
      publication,
      authorize: publisher.recheck,
      signal,
      hostSeal: seal,
    }),
    replayed,
  };
}
