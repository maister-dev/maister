import "server-only";

import type {
  WorkspaceChangePreview,
  WorkspaceChangeSelection,
  WorkspaceChangeSource,
  WorkspaceFileMediaQuery,
} from "../../../runtime/workspace-change-preview";
import type { Db } from "@/lib/execution-host/db";
import type { KnowledgeRecipient } from "@/lib/brain/knowledge-run-disclosure";

import { eq } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { isLiteralRepositoryPath } from "../../../runtime/workspace-change-preview";
import { GIT_OBJECT_ID } from "../../../runtime/wait-head";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { runs, workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  readAddressedWorkspaceChangePreview,
  readAddressedWorkspaceFileMedia,
  readAddressedWorkspaceRepositoryFiles,
} from "@/lib/execution-host/workspace-preparation";
import { contentDigest } from "@/lib/evaluations/digest";
import { evidenceUnavailable } from "@/lib/runs/external-evidence";
import {
  readSharedRunWorktrees,
  usesSharedRunWorktree,
} from "@/lib/runs/shared-run-workspace";
import {
  listRegularRepositoryFiles,
  readLocalCommittedWorkspace,
  readLocalWorktreeChangePreview,
  readLocalWorktreeMedia,
} from "@/lib/worktree";

const log = pino({
  name: "external-worktree",
  level: process.env.LOG_LEVEL ?? "info",
});

const selection = z.strictObject({
  workspaceId: z.string().min(1).max(192).optional(),
  sourceWitness: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  path: z.string().refine(isLiteralRepositoryPath).optional(),
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  includeIndexWitness: z.enum(["false", "true"]).transform((value) => value === "true").optional(),
});

function fromQuery(params: URLSearchParams, resource: "changes" | "diff" | "literal") {
  const keys = [...params.keys()];
  const parsed = selection.safeParse(Object.fromEntries(params));

  if (!parsed.success || new Set(keys).size !== keys.length)
    throw new MaisterError("CONFIG", "Invalid worktree selector", {
      details: { reason: "invalid_request" },
    });
  const { workspaceId, ...values } = parsed.data;
  const mode = resource === "changes" ? (values.path ? "file" : "changes") : resource;

  if (
    ((mode === "file" || mode === "literal") && (!values.path || !values.sourceWitness)) ||
    (mode !== "changes" &&
      (values.cursor !== undefined || values.limit !== undefined || values.includeIndexWitness))
  )
    throw new MaisterError("CONFIG", "Invalid file or page selector", {
      details: { reason: "invalid_request" },
    });

  return {
    workspaceId,
    query: { ...values, mode } satisfies WorkspaceChangeSelection,
  };
}

export function workspaceWitness(workspace: typeof workspaces.$inferSelect): string {
  return contentDigest({
    id: workspace.id,
    runId: workspace.runId,
    projectId: workspace.projectId,
    branch: workspace.branch,
    ownership: workspace.ownershipKind,
    path: workspace.worktreePath,
    parentRepoPath: workspace.parentRepoPath,
    owner: workspace.preparationAssignmentId,
    host: workspace.executionHostId,
    handle: workspace.executionWorkspaceId,
    generation: workspace.workspaceGeneration,
    base: workspace.baseCommit,
    removed: workspace.removedAt,
  });
}

export function hasRetainedLegacyWorktree(
  workspace: typeof workspaces.$inferSelect,
): boolean {
  const { baseCommit, ownershipKind, parentRepoPath, removedAt, worktreePath } = workspace;
  return ownershipKind === "legacy_path" && !removedAt &&
    Boolean(worktreePath && parentRepoPath && baseCommit && GIT_OBJECT_ID.test(baseCommit));
}

export async function listRunEvidenceWorkspaces(
  db: Db,
  run: typeof runs.$inferSelect,
) {
  const rows = usesSharedRunWorktree(run)
    ? (await readSharedRunWorktrees(db, run.rootRunId)).map(
        ({ workspaces: workspace }) => workspace,
      )
    : await db.select().from(workspaces).where(eq(workspaces.runId, run.id));

  return rows.filter((row) => row.projectId === run.projectId);
}

async function selectWorkspace(
  db: Db,
  run: typeof runs.$inferSelect,
  workspaceId: string | undefined,
) {
  const rows = await listRunEvidenceWorkspaces(db, run);
  const owned = rows.filter((row) => !workspaceId || row.id === workspaceId);
  const retained = owned.filter(({ removedAt }) => removedAt === null);

  if (retained.length > 1)
    throw new MaisterError("CONFIG", "A workspace selector is required", {
      details: { reason: "workspace_selector_required" },
    });
  const workspace = retained[0];

  if (!workspace) {
    if (owned.length) evidenceUnavailable("workspace_released");
    evidenceUnavailable("resource_unavailable");
  }
  if (!workspace.baseCommit || !GIT_OBJECT_ID.test(workspace.baseCommit))
    evidenceUnavailable("resource_unavailable");

  return { workspace, base: workspace.baseCommit };
}

export async function readRunRepositoryFiles(
  db: Db,
  run: typeof runs.$inferSelect,
  recipient: KnowledgeRecipient,
): Promise<readonly string[]> {
  const { workspace, base } = await selectWorkspace(db, run, undefined);
  const authorizeInheritedOwner = async (): Promise<void> => {
    if (workspace.runId !== run.id)
      await assertRunKnowledgeDisclosure(db, recipient, workspace.runId);
  };

  await authorizeInheritedOwner();
  const paths =
    workspace.ownershipKind === "host_owned"
      ? await readAddressedWorkspaceRepositoryFiles(db, workspace, base)
      : workspace.parentRepoPath
        ? await listRegularRepositoryFiles(workspace.parentRepoPath, base)
        : evidenceUnavailable("resource_unavailable");
  const current = await selectWorkspace(db, run, workspace.id);

  if (workspaceWitness(current.workspace) !== workspaceWitness(workspace))
    evidenceUnavailable("stale_source");
  await authorizeInheritedOwner();
  log.debug(
    { runId: run.id, workspaceId: workspace.id, count: paths.length },
    "[FIX:R1] read the pinned run repository catalog",
  );

  return paths;
}

export async function assertRunRepositoryCatalogSource(
  db: Db,
  runId: string,
): Promise<void> {
  const [run] = await db.select().from(runs).where(sharedRunById(runId));

  if (!run?.projectId)
    throw new MaisterError(
      "CONFIG",
      "Repository file questions require an originating project workspace",
    );
  await selectWorkspace(db, run, undefined);
}

function localWorktreeSnapshot(
  workspace: typeof workspaces.$inferSelect,
  base: string,
  signal: AbortSignal,
): Omit<Parameters<typeof readLocalWorktreeChangePreview>[0], "selection"> {
  const { id: workspaceId, worktreePath, parentRepoPath } = workspace;
  if (!worktreePath || !parentRepoPath) evidenceUnavailable("resource_unavailable");

  return { workspaceId, worktreePath, parentRepoPath, base, signal };
}

export async function readWorkspaceChange(
  db: Db,
  workspace: typeof workspaces.$inferSelect,
  base: string,
  query: WorkspaceChangeSelection,
  signal: AbortSignal,
): Promise<WorkspaceChangePreview> {
  return workspace.ownershipKind === "host_owned"
    ? readAddressedWorkspaceChangePreview(db, workspace, { ...query, base })
    : readLocalWorktreeChangePreview({
        ...localWorktreeSnapshot(workspace, base, signal),
        selection: query,
      });
}

export async function readWorkspaceFileMedia(
  db: Db,
  workspace: typeof workspaces.$inferSelect,
  query: Omit<WorkspaceFileMediaQuery, "generation">,
  signal: AbortSignal,
  authorize?: () => Promise<void>,
): Promise<Uint8Array> {
  return workspace.ownershipKind === "host_owned"
    ? readAddressedWorkspaceFileMedia(db, workspace, query, signal, authorize)
    : readLocalWorktreeMedia({
        ...localWorktreeSnapshot(workspace, query.base, signal),
        selection: query,
      });
}

export async function readWorkspaceBranchComparison<T>(
  workspace: typeof workspaces.$inferSelect,
  base: string,
  signal: AbortSignal,
  read: (source: WorkspaceChangeSource) => Promise<T>,
): Promise<T> {
  if (!hasRetainedLegacyWorktree(workspace) || !workspace.branch) evidenceUnavailable("resource_unavailable");

  return readLocalCommittedWorkspace({
    ...localWorktreeSnapshot(workspace, base, signal),
    branch: workspace.branch,
  }, read);
}

/** Capture an opaque source witness before a new question is published. */
export async function captureRunWorktreeReference(
  db: Db,
  runId: string,
): Promise<{ workspaceId: string; sourceWitness: string } | null> {
  const [run] = await db.select().from(runs).where(sharedRunById(runId));

  if (!run?.projectId) return null;
  const candidates = (await listRunEvidenceWorkspaces(db, run)).filter(
    ({ removedAt, baseCommit }) =>
      !removedAt && baseCommit && GIT_OBJECT_ID.test(baseCommit),
  );
  if (candidates.length !== 1) return null;
  const workspace = candidates[0]!;

  try {
    const { workspaceId, sourceWitness } = await readWorkspaceChange(
      db,
      workspace,
      workspace.baseCommit!,
      { mode: "changes", limit: 1 },
      AbortSignal.timeout(5_000),
    );
    const current = await selectWorkspace(db, run, workspace.id);

    return workspaceWitness(current.workspace) === workspaceWitness(workspace)
      ? { workspaceId, sourceWitness }
      : null;
  } catch (error) {
    if (!isUnavailableReferenceSource(error)) throw error;
    log.debug(
      { runId, workspaceId: workspace.id },
      "Question worktree source unavailable",
    );

    return null;
  }
}

export function isUnavailableReferenceSource(error: unknown): boolean {
  return (
    isMaisterError(error) &&
    [
      "PRECONDITION",
      "CONFLICT",
      "EXECUTOR_UNAVAILABLE",
      "UNAUTHORIZED",
    ].includes(error.code)
  );
}

/** Resolve the pinned owner and authorize its source without contacting Git or the host. */
export async function authorizeExternalWorktreeSource(
  db: Db,
  run: typeof runs.$inferSelect,
  recipient: KnowledgeRecipient,
  workspaceId: string | undefined,
) {
  const selected = await selectWorkspace(db, run, workspaceId);
  if (selected.workspace.runId !== run.id)
    await assertRunKnowledgeDisclosure(db, recipient, selected.workspace.runId);

  return selected;
}

export async function readExternalWorktree(input: {
  db: Db;
  run: typeof runs.$inferSelect;
  principal: KnowledgeRecipient;
  resource: "changes" | "diff" | "literal";
  params: URLSearchParams;
  signal: AbortSignal;
}): Promise<WorkspaceChangePreview> {
  const { db, run, principal: recipient, resource, params, signal } = input;
  const { workspaceId, query } = fromQuery(params, resource);
  const { workspace, base } = await authorizeExternalWorktreeSource(db, run, recipient, workspaceId);
  const result = await readWorkspaceChange(db, workspace, base, query, signal).catch((error: unknown) => {
    // Addressed preview reads reported stale snapshots as FENCED. The shared
    // transport classifies FENCED as an assignment error used by command paths.
    if (workspace.ownershipKind === "host_owned" && isMaisterError(error) &&
        error.code === "CONFLICT" && error.details?.reason === "assignment_fenced")
      evidenceUnavailable("stale_source");
    throw error;
  });
  const current = await authorizeExternalWorktreeSource(db, run, recipient, workspace.id);

  if (workspaceWitness(current.workspace) !== workspaceWitness(workspace))
    evidenceUnavailable("stale_source");
  log.debug(
    {
      runId: run.id,
      workspaceId: workspace.id,
      resource,
      ...("preview" in result
        ? {
            bytes: result.preview.bytesReturned,
            truncated: result.preview.truncated,
          }
        : { count: result.items.length }),
    },
    "External worktree preview prepared",
  );

  return { ...result, workspaceId: workspace.id };
}
