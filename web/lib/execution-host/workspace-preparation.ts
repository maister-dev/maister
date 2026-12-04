import "server-only";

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
import type { Db, ExecutionDbTransaction } from "./db";
import type { ExecutionHostTransport } from "./contracts";
import type { ExecutionAssignment, ExecutionHost } from "@/lib/db/schema";
import type { WorkspaceInputFile } from "./workspace-inputs";
import type { ExecutionHostRead } from "../../../runtime/execution-host-reads";

import { randomUUID } from "node:crypto";

import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { COMMAND_POLICY } from "./deliverer";
import { defaultTransport, transportForExecutionHost } from "./default-transport";
import { issueCommand } from "./ledger";
import { configuredExecutionEndpointForHost, configuredSelectedExecutionEndpoint } from "./selected-endpoint";
import { encodeWorkspaceInputCapture } from "./workspace-input-capture";
import { hostForAssignment } from "./resolver";
import { lockCurrentSessionAssignment } from "./session-binding";
import { WorkspaceEvidenceObjectSchema, WorkspaceStatusSchema } from "./workspace-prepare-schema";

import { executionAssignments, runs, workspaceInputCaptures, workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { applicationLifecycle } from "@/lib/server-lifecycle";
import { supervisorErrorToMaister } from "@/lib/supervisor-client";

const log = pino({ name: "workspace-capture", level: process.env.LOG_LEVEL ?? "info" });

type WorkspaceMetadata = Pick<
  typeof workspaces.$inferInsert,
  | "projectId"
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

export function usesHostWorkspacePreparation(host: ExecutionHost): boolean {
  if (host.kind === "outbound") return true;
  const protocol = host.capabilities.workspaceProtocol;

  return (
    configuredExecutionEndpointForHost(host.hostKey) !== null &&
    Array.isArray(protocol) &&
    protocol.length === 1 &&
    protocol[0] === 1
  );
}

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
  const source = transport ?? (configuredSelectedExecutionEndpoint() ? defaultTransport() : null);
  if (!source?.resolveWorkspaceRevision)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "Selected host cannot verify an approved Git revision", {
      details: { reason: "workspace_protocol_unsupported" },
    });
  const ref = branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;

  return source.resolveWorkspaceRevision(repositoryId, ref, pinnedCommit);
}

type RetainedWorkspaceRead = Pick<
  typeof workspaces.$inferSelect,
  | "ownershipKind"
  | "executionHostId"
  | "executionWorkspaceId"
  | "workspaceGeneration"
  | "preparationAssignmentId"
  | "removedAt"
>;

type WorkspaceCaptureSource = RetainedWorkspaceRead & Pick<
  typeof workspaces.$inferSelect,
  "id" | "runId" | "baseCommit" | "worktreePath" | "parentRepoPath"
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
  | "getWorkspacePublicationTarget"
  | "getWorkspacePullRequest"
  | "getWorkspaceLog"
>;

function outboundWorkspaceReader(hostId: string): RetainedWorkspaceTransport {
  async function read(request: ExecutionHostRead): Promise<unknown> {
    const dispatch = applicationLifecycle()?.readExecutionHost;
    if (!dispatch)
      throw new MaisterError("EXECUTOR_UNAVAILABLE", "The execution host gateway is unavailable", {
        details: { reason: "host_channel_unavailable", hostId },
      });
    const result = await dispatch(hostId, request);
    if (result.status !== 200)
      throw supervisorErrorToMaister(result.status, result.body, "ACP_PROTOCOL");
    return result.body;
  }
  return {
    async getWorkspaceStatus(handle, generation) {
      return WorkspaceStatusSchema.parse(await read({
        operation: "getWorkspaceStatus", arguments: [handle, generation],
      }));
    },
    async getWorkspaceDiff(handle, query) {
      return WorkspaceEvidenceObjectSchema.parse(await read({
        operation: "getWorkspaceDiff", arguments: [handle, query],
      }));
    },
    async getWorkspaceLog(handle, query) {
      return WorkspaceEvidenceObjectSchema.parse(await read({
        operation: "getWorkspaceLog", arguments: [handle, query],
      }));
    },
  };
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
  if (host.kind === "outbound") return {
    handle: workspace.executionWorkspaceId,
    generation: workspace.workspaceGeneration,
    transport: outboundWorkspaceReader(host.id),
  };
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

  return transport.getWorkspaceStatus(handle, generation);
}

/** The caller authorizes `readRepoFiles` for the Run before requesting its diff. */
export async function readAddressedWorkspaceDiff(
  db: Db,
  workspace: RetainedWorkspaceRead,
  range: Omit<WorkspaceDiffQuery, "generation">,
  defaultHostTransport = defaultTransport(),
): Promise<WorkspaceEvidenceObject> {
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

  return transport.getWorkspaceDiff(handle, { ...range, generation });
}

export async function readAddressedWorkspaceChangeSummary(
  db: Db,
  workspace: RetainedWorkspaceRead & { runId: string },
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
  const summary = await transport.getWorkspaceChangeSummary(
    handle,
    { ...range, generation },
    signal,
  );
  if (summary.runId !== workspace.runId)
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Selected host returned a different workspace owner",
    );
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

  return transport.getWorkspaceReviewFingerprint(handle, { generation, base });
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

  return transport.getWorkspaceRepositoryFiles(handle, { generation, base });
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

  return transport.getWorkspaceChangePreview(handle, { ...query, generation });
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
  await db.transaction(async (tx) => {
    await authorize(tx);
    await lockWorkspaceCaptureSource(tx, workspace, input);
  });
  if (workspace.preparationAssignmentId !== input.assignmentId)
    log.debug({ runId: input.runId, workspaceId: workspace.id, assignmentEpoch: input.assignmentEpoch },
      "workspace-capture-reuses-prepared-handle");

  return transport.captureWorkspaceAttachment(handle, input);
}

export async function readAddressedWorkspaceFileMedia(
  db: Db,
  workspace: RetainedWorkspaceRead,
  input: Omit<WorkspaceFileMediaQuery, "generation">,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const { handle, generation, transport } = await resolveAddressedWorkspaceRead(db, workspace, defaultTransport());
  if (!transport.getWorkspaceFileMedia)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "Transport cannot read worktree media");

  return transport.getWorkspaceFileMedia(handle, { ...input, generation }, signal);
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

  return transport.getWorkspacePublicationTarget(handle, { ...input, generation });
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

  return transport.getWorkspacePullRequest(handle, { ...input, generation });
}

/** The caller authorizes repository content access before requesting history. */
export async function readAddressedWorkspaceLog(
  db: Db,
  workspace: RetainedWorkspaceRead,
  page: Omit<WorkspaceLogQuery, "generation">,
  defaultHostTransport = defaultTransport(),
): Promise<WorkspaceEvidenceObject> {
  const { handle, generation, transport } = await resolveAddressedWorkspaceRead(db, workspace, defaultHostTransport);
  if (!transport.getWorkspaceLog)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "Transport cannot capture workspace history", {
      details: { reason: "workspace_protocol_unsupported" },
    });

  return transport.getWorkspaceLog(handle, { ...page, generation });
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
  }> = {},
): Promise<void> {
  const { host, assignment } = placement;
  const workspaceId = randomUUID();
  const capture = encodeWorkspaceInputCapture(files);
  const [run] = await tx
    .select({ userId: runs.createdByUserId })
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
  await tx.insert(workspaceInputCaptures).values({
    workspaceId,
    originUserId: run.userId,
    ...preflight,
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
}

export function workspacePreparationReadySql(runId: SQL): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM ${runs} preparing_run
    JOIN ${executionAssignments} owner ON owner.id=preparing_run.execution_assignment_id
    WHERE preparing_run.id=${runId} AND owner.state='active' AND owner.addressed_stop_requested_at IS NOT NULL
  ) AND NOT EXISTS (
    SELECT 1 FROM ${workspaces} preparation
    LEFT JOIN ${workspaceInputCaptures} capture ON capture.workspace_id = preparation.id
    WHERE preparation.run_id = ${runId}
      AND preparation.ownership_kind = 'host_owned'
      AND preparation.removed_at IS NULL
      AND (preparation.workspace_materialization_generation IS NULL OR
        ${workspaceSetupPendingSql(sql`preparation.preparation_assignment_id`, sql`capture.flow_setup_revision_id`)} OR
        ${nextWorkspaceRequirementProbeSql(sql`preparation.preparation_assignment_id`, sql`capture.requirement_probe_count`)} IS NOT NULL)
  )`;
}

export function workspaceSetupPendingSql(assignmentId: SQL, revisionId: SQL): SQL {
  return sql`workspace_flow_setup_pending(${assignmentId}, ${revisionId})`;
}

export function nextWorkspaceRequirementProbeSql(
  assignmentId: SQL,
  count: SQL,
): SQL {
  return sql`next_workspace_requirement_probe(${assignmentId}, ${count})`;
}
