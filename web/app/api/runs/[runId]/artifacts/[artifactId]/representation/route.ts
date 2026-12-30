import "server-only";

import { isPdfReviewCandidate } from "../../../../../../../../runtime/passive-media-profile";
import { InvalidRecording, recordingMediaTypeForPath, validateRecording } from "../../../../../../../../runtime/recording-media";

import { and, eq } from "drizzle-orm";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { assertCompanyRunReadAccess } from "@/lib/agents/company-run-read-access";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { artifactInstances, runs } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import {
  mediaPreviewResponse,
  pdfMediaPreviewResponse,
  passiveMediaProfile,
  validatePassiveMedia,
} from "@/lib/execution-host/media-representation";
import { authorizeRuntimeObjectContentActor } from "@/lib/execution-host/runtime-object-access";
import { recordingRepresentation } from "@/lib/execution-host/recording-representation";
import {
  getRuntimeObjectForRun,
  readRuntimeObjectContent,
} from "@/lib/execution-host/runtime-objects";
import { bindArtifactSource } from "@/lib/runs/artifact-source";
import { assertLocalPackageAssistantActor } from "@/lib/scratch-runs/authorization";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";

async function authorizeRunForRepresentation(
  db: ReturnType<typeof getDb>,
  runId: string,
  userId: string,
): Promise<boolean> {
  const [run] = await db
    .select({
      id: runs.id,
      projectId: runs.projectId,
      companyId: runs.companyId,
      localPackageId: runs.localPackageId,
      createdByUserId: runs.createdByUserId,
      runKind: runs.runKind,
    })
    .from(runs)
    .where(sharedRunById(runId));

  if (!run || run.runKind === "librarian" || run.runKind === "space_librarian")
    return false;

  if (run.projectId) {
    if (run.runKind === "scratch") {
      await authorizeProjectScratchRun(db, runId, userId, "readRepoFiles", {
        authMode: "session",
      });
    } else {
      await requireProjectAction(run.projectId, "readRepoFiles");
    }
    await assertRunKnowledgeDisclosure(db, { kind: "user", userId }, runId);

    return true;
  }

  if (run.companyId) {
    await assertCompanyRunReadAccess(db, userId, runId);

    return true;
  }

  if (run.localPackageId) {
    try {
      await assertLocalPackageAssistantActor(run, userId, {
        requireLock: false,
      });
      await assertRunKnowledgeDisclosure(db, { kind: "user", userId }, runId);
    } catch (error) {
      if (isMaisterError(error) && error.code === "UNAUTHORIZED") return false;
      throw error;
    }

    return true;
  }

  return false;
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ runId: string; artifactId: string }> },
): Promise<Response> {
  try {
    const { runId, artifactId } = await params;
    const user = await requireActiveSession();
    const db = getDb();
    if (!(await authorizeRunForRepresentation(db, runId, user.id)))
      return privateJson({ message: "not found" }, 404);
    const [artifact] = await db
      .select()
      .from(artifactInstances)
      .where(
        and(
          eq(artifactInstances.runId, runId),
          eq(artifactInstances.id, artifactId),
        ),
      );
    if (artifact?.locator.kind !== "execution-object")
      return privateJson({ message: "not found" }, 404);
    const objectId = artifact.locator.objectId;
    const loaded = await getRuntimeObjectForRun({ db, runId, objectId });
    if (!loaded) return privateJson({ message: "not found" }, 404);
    const authorizeWindow = bindArtifactSource(db, artifact, () =>
      authorizeRuntimeObjectContentActor(loaded, user.id));
    await authorizeWindow();
    const mediaName = artifact.locator.mediaName ?? loaded.object.logicalName;
    const recording = recordingMediaTypeForPath(mediaName);
    if (request.headers.has("range") && !recording)
      return privateJson(
        { message: "The selected preview does not support ranges" },
        416,
      );
    if (request.method === "HEAD") {
      const candidate = isPdfReviewCandidate(mediaName)
        ? "application/pdf"
        : recording ?? passiveMediaProfile(mediaName, Buffer.alloc(0));

      return candidate
        ? new Response(null, { headers: {
            "Content-Type": candidate,
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            Vary: "Cookie, Authorization",
          } })
        : new Response(null, { status: 415, headers: { "Cache-Control": "private, no-store" } });
    }
    const { content } = await readRuntimeObjectContent({
      db,
      runId,
      objectId,
      signal: request.signal,
      expected: loaded,
      authorizeWindow,
    });
    const bytes = Buffer.from(content.bytes);
    if (recording && loaded.object.sha256) {
      try {
        validateRecording(bytes, recording);
      } catch (error) {
        if (!(error instanceof InvalidRecording)) throw error;
        return privateJson({ message: error.message, details: { reason: "invalid_media" } }, 422);
      }
      await authorizeWindow();
      return recordingRepresentation(request, bytes, recording, { generation: loaded.object.generation, sha256: loaded.object.sha256 });
    }
    if (isPdfReviewCandidate(mediaName)) {
      const response = await pdfMediaPreviewResponse(bytes, request);
      await authorizeWindow();

      return response;
    }
    const profile = passiveMediaProfile(mediaName, bytes);
    if (!profile)
      return privateJson(
        {
          message: "Representation is unavailable",
          details: { reason: "unsupported_representation" },
        },
        415,
      );
    const representation = await validatePassiveMedia(bytes, profile);
    await authorizeWindow();

    return mediaPreviewResponse(representation);
  } catch (error) {
    if (isMaisterError(error) && error.details?.reason === "invalid_media")
      return privateJson(
        {
          code: error.code,
          message: error.message,
          details: { reason: "invalid_media" },
        },
        422,
      );
    if (
      isMaisterError(error) &&
      [
        "runtime_object_not_found",
        "runtime_object_missing",
        "source_access_revoked",
        "resource_unavailable",
        "run_unavailable",
      ].includes(String(error.details?.reason))
    )
      return privateJson({ message: "not found" }, 404);
    if (
      isMaisterError(error) &&
      error.details?.reason === "runtime_object_deleted"
    )
      return privateJson(
        { message: "This artifact is no longer available" },
        410,
      );

    return privateErrorResponse(
      error,
      "GET /api/runs/[runId]/artifacts/[artifactId]/representation",
    );
  }
}

export const HEAD = GET;
