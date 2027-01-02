import "server-only";
import { isRetainedArchiveRef } from "../../../runtime/workspace-prepare";
import { projectNeedsDependencySetup } from "./project-setup-demand";
import { reserveDependencySetups } from "./project-setup-authority";

import { recordCaptureRejection } from "./workspace-retained-capture";

import type {
  WorkspacePrepareInput,
  WorkspaceStatus,
  WorkspaceChangeSummary,
  WorkspaceChangeSummaryQuery,
  WorkspaceDiffQuery,
  WorkspaceLogQuery,
  WorkspaceEvidenceObject,
  WorkspaceSourceRefPage,
  WorkspaceRevisionObservation,
  WorkspacePullRequestQuery,
  WorkspacePullRequestStatus,
} from "../../../runtime/workspace-prepare";
import type { WorkspaceAttachmentCapture, WorkspaceAttachmentSeal, WorkspaceChangePreview, WorkspaceChangeQuery, WorkspaceFileMediaQuery } from "../../../runtime/workspace-change-preview";
import type {
  WorkspaceOutputVerificationRequest,
  WorkspaceOutputVerificationResponse,
} from "../../../runtime/workspace-output-verification";
import type { Db, ExecutionDbTransaction } from "./db";
import type { ExecutionHostTransport } from "./contracts";
import type { ExecutionAssignment, ExecutionHost } from "@/lib/db/schema";
import type { WorkspaceInputFile } from "./workspace-inputs";
import type { RetainedWorkspaceRead, WorkspaceRead } from "./workspace-read-authority";
import type { ProtectedAgentCompanions } from "@/lib/execution-isolation/preflight";
import { WORKSPACE_FLOW_ASSET_DIRECTORY } from "../../../runtime/workspace-input-policy";

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { COMMAND_POLICY } from "./deliverer-policy";
import { conversationWorkspacePayload, requireConversationHostIsolation } from "./conversation-host-isolation";
import { readRetainedIsolationDemand } from "./operation-demand";
import { isolationCreateUnavailable } from "./session-isolation-predecessor";
import { GIT_OBJECT_ID as revisionPattern } from "../../../runtime/wait-head";
import { defaultTransport, transportForExecutionHost } from "./default-transport";
import { issueCommand } from "./ledger";
import { configuredExecutionEndpointForHost, configuredSelectedExecutionEndpoint } from "./selected-endpoint";
import { encodeWorkspaceInputCapture } from "./workspace-input-capture";
import { hostForAssignment } from "./resolver";
import { lockCurrentSessionAssignment } from "./session-binding";
import {
  nextWorkspaceRequirementProbeSql,
  usesHostWorkspacePreparation,
  workspacePreparationReadySql,
  workspaceSetupPendingSql,
} from "./workspace-prep-predicates";
import { MAX_LOGICAL_OBJECT_BYTES } from "../../../runtime/object-integrity";
import { WORKSPACE_MEDIA_OBJECT_NAME } from "../../../runtime/workspace-change-preview";
import { readWorkspaceEvidence } from "./workspace-evidence-content";
import { bindWorkspaceRead } from "./workspace-read-authority";

import { executionAssignments, runs, workspaceInputCaptures, workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertProtectedWorkspacePreflight } from "@/lib/execution-isolation/preflight";

const log = pino({ name: "workspace-capture", level: process.env.LOG_LEVEL ?? "info" });

type WorkspaceMetadata = Pick<
  typeof workspaces.$inferInsert,
  | "projectId"
  | "companyId"
  | "branch"
  | "baseBranch"
  | "baseCommit"
  | "targetBranch"
  | "promotionMode"
  | "branchDelivery"
  | "rootWorkspaceId"
>;

/** Read affinity for an existing shared root without opening or probing its checkout. */
export async function readAddressedSharedRoot(
  db: Db,
  rootRunId: string,
): Promise<typeof workspaces.$inferSelect | null> {
  const [root] = await db
    .select()
    .from(workspaces)
    .where(and(
      eq(workspaces.runId, rootRunId),
      eq(workspaces.ownershipKind, "host_owned"),
      isNull(workspaces.removedAt),
    ));
  return root ?? null;
}

export {
  nextWorkspaceRequirementProbeSql,
  usesHostWorkspacePreparation,
  workspacePreparationReadySql,
  workspaceSetupPendingSql,
};

export async function observeSelectedWorkspaceRevision(
  repositoryId: string,
  branch: string,
  transport: ExecutionHostTransport = defaultTransport(),
): Promise<string> {
  if (!transport.observeWorkspaceRevision)
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Selected host cannot observe approved Git sources",
      {
        details: { reason: "workspace_protocol_unsupported" },
      },
    );
  const ref = branch.startsWith("refs/heads/")
    ? branch
    : `refs/heads/${branch}`;

  return transport.observeWorkspaceRevision(repositoryId, ref);
}

export async function listAddressedWorkspaceRefs(
  repositoryId: string,
  cursor?: string,
  transport?: ExecutionHostTransport,
): Promise<WorkspaceSourceRefPage> {
  const source = transport ?? (configuredSelectedExecutionEndpoint() ? defaultTransport() : null);
  if (!source?.listWorkspaceSourceRefs)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "Selected host cannot list approved Git refs", {
      details: { reason: "workspace_protocol_unsupported" },
    });

  return source.listWorkspaceSourceRefs(repositoryId, cursor);
}

/** Observe the advertised tip and optionally verify a historical pin on its branch. */
export async function resolveAddressedWorkspaceRevision(
  repositoryId: string,
  branch: string,
  pinnedCommit?: string,
  transport?: ExecutionHostTransport,
): Promise<WorkspaceRevisionObservation> {
  const ref = branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;

  return resolveExactAddressedRevision(repositoryId, ref, pinnedCommit, transport);
}

/** The handoff provides the preservation receipt. User-selected branches never enter the archive namespace. */
export async function resolveAddressedSnapshotRevision(
  repositoryId: string,
  ref: string,
  pinnedCommit: string,
  transport: ExecutionHostTransport,
): Promise<WorkspaceRevisionObservation> {
  return isRetainedArchiveRef(ref)
    ? resolveExactAddressedRevision(repositoryId, ref, pinnedCommit, transport)
    : resolveAddressedWorkspaceRevision(repositoryId, ref, pinnedCommit, transport);
}

async function resolveExactAddressedRevision(
  repositoryId: string,
  ref: string,
  pinnedCommit?: string,
  transport?: ExecutionHostTransport,
): Promise<WorkspaceRevisionObservation> {
  const source = transport ?? (configuredSelectedExecutionEndpoint() ? defaultTransport() : null);
  if (!source?.resolveWorkspaceRevision)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "Selected host cannot verify an approved Git revision", {
      details: { reason: "workspace_protocol_unsupported" },
    });
  const observed = await source.resolveWorkspaceRevision(
    repositoryId,
    ref,
    pinnedCommit,
  );
  if (
    observed.repositoryId !== repositoryId ||
    observed.ref !== ref ||
    !revisionPattern.test(observed.commit) ||
    observed.pinnedCommit !== pinnedCommit ||
    (isRetainedArchiveRef(ref) && observed.commit !== pinnedCommit) ||
    (pinnedCommit !== undefined && !revisionPattern.test(pinnedCommit))
  )
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The supervisor did not verify the requested Git revision",
    );
  return observed;
}

type WorkspaceCaptureSource = RetainedWorkspaceRead & Pick<
  typeof workspaces.$inferSelect,
  "worktreePath" | "parentRepoPath"
>;

/** Same-host re-entry inherits the prepared handle. The preparation assignment stays historical. */
export function addressedWorkspaceMatchesAssignment(
  workspace: Pick<WorkspaceCaptureSource, "runId" | "ownershipKind" | "executionHostId" | "executionWorkspaceId">,
  assignment: Pick<ExecutionAssignment, "runId" | "executionHostId" | "executionWorkspaceId">,
): boolean {
  return (
    workspace.ownershipKind === "host_owned" &&
    workspace.runId === assignment.runId &&
    workspace.executionHostId === assignment.executionHostId &&
    workspace.executionWorkspaceId !== null &&
    workspace.executionWorkspaceId === assignment.executionWorkspaceId
  );
}

function staleCapture(): never {
  throw new MaisterError("CONFLICT", "Workspace capture assignment or source changed", {
    details: { reason: "stale_witness" },
  });
}

/** Check the fenced writer and the selected source under the same transaction. */
export async function lockWorkspaceCaptureSource(
  tx: Db,
  source: WorkspaceCaptureSource,
  fence: Readonly<{ assignmentId: string; assignmentEpoch: number }>,
): Promise<ExecutionAssignment> {
  const assignment = await lockCurrentSessionAssignment(tx, {
    runId: source.runId,
    assignmentId: fence.assignmentId,
  });
  if (!assignment || assignment.epoch !== fence.assignmentEpoch || assignment.addressedStopRequestedAt)
    staleCapture();

  const [current] = await tx.select().from(workspaces).where(and(
    eq(workspaces.id, source.id), eq(workspaces.runId, source.runId), isNull(workspaces.removedAt),
  )).for("share");
  if (
    !current ||
    current.ownershipKind !== source.ownershipKind ||
    current.baseCommit !== source.baseCommit ||
    current.preparationAssignmentId !== source.preparationAssignmentId ||
    current.workspaceGeneration !== source.workspaceGeneration ||
    current.executionHostId !== source.executionHostId ||
    current.executionWorkspaceId !== source.executionWorkspaceId ||
    current.worktreePath !== source.worktreePath ||
    current.parentRepoPath !== source.parentRepoPath ||
    (current.ownershipKind === "host_owned" && !addressedWorkspaceMatchesAssignment(current, assignment))
  )
    staleCapture();

  return assignment;
}

type RetainedWorkspaceTransport = Pick<
  ExecutionHostTransport,
  | "getWorkspaceStatus"
  | "getWorkspaceChangeSummary"
  | "getWorkspaceDiff"
  | "getWorkspaceReviewFingerprint"
  | "getWorkspaceRepositoryFiles"
  | "getWorkspaceChangePreview"
  | "getWorkspaceFileMedia"
  | "captureWorkspaceAttachment"
  | "verifyWorkspaceOutputs"
  | "getWorkspacePublicationTarget"
  | "getWorkspacePullRequest"
  | "getWorkspaceLog"
>;

async function readScopedWorkspace<T>(
  db: Db,
  workspace: RetainedWorkspaceRead,
  request: WorkspaceRead,
  send: () => Promise<T>,
): Promise<{ result: T; recheck: () => Promise<void> }> {
  const scope = await bindWorkspaceRead(db, workspace, request);
  const result = await send();
  await scope.validate(result);
  return { result, recheck: scope.recheck };
}

async function resolveAddressedWorkspaceRead(
  db: Db,
  workspace: RetainedWorkspaceRead,
  transport: ExecutionHostTransport,
): Promise<{ handle: string; generation: number; transport: RetainedWorkspaceTransport }> {
  if (
    workspace.ownershipKind !== "host_owned" ||
    workspace.removedAt ||
    !workspace.executionHostId ||
    !workspace.executionWorkspaceId ||
    !workspace.workspaceGeneration ||
    !workspace.preparationAssignmentId
  )
    throw new MaisterError(
      "PRECONDITION",
      "Run has no retained addressed workspace",
      {
        details: { reason: "workspace_preparation_pending" },
      },
    );
  const host = await hostForAssignment(
    db,
    {
      id: workspace.preparationAssignmentId,
      executionHostId: workspace.executionHostId,
    },
    { transport },
  );
  if (!usesHostWorkspacePreparation(host))
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Assigned host cannot inspect workspaces",
      {
        details: { reason: "workspace_protocol_unsupported" },
      },
    );

  return {
    handle: workspace.executionWorkspaceId,
    generation: workspace.workspaceGeneration,
    transport: transportForExecutionHost(host, transport),
  };
}

/** Call after the Run's project authorization. The retained owner remains valid after assignment release. */
export async function readAddressedWorkspaceStatus(
  db: Db,
  workspace: RetainedWorkspaceRead,
  defaultHostTransport = defaultTransport(),
): Promise<WorkspaceStatus> {
  const { handle, generation, transport } = await resolveAddressedWorkspaceRead(
    db,
    workspace,
    defaultHostTransport,
  );
  if (!transport.getWorkspaceStatus)
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Transport cannot inspect workspaces",
      { details: { reason: "workspace_protocol_unsupported" } },
    );

  const send = transport.getWorkspaceStatus;
  return (await readScopedWorkspace(db, workspace, { operation: "getWorkspaceStatus", arguments: [handle, generation] },
    () => send(handle, generation))).result;
}

/** The caller authorizes `readRepoFiles` for the Run before requesting its diff. */
export async function readAddressedWorkspaceDiff(
  db: Db,
  workspace: RetainedWorkspaceRead,
  range: Omit<WorkspaceDiffQuery, "generation">,
  defaultHostTransport = defaultTransport(),
): Promise<WorkspaceEvidenceObject> {
  return (await openAddressedWorkspaceDiff(db, workspace, range, defaultHostTransport)).result;
}

export async function openAddressedWorkspaceDiff(
  db: Db,
  workspace: RetainedWorkspaceRead,
  range: Omit<WorkspaceDiffQuery, "generation">,
  defaultHostTransport = defaultTransport(),
) {
  const { handle, generation, transport } = await resolveAddressedWorkspaceRead(
    db,
    workspace,
    defaultHostTransport,
  );
  if (!transport.getWorkspaceDiff)
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Transport cannot capture workspace diffs",
      { details: { reason: "workspace_protocol_unsupported" } },
    );

  const send = transport.getWorkspaceDiff;
  const query = { ...range, generation };
  return readScopedWorkspace(db, workspace, { operation: "getWorkspaceDiff", arguments: [handle, query] },
    () => send(handle, query));
}

export async function readAddressedWorkspaceChangeSummary(
  db: Db,
  workspace: RetainedWorkspaceRead,
  range: Omit<WorkspaceChangeSummaryQuery, "generation">,
  signal: AbortSignal,
): Promise<WorkspaceChangeSummary> {
  signal.throwIfAborted();
  const { handle, generation, transport } = await resolveAddressedWorkspaceRead(
    db,
    workspace,
    defaultTransport(),
  );
  if (!transport.getWorkspaceChangeSummary)
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Transport cannot inspect workspace changes",
      {
        details: { reason: "workspace_protocol_unsupported" },
      },
    );
  const send = transport.getWorkspaceChangeSummary;
  const query = { ...range, generation };
  const { result: summary } = await readScopedWorkspace(db, workspace,
    { operation: "getWorkspaceChangeSummary", arguments: [handle, query] }, () => send(handle, query, signal));
  signal.throwIfAborted();
  return summary;
}

export async function readAddressedWorkspaceReviewFingerprint(
  db: Db,
  workspace: RetainedWorkspaceRead,
  base: string,
  defaultHostTransport = defaultTransport(),
) {
  const { handle, generation, transport } = await resolveAddressedWorkspaceRead(db, workspace, defaultHostTransport);
  if (!transport.getWorkspaceReviewFingerprint)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "Transport cannot verify a workspace review fingerprint", {
      details: { reason: "workspace_protocol_unsupported" },
    });

  const send = transport.getWorkspaceReviewFingerprint;
  const query = { generation, base };
  return (await readScopedWorkspace(db, workspace, { operation: "getWorkspaceReviewFingerprint", arguments: [handle, query] },
    () => send(handle, query))).result;
}

export async function readAddressedWorkspaceRepositoryFiles(
  db: Db,
  workspace: RetainedWorkspaceRead,
  base: string,
): Promise<readonly string[]> {
  const { handle, generation, transport } = await resolveAddressedWorkspaceRead(
    db,
    workspace,
    defaultTransport(),
  );

  if (!transport.getWorkspaceRepositoryFiles)
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Transport cannot read the workspace repository catalog",
    );

  const query = { generation, base };
  const scope = await bindWorkspaceRead(db, workspace, { operation: "getWorkspaceRepositoryFiles", arguments: [handle, query] });
  const paths = await transport.getWorkspaceRepositoryFiles(handle, query);
  await scope.validate({ generation, baseCommit: base, paths });
  return paths;
}

export async function readAddressedWorkspaceChangePreview(
  db: Db,
  workspace: RetainedWorkspaceRead,
  query: Omit<WorkspaceChangeQuery, "generation">,
  defaultHostTransport = defaultTransport(),
): Promise<WorkspaceChangePreview> {
  const { handle, generation, transport } = await resolveAddressedWorkspaceRead(
    db,
    workspace,
    defaultHostTransport,
  );

  if (!transport.getWorkspaceChangePreview)
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Transport cannot read a bounded workspace preview",
    );

  const send = transport.getWorkspaceChangePreview;
  const selection = { ...query, generation };
  return (await readScopedWorkspace(db, workspace,
    { operation: "getWorkspaceChangePreview", arguments: [handle, selection] }, () => send(handle, selection))).result;
}

export async function captureAddressedWorkspaceAttachment(
  db: Db,
  workspace: WorkspaceCaptureSource,
  input: WorkspaceAttachmentCapture,
  authorize: (tx: ExecutionDbTransaction) => Promise<void>,
  defaultHostTransport = defaultTransport(),
): Promise<WorkspaceAttachmentSeal> {
  const { handle, generation, transport } = await resolveAddressedWorkspaceRead(db, workspace, defaultHostTransport);
  if (input.runId !== workspace.runId || generation !== input.payload.workspaceGeneration) staleCapture();
  if (!transport.captureWorkspaceAttachment)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "Transport cannot capture workspace attachments");
  await db.transaction(authorize);
  if (workspace.preparationAssignmentId !== input.assignmentId)
    log.debug({ runId: input.runId, workspaceId: workspace.id, assignmentEpoch: input.assignmentEpoch },
      "workspace-capture-reuses-prepared-handle");

  const seal = await transport.captureWorkspaceAttachment(handle, input).catch(async (error: unknown) => {
    await recordCaptureRejection(db, handle, input, error);
    throw error;
  });
  await db.transaction(authorize);
  return seal;
}

export async function verifyAddressedWorkspaceOutputs(
  db: Db,
  workspace: WorkspaceCaptureSource,
  input: WorkspaceOutputVerificationRequest,
  defaultHostTransport = defaultTransport(),
): Promise<WorkspaceOutputVerificationResponse> {
  const { handle, generation, transport } = await resolveAddressedWorkspaceRead(
    db,
    workspace,
    defaultHostTransport,
  );
  if (
    input.runId !== workspace.runId ||
    generation !== input.payload.workspaceGeneration
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Workspace generation mismatch for output verification",
      { details: { reason: "workspace_generation_mismatch" } },
    );
  }
  if (!transport.verifyWorkspaceOutputs) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Transport cannot verify workspace outputs",
      { details: { reason: "output_verification_unsupported" } },
    );
  }

  return transport.verifyWorkspaceOutputs(handle, input);
}

export async function sealReworkFile(
  db: Db,
  workspace: RetainedWorkspaceRead,
  input: Omit<WorkspaceFileMediaQuery, "generation">,
  signal: AbortSignal,
  maxBytes: number,
): Promise<{ objectId: string; sha256: string; sizeBytes: number }> {
  const { handle, generation, transport } = await resolveAddressedWorkspaceRead(
    db,
    workspace,
    defaultTransport(),
  );
  const send = transport.getWorkspaceFileMedia;
  if (!send)
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Transport cannot seal a checkout file",
    );
  const query = { ...input, generation };
  const { result, recheck } = await readScopedWorkspace(
    db,
    workspace,
    { operation: "getWorkspaceFileMedia", arguments: [handle, query] },
    () => send(handle, query, signal, "object"),
  );
  if (result instanceof Uint8Array)
    throw new MaisterError(
      "PRECONDITION",
      "A retained checkout object is required for rework",
    );
  const bytes = await readWorkspaceEvidence(
    { db, workspace, signal },
    result.object,
    recheck,
    {
      logicalName: WORKSPACE_MEDIA_OBJECT_NAME,
      mimeType: "application/octet-stream",
      maxBytes,
      pendingReason: "workspace_media_pending",
    },
  );
  return { ...result.object, sizeBytes: bytes.byteLength };
}

export async function readAddressedWorkspaceFileMedia(
  db: Db,
  workspace: RetainedWorkspaceRead,
  input: Omit<WorkspaceFileMediaQuery, "generation">,
  signal: AbortSignal,
  authorize?: () => Promise<void>,
): Promise<Uint8Array> {
  const { handle, generation, transport } = await resolveAddressedWorkspaceRead(db, workspace, defaultTransport());
  if (!transport.getWorkspaceFileMedia)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "Transport cannot read worktree media");

  const query = { ...input, generation };
  const send = transport.getWorkspaceFileMedia;
  const { result, recheck } = await readScopedWorkspace(db, workspace,
    { operation: "getWorkspaceFileMedia", arguments: [handle, query] }, () => send(handle, query, signal));
  if (result instanceof Uint8Array) {
    // Direct peers return a single digest-verified response without an outbox round trip.
    await authorize?.();
    signal.throwIfAborted();
    return result;
  }
  const bytes = await readWorkspaceEvidence({ db, workspace, signal }, result.object, async () => {
    await recheck();
    await authorize?.();
  }, {
    logicalName: WORKSPACE_MEDIA_OBJECT_NAME,
    mimeType: "application/octet-stream",
    maxBytes: MAX_LOGICAL_OBJECT_BYTES,
    pendingReason: "workspace_media_pending",
  });
  log.debug({ runId: workspace.runId, generation, mediaClass: "workspace", byteSize: bytes.byteLength },
    "verified workspace media");
  return bytes;
}

export async function readAddressedWorkspacePublicationTarget(
  db: Db,
  workspace: RetainedWorkspaceRead,
  input: { remoteId: string; targetRef: string },
  defaultHostTransport = defaultTransport(),
) {
  const { handle, generation, transport } = await resolveAddressedWorkspaceRead(db, workspace, defaultHostTransport);
  if (!transport.getWorkspacePublicationTarget)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "Transport cannot observe a workspace publication target", {
      details: { reason: "workspace_protocol_unsupported" },
    });

  const send = transport.getWorkspacePublicationTarget;
  const query = { ...input, generation };
  return (await readScopedWorkspace(db, workspace, { operation: "getWorkspacePublicationTarget", arguments: [handle, query] },
    () => send(handle, query))).result;
}

export async function readAddressedWorkspacePullRequest(
  db: Db,
  workspace: RetainedWorkspaceRead,
  input: Omit<WorkspacePullRequestQuery, "generation">,
  defaultHostTransport = defaultTransport(),
): Promise<WorkspacePullRequestStatus> {
  const { handle, generation, transport } = await resolveAddressedWorkspaceRead(db, workspace, defaultHostTransport);
  if (!transport.getWorkspacePullRequest)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "Transport cannot observe the workspace's PR", {
      details: { reason: "workspace_protocol_unsupported" },
    });

  const send = transport.getWorkspacePullRequest;
  const query = { ...input, generation };
  return (await readScopedWorkspace(db, workspace, { operation: "getWorkspacePullRequest", arguments: [handle, query] },
    () => send(handle, query))).result;
}

/** The caller authorizes repository content access before requesting history. */
export async function readAddressedWorkspaceLog(
  db: Db,
  workspace: RetainedWorkspaceRead,
  page: Omit<WorkspaceLogQuery, "generation">,
  defaultHostTransport = defaultTransport(),
): Promise<WorkspaceEvidenceObject> {
  return (await openAddressedWorkspaceLog(db, workspace, page, defaultHostTransport)).result;
}

export async function openAddressedWorkspaceLog(
  db: Db,
  workspace: RetainedWorkspaceRead,
  page: Omit<WorkspaceLogQuery, "generation">,
  defaultHostTransport = defaultTransport(),
) {
  const { handle, generation, transport } = await resolveAddressedWorkspaceRead(db, workspace, defaultHostTransport);
  if (!transport.getWorkspaceLog)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "Transport cannot capture workspace history", {
      details: { reason: "workspace_protocol_unsupported" },
    });

  const send = transport.getWorkspaceLog;
  const query = { ...page, generation };
  return readScopedWorkspace(db, workspace, { operation: "getWorkspaceLog", arguments: [handle, query] },
    () => send(handle, query));
}

/** Reserve only a host-owned handle. No project checkout or initialization assets. */
export async function reserveConversationWorkspace(
  tx: Db,
  placement: Readonly<{ host: ExecutionHost; assignment: ExecutionAssignment }>,
  projectId: string,
): Promise<string> {
  return reserveHostWorkspace(
    tx,
    placement,
    { projectId, branch: "conversation" },
    conversationWorkspacePayload(placement.assignment.runId),
  );
}

/** Reserve the logical workspace and command in the transaction that places the Run. */
export async function reserveHostWorkspace(
  tx: Db,
  placement: Readonly<{ host: ExecutionHost; assignment: ExecutionAssignment }>,
  metadata: WorkspaceMetadata,
  payload: WorkspacePrepareInput,
  files: readonly WorkspaceInputFile[] = [],
  preflight: Readonly<{
    requirementProbeCount?: number;
    flowSetupRevisionId?: string;
    agentCompanions?: ProtectedAgentCompanions;
  }> = {},
): Promise<string> {
  const { host, assignment } = placement;
  const workspaceId = randomUUID();
  const capture = encodeWorkspaceInputCapture(files);
  const [run] = await tx
    .select({ id: runs.id, userId: runs.createdByUserId, projectId: runs.projectId,
      runKind: runs.runKind, flowRevisionId: runs.flowRevisionId, resultContract: runs.resultContract,
      agentConversationId: runs.agentConversationId,
      knowledgeAccess: runs.knowledgeAccess, isolationCaptureVersion: runs.isolationCaptureVersion })
    .from(runs)
    .where(eq(runs.id, assignment.runId));
  if (!run)
    throw new MaisterError(
      "CONFLICT",
      "Workspace reservation requires its admitted Run",
      {
        details: { reason: "workspace_preparation_changed" },
      },
    );
  const { agentCompanions, ...workspacePreflight } = preflight;
  if (run.agentConversationId != null) {
    const { isolation } = await readRetainedIsolationDemand(tx, run.id);
    if (
      !run.projectId ||
      !isolation ||
      isolation.slots.length !== 1 ||
      isolation.workspace ||
      isolation.slots[0].sourceRevisions.project?.id !== run.projectId ||
      assignment.executionHostId !== host.id ||
      host.kind !== "local_direct" ||
      !isDeepStrictEqual(metadata, {
        projectId: run.projectId,
        branch: "conversation",
      }) ||
      !isDeepStrictEqual(payload, conversationWorkspacePayload(run.id)) ||
      files.length ||
      Object.keys(preflight).length
    )
      isolationCreateUnavailable();
    await requireConversationHostIsolation(tx, host.id, isolation.slots[0]);
  } else if (run.isolationCaptureVersion !== null) {
    await assertProtectedWorkspacePreflight(tx, {
      run,
      host,
      mode: payload.mode,
      ...workspacePreflight,
      agentCompanions,
      executableAssets: files.some(
        ({ executable, path }) =>
          executable === true &&
          !(
            workspacePreflight.flowSetupRevisionId &&
            path === WORKSPACE_FLOW_ASSET_DIRECTORY + "/setup.sh"
          ),
      ),
    });
  }

  // Pinned direct launches can bypass automatic placement, but cannot
  // consume a manager's proof in place of a confirmed supervisor setup.
  if (
    host.kind === "local_direct" &&
    run.agentConversationId == null &&
    run.projectId &&
    (await projectNeedsDependencySetup(tx, run.projectId))
  )
    throw new MaisterError(
      "PRECONDITION",
      "This supervisor cannot verify project dependency setup",
      {
        details: {
          reason: "host_setup_unverified",
          hostId: host.id,
          runId: assignment.runId,
        },
      },
    );

  await tx.insert(workspaces).values({
    ...metadata,
    id: workspaceId,
    runId: assignment.runId,
    ownershipKind: "host_owned",
    executionHostId: host.id,
    preparationAssignmentId: assignment.id,
    workspaceGeneration: 1,
    workspaceInputDigest: payload.inputDigest,
  });
  const dependencySetupKeys =
    host.kind === "outbound" && run.projectId !== null
      ? await reserveDependencySetups(
          tx,
          assignment.runId,
          host.id,
          workspaceId,
        )
      : [];
  await tx.insert(workspaceInputCaptures).values({
    dependencySetupKeys,
    workspaceId,
    originUserId: run.userId,
    ...workspacePreflight,
    ...capture,
  });

  await issueCommand(tx, {
    assignment,
    host,
    kind: "workspace.prepare",
    targetSessionId: workspaceId,
    payload,
    maxAttempts: COMMAND_POLICY["workspace.prepare"].maxAttempts,
  });
  return workspaceId;
}
