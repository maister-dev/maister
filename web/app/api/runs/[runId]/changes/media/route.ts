import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { createHash } from "node:crypto";

import { eq } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { isLiteralRepositoryPath } from "../../../../../../../runtime/repository-path";
import { isPdfReviewCandidate } from "../../../../../../../runtime/passive-media-profile";
import { InvalidRecording, recordingMediaTypeForPath, validateRecording } from "../../../../../../../runtime/recording-media";
import { readGitChangePreview, readWitnessedGitSide } from "../../../../../../../runtime/workspace-change-preview";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { recordingRepresentation } from "@/lib/execution-host/recording-representation";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { MaisterError, isMaisterError } from "@/lib/errors";
import {
  mediaPreviewResponse,
  pdfMediaPreviewResponse,
  passiveMediaProfile,
  validatePassiveMedia,
} from "@/lib/execution-host/media-representation";
import {
  hasRetainedLegacyWorktree,
  listRunEvidenceWorkspaces,
  readWorkspaceBranchComparison,
  readWorkspaceChange,
  readWorkspaceFileMedia,
  workspaceWitness,
} from "@/lib/runs/external-worktree";
import { authorizeRunMediaReader } from "@/lib/services/workspace-media";

const log = pino({ name: "run-changes-media", level: process.env.LOG_LEVEL ?? "info" });

const query = z
  .strictObject({
    path: z.string().refine(isLiteralRepositoryPath),
    workspaceId: z.string().min(1).max(256).optional(),
    witness: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    side: z.enum(["base", "worktree"]).optional(),
    page: z.string().regex(/^[1-9][0-9]?$/u).optional(),
  })
  .refine(({ side, workspaceId, witness, page }) =>
    side ? Boolean(workspaceId && witness) : !witness && !page,
  );

async function selectAuthorizedWorkspace(
  db: Db,
  input: {
    runId: string;
    userId: string;
    workspaceId?: string;
  },
) {
  const { runId, userId, workspaceId } = input;
  await authorizeRunMediaReader(runId, userId)(db);
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  const candidates = run
    ? (await listRunEvidenceWorkspaces(db, run)).filter(
        (candidate) =>
          (!workspaceId || candidate.id === workspaceId) &&
          (candidate.ownershipKind === "host_owned"
            ? !candidate.removedAt
            : hasRetainedLegacyWorktree(candidate)),
      )
    : [];
  if (candidates.length !== 1 || !candidates[0].baseCommit)
    throw new MaisterError("PRECONDITION", "Workspace preview is unavailable", {
      details: { reason: "resource_unavailable" },
    });
  const [workspace] = candidates;
  if (workspace.runId !== runId)
    await authorizeRunMediaReader(workspace.runId, userId)(db);

  return {
    workspace,
    base: candidates[0].baseCommit,
    source: workspace.ownershipKind === "legacy_path" && run?.runKind !== "scratch"
      ? "legacy_branch" as const
      : "worktree" as const,
  };
}

export async function GET(
  request: Request,
  context: {
    params: Promise<{ runId: string }>;
  },
): Promise<Response> {
  try {
    const { runId } = await context.params;
    const user = await requireActiveSession();
    const db = getDb();
    const params = new URL(request.url).searchParams;
    const parsed = query.safeParse(Object.fromEntries(params));
    if (!parsed.success || new Set(params.keys()).size !== params.size)
      return privateJson({ message: "Invalid worktree media selector" }, 400);
    const { path, side, witness, workspaceId } = parsed.data;
    const read = () =>
      db.transaction((tx) =>
        selectAuthorizedWorkspace(tx, { runId, userId: user.id, workspaceId }),
      );
    const { workspace, base, source } = await read();
    const recheck = async () => {
      try {
        return await read();
      } catch (error) {
        if (!isMaisterError(error) || error.details?.reason !== "resource_unavailable") throw error;
        throw new MaisterError("UNAUTHORIZED", "Workspace access was revoked during transfer", {
          cause: error, details: { reason: "source_access_revoked" },
        });
      }
    };
    const body = await (async () => {
      if (!side || !witness) {
        const selection = { mode: "changes", path } as const;
        const preview = source === "legacy_branch"
          ? await readWorkspaceBranchComparison(workspace, base, request.signal,
              (branch) => readGitChangePreview(branch, selection))
          : await readWorkspaceChange(db, workspace, base, selection, request.signal);
        if (
          !("items" in preview) ||
          preview.items.length !== 1 ||
          preview.items[0].path !== path
        )
          throw new MaisterError(
            "ACP_PROTOCOL",
            "The selected file has no worktree witness",
          );
        const item = preview.items[0];
        return privateJson({
          workspaceId: workspace.id,
          witness: preview.sourceWitness,
          before: item.status === "added" ? null : (item.oldPath ?? item.path),
          after: item.status === "deleted" ? null : item.path,
        });
      }
      const selection = { sourceWitness: witness, path, side };
      const bytes = Buffer.from(source === "legacy_branch"
        ? await readWorkspaceBranchComparison(workspace, base, request.signal,
            (branch) => readWitnessedGitSide(branch, selection))
        : await readWorkspaceFileMedia(db, workspace, { base, ...selection }, request.signal, async () => {
            const current = await recheck();
            if (current.source !== source || workspaceWitness(current.workspace) !== workspaceWitness(workspace))
              throw new MaisterError("UNAUTHORIZED", "Workspace access changed during transfer", {
                details: { reason: "source_access_revoked" },
              });
          }));
      if (isPdfReviewCandidate(path)) return pdfMediaPreviewResponse(bytes, request);
      const recording = recordingMediaTypeForPath(path);
      if (recording) {
        try {
          validateRecording(bytes, recording);
        } catch (error) {
          if (!(error instanceof InvalidRecording)) throw error;
          return privateJson({ message: error.message, details: { reason: "invalid_media" } }, 422);
        }
        return recordingRepresentation(request, bytes, recording, {
          generation: workspace.workspaceGeneration ?? 1,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        });
      }
      const profile = passiveMediaProfile(path, bytes);
      if (!profile)
        return privateJson(
          {
            message: "Representation is unavailable",
            details: { reason: "unsupported_representation" },
          },
          415,
        );

      return mediaPreviewResponse(await validatePassiveMedia(bytes, profile));
    })();
    const current = await recheck();
    if (current.source !== source || workspaceWitness(current.workspace) !== workspaceWitness(workspace))
      return privateJson(
        {
          message: "Workspace witness is stale",
          details: { reason: "stale_source" },
        },
        409,
      );

    log.debug(
      { runId, workspaceId: workspace.id, owner: workspace.ownershipKind, source, side, status: body.status },
      "[FIX:R3] Prepared witnessed worktree media response",
    );
    return body;
  } catch (error) {
    if (isMaisterError(error)) {
      const reason = String(error.details?.reason ?? "");
      if (reason === "resource_unavailable")
        return privateJson({ message: "not found" }, 404);
      if (reason.startsWith("stale_"))
        return privateJson(
          { message: "Workspace witness is stale", details: { reason } },
          409,
        );
      if (reason === "workspace_released")
        return privateJson(
          { message: "Workspace is no longer retained", details: { reason } },
          410,
        );
      if (reason === "unsupported_representation")
        return privateJson(
          { message: "Representation is unavailable", details: { reason } },
          415,
        );
      if (reason === "invalid_media")
        return privateJson(
          { message: "Representation is invalid", details: { reason } },
          422,
        );
    }
    return privateErrorResponse(error, "GET /api/runs/:runId/changes/media");
  }
}
