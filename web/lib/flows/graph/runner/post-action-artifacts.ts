import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { NodeOutput } from "@/lib/config.schema";
import type { DeclaredAiWorkspaceFile } from "@/lib/execution-host/workspace-output-verification-control";
import type { CompiledNode } from "../compile";
import type {
  PlanReviewOutputBindings,
  ResolvedPlanReviewObjectIds,
} from "../plan-review-artifact";
import type { LoadedRun } from "../runner-core";

import { stat } from "node:fs/promises";
import path from "node:path";

import { and, eq, inArray } from "drizzle-orm";

import { captureExternalArtifactText } from "../artifact-content";
import {
  failArtifact,
  getCurrentArtifact,
  recordArtifact,
  recordCurrentArtifact,
} from "../artifact-store";
import { recordDefaultArtifacts } from "../default-artifacts";
import {
  assertFlowDriverClaim,
  assertFlowDriverCommit,
  isFlowDriverClaimLost,
} from "../driver-claim";
import { markNodeFailed } from "../ledger";
import { resolveDiffRange, runDirPath } from "../mutation-check";
import { waitForProjectedRuntimeObjects } from "../output-repair-runtime";
import { capturePlanReviewArtifacts } from "../plan-review-artifact";
import { asError, requireProjectFlowRun } from "../runner-core";
import { retainAddressedVisualOutput } from "../visual-output";

import {
  graphLog,
  refusalReason,
  type NodeResult,
  type PlanReviewCaptureTarget,
  type RunGraphOptions,
} from "./types";

import { executionRuntimeObjects } from "@/lib/db/schema";
import {
  isMaisterError,
  MaisterError,
  type MaisterErrorCode,
} from "@/lib/errors";
import { isFencedError } from "@/lib/execution-host";
import { isProjectionTransactionUnavailable } from "@/lib/execution-host/events/projection-transaction";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import {
  readAddressedHeadCommitSet,
  readAddressedWorkspacePatch,
} from "@/lib/execution-host/workspace-review";
import { nodeOutputMaxBytes } from "@/lib/instance-config";
import { resolveBaseRef, resolveRefSha } from "@/lib/worktree";

export type OutputDeclaration = NonNullable<NodeOutput["produces"]>[number];
export type VisualOutputDeclaration = OutputDeclaration & { path: string };

export type PostActionPlanReviewState = {
  bindings: PlanReviewOutputBindings | undefined;
  resolvedObjectIds: ResolvedPlanReviewObjectIds;
};

export type PostActionFailOutcome = {
  kind: "fail";
  errorCode: MaisterErrorCode;
  errorReason?: string;
};

export type OutputArtifactRecorder = {
  addressedVisualOutputs: VisualOutputDeclaration[];
  fileOutputs: OutputDeclaration[];
  files: Map<string, NonNullable<NodeResult["sealedArtifacts"]>[number]>;
  recordSealedArtifact: (
    tx: Db,
    produces: OutputDeclaration,
    seal: {
      objectId: string;
      sha256: string;
      sizeBytes: number;
      name?: string;
    },
    validity: "current" | "failed",
  ) => Promise<void>;
  recordFiles: (validity: "current" | "failed") => Promise<void>;
  recordVisualArtifact: (
    produces: VisualOutputDeclaration,
    validity: "current" | "failed",
  ) => Promise<void>;
  retainFailedOutputs: () => Promise<void>;
};

export type CaptureArtifactsOutcome = { kind: "ok" } | PostActionFailOutcome;

export type CaptureArtifactsArgs = {
  loaded: LoadedRun;
  node: CompiledNode;
  runId: string;
  nodeAttemptId: string;
  nodeAttemptNumber: number;
  artifactEnforcementActive: boolean;
  planReviewCaptureTarget: PlanReviewCaptureTarget | undefined;
  planReviewState: PostActionPlanReviewState;
  result: NodeResult;
  recorder: OutputArtifactRecorder;
  aiFilesPromoted: boolean;
  runtimeRoot: string;
  db: Db;
  rootDb: Db;
  opts: RunGraphOptions;
  log: typeof graphLog;
};

/**
 * Shared post-action node failure helper: optionally retains failed outputs,
 * emits the structured `post-action markNodeFailed` debug log with
 * `acpSessionId` preserved for rework/inspection (ADR-252 T06), and returns a
 * typed `PostActionFailOutcome`.
 */
export async function failNodeAndBreak(args: {
  db: Db;
  runId: string;
  nodeId: string;
  nodeAttemptId: string;
  acpSessionId?: string;
  failureSite: string;
  patch: Parameters<typeof markNodeFailed>[1];
  errorReason?: string;
  retainFailedOutputs?: () => Promise<void>;
  log: typeof graphLog;
}): Promise<PostActionFailOutcome> {
  if (args.retainFailedOutputs) {
    await args.retainFailedOutputs();
  }

  const acpSessionId = args.patch.acpSessionId ?? args.acpSessionId;

  args.log.debug(
    {
      runId: args.runId,
      nodeId: args.nodeId,
      nodeAttemptId: args.nodeAttemptId,
      hasAcpSessionId: Boolean(acpSessionId),
      failureSite: args.failureSite,
    },
    "post-action markNodeFailed",
  );
  await markNodeFailed(
    args.nodeAttemptId,
    { ...args.patch, acpSessionId },
    args.db,
  );

  return {
    kind: "fail",
    errorCode: args.patch.errorCode,
    ...(args.errorReason !== undefined
      ? { errorReason: args.errorReason }
      : {}),
  };
}

async function resolveRecordableFileObjectIds(
  tx: Db,
  runId: string,
  seals: readonly { objectId: string }[],
  filterProjectedFailed: boolean,
): Promise<string[]> {
  if (!filterProjectedFailed) {
    return seals.map((seal) => seal.objectId);
  }

  const rows = await tx
    .select({ id: executionRuntimeObjects.id })
    .from(executionRuntimeObjects)
    .where(
      and(
        eq(executionRuntimeObjects.runId, runId),
        inArray(
          executionRuntimeObjects.id,
          seals.length > 0
            ? seals.map((s) => s.objectId)
            : ["00000000-0000-0000-0000-000000000000"],
        ),
      ),
    );

  return rows.map((r: { id: string }) => r.id);
}

export function createOutputArtifactRecorder(args: {
  loaded: LoadedRun;
  node: CompiledNode;
  runId: string;
  nodeAttemptId: string;
  nodeAttemptNumber: number;
  artifactEnforcementActive: boolean;
  declaredAiFiles: readonly DeclaredAiWorkspaceFile[];
  sealedArtifacts: NodeResult["sealedArtifacts"];
  isAiFilesPromoted: () => boolean;
  db: Db;
  rootDb: Db;
  opts: RunGraphOptions;
  log: typeof graphLog;
}): OutputArtifactRecorder {
  const {
    loaded,
    node,
    runId,
    nodeAttemptId,
    nodeAttemptNumber,
    artifactEnforcementActive,
    declaredAiFiles,
    sealedArtifacts,
    isAiFilesPromoted,
    db,
    rootDb,
    opts,
    log: log2,
  } = args;

  const addressedVisualOutputs: VisualOutputDeclaration[] =
    artifactEnforcementActive &&
    loaded.workspace?.ownershipKind === "host_owned"
      ? (node.output?.produces ?? []).flatMap((item) =>
          item.path && item.visual_evidence
            ? [{ ...item, path: item.path }]
            : [],
        )
      : [];

  const recordSealedArtifact = async (
    tx: Db,
    produces: OutputDeclaration,
    seal: {
      objectId: string;
      sha256: string;
      sizeBytes: number;
      name?: string;
    },
    validity: "current" | "failed",
  ): Promise<void> => {
    const artifact = {
      id: `run:${nodeAttemptId}:${produces.id}`,
      runId,
      nodeAttemptId,
      nodeId: node.id,
      attempt: nodeAttemptNumber,
      artifactDefId: produces.id,
      kind: produces.kind,
      producer: "runner" as const,
      locator: {
        kind: "execution-object" as const,
        objectId: seal.objectId,
        ...(seal.name && { mediaName: seal.name }),
      },
      hash: seal.sha256,
      sizeBytes: seal.sizeBytes,
      validity,
      visibility: produces.visibility ?? "internal",
      retention: produces.retention ?? "run",
    };

    if (validity === "failed") await recordArtifact(artifact, tx);
    else {
      await recordCurrentArtifact(
        { ...artifact, requiredFor: produces.requiredFor },
        tx,
      );
    }
    log2.info(
      {
        nodeAttemptId,
        artifactId: produces.id,
        objectId: seal.objectId,
        byteCount: seal.sizeBytes,
        validity,
      },
      "workload-artifact-recorded",
    );
  };

  const fileOutputs =
    artifactEnforcementActive &&
    loaded.workspace?.ownershipKind === "host_owned"
      ? (node.output?.produces ?? []).filter(
          (item) => item.path !== undefined && !item.visual_evidence,
        )
      : [];
  const files = new Map(sealedArtifacts?.map((seal) => [seal.id, seal]));

  const recordFiles = async (validity: "current" | "failed"): Promise<void> => {
    if (!fileOutputs.length) return;
    const seals = [...files.values()];

    if (declaredAiFiles.length > 0 && seals.length > 0) {
      if (validity === "current") {
        await waitForProjectedRuntimeObjects({
          db,
          runId,
          objectIds: seals.map((seal) => seal.objectId),
          signal: opts.driver?.signal,
        });
      } else {
        await waitForProjectedRuntimeObjects({
          db,
          runId,
          objectIds: seals.map((seal) => seal.objectId),
          signal: opts.driver?.signal,
          timeoutMs: 2_000,
        }).catch(() => {});
      }
    }

    await db.transaction(async (tx) => {
      if (opts.driver) {
        if (
          validity === "current" &&
          opts.driver.claim.scope === "assignment"
        ) {
          await assertFlowDriverCommit(tx, opts.driver.claim);
        } else {
          await assertFlowDriverClaim(tx, opts.driver.claim);
        }
      }
      const idsToRecord = await resolveRecordableFileObjectIds(
        tx,
        runId,
        seals,
        validity === "failed" && declaredAiFiles.length > 0,
      );
      const idSet = new Set(idsToRecord);

      await assertRuntimeObjectsReferenceable(tx, idsToRecord);
      for (const output of fileOutputs) {
        if (validity === "failed") {
          const prior = await getCurrentArtifact(runId, output.id, tx);

          if (
            prior?.nodeId === node.id &&
            (prior.nodeAttemptId !== nodeAttemptId || isAiFilesPromoted())
          ) {
            await failArtifact(prior.id, tx);
          }
        }
        const seal = files.get(output.id);

        if (seal && idSet.has(seal.objectId)) {
          await recordSealedArtifact(tx, output, seal, validity);
        }
      }
    });
    if (declaredAiFiles.length > 0) {
      log2.info(
        {
          runId,
          nodeId: node.id,
          nodeAttemptId,
          count: seals.length,
          validity,
        },
        validity === "current"
          ? "output_repair.artifacts_promoted"
          : "output_repair.artifacts_retained_failed",
      );
    }
  };

  const recordVisualArtifact = async (
    produces: VisualOutputDeclaration,
    validity: "current" | "failed",
  ): Promise<void> => {
    const claim = opts.driver?.claim;
    const media = await retainAddressedVisualOutput(rootDb, {
      runId,
      nodeAttemptId,
      id: produces.id,
      path: produces.path,
      signal: opts.driver?.signal,
      driverClaim: claim,
    });

    await db.transaction(async (tx) => {
      await media.authorize(tx);
      await recordSealedArtifact(tx, produces, media, validity);
    });
  };

  const retainFailedOutputs = async (): Promise<void> => {
    await recordFiles("failed");
    for (const produces of addressedVisualOutputs) {
      try {
        await recordVisualArtifact(produces, "failed");
      } catch (error) {
        if (
          isFlowDriverClaimLost(error) ||
          isFencedError(error) ||
          isProjectionTransactionUnavailable(error)
        ) {
          throw error;
        }
        log2.warn(
          {
            nodeAttemptId,
            artifactId: produces.id,
            ...(isMaisterError(error)
              ? { code: error.code, reason: refusalReason(error) }
              : { code: "CRASH" }),
          },
          "failed-node-visual-output-unavailable",
        );
      }
    }
  };

  return {
    addressedVisualOutputs,
    fileOutputs,
    files,
    recordSealedArtifact,
    recordFiles,
    recordVisualArtifact,
    retainFailedOutputs,
  };
}

async function capturePlanReviewNodeArtifacts(
  args: CaptureArtifactsArgs,
  planReviewCapturedArtifactIds: Set<string>,
): Promise<CaptureArtifactsOutcome> {
  const {
    node,
    runId,
    nodeAttemptId,
    nodeAttemptNumber,
    planReviewCaptureTarget,
    planReviewState,
    result,
    db,
    opts,
    log: log2,
  } = args;

  if (!planReviewCaptureTarget || !planReviewState.bindings) {
    return { kind: "ok" };
  }

  try {
    const captured = await capturePlanReviewArtifacts({
      db,
      runId,
      bindings: planReviewState.bindings,
      resolvedObjectIds: planReviewState.resolvedObjectIds,
      maxBytes: nodeOutputMaxBytes(),
      transportForHost: opts.executionHosts?.transport
        ? async () => opts.executionHosts!.transport!
        : undefined,
    });
    const definitions = new Map(
      (node.output?.produces ?? []).map((produces) => [produces.id, produces]),
    );
    const planDocumentDefinition = definitions.get(
      planReviewCaptureTarget.settings.plan_document_artifact,
    );
    const planReviewDefinition = definitions.get(
      planReviewCaptureTarget.settings.plan_review_artifact,
    );

    if (!planDocumentDefinition || !planReviewDefinition) {
      throw new MaisterError(
        "CONFIG",
        `Plan-review artifacts are not declared on producer ${node.id}`,
      );
    }

    await recordCurrentArtifact(
      {
        id: `run:${nodeAttemptId}:${planDocumentDefinition.id}`,
        runId,
        nodeAttemptId,
        nodeId: node.id,
        attempt: nodeAttemptNumber,
        artifactDefId: planDocumentDefinition.id,
        kind: "plan",
        producer: "runner",
        locator: {
          kind: "execution-object",
          objectId: captured.planDocument.objectId,
        },
        hash: captured.planDocument.hash,
        sizeBytes: captured.planDocument.bytes,
        validity: "current",
        requiredFor: planDocumentDefinition.requiredFor,
        visibility: planDocumentDefinition.visibility ?? "internal",
        retention: planDocumentDefinition.retention ?? "run",
      },
      db,
    );
    await recordCurrentArtifact(
      {
        id: `run:${nodeAttemptId}:${planReviewDefinition.id}`,
        runId,
        nodeAttemptId,
        nodeId: node.id,
        attempt: nodeAttemptNumber,
        artifactDefId: planReviewDefinition.id,
        kind: "plan",
        producer: "runner",
        locator: {
          kind: "execution-object",
          objectId: captured.planReview.objectId,
        },
        hash: captured.planReview.hash,
        sizeBytes: captured.planReview.bytes,
        validity: "current",
        requiredFor: planReviewDefinition.requiredFor,
        visibility: planReviewDefinition.visibility ?? "internal",
        retention: planReviewDefinition.retention ?? "run",
      },
      db,
    );
    planReviewCapturedArtifactIds.add(planDocumentDefinition.id);
    planReviewCapturedArtifactIds.add(planReviewDefinition.id);
    log2.info(
      {
        nodeId: node.id,
        reviewNodeId: planReviewCaptureTarget.reviewNode.id,
        nodeAttemptId,
        planDocumentArtifactId: planDocumentDefinition.id,
        planDocumentHash: captured.planDocument.hash,
        planDocumentBytes: captured.planDocument.bytes,
        planReviewArtifactId: planReviewDefinition.id,
        planReviewHash: captured.planReview.hash,
        planReviewBytes: captured.planReview.bytes,
      },
      "plan-review output artifacts captured",
    );

    return { kind: "ok" };
  } catch (err) {
    if (isProjectionTransactionUnavailable(err)) throw err;
    const error = isMaisterError(err)
      ? err
      : new MaisterError("CRASH", asError(err).message, {
          cause: asError(err),
        });

    log2.warn(
      { nodeId: node.id, nodeAttemptId, code: error.code },
      "plan-review output capture failed — node Failed",
    );

    return failNodeAndBreak({
      db,
      runId,
      nodeId: node.id,
      nodeAttemptId,
      acpSessionId: result.acpSessionId,
      failureSite: "plan_review_capture_failed",
      patch: { errorCode: error.code, stdout: error.message },
      errorReason: refusalReason(error),
      ...(args.aiFilesPromoted
        ? { retainFailedOutputs: () => args.recorder.recordFiles("failed") }
        : {}),
      log: log2,
    });
  }
}

async function captureVisualDeclaredArtifact(
  args: CaptureArtifactsArgs,
  visual: VisualOutputDeclaration,
): Promise<CaptureArtifactsOutcome> {
  const { node, runId, nodeAttemptId, result, recorder, db, log: log2 } = args;

  try {
    await recorder.recordVisualArtifact(visual, "current");

    return { kind: "ok" };
  } catch (error) {
    if (
      isFlowDriverClaimLost(error) ||
      isFencedError(error) ||
      isProjectionTransactionUnavailable(error)
    ) {
      throw error;
    }
    const refusal = isMaisterError(error)
      ? error
      : new MaisterError("CRASH", "Visual output capture failed", {
          cause: error,
        });
    const reason = refusalReason(refusal);
    const failedOutcome = await failNodeAndBreak({
      db,
      runId,
      nodeId: node.id,
      nodeAttemptId,
      acpSessionId: result.acpSessionId,
      failureSite: "visual_output_capture_refused",
      patch: {
        errorCode: refusal.code,
        stdout: "Visual output could not be retained",
      },
      errorReason: reason,
      retainFailedOutputs: () => recorder.recordFiles("failed"),
      log: log2,
    });

    log2.warn(
      {
        nodeAttemptId,
        artifactId: visual.id,
        code: refusal.code,
        reason,
      },
      "visual-output-capture-refused",
    );

    return failedOutcome;
  }
}

async function captureFileDeclaredArtifact(
  args: CaptureArtifactsArgs,
  produces: OutputDeclaration & { path: string },
  nodeRunDir: string,
): Promise<CaptureArtifactsOutcome> {
  const {
    loaded,
    node,
    runId,
    nodeAttemptId,
    nodeAttemptNumber,
    result,
    runtimeRoot,
    db,
    log: log2,
  } = args;

  // File kind: verify a regular file exists under the run dir.
  // stat().isFile() (not access()) so an empty/dot path resolving to
  // the run directory is rejected, never recorded as a file artifact.
  const filePath = path.join(nodeRunDir, produces.path);
  let fileOk = false;

  try {
    fileOk = (await stat(filePath)).isFile();
  } catch {
    fileOk = false;
  }

  if (!fileOk) {
    const msg = `produced output file ${produces.path} not found for artifact ${produces.id}`;

    log2.warn({ nodeId: node.id, artifactId: produces.id }, msg);

    return failNodeAndBreak({
      db,
      runId,
      nodeId: node.id,
      nodeAttemptId,
      acpSessionId: result.acpSessionId,
      failureSite: "declared_file_missing",
      patch: { errorCode: "PRECONDITION", stdout: msg },
      ...(args.aiFilesPromoted
        ? { retainFailedOutputs: () => args.recorder.recordFiles("failed") }
        : {}),
      log: log2,
    });
  }

  const preview =
    produces.visibility === "shared"
      ? await captureExternalArtifactText({
          locatorPath: produces.path,
          projectSlug: loaded.projectSlug,
          runId,
          runtimeRoot,
        })
      : undefined;

  await recordCurrentArtifact(
    {
      id: `run:${nodeAttemptId}:${produces.id}`,
      runId,
      nodeAttemptId,
      nodeId: node.id,
      attempt: nodeAttemptNumber,
      artifactDefId: produces.id,
      kind: produces.kind,
      producer: "runner",
      locator: {
        kind: "file",
        path: produces.path,
        ...(preview ? { externalTextPreview: preview } : {}),
      },
      validity: "current",
      requiredFor: produces.requiredFor,
      visibility: produces.visibility ?? "internal",
      retention: produces.retention ?? "run",
    },
    db,
  );

  return { kind: "ok" };
}

async function captureAddressedGitDeclaredArtifact(
  args: CaptureArtifactsArgs,
  produces: OutputDeclaration,
): Promise<CaptureArtifactsOutcome> {
  const { loaded, runId, nodeAttemptId, recorder, db, rootDb, opts } = args;
  const workspace = loaded.workspace!;
  const current = await getCurrentArtifact(runId, produces.id, db);

  if (
    current?.nodeAttemptId === nodeAttemptId &&
    current.locator.kind === "execution-object"
  ) {
    return { kind: "ok" };
  }
  if (!workspace.baseCommit) {
    throw new MaisterError(
      "PRECONDITION",
      "The assigned workspace has no pinned base for a Git artifact",
    );
  }
  const source = {
    db: rootDb,
    workspace,
    signal: opts.driver?.signal ?? AbortSignal.timeout(12_000),
  };
  const { reference, sizeBytes } =
    produces.kind === "diff"
      ? await readAddressedWorkspacePatch({
          ...source,
          range: { base: workspace.baseCommit },
        })
      : await readAddressedHeadCommitSet({
          ...source,
          base: workspace.baseCommit,
        });

  await recorder.recordSealedArtifact(
    db,
    produces,
    { ...reference, sizeBytes },
    "current",
  );

  return { kind: "ok" };
}

async function captureLocalDiffDeclaredArtifact(
  args: CaptureArtifactsArgs,
  produces: OutputDeclaration,
): Promise<CaptureArtifactsOutcome> {
  const { loaded, node, runId, nodeAttemptId, nodeAttemptNumber, db, log: log2 } =
    args;

  // Diff kind: always record with git-range locator. The range
  // (merge-base vs main → immutable head SHA, EMPTY_TREE /
  // branch-name fallbacks) is shared with the M29 mutation sensor
  // via resolveDiffRange (ADR-074) — recording and gates must
  // compute byte-identical locators.
  const projectWorkspace = requireProjectFlowRun(loaded).workspace;
  const range = await resolveDiffRange({
    worktreePath: projectWorkspace.worktreePath,
    branch: projectWorkspace.branch,
  });

  if (range.headError !== undefined) {
    // no real git repo — keep the branch name
    log2.warn(
      {
        nodeId: node.id,
        branch: projectWorkspace.branch,
        err: range.headError,
      },
      "resolveRefSha failed — storing mutable branch headRef",
    );
  }

  await recordCurrentArtifact(
    {
      id: `run:${nodeAttemptId}:${produces.id}`,
      runId,
      nodeAttemptId,
      nodeId: node.id,
      attempt: nodeAttemptNumber,
      artifactDefId: produces.id,
      kind: "diff",
      producer: "runner",
      locator: {
        kind: "git-range",
        baseCommit: range.base,
        headRef: range.head,
      },
      validity: "current",
      requiredFor: produces.requiredFor,
      visibility: produces.visibility ?? "internal",
      retention: produces.retention ?? "run",
    },
    db,
  );

  return { kind: "ok" };
}

async function captureLocalCommitSetDeclaredArtifact(
  args: CaptureArtifactsArgs,
  produces: OutputDeclaration,
): Promise<CaptureArtifactsOutcome> {
  const { loaded, node, runId, nodeAttemptId, nodeAttemptNumber, db, log: log2 } =
    args;
  const projectWorkspace = requireProjectFlowRun(loaded).workspace;

  // Commit set kind: always record with git-log locator. baseRef is
  // the merge-base against main (same resolution as the diff kind) so
  // the payload renders `git log baseRef..headRef` = the branch's own
  // commits. Storing the branch name as baseRef (as before) resolved
  // baseRef == headRef → an empty/wrong log. Branch-name fallback only
  // when git is unavailable (synthetic-flow test envs).
  let baseRef = projectWorkspace.branch;

  try {
    baseRef = await resolveBaseRef({
      worktreePath: projectWorkspace.worktreePath,
      branch: projectWorkspace.branch,
      mainBranch: "main",
    });
  } catch (err) {
    log2.warn(
      {
        nodeId: node.id,
        branch: projectWorkspace.branch,
        err: (err as Error).message,
      },
      "resolveBaseRef failed — storing mutable branch baseRef for commit_set",
    );
  }

  // F3: store the immutable head SHA; branch-name fallback when git
  // is unavailable (synthetic-flow test envs).
  let headRef = projectWorkspace.branch;

  try {
    headRef = await resolveRefSha(
      projectWorkspace.worktreePath,
      projectWorkspace.branch,
    );
  } catch (err) {
    // no real git repo — keep the branch name
    log2.warn(
      {
        nodeId: node.id,
        branch: projectWorkspace.branch,
        err: (err as Error).message,
      },
      "resolveRefSha failed — storing mutable branch headRef",
    );
  }

  await recordCurrentArtifact(
    {
      id: `run:${nodeAttemptId}:${produces.id}`,
      runId,
      nodeAttemptId,
      nodeId: node.id,
      attempt: nodeAttemptNumber,
      artifactDefId: produces.id,
      kind: "commit_set",
      producer: "runner",
      locator: {
        kind: "git-log",
        baseRef,
        headRef,
      },
      validity: "current",
      requiredFor: produces.requiredFor,
      visibility: produces.visibility ?? "internal",
      retention: produces.retention ?? "run",
    },
    db,
  );

  return { kind: "ok" };
}

async function captureSingleDeclaredArtifact(
  args: CaptureArtifactsArgs,
  produces: OutputDeclaration,
  nodeRunDir: string,
): Promise<CaptureArtifactsOutcome> {
  const visual = args.recorder.addressedVisualOutputs.find(
    ({ id }) => id === produces.id,
  );

  if (visual) {
    return captureVisualDeclaredArtifact(args, visual);
  }

  if (produces.path !== undefined) {
    return captureFileDeclaredArtifact(
      args,
      { ...produces, path: produces.path },
      nodeRunDir,
    );
  }

  if (
    args.loaded.workspace?.ownershipKind === "host_owned" &&
    (produces.kind === "diff" || produces.kind === "commit_set")
  ) {
    return captureAddressedGitDeclaredArtifact(args, produces);
  }

  if (produces.kind === "diff") {
    return captureLocalDiffDeclaredArtifact(args, produces);
  }

  if (produces.kind === "commit_set") {
    return captureLocalCommitSetDeclaredArtifact(args, produces);
  }

  // F1 catch-all: any other declared kind with no `path` and not
  // diff/commit_set (lint_report, ai_judgment, human_note,
  // test_report, …). The canonical event consumer already captures
  // the host transcript; persist the bounded projection inline and
  // never probe an execution host's run directory.
  const stdoutText = args.result.stdout ?? "";

  if (stdoutText.trim().length > 0) {
    await recordCurrentArtifact(
      {
        id: `run:${args.nodeAttemptId}:${produces.id}`,
        runId: args.runId,
        nodeAttemptId: args.nodeAttemptId,
        nodeId: args.node.id,
        attempt: args.nodeAttemptNumber,
        artifactDefId: produces.id,
        kind: produces.kind,
        producer: "runner",
        locator: {
          kind: "inline",
          // Cap inline payload to match the ledger's 1 MB stdout
          // cap (runner-cli buffers up to 4 MB) — bound the row.
          text: stdoutText.slice(0, 1024 * 1024),
        },
        validity: "current",
        requiredFor: produces.requiredFor,
        visibility: produces.visibility ?? "internal",
        retention: produces.retention ?? "run",
      },
      args.db,
    );
  }

  return { kind: "ok" };
}

async function verifyProducedArtifactsPresent(
  args: CaptureArtifactsArgs,
): Promise<CaptureArtifactsOutcome> {
  const { node, runId, nodeAttemptId, result, db, log: log2 } = args;

  if (!node.output?.produces) {
    return { kind: "ok" };
  }

  let missingId: string | undefined;

  for (const produces of node.output.produces) {
    const current = await getCurrentArtifact(runId, produces.id, db);

    if (!current) {
      missingId = produces.id;
      break;
    }

    // A current row exists but from a PRIOR attempt — THIS attempt did not
    // re-produce the declared output (e.g. empty stdout on a rework run).
    // Leaving the prior row current would let stale evidence satisfy
    // review/merge readiness, so retire it (FSM current → failed) and fail
    // the node just as a never-produced output would.
    if (current.nodeAttemptId !== nodeAttemptId) {
      await failArtifact(current.id, db);
      missingId = produces.id;
      break;
    }
  }

  if (!missingId) {
    return { kind: "ok" };
  }

  const msg = `${missingId} declared but not produced`;
  const failedOutcome = await failNodeAndBreak({
    db,
    runId,
    nodeId: node.id,
    nodeAttemptId,
    acpSessionId: result.acpSessionId,
    failureSite: "declared_artifact_not_produced",
    patch: { errorCode: "PRECONDITION", stdout: msg },
    ...(args.aiFilesPromoted
      ? { retainFailedOutputs: () => args.recorder.recordFiles("failed") }
      : {}),
    log: log2,
  });

  log2.warn({ nodeId: node.id, artifactId: missingId }, msg);

  return failedOutcome;
}

export async function captureAndRecordNodeArtifacts(
  args: CaptureArtifactsArgs,
): Promise<CaptureArtifactsOutcome> {
  const {
    loaded,
    node,
    runId,
    nodeAttemptId,
    nodeAttemptNumber,
    artifactEnforcementActive,
    result,
    recorder,
    aiFilesPromoted,
    runtimeRoot,
    db,
    rootDb,
    opts,
    log: log2,
  } = args;

  const planReviewCapturedArtifactIds = new Set<string>();
  const planReviewOutcome = await capturePlanReviewNodeArtifacts(
    args,
    planReviewCapturedArtifactIds,
  );

  if (planReviewOutcome.kind === "fail") {
    return planReviewOutcome;
  }

  // M12 (T3.2): output artifact recording — path/diff/commit_set kinds plus
  // the F1 catch-all inline producer for every OTHER declared kind
  // (lint_report/ai_judgment/etc.), sourced from the node's captured output.
  // Only active when engine_min >= 1.2.0. Runs AFTER action success AND
  // gates pass, BEFORE markNodeSucceeded.
  if (artifactEnforcementActive && node.output?.produces) {
    const nodeRunDir = runDirPath(runtimeRoot, loaded.projectSlug, runId);

    const missing = recorder.fileOutputs.find(
      (file) =>
        !planReviewCapturedArtifactIds.has(file.id) &&
        !recorder.files.has(file.id),
    );

    if (missing) {
      const failedOutcome = await failNodeAndBreak({
        db,
        runId,
        nodeId: node.id,
        nodeAttemptId,
        acpSessionId: result.acpSessionId,
        failureSite: "workload_artifact_unavailable",
        patch: {
          errorCode: "PRECONDITION",
          stdout: `Missing or invalid declared file for artifact ${missing.id}`,
        },
        retainFailedOutputs: () => recorder.recordFiles("failed"),
        log: log2,
      });

      log2.warn(
        { nodeAttemptId, artifactId: missing.id },
        "workload-artifact-unavailable",
      );

      return failedOutcome;
    }

    for (const produces of node.output.produces) {
      if (
        planReviewCapturedArtifactIds.has(produces.id) ||
        recorder.files.has(produces.id)
      ) {
        continue;
      }

      const outcome = await captureSingleDeclaredArtifact(
        args,
        produces,
        nodeRunDir,
      );

      if (outcome.kind === "fail") {
        return outcome;
      }
    }

    if (!aiFilesPromoted) await recorder.recordFiles("current");
  }

  // F1 §3.6 backstop: every declared output MUST have a current artifact by
  // node finish, else the node fails. Catches kinds the producers above
  // could not source (for example, empty canonical stdout) so a `requiredFor`
  // output is never silently skipped while the run reaches Review.
  if (artifactEnforcementActive) {
    const backstopOutcome = await verifyProducedArtifactsPresent(args);

    if (backstopOutcome.kind === "fail") {
      return backstopOutcome;
    }
  }

  // M12 (T3.3): record default artifacts at node finish.
  await recordDefaultArtifacts(
    {
      runId,
      nodeAttemptId,
      nodeId: node.id,
      attempt: nodeAttemptNumber,
      workspace: loaded.workspace,
      sourceDb: rootDb,
      signal: opts.driver?.signal,
    },
    db,
  ).catch((err) => {
    log2.warn(
      { nodeId: node.id, err: (err as Error).message },
      "recordDefaultArtifacts failed (non-fatal)",
    );
  });

  return { kind: "ok" };
}
