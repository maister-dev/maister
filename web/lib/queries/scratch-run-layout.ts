import "server-only";

import type { RunInspectorChangeSummary } from "@/components/runs/run-inspector";
import type { SessionUser } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";
import type { ProductArtifactLink } from "@/lib/product-workspace/artifact-read";

import { eq } from "drizzle-orm";

import {
  assertRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { scratchRuns } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import {
  listProductArtifactLinks,
  readPinnedProductArtifact,
} from "@/lib/product-workspace/artifact-read";
import { getWorkspaceMode } from "@/lib/product-workspace/preferences";
import { loadProductTaskHandoff } from "@/lib/product-workspace/task-material";
import { getRunCostSummary, getRunDetail } from "@/lib/queries/run";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { getRunChangeSummary } from "@/lib/runs/change-summary";
import { loadRunPublicResult } from "@/lib/runs/run-result-dto";
import { getScratchSessionSummary } from "@/lib/scratch-runs/session-summary";
import {
  authorizeProjectScratchRun,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";

function unavailableChangeSummary(reason: string): RunInspectorChangeSummary {
  return {
    fileCount: 0,
    additions: 0,
    deletions: 0,
    unavailable: true,
    unavailableReason: reason,
    files: [],
  };
}

export async function loadScratchRunLayoutData(
  user: Pick<SessionUser, "id">,
  runId: string,
  unavailableChangeReason: string,
  db: Db = getDb(),
) {
  const authorizeRead = async () => {
    try {
      return await authorizeProjectScratchRun(
        db,
        runId,
        user.id,
        "readScratchRun",
      );
    } catch (err) {
      if (
        isRunUnavailableError(err) ||
        (isMaisterError(err) && err.code === "UNAUTHORIZED")
      ) {
        return null;
      }
      throw err;
    }
  };

  const auth = await authorizeRead();

  if (!auth) return null;

  const { visibility, linkedTaskId, isOwn } = auth;
  const role = auth.access?.role;

  if (!role || visibility === null) return null;
  const canAct = role === "owner" || role === "admin" || role === "member";

  const detail = await getRunDetail(runId);

  if (!detail || detail.runKind !== "scratch") return null;

  const lessonAudience: "project" | "personal" | undefined =
    canAct && visibility === "project"
      ? "project"
      : canAct && visibility === "private" && isOwn
        ? "personal"
        : undefined;

  const [costSummary, changeSummary, session, mode, lessonResult, followupRows] =
    await Promise.all([
      getRunCostSummary(detail.runId),
      getRunChangeSummary({ runId: detail.runId, scope: "run" }).catch(
        (err: unknown) => {
          if (!isMaisterError(err)) throw err;

          return unavailableChangeSummary(unavailableChangeReason);
        },
      ),
      getScratchSessionSummary(detail.runId),
      getWorkspaceMode(user.id),
      lessonAudience
        ? loadRunPublicResult(db, runId, { kind: "user", userId: user.id })
        : Promise.resolve(null),
      db
        .select({ source: scratchRuns.productSource })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, detail.runId)),
    ]);

  const followup = followupRows[0];
  const productPresentation = mode === "product" && role !== "viewer";

  const [productRunner, artifactLinks, handoff, basedOn] = productPresentation
    ? await Promise.all([
        loadActiveRunSession(db, detail.runId).then(
          (active) => active?.runnerSnapshot ?? null,
        ),
        listProductArtifactLinks(detail.runId),
        detail.projectId
          ? loadProductTaskHandoff(detail.projectSlug, detail.runId)
          : Promise.resolve(undefined),
        followup?.source
          ? readPinnedProductArtifact(
              followup.source.runId,
              followup.source.revisionId,
            ).catch((err: unknown): ProductArtifactLink | null => {
              if (
                isRunUnavailableError(err) ||
                (isMaisterError(err) && err.code === "UNAUTHORIZED")
              ) {
                return null;
              }
              throw err;
            })
          : Promise.resolve<ProductArtifactLink | null>(null),
      ])
    : [null, [], undefined, null];

  // Pre-return TOCTOU disclosure & scratch-read authorization rechecks.
  if (followup?.source) {
    try {
      await assertRunKnowledgeDisclosure(
        db,
        { kind: "user", userId: user.id },
        runId,
      );
    } catch (error) {
      if (isRunKnowledgeUnavailable(error)) return null;
      throw error;
    }
  }
  const rechecked = await authorizeRead();

  if (!rechecked) return null;

  return {
    auth: rechecked,
    visibility,
    linkedTaskId,
    isOwn,
    role,
    canAct,
    detail,
    costSummary,
    changeSummary,
    session,
    lessonAudience,
    lessonResult,
    productPresentation,
    productRunner,
    artifactLinks,
    handoff,
    followupSource: followup?.source ?? null,
    basedOn,
  };
}
