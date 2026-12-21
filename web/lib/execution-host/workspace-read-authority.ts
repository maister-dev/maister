import "server-only";

import type { Db } from "./db";
import type { ExecutionHostRead } from "../../../runtime/execution-host-reads";

import { isDeepStrictEqual } from "node:util";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { MAX_OBJECT_RESPONSE_BYTES } from "../../../runtime/object-integrity";
import { executionCommands, executionHostEnrollments, executionHosts, projects, runs, workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { readWorkspaceProjectBinding } from "./project-binding-authority";
import {
  WorkspaceChangePreviewSchema,
  WorkspaceMediaEvidenceSchema,
  WorkspaceRepositoryFilesSchema,
  WorkspaceChangeSummarySchema,
  WorkspaceEvidenceObjectSchema,
  WorkspaceReviewFingerprintSchema,
  WorkspaceStatusSchema,
  WorkspacePublicationTargetSchema,
  WorkspacePullRequestStatusSchema,
} from "./workspace-prepare-schema";

const log = pino({ name: "workspace-read-authority" });

export type WorkspaceRead = Extract<
  ExecutionHostRead,
  {
    operation:
      | "getWorkspacePullRequest"
      | "getWorkspacePublicationTarget"
      | "getWorkspaceStatus"
      | "getWorkspaceDiff"
      | "getWorkspaceLog"
      | "getWorkspaceChangeSummary"
      | "getWorkspaceReviewFingerprint"
      | "getWorkspaceChangePreview"
      | "getWorkspaceRepositoryFiles"
      | "getWorkspaceFileMedia";
  }
>;

export function isWorkspaceRead(
  request: ExecutionHostRead,
): request is WorkspaceRead {
  return (
    request.operation === "getWorkspacePullRequest" ||
    request.operation === "getWorkspacePublicationTarget" ||
    request.operation === "getWorkspaceStatus" ||
    request.operation === "getWorkspaceDiff" ||
    request.operation === "getWorkspaceLog" ||
    request.operation === "getWorkspaceChangeSummary" ||
    request.operation === "getWorkspaceReviewFingerprint" ||
    request.operation === "getWorkspaceChangePreview" ||
    request.operation === "getWorkspaceRepositoryFiles" ||
    request.operation === "getWorkspaceFileMedia"
  );
}

export type RetainedWorkspaceRead = Pick<typeof workspaces.$inferSelect,
  "id" | "runId" | "projectId" | "ownershipKind" | "executionHostId" | "executionWorkspaceId" |
  "workspaceGeneration" | "preparationAssignmentId" | "removedAt" | "baseCommit"
>;

function revoked(cause?: unknown): MaisterError {
  return new MaisterError("UNAUTHORIZED", "Workspace read authority changed before disclosure", {
    cause, details: { reason: "source_access_revoked" },
  });
}

/** The composite preparation FK proves the historical assignment even after release. */
async function findOwner(db: Db, hostId: string, request: WorkspaceRead) {
  const [handle, query] = request.arguments;
  const generation = typeof query === "number" ? query : query.generation;
  const checkpointId = typeof query === "object" && "checkpointId" in query ? query.checkpointId : undefined;
  const [owner] = await db.select({
    id: workspaces.id, runId: workspaces.runId, projectId: workspaces.projectId,
    preparationAssignmentId: workspaces.preparationAssignmentId, baseCommit: workspaces.baseCommit,
    sourceRevision: projects.executionHostSourceRevision, kind: executionHosts.kind, hostKey: executionHosts.hostKey,
    storeId: executionHostEnrollments.storeId,
  }).from(workspaces)
    .innerJoin(runs, and(eq(runs.id, workspaces.runId), eq(runs.projectId, workspaces.projectId)))
    .innerJoin(projects, eq(projects.id, workspaces.projectId))
    .innerJoin(executionHosts, eq(executionHosts.id, workspaces.executionHostId))
    .leftJoin(executionHostEnrollments, eq(executionHostEnrollments.hostId, executionHosts.id))
    .where(and(
      eq(workspaces.executionHostId, hostId), eq(workspaces.executionWorkspaceId, handle),
      eq(workspaces.workspaceGeneration, generation), eq(workspaces.ownershipKind, "host_owned"),
      isNull(workspaces.removedAt), isNull(executionHosts.retiredAt), isNull(projects.archivedAt),
      checkpointId ? sql`exists (
        select 1 from ${executionCommands}
        where ${executionCommands.id} = ${checkpointId}
        and ${executionCommands.kind} = 'workspace.checkpoint' and ${executionCommands.state} = 'succeeded'
        and ${executionCommands.runId} = ${workspaces.runId}
        and ${executionCommands.executionHostId} = ${workspaces.executionHostId}
        and ${executionCommands.targetSessionId} = ${workspaces.executionWorkspaceId}
        and ${executionCommands.result}->>'checkpointId' = ${checkpointId}
        and ${executionCommands.result}->'generation' = to_jsonb(${workspaces.workspaceGeneration})
      )` : undefined,
    )).limit(1);
  if (!owner?.projectId) return null;
  const projectId = owner.projectId;
  if (
    (request.operation === "getWorkspacePullRequest" ||
      request.operation === "getWorkspacePublicationTarget") &&
    request.arguments[1].remoteId !== projectId
  )
    throw revoked();
  if ((request.operation === "getWorkspaceChangePreview" || request.operation === "getWorkspaceRepositoryFiles" ||
       request.operation === "getWorkspaceFileMedia") && request.arguments[1].base !== owner.baseCommit)
    throw revoked();
  if (owner.kind !== "outbound") return { ...owner, projectId, grant: null };
  const binding = await readWorkspaceProjectBinding(db, hostId, projectId);
  if (!binding)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "Waiting for the host to confirm repository access. Retry shortly.", {
      details: { reason: "project_binding_pending" },
    });
  if (binding.projectId !== projectId || binding.sourceRevision !== owner.sourceRevision.toString())
    throw revoked();
  return { ...owner, projectId, grant: binding.revision, digest: binding.digest };
}

export async function requireWorkspaceReadOwner(db: Db, hostId: string, request: WorkspaceRead) {
  const owner = await findOwner(db, hostId, request);
  if (!owner)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The host does not retain the requested workspace range", {
      details: { reason: "execution_host_workspace_not_owned" },
    });
  return owner;
}

type Owner = Awaited<ReturnType<typeof requireWorkspaceReadOwner>>;

async function recheckOwner(db: Db, hostId: string, request: WorkspaceRead, previous?: Owner): Promise<Owner> {
  const range = request.arguments[1];
  const fields = { hostId, operation: request.operation, range: typeof range === "number" ? "status" :
    "checkpointId" in range && range.checkpointId ? "checkpoint" : "remoteId" in range ? "publication" : range.base ? "commit" : "working_tree" };
  try {
    const current = await findOwner(db, hostId, request);
    if (!current || (previous && !isDeepStrictEqual(current, previous))) throw revoked();
    log.debug(fields, "workspace read authorized");
    return current;
  } catch (error) {
    log.warn(fields, "workspace read refused");
    if (error instanceof MaisterError &&
        (error.details?.reason === "project_binding_required" || error.details?.reason === "project_binding_changed"))
      throw revoked(error);
    throw error;
  }
}

export async function validateWorkspaceRead(
  db: Db, hostId: string, request: WorkspaceRead, body: unknown, previous?: Owner,
): Promise<void> {
  const owner = await recheckOwner(db, hostId, request, previous);
  const [handle, query] = request.arguments;
  switch (request.operation) {
    case "getWorkspacePullRequest": {
      const { generation, remoteId, url, number, baseRef } =
        request.arguments[1];
      const result = WorkspacePullRequestStatusSchema.safeParse(body);
      if (
        result.success &&
        result.data.generation === generation &&
        result.data.remoteId === remoteId &&
        result.data.url === url &&
        result.data.number === number &&
        result.data.baseRef === baseRef
      )
        return;
      break;
    }
    case "getWorkspacePublicationTarget": {
      const { generation, remoteId, targetRef } = request.arguments[1];
      const result = WorkspacePublicationTargetSchema.safeParse(body);
      if (result.success && result.data.generation === generation &&
          result.data.remoteId === remoteId && result.data.targetRef === targetRef) return;
      break;
    }
    case "getWorkspaceStatus": {
      const result = WorkspaceStatusSchema.safeParse(body);
      if (result.success && result.data.workspace.handle === handle && result.data.workspace.generation === query) return;
      break;
    }
    case "getWorkspaceChangeSummary": {
      const range = request.arguments[1];
      const result = WorkspaceChangeSummarySchema.safeParse(body);
      if (
        result.success &&
        result.data.handle === handle &&
        result.data.runId === owner.runId &&
        result.data.generation === range.generation &&
        result.data.checkpointId === range.checkpointId &&
        (range.base === undefined || result.data.baseCommit === range.base) &&
        (result.data.restart !== undefined) ===
          (range.fingerprint === "restart" ||
            range.fingerprint === "current") &&
        (result.data.sha256 !== undefined) === (range.fingerprint === "review")
      )
        return;
      break;
    }
    case "getWorkspaceReviewFingerprint": {
      const range = request.arguments[1];
      const result = WorkspaceReviewFingerprintSchema.safeParse(body);
      if (result.success && result.data.generation === range.generation && result.data.baseCommit === range.base) return;
      break;
    }
    case "getWorkspaceRepositoryFiles": {
      const range = request.arguments[1];
      const parsed = WorkspaceRepositoryFilesSchema.safeParse(body);
      if (parsed.success && parsed.data.generation === range.generation && parsed.data.baseCommit === range.base) return;
      break;
    }
    case "getWorkspaceFileMedia": {
      if (body instanceof Uint8Array && owner.kind !== "outbound" && body.byteLength <= MAX_OBJECT_RESPONSE_BYTES)
        return;
      const range = request.arguments[1];
      const parsed = WorkspaceMediaEvidenceSchema.safeParse(body);
      if (parsed.success && parsed.data.generation === range.generation &&
          parsed.data.baseCommit === range.base && parsed.data.sourceWitness === range.sourceWitness) return;
      break;
    }
    case "getWorkspaceChangePreview": {
      const selection = request.arguments[1];
      const parsed = WorkspaceChangePreviewSchema.safeParse(body);
      if (!parsed.success || parsed.data.workspaceId !== handle ||
          (selection.sourceWitness !== undefined && parsed.data.sourceWitness !== selection.sourceWitness)) break;
      const preview = parsed.data;
      if ("items" in preview) {
        if (selection.mode !== "changes" || (preview.indexWitness !== undefined) !== Boolean(selection.includeIndexWitness) ||
            preview.items.length > (selection.limit ?? 50) ||
            (selection.path && (preview.items.length !== 1 || preview.items[0].path !== selection.path))) break;
      } else if (selection.mode === "changes" || (selection.mode === "file") !== Boolean(preview.entry) ||
          (preview.entry && preview.entry.path !== selection.path)) break;
      return;
    }
    case "getWorkspaceLog":
    case "getWorkspaceDiff": {
      const range = request.arguments[1];
      const result = WorkspaceEvidenceObjectSchema.safeParse(body);
      if (!result.success || result.data.generation !== range.generation) break;
      if (request.operation === "getWorkspaceLog" && range.base !== undefined &&
          (result.data.baseCommit !== range.base || result.data.headCommit !== range.head)) break;
      if ("checkpointId" in range && range.checkpointId && !result.data.baseCommit) break;
      if (range.base && result.data.baseCommit && result.data.baseCommit !== range.base) break;
      return;
    }
  }
  throw new MaisterError("ACP_PROTOCOL", "Workspace reply does not match its owner or requested range");
}

export async function bindWorkspaceRead(db: Db, workspace: RetainedWorkspaceRead, request: WorkspaceRead) {
  const hostId = workspace.executionHostId;
  if (!hostId || workspace.removedAt || workspace.ownershipKind !== "host_owned" ||
      request.arguments[0] !== workspace.executionWorkspaceId ||
      (request.operation === "getWorkspaceStatus" ? request.arguments[1] : request.arguments[1].generation) !== workspace.workspaceGeneration)
    throw revoked();
  const owner = await requireWorkspaceReadOwner(db, hostId, request);
  if (workspace.id !== owner.id || workspace.runId !== owner.runId || workspace.projectId !== owner.projectId ||
      workspace.baseCommit !== owner.baseCommit || workspace.preparationAssignmentId !== owner.preparationAssignmentId)
    throw revoked();
  return {
    validate: (body: unknown) => validateWorkspaceRead(db, hostId, request, body, owner),
    async recheck(): Promise<void> {
      await recheckOwner(db, hostId, request, owner);
    },
  };
}
