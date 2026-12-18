import "server-only";

import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { ProductPublisher } from "@/lib/product-workspace/artifact-publication";

import { and, eq, isNull } from "drizzle-orm";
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
import { lockCurrentSessionAssignment } from "@/lib/execution-host/session-binding";
import {
  addressedWorkspaceMatchesAssignment,
  lockWorkspaceCaptureSource,
  readAddressedWorkspaceChangePreview,
} from "@/lib/execution-host/workspace-preparation";
import { settleWorkspaceMedia } from "@/lib/execution-host/workspace-media-publication";
import { captureRunWorkspaceMedia } from "@/lib/execution-host/workspace-review";
import { readLocalWorktreeChangePreview } from "@/lib/worktree";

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
  producerScope: string,
) {
  await publisher.recheck(tx);
  const [publication] = await tx
    .select()
    .from(mediaPublications)
    .where(
      and(
        eq(mediaPublications.runId, publisher.runId),
        eq(mediaPublications.producerScope, producerScope),
        eq(mediaPublications.intentKey, intentKey),
      ),
    );

  return publication ?? null;
}

async function selectPublisherWorkspace(tx: ExecutionDbTransaction, publisher: ProductPublisher, workspaceId?: string) {
  const assignment = await lockCurrentSessionAssignment(tx, publisher);
  if (!assignment || assignment.epoch !== publisher.assignmentEpoch || assignment.addressedStopRequestedAt) unavailable();

  const candidates = await tx.select().from(workspaces).where(and(
    eq(workspaces.runId, publisher.runId),
    isNull(workspaces.removedAt),
    workspaceId ? eq(workspaces.id, workspaceId) : undefined,
  )).for("share");
  const owned = candidates.filter((candidate) => candidate.ownershipKind === "legacy_path" ||
    addressedWorkspaceMatchesAssignment(candidate, assignment));
  const workspace = owned.length === 1 ? owned[0] : undefined;
  if (!workspace?.baseCommit) unavailable();

  return { ...workspace, baseCommit: workspace.baseCommit };
}

export async function readScopedRunMediaSources(db: Db, publisher: ProductPublisher, signal: AbortSignal) {
  const workspace = await db.transaction(async (tx) => {
    await publisher.recheck(tx);

    return selectPublisherWorkspace(tx, publisher);
  });
  signal.throwIfAborted();
  const selection = { mode: "changes", includeIndexWitness: true, limit: 1 } as const;
  const page = workspace.ownershipKind === "host_owned"
    ? await readAddressedWorkspaceChangePreview(db, workspace, { ...selection, base: workspace.baseCommit })
    : await readLocalWorktreeChangePreview({
        workspaceId: workspace.id, worktreePath: workspace.worktreePath ?? "",
        parentRepoPath: workspace.parentRepoPath ?? "", base: workspace.baseCommit,
        signal, selection,
      });
  signal.throwIfAborted();
  await db.transaction(async (tx) => {
    await publisher.recheck(tx);
    await lockWorkspaceCaptureSource(tx, workspace, publisher);
  });

  if (!("items" in page) || !page.indexWitness)
    throw new MaisterError("ACP_PROTOCOL", "The workspace owner did not provide its staged-content witness");

  return { workspaceId: workspace.id, sourceWitness: page.sourceWitness, indexWitness: page.indexWitness };
}

export async function readScopedRunMedia(
  db: Db,
  publisher: ProductPublisher,
  intentKey: string,
  signal: AbortSignal,
) {
  if (!mediaIntentKey.safeParse(intentKey).success) unavailable();
  const publication = await db.transaction((tx) =>
    readScopedIntent(tx, publisher, intentKey, `turn:${publisher.turnId}`),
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
  return publishBoundRunMedia(db, publisher, declaration, `turn:${publisher.turnId}`, signal);
}

export async function publishFinalFlowVisualOutput(
  db: Db,
  publisher: ProductPublisher,
  output: { id: string; fileName: string },
  signal: AbortSignal,
) {
  return publishBoundRunMedia(db, publisher, {
    intentKey: output.id, name: output.fileName, source: { kind: "named_output", name: output.id },
  }, `flow-visual-output:${publisher.turnId}`, signal);
}

async function publishBoundRunMedia(
  db: Db,
  publisher: ProductPublisher,
  declaration: Declaration,
  producerScope: string,
  signal: AbortSignal,
) {
  const { turnId } = publisher;
  const { source, intentKey, name: displayName } = declaration;
  const previous = await db.transaction((tx) =>
    readScopedIntent(tx, publisher, intentKey, producerScope),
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
  const workspace = await db.transaction(async (tx) => {
    await publisher.recheck(tx);
    return selectPublisherWorkspace(tx, publisher, source.kind === "workspace_capture" ? source.workspaceId : undefined);
  });
  if (source.kind === "named_output" && workspace.ownershipKind !== "host_owned") unavailable();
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
  const { publication, seal, replayed, authorize } = await captureRunWorkspaceMedia({
    db,
    workspace,
    signal,
    authorize: publisher.recheck,
    producerScope,
    producerAuthority: publisher.producerAuthority,
    selection: { path, side, witness, intentKey, displayName },
    ...(source.kind === "named_output"
      ? { producer: { attemptId: turnId, outputName: source.name,
          ...(!previous || previous.sourceWitness.declaredOutput === true ? { declaredOutput: true as const } : {}),
          ...(named?.visualEvidence && { visualEvidence: named.visualEvidence }),
        } }
      : {}),
  });

  return {
    publication: await settleWorkspaceMedia({
      db,
      publication,
      authorize,
      signal,
      hostSeal: seal,
    }),
    replayed,
  };
}
