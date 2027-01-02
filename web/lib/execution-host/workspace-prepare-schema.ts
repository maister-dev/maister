import { z } from "zod";

import { storedDeliveryPolicySchema } from "@/lib/runs/delivery-policy";
import { parseIsolationApplied, parseIsolationIntent, parseIsolationRetirement } from "../../../runtime/execution-isolation";
import { IsolationPolicyError } from "../../../runtime/isolation-access-policy";

import {
  checkpointPayloadSchema,
  restorePayloadSchema,
} from "../../../runtime/workspace-recovery";
import {
  isWorkspaceIntegrityOwner,
  WorkspaceIntegrityResultSchema,
  type WorkspaceIntegrityOwner,
} from "../../../runtime/operational-workspace";
import { GIT_OBJECT_ID } from "../../../runtime/wait-head";
import {
  isLiteralRepositoryPath,
  isPublicChangePath,
  TEXT_PREVIEW_MAX_BYTES,
} from "../../../runtime/workspace-change-preview";
import { WORKSPACE_OUTPUT_VERIFICATION_STATUSES } from "../../../runtime/workspace-output-verification";
import {
  workspaceEvidenceDigest,
  isWorkspaceAssignmentOwner,
  isWorkspaceGenerationTarget,
  isWorkspaceCancelTarget,
  isWorkspaceOperationOwner,
  isRetainedArchiveRef,
  isWorkspacePullRequestUrl,
  isWorkspaceSourceRef,
  isWorkspaceSyncConflictPolicyValid,
  WORKSPACE_SYNC_CONFLICT_MAX_BYTES,
  WORKSPACE_SYNC_CONFLICT_MAX_PATHS,
  WORKSPACE_SYNC_CONFLICT_MAX_PATH_LENGTH,
  WORKSPACE_WORKLOAD_KINDS,
  WORKSPACE_ANSWER_ALIAS,
  WORKSPACE_MAX_ANSWER_FILES,
  WORKSPACE_MAX_ARTIFACTS,
  type WorkspaceCancelTarget,
  type WorkspaceAssignmentOwner,
  type WorkspaceChangeSummary,
  type WorkspaceChangeSummaryQuery,
  type WorkspaceGenerationTarget,
  type WorkspaceOperationOwner,
} from "../../../runtime/workspace-prepare";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const handle = z.string().regex(/^ws_[a-f0-9]{32}$/);
const opaqueId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const generation = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const gitObject = z.string().regex(GIT_OBJECT_ID);
const sourceRef = z.string().refine(isWorkspaceSourceRef);
const retainedRef = z.string().refine(isRetainedArchiveRef);
export const WorkspaceSourceRefPageSchema = z.strictObject({
  refs: z.array(sourceRef).max(100),
  defaultRef: sourceRef.nullable(),
  nextCursor: z.string().min(1).max(512).nullable(),
});
export const WorkspaceRevisionObservationSchema = z.strictObject({
  repositoryId: opaqueId,
  ref: z.union([sourceRef, retainedRef]),
  commit: gitObject,
  pinnedCommit: gitObject.optional(),
}).refine((value) => !isRetainedArchiveRef(value.ref) || value.pinnedCommit === value.commit);
const changePath = z
  .string()
  .refine(isLiteralRepositoryPath)
  .refine(isPublicChangePath);
const changeEntry = z.strictObject({
  path: changePath,
  oldPath: changePath.optional(),
  status: z.enum(["added", "modified", "deleted", "renamed", "type_changed"]),
});
const changeSource = { workspaceId: handle, sourceWitness: digest };

export const WorkspaceChangePreviewSchema = z.union([
  z.strictObject({
    ...changeSource,
    indexWitness: digest.optional(),
    items: z.array(changeEntry).max(50),
    nextCursor: z.string().max(2048).nullable(),
  }),
  z.strictObject({
    ...changeSource,
    entry: changeEntry.optional(),
    preview: z
      .strictObject({
        text: z.string().max(TEXT_PREVIEW_MAX_BYTES),
        truncated: z.boolean(),
        bytesReturned: z.number().int().min(0).max(TEXT_PREVIEW_MAX_BYTES),
        byteLimit: z.literal(TEXT_PREVIEW_MAX_BYTES),
      })
      .refine(
        ({ text, bytesReturned }) =>
          Buffer.byteLength(text, "utf8") === bytesReturned,
      ),
  }),
]);
const pullRequestPayload = z.strictObject({
  baseRef: z.string().refine(isWorkspaceSourceRef),
  baseCommit: gitObject,
  title: z.string().min(1).max(256),
  body: z.string().max(32_768),
  draft: z.boolean(),
});
export const WorkspacePublishedPullRequestSchema = z.strictObject({
  url: z.url({ protocol: /^https$/ }).max(2048),
  number: z.int().positive(),
  reused: z.boolean(),
});
export const WorkspaceExistingBranchUpdateSchema = z.strictObject({
  mode: z.literal("existing_only"),
  predecessorRunId: opaqueId,
  expectedPriorHead: gitObject,
  baseRef: z.string().refine(isWorkspaceSourceRef).optional(),
  baseCommit: gitObject.optional(),
  pullRequest: z
    .strictObject({
      number: z.int().positive(),
      url: z.string().max(2048),
      baseRef: z.string().refine(isWorkspaceSourceRef),
    })
    .refine(({ url, number }) => isWorkspacePullRequestUrl(url, number))
    .optional(),
});

export const WorkspacePublishPayloadSchema = z
  .object({
    generation,
    expected: z
      .object({
        head: gitObject,
        remoteId: opaqueId,
        targetRef: z.string().refine(isWorkspaceSourceRef),
        priorTarget: gitObject.nullable(),
      })
      .strict(),
    publication: z.enum(["push", "promote", "openPullRequest"]),
    integration: z.enum(["merge", "rebase"]).optional(),
    pullRequest: pullRequestPayload.optional(),
    updateExisting: WorkspaceExistingBranchUpdateSchema.optional(),
  })
  .strict();
const publicationEvidence = {
  workspaceHead: gitObject,
  reviewDigest: digest,
  observationRevision: digest,
};
export const WorkspacePublicationTargetSchema =
  WorkspacePublishPayloadSchema.shape.expected
    .omit({ head: true })
    .extend({ generation, ...publicationEvidence });
export const WorkspacePullRequestStatusSchema = z.strictObject({
  generation,
  remoteId: opaqueId,
  number: z.int().positive(),
  url: z.url({ protocol: /^https$/ }).max(2048),
  baseRef: z.string().refine(isWorkspaceSourceRef),
  state: z.enum(["open", "closed", "merged"]),
  prHead: gitObject,
  hasConflicts: z.boolean().nullable().optional(),
  mergedAt: z.string().max(64).nullable().optional(),
  mergeCommitSha: gitObject.nullable().optional(),
  ...publicationEvidence,
});
const RetainedWorkspacePublishFields = WorkspacePublishPayloadSchema.extend({
  claimId: z.string().uuid(),
  fence: generation,
  reviewDigest: digest.optional(),
  grantRevision: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .optional(),
});
export const RetainedWorkspacePublishSchema = RetainedWorkspacePublishFields.extend({
  // Web-only authority for new effects. Older commands and budget exports
  // predate Review's policy capture and still have readable receipts.
  deliveryPolicy: storedDeliveryPolicySchema.extend({ targetBranch: z.string().min(1) }).optional(),
  repositoryDigest: digest.nullable().optional(),
}).refine(
  ({ publication, expected, integration, pullRequest, updateExisting }) => {
    if (updateExisting !== undefined) {
      return (
        publication === "push" &&
        !integration &&
        !pullRequest &&
        expected.priorTarget !== null &&
        expected.priorTarget.toLowerCase() ===
          updateExisting.expectedPriorHead.toLowerCase() &&
        (updateExisting.baseRef === undefined) === (updateExisting.baseCommit === undefined) &&
        updateExisting.baseRef !== expected.targetRef &&
        (!updateExisting.pullRequest ||
          (updateExisting.pullRequest.baseRef !== expected.targetRef &&
            (!updateExisting.baseRef || updateExisting.baseRef === updateExisting.pullRequest.baseRef)))
      );
    }

    return publication === "openPullRequest"
      ? !!pullRequest && !integration && pullRequest.baseRef !== expected.targetRef
      : !pullRequest &&
          (!integration ||
            (publication === "promote" && expected.priorTarget !== null));
  },
);
export const RetainedWorkspaceSyncSchema = RetainedWorkspacePublishFields.omit({
  reviewDigest: true,
  grantRevision: true,
  publication: true,
  integration: true,
  pullRequest: true,
}).extend({
  strategy: z.enum(["fastForward", "merge", "rebase"]),
  onConflict: z.enum(["report", "prepareResolver"]).optional(),
  publish: WorkspacePublishPayloadSchema.shape.expected.omit({ head: true, remoteId: true }).optional(),
  resolver: z.object({ commandId: z.string().uuid(), action: z.enum(["verify", "abort"]) }).strict().optional(),
  resolverIntent: z.object({
    runnerId: z.string().min(1).max(255).nullable(),
    flowConflictWaitId: z.string().uuid().optional(),
  }).strict().optional(),
  resolverProbeId: z.string().uuid().optional(),
}).refine(isWorkspaceSyncConflictPolicyValid);
const WorkspaceSyncPublicationSchema = RetainedWorkspaceSyncSchema.shape.publish.unwrap().extend({
  observedTarget: gitObject,
});
export const WorkspaceSyncResultSchema = z.object({
  generation,
  head: gitObject,
  priorTarget: gitObject,
  observedTarget: gitObject,
  behind: z.int().nonnegative(),
  conflictedFiles: z.array(z.string().min(1).max(WORKSPACE_SYNC_CONFLICT_MAX_PATH_LENGTH))
    .nonempty().max(WORKSPACE_SYNC_CONFLICT_MAX_PATHS)
    .refine((paths) => Buffer.byteLength(JSON.stringify(paths)) <= WORKSPACE_SYNC_CONFLICT_MAX_BYTES)
    .optional(),
  resolverPrepared: z.object({
    branch: z.string().refine((ref) => ref === "HEAD" || isWorkspaceSourceRef(ref)),
    strategy: z.enum(["merge", "rebase"]),
    targetRef: z.string().refine(isWorkspaceSourceRef),
    publish: RetainedWorkspaceSyncSchema.shape.publish,
  }).strict().optional(),
  resolverSettlement: z.enum(["verified", "aborted"]).optional(),
  publication: WorkspaceSyncPublicationSchema.optional(),
}).strict();
const disposition = z.enum([
  "archive",
  "clean_verified",
  "empty_verified",
  "diagnostic_archive",
]);
export const WorkspacePreservePayloadSchema = z.strictObject({ generation, disposition, quiescenceId: opaqueId });
export const WorkspaceReleasePayloadSchema = WorkspacePreservePayloadSchema.extend({
  dispositionId: z.string().uuid(), proof: digest,
});
const RetainedDispositionIdentity = { claimId: z.string().uuid(), fence: generation };
export const RetainedWorkspacePreserveSchema = WorkspacePreservePayloadSchema.extend(RetainedDispositionIdentity);
export const RetainedWorkspaceReleaseSchema = WorkspaceReleasePayloadSchema.extend(RetainedDispositionIdentity);
const dispositionResult = RetainedWorkspaceReleaseSchema.extend({ handle });
export const WorkspacePreservationSchema = z.discriminatedUnion("disposition", [
  dispositionResult.extend({ disposition: z.literal("archive"), retainedCommit: gitObject, retainedRef: z.string() }),
  dispositionResult.extend({ disposition: z.literal("clean_verified"), baseline: gitObject }),
  dispositionResult.extend({ disposition: z.literal("empty_verified"), empty: z.literal(true) }),
  dispositionResult.extend({
    disposition: z.literal("diagnostic_archive"),
    diagnosticManifestId: z.string().uuid(),
    evidenceObjectIds: z.array(z.string().uuid()).min(1).max(2048),
    evidenceDigest: digest,
    retainedCommit: gitObject.optional(),
    retainedRef: z.string().optional(),
  }),
]).refine(({ proof, ...result }) => {
  if (proof !== workspaceEvidenceDigest(result)) return false;
  if (result.disposition === "archive") {
    return (
      result.retainedRef ===
      `refs/maister/retained-archives/${result.handle}/${result.generation}/${result.dispositionId}`
    );
  }
  if (result.disposition === "diagnostic_archive") {
    if (!result.evidenceObjectIds.includes(result.diagnosticManifestId)) {
      return false;
    }
    const hasCommit = result.retainedCommit !== undefined;
    const hasRef = result.retainedRef !== undefined;
    if (hasCommit !== hasRef) return false;
    if (
      hasRef &&
      result.retainedRef !==
        `refs/maister/retained-archives/${result.handle}/${result.generation}/${result.dispositionId}`
    ) {
      return false;
    }
  }
  return true;
});
export const WorkspaceRemovalSchema = dispositionResult.extend({
  removed: z.literal(true), gitRegistration: z.enum(["removed", "never_registered"]),
}).refine((result) =>
  result.disposition === "diagnostic_archive"
    ? true
    : (result.disposition === "empty_verified") === (result.gitRegistration === "never_registered"),
);
export const WorkspaceEvidenceObjectSchema = z
  .object({
    generation,
    object: z.object({ objectId: z.string().uuid(), sha256: digest }).strict(),
    baseCommit: z.string().regex(GIT_OBJECT_ID).optional(),
    headCommit: z.string().regex(GIT_OBJECT_ID).optional(),
  })
  .strict();
export const WorkspaceMediaEvidenceSchema = z.strictObject({
  generation, object: WorkspaceEvidenceObjectSchema.shape.object, baseCommit: gitObject, sourceWitness: digest,
});
export const WorkspaceAttachmentSealSchema = z.strictObject({
  objectId: z.uuid(), generation: z.literal(1), sha256: digest, byteSize: z.int().nonnegative(),
});
export const WorkspaceOutputVerificationEntrySchema = z.strictObject({
  id: z.string().min(1).max(128),
  path: z.string().min(1).max(1024),
  status: z.enum(WORKSPACE_OUTPUT_VERIFICATION_STATUSES),
  sizeBytes: z.int().nonnegative().optional(),
  sha256: digest.optional(),
  mimeType: z.string().min(1).max(255).optional(),
  objectId: z.uuid().optional(),
  missingSections: z.array(z.string().min(1).max(160)).max(25).optional(),
  reusedCandidate: z.boolean().optional(),
});
export const WorkspaceOutputVerificationResponseSchema = z.strictObject({
  commandId: z.uuid(),
  mode: z.enum(["baseline", "verify"]),
  workspaceGeneration: generation,
  replayed: z.boolean(),
  entries: z.array(WorkspaceOutputVerificationEntrySchema).min(1).max(13),
});
export const WorkspaceGitReviewFileSchema = z.strictObject({
  path: z.string().min(1),
  oldPath: z.string().min(1).optional(),
  status: z.enum(["A", "C", "D", "M", "R", "T"]),
  additions: z.int().nonnegative(),
  deletions: z.int().nonnegative(),
  binary: z.boolean(),
});
export const WorkspaceChangeSummarySchema = z.strictObject({
  handle,
  runId: opaqueId,
  generation,
  baseCommit: gitObject,
  checkpointId: z.uuid().optional(),
  sha256: digest.optional(),
  writableFingerprintVersion: z.literal(1).optional(),
  restart: z
    .strictObject({
      checkpointHead: gitObject,
      head: gitObject,
      headRef: z.string().max(1024).regex(/^(?:HEAD|refs\/heads\/[^\s\0]+)$/u).optional(),
      tree: gitObject,
      indexDigest: digest,
      nestedDigest: digest.nullable().optional(),
      writableDigest: digest.optional(),
    })
    .optional(),
  files: z.array(WorkspaceGitReviewFileSchema),
});

export function matchesWorkspaceSummaryRange(
  summary: WorkspaceChangeSummary,
  query: WorkspaceChangeSummaryQuery,
): boolean {
  const { fingerprint } = query;
  const needsState = fingerprint === "restart" || fingerprint === "current" || fingerprint === "writable";

  return summary.generation === query.generation &&
    summary.checkpointId === query.checkpointId &&
    (query.base === undefined || summary.baseCommit === query.base) &&
    (summary.restart !== undefined) === needsState &&
    (summary.sha256 !== undefined) === (fingerprint === "review") &&
    (summary.writableFingerprintVersion === undefined || fingerprint === "current") &&
    (summary.restart?.writableDigest === undefined || fingerprint === "writable");
}

export const WorkspaceReviewFingerprintSchema = z.object({ generation, baseCommit: gitObject, sha256: digest }).strict();
const mode = z.enum([
  "ownWorktree",
  "readOnlyCheckout",
  "sharedWorktree",
  "directory",
  "emptyDirectory",
]);

const WorkspaceRecordSchema = z
  .object({
    handle,
    generation,
    mode,
    observedCommit: gitObject.nullable(),
  })
  .strict();

export const WorkspaceStatusSchema = z
  .object({
    workspace: WorkspaceRecordSchema,
    workingTree: z.enum(["clean", "dirty", "nonGit"]),
    headState: z.enum(["branch", "detached", "nonGit"]),
  })
  .strict()
  .refine(({ workspace, workingTree, headState }) =>
    workspace.mode === "directory" || workspace.mode === "emptyDirectory"
      ? workspace.observedCommit === null &&
        workingTree === "nonGit" &&
        headState === "nonGit"
      : workspace.observedCommit !== null &&
        workingTree !== "nonGit" &&
        headState !== "nonGit",
  );

const operationalBranch = z
  .object({
    ref: z
      .string()
      .regex(/^refs\/heads\/maister-op\/[A-Za-z0-9._-]{1,128}$/u),
    exclusive: z.literal(true),
  })
  .strict();

export const WorkspacePreparePayloadSchema = z.union([
  z
    .object({
      mode: z.literal("ownWorktree"),
      repositoryId: opaqueId,
      commit: gitObject,
      inputDigest: digest,
      branch: operationalBranch.optional(),
      retainedRef: retainedRef.optional(),
    })
    .strict(),
  z
    .object({
      mode: z.literal("readOnlyCheckout"),
      repositoryId: opaqueId,
      commit: gitObject,
      inputDigest: digest,
    })
    .strict(),
  z
    .object({
      mode: z.literal("sharedWorktree"),
      parentHandle: handle,
      parentGeneration: generation,
      inputDigest: digest,
    })
    .strict(),
  z
    .object({
      mode: z.literal("directory"),
      directoryProfileId: opaqueId,
      inputDigest: digest,
    })
    .strict(),
  z
    .object({
      mode: z.literal("emptyDirectory"),
      inputDigest: digest,
      companyId: opaqueId.optional(),
    })
    .strict(),
]);
export const WorkspaceMaterializationPayloadSchema = z
  .object({
    generation,
    manifestDigest: digest,
    objects: z
      .array(z.object({ objectId: z.string().uuid(), sha256: digest }).strict())
      .min(1)
      .max(256),
  })
  .strict();

export const WorkspacePrepareAcceptanceSchema = z
  .object({
    commandId: z.string().uuid(),
    state: z.literal("accepted"),
  })
  .strict();

const identity = {
  commandId: z.string().uuid(),
  requestSha256: digest,
  operationId: z.literal("stageCPrepare"),
  owner: z.custom<WorkspaceAssignmentOwner>(isWorkspaceAssignmentOwner),
  target: z.object({ kind: z.literal("prepare") }).strict(),
};
const terminal = {
  ...identity,
  streamId: z.string().uuid(),
  eventId: z.string().uuid(),
  outcomeSha256: digest,
};
const materialization = {
  ...identity,
  operationId: z.literal("stageCMaterialize"),
  target: z.custom<WorkspaceGenerationTarget>(isWorkspaceGenerationTarget),
};
const terminalMaterialization = {
  ...terminal,
  ...materialization,
};

export const WorkspacePrepareReceiptSchema = z.discriminatedUnion("phase", [
  z
    .object({
      ...identity,
      phase: z.literal("accepted"),
      status: z.literal(202),
      acceptance: WorkspacePrepareAcceptanceSchema,
    })
    .strict(),
  z
    .object({
      ...terminal,
      phase: z.literal("completed"),
      result: z
        .object({
          workspace: WorkspaceRecordSchema,
          inputDigest: digest,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...terminal,
      phase: z.literal("rejected"),
      refusal: z
        .object({
          code: z.string().min(1).max(64),
          message: z.string().min(1).max(256),
          details: z.object({ reason: z.string().min(1).max(64) }).strict(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...terminal,
      phase: z.literal("indeterminate"),
      condition: z.enum(["effect_unconfirmed", "quiescence_unconfirmed"]),
    })
    .strict(),
]);

export const WorkspaceMaterializationReceiptSchema = z.discriminatedUnion(
  "phase",
  [
    z
      .object({
        ...materialization,
        phase: z.literal("accepted"),
        status: z.literal(202),
        acceptance: WorkspacePrepareAcceptanceSchema,
      })
      .strict(),
    z
      .object({
        ...terminalMaterialization,
        phase: z.literal("completed"),
        result: z
          .object({
            generation,
            inputGeneration: generation,
            manifestDigest: digest,
          })
          .strict(),
      })
      .strict(),
    z
      .object({
        ...terminalMaterialization,
        phase: z.literal("rejected"),
        refusal: z
          .object({
            code: z.string().min(1).max(64),
            message: z.string().min(1).max(256),
            details: z.object({ reason: z.string().min(1).max(64) }).strict(),
          })
          .strict(),
      })
      .strict(),
    z
      .object({
        ...terminalMaterialization,
        phase: z.literal("indeterminate"),
        condition: z.enum(["effect_unconfirmed", "quiescence_unconfirmed"]),
      })
      .strict(),
  ],
);

function isolationEvidence<T>(parse: (value: unknown) => T) {
  return z.unknown().transform((value, context) => {
    try {
      return parse(value);
    } catch (error) {
      if (!(error instanceof z.ZodError || error instanceof IsolationPolicyError))
        throw error;
      context.addIssue({ code: "custom", message: "Invalid workload isolation evidence" });
      return z.NEVER;
    }
  }).optional();
}

export const WorkspaceWorkloadPayloadSchema = z
  .object({
    generation,
    workload: z.enum(WORKSPACE_WORKLOAD_KINDS),
    isolationIntent: isolationEvidence(parseIsolationIntent),
    declarationId: opaqueId,
    inputGeneration: generation,
    inputDigest: digest,
    templateContext: z.object({ objectId: z.string().uuid(), sha256: digest }).strict().optional(),
    artifactKeys: z.array(digest).min(1).max(WORKSPACE_MAX_ARTIFACTS).optional(),
    answerFiles: z.array(z.strictObject({
      alias: z.string().regex(WORKSPACE_ANSWER_ALIAS),
      objectId: z.string().uuid(),
      sha256: digest,
    })).min(1).max(WORKSPACE_MAX_ANSWER_FILES).optional(),
  })
  .strict();
export const WorkspaceCancelWorkloadPayloadSchema = z
  .object({ generation })
  .strict();
export const WorkspaceCheckpointPayloadSchema = checkpointPayloadSchema;
export const WorkspaceRestorePayloadSchema = restorePayloadSchema;
const CheckpointIdentitySchema = z
  .object({ generation, checkpointId: z.string().uuid() })
  .strict();
export const WorkspaceGitCheckpointResultSchema =
  CheckpointIdentitySchema.extend({
    tree: gitObject,
    baseTree: gitObject.optional(),
    resultingTree: gitObject.optional(),
  });
const workloadObject = z
  .object({ objectId: z.string().uuid(), sha256: digest })
  .strict();
export const WorkspaceWorkloadResultSchema = z
  .object({
    generation,
    processOutcome: z.enum([
      "exited",
      "signalled",
      "timedOut",
      "cancelled",
      "interrupted",
    ]),
    exitCode: z.number().int().min(0).max(255).nullable(),
    signal: z
      .string()
      .regex(/^SIG[A-Z0-9]+$/)
      .max(32)
      .nullable(),
    checkValidity: z.enum(["notRequested", "valid", "invalid", "unavailable"]),
    setupReused: z.literal(true).optional(),
    isolationApplied: isolationEvidence(parseIsolationApplied),
    outputState: z.enum(["sealed", "truncated", "unavailable"]),
    objects: z.array(workloadObject).max(16),
    quiescence: z.enum(["proved", "uncertain"]),
  })
  .strict();
const cancellationResult = z
  .object({
    targetCommandId: z.string().uuid(),
    objects: z.array(workloadObject).max(16),
    quiescence: z.enum(["proved", "uncertain"]),
  })
  .strict();

function commandResultReceipt<
  Op extends
    | "stageCRunWorkload"
    | "stageCCancelWorkload"
    | "stageCCheckpoint"
    | "stageCRestore"
    | "stageCSync"
    | "stageCPublish"
    | "stageCPreserve"
    | "stageCRelease"
    | "stageCIntegrityCapture"
    | "stageCIntegrityAdvance"
    | "stageCIntegrityVerify",
  T extends z.ZodType,
  R extends z.ZodType,
  O extends z.ZodType,
>(operationId: Op, target: T, result: R, owner: O) {
  const base = {
    ...materialization,
    operationId: z.literal(operationId),
    target,
    owner,
  };
  const terminal = {
    ...base,
    streamId: z.string().uuid(),
    eventId: z.string().uuid(),
    outcomeSha256: digest,
  };
  const refusal = z
    .object({
      code: z.string().min(1).max(64),
      message: z.string().min(1).max(256),
      details: z.object({ reason: z.string().min(1).max(64) }).strict(),
    })
    .strict();

  return z.discriminatedUnion("phase", [
    z
      .object({
        ...base,
        phase: z.literal("accepted"),
        status: z.literal(202),
        acceptance: WorkspacePrepareAcceptanceSchema,
      })
      .strict(),
    z.object({ ...terminal, phase: z.literal("completed"), result }).strict(),
    z.object({ ...terminal, phase: z.literal("rejected"), refusal }).strict(),
    z
      .object({
        ...terminal,
        phase: z.literal("indeterminate"),
        condition: z.enum(["effect_unconfirmed", "quiescence_unconfirmed"]),
      })
      .strict(),
  ]);
}

const assignmentOwner = z.custom<WorkspaceAssignmentOwner>(isWorkspaceAssignmentOwner);
const integrityOwner = z.custom<WorkspaceIntegrityOwner>(isWorkspaceIntegrityOwner);
const workspaceOperationOwner = z.custom<WorkspaceOperationOwner>(isWorkspaceOperationOwner);
const workspaceTarget = z.custom<WorkspaceGenerationTarget>(isWorkspaceGenerationTarget);
const [workloadAccepted, workloadCompleted, workloadRejected, workloadIndeterminate] =
  commandResultReceipt("stageCRunWorkload", workspaceTarget, WorkspaceWorkloadResultSchema, assignmentOwner).options;
const workloadRetirement = { isolationRetirement: isolationEvidence(parseIsolationRetirement) };
const WorkspaceWorkloadReceiptSchema = z.discriminatedUnion("phase", [
  workloadAccepted,
  workloadCompleted.extend(workloadRetirement),
  workloadRejected.extend(workloadRetirement),
  workloadIndeterminate.extend(workloadRetirement),
]);
export const RetiredWorkspaceWorkloadReceiptSchema = z
  .object({
    ...materialization,
    operationId: z.literal("stageCRunWorkload"),
    target: workspaceTarget,
    owner: assignmentOwner,
    isolationRetirement: z
      .unknown()
      .transform((value, ctx) => {
        try {
          return parseIsolationRetirement(value);
        } catch {
          ctx.addIssue({
            code: "custom",
            message: "Invalid isolation retirement proof",
          });

          return z.NEVER;
        }
      }),
    phase: z.enum(["completed", "rejected"]),
    streamId: z.string().uuid().nullable(),
    eventId: z.string().uuid().nullable(),
    retired: z.literal(true),
  })
  .strict();
export const WorkspaceWorkloadRetirementReceiptSchema = z.union([
  WorkspaceWorkloadReceiptSchema,
  RetiredWorkspaceWorkloadReceiptSchema,
]);
export const WorkspaceCommandReceiptSchema = z.union([
  WorkspacePrepareReceiptSchema,
  WorkspaceMaterializationReceiptSchema,
  WorkspaceWorkloadReceiptSchema,
  commandResultReceipt(
    "stageCCancelWorkload",
    z.custom<WorkspaceCancelTarget>(isWorkspaceCancelTarget),
    cancellationResult,
    assignmentOwner,
  ),
  commandResultReceipt("stageCCheckpoint", workspaceTarget, WorkspaceGitCheckpointResultSchema, assignmentOwner),
  commandResultReceipt("stageCRestore", workspaceTarget, WorkspaceGitCheckpointResultSchema, assignmentOwner),
  commandResultReceipt(
    "stageCSync",
    workspaceTarget,
    WorkspaceSyncResultSchema,
    workspaceOperationOwner,
  ),
  commandResultReceipt(
    "stageCPublish",
    workspaceTarget,
    z.object({
      publication: z.enum(["push", "promote", "openPullRequest"]),
      git: z.object({ generation, head: gitObject, priorTarget: gitObject.nullable(), observedTarget: gitObject }).strict(),
      pullRequest: WorkspacePublishedPullRequestSchema.optional(),
    }).strict().refine(({ publication, pullRequest, git }) => {
      if (publication === "openPullRequest") return !!pullRequest;
      if (!pullRequest) return true;
      // The command-specific check also requires the exact retained update witness.
      return publication === "push" && pullRequest.reused &&
        git.priorTarget !== null && git.observedTarget === git.head &&
        isWorkspacePullRequestUrl(pullRequest.url, pullRequest.number);
    }),
    workspaceOperationOwner,
  ),
  commandResultReceipt(
    "stageCPreserve",
    workspaceTarget,
    WorkspacePreservationSchema,
    workspaceOperationOwner,
  ),
  commandResultReceipt(
    "stageCRelease",
    workspaceTarget,
    WorkspaceRemovalSchema,
    workspaceOperationOwner,
  ),
  commandResultReceipt(
    "stageCIntegrityCapture",
    workspaceTarget,
    WorkspaceIntegrityResultSchema,
    assignmentOwner,
  ),
  commandResultReceipt(
    "stageCIntegrityAdvance",
    workspaceTarget,
    WorkspaceIntegrityResultSchema,
    assignmentOwner,
  ),
  commandResultReceipt(
    "stageCIntegrityVerify",
    workspaceTarget,
    WorkspaceIntegrityResultSchema,
    integrityOwner,
  ),
]);

export const WorkspaceRepositoryFilesSchema = z.strictObject({
  generation: z.number().int().positive(),
  baseCommit: z.string().regex(GIT_OBJECT_ID),
  paths: z.array(z.string().refine(isPublicChangePath)).max(100_000),
});
