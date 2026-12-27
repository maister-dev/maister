import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ExtCtx } from "@/lib/tokens/ext-handler";

import { and, asc, eq, gt, sql } from "drizzle-orm";

import {
  authorizeProjectScratchRun,
  isRunUnavailableError,
  unavailableScratchRun,
} from "./visibility";
import { branchAncestorsVisibleSql } from "./visibility-sql";

import {
  assertRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { tokenHasScope } from "@/lib/tokens/scopes";
import { runs, scratchRuns as scratch } from "@/lib/db/schema";
import { projectRolesForActions } from "@/lib/authz";
import { httpStatusForExtCode } from "@/lib/tokens/ext-handler";
import { pgErrorOf } from "@/lib/db/pg-error";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { lockPublicProjectAuthority } from "@/lib/tokens/public-project-authority";
import {
  issueCursor,
  readCursor,
  resyncRequired,
  snapshotRetention,
} from "@/lib/tokens/snapshot-cursor";
import { privateJson } from "@/lib/api/private-json";

const reasons = new Set([
  "external_resync_required",
  "scratch_turn_changed",
  "idempotency_payload_mismatch",
  "json_body_too_large",
  "public_project_grant_changed",
  "operation_expired",
  "stale_revision",
  "task_revision_changed",
  "scratch_checkpoint_unavailable",
  "file_limit_exceeded",
  "multi_window_upload_unsupported",
  "invalid_file_reference",
  "upload_digest_mismatch",
  "upload_size_mismatch",
  "upload_expired",
  "upload_not_sealed",
  "upload_already_consumed",
  "upload_quota_exceeded",
  "upload_timeout",
  "unsupported_media_type",
  "data_plane_unsupported",
  "outbound_lease_inactive",
  "evidence_stale_or_missing",
  "host_unavailable",
  "launch_isolation_unavailable",
  "host_ineligible",
  "unsupported_placement",
  "transfer_interrupted",
  "pending_recovery",
  "workspace_input_changed",
  "runtime_object_missing",
  "unsafe_to_retry",
]);

export function scratchError(error: unknown) {
  if (isRunUnavailableError(error) || isRunKnowledgeUnavailable(error))
    return privateJson({ code: "PRECONDITION", message: "not found" }, 404);
  if (!isMaisterError(error)) throw error;
  const reason = String(error.details?.reason ?? "");
  const details = reasons.has(reason) ? { reason } : undefined;
  const status =
    reason === "json_body_too_large" ||
    reason === "file_limit_exceeded" ||
    reason === "multi_window_upload_unsupported"
      ? 413
      : reason === "unsupported_media_type"
        ? 415
        : reason === "upload_timeout"
          ? 408
          : reason === "upload_quota_exceeded"
            ? 429
            : reason === "transfer_interrupted" ||
                reason === "upload_digest_mismatch" ||
                reason === "upload_size_mismatch"
              ? 400
              : reason === "invalid_file_reference"
                ? 422
                : httpStatusForExtCode(error.code);

  return privateJson(
    { code: error.code, message: "Scratch operation unavailable", details },
    status,
  );
}

// Disclosure takes row locks in a live dialog. Restart the whole snapshot if a projector got there first.
export async function scratchSnapshot<T>(
  db: Db,
  read: (tx: Db) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await db.transaction(read, { isolationLevel: "repeatable read" });
    } catch (error) {
      if (pgErrorOf(error)?.code !== "40001") throw error;
    }
  }
  throw new MaisterError("CONFLICT", "Scratch snapshot changed", {
    details: { reason: "external_resync_required" },
  });
}

export function personalScope({ actor, projectId }: ExtCtx) {
  if (!actor.ownerUserId || actor.publicCredential !== "P")
    throw unavailableScratchRun();

  return {
    projectId,
    tokenId: actor.tokenId,
    ownerUserId: actor.ownerUserId,
    kind: "P" as const,
  };
}

export async function lockScratchReader(tx: Db, ctx: ExtCtx) {
  const issuer = personalScope(ctx);

  await lockPublicProjectAuthority(
    tx,
    issuer,
    issuer.projectId,
    ["scratch:read"],
    ["readScratchRun"],
  );

  return issuer;
}

export async function ownScratch(tx: Db, ctx: ExtCtx, runId: string) {
  const { ownerUserId, projectId } = personalScope(ctx);
  const identity = await authorizeProjectScratchRun(
    tx,
    runId,
    ownerUserId,
    "readScratchRun",
    { authMode: "user" },
  );

  if (
    !identity.isOwn ||
    identity.projectId !== projectId ||
    identity.personalMemoryProtectedAt
  )
    throw unavailableScratchRun();
  try {
    await assertRunKnowledgeDisclosure(
      tx,
      {
        kind: "personal_read",
        tokenId: ctx.actor.tokenId,
        userId: ownerUserId,
      },
      runId,
    );
  } catch (error) {
    if (
      isRunKnowledgeUnavailable(error) ||
      (isMaisterError(error) && error.code === "UNAUTHORIZED")
    )
      throw unavailableScratchRun();
    throw error;
  }

  return identity.access;
}

type ScratchPage = { runId?: string; limit: number; cursor?: string };

export async function scratchRows(tx: Db, ctx: ExtCtx, query: ScratchPage) {
  const page = await readScratchPage(tx, ctx, query);

  if (!page) return resyncRequired();

  return privateJson(query.runId ? page.items[0] : page);
}

export async function reviewedScratch(
  tx: Db,
  ctx: ExtCtx,
  runId: string,
  expectedRevision: number,
) {
  const item = (await readScratchPage(tx, ctx, { runId, limit: 1 }))?.items[0];

  if (!item || item.revision !== expectedRevision)
    throw new MaisterError("CONFLICT", "Scratch state changed", {
      details: { reason: "stale_revision" },
    });

  return item;
}

async function readScratchPage(tx: Db, ctx: ExtCtx, query: ScratchPage) {
  const { projectId, ownerUserId } = personalScope(ctx);
  const { runId, limit } = query;
  const scope = { ...personalScope(ctx), limit };
  const cursor = query.cursor
    ? readCursor("scratch", scope, query.cursor)
    : null;

  if (query.cursor && !cursor) return null;
  const conditions = and(
    eq(scratch.projectId, projectId),
    sql`${scratch.personalMemoryProtectedAt} IS NULL`,
    eq(scratch.createdByUserId, ownerUserId),
    eq(runs.projectId, projectId),
    eq(runs.createdByUserId, ownerUserId),
    eq(runs.runKind, "scratch"),
    runId ? eq(scratch.runId, runId) : undefined,
    sql`(${scratch.branchSourceRunId} is null or ${branchAncestorsVisibleSql(sql`${scratch.branchSourceRunId}`, sql`${projectId}::text`, ownerUserId)})`,
  );
  const [snapshot] = await tx
    .select({
      version: sql<string>`md5(coalesce(string_agg(${scratch.runId} || ':' || ${scratch.updatedAt}::text || ':' || coalesce(${runs.executionAssignmentId},''),',' order by ${scratch.runId}),''))`,
    })
    .from(scratch)
    .innerJoin(runs, eq(runs.id, scratch.runId))
    .where(conditions);
  const version = contentDigest(snapshot.version);

  if (cursor && version !== cursor.version) return null;
  const items = [];
  let anchor = cursor?.anchor;

  while (items.length <= limit) {
    const records = await tx
      .select({
        runId: scratch.runId,
        visibility: scratch.visibility,
        status: scratch.dialogStatus,
        parentRunId: scratch.branchSourceRunId,
        attemptId: sql<
          string | null
        >`coalesce(${runs.executionAssignmentId}, (select id from execution_assignments where run_id=${scratch.runId} order by epoch desc limit 1))`,
        legacy: sql<boolean>`exists(select 1 from workspaces where run_id=${scratch.runId} and ownership_kind='legacy_path' and removed_at is null)`,
        hostOwnedPrepared: sql<boolean>`exists(select 1 from workspaces where run_id=${scratch.runId} and ownership_kind='host_owned' and execution_workspace_id is not null and removed_at is null and workspace_materialization_generation is not null and workspace_materialization_generation = workspace_generation) and exists(select 1 from run_sessions where run_id=${scratch.runId} and acp_session_id is not null)`,
        transcript: sql<
          string | null
        >`(SELECT md5(string_agg(id||':'||xmin::text,',' ORDER BY sequence)) FROM run_messages WHERE run_id=${scratch.runId} AND role IN ('user','assistant'))`,
        pending: sql<boolean>`EXISTS(SELECT 1 FROM hitl_requests WHERE run_id=${scratch.runId} AND scratch_question_ready_at IS NOT NULL AND superseded_at IS NULL AND responded_at IS NULL AND response IS NULL)`,
        activePrompt: sql<
          string | null
        >`(SELECT id FROM execution_commands WHERE run_id=${scratch.runId} AND execution_assignment_id=${runs.executionAssignmentId} AND kind='session.prompt' AND state IN ('accepted','delivering') ORDER BY created_at DESC,id DESC LIMIT 1)`,
        command: sql<{
          kind: string;
          state: string;
        } | null>`(SELECT json_build_object('kind',kind,'state',state) FROM execution_commands WHERE run_id=${scratch.runId} AND execution_assignment_id=${runs.executionAssignmentId} AND kind IN ('session.prompt','session.steer','session.create','session.cancel') ORDER BY created_at DESC,id DESC LIMIT 1)`,
        stamp: sql<string>`${scratch.updatedAt}::text`,
        turnId: sql<
          string | null
        >`(SELECT id FROM run_messages WHERE run_id=${scratch.runId} AND role='user' ORDER BY sequence DESC LIMIT 1)`,
      })
      .from(scratch)
      .innerJoin(runs, eq(runs.id, scratch.runId))
      .where(and(conditions, anchor ? gt(scratch.runId, anchor) : undefined))
      .orderBy(asc(scratch.runId))
      .limit(limit + 1);

    for (const row of records) {
      anchor = row.runId;
      const access = await ownScratch(tx, ctx, row.runId).catch(
        (error: unknown) => {
          if (!runId && isRunUnavailableError(error)) return null;
          throw error;
        },
      );

      if (!access) continue;
      const canOperate = projectRolesForActions(["operateScratchRun"]).includes(
        access.role,
      );
      const revision = parseInt(contentDigest(row).slice(0, 13), 16) + 1;
      const {
        stamp: _stamp,
        legacy,
        hostOwnedPrepared,
        activePrompt,
        attemptId,
        parentRunId,
        turnId,
        transcript: _transcript,
        pending,
        command,
        ...base
      } = row;
      const hitlPath =
        pending && tokenHasScope(ctx.actor.scopes, "hitl:read")
          ? "/api/v1/ext/runs/" + encodeURIComponent(row.runId) + "/hitl"
          : undefined;
      const allowedActions =
        canOperate &&
        tokenHasScope(ctx.actor.scopes, "scratch:message") &&
        turnId &&
        ["WaitingForUser", "Running"].includes(row.status)
          ? ["send"]
          : [];

      const has = (scope: string) => tokenHasScope(ctx.actor.scopes, scope);

      if (canOperate && has("scratch:control")) {
        const launch =
          has("scratch:start") &&
          projectRolesForActions(["launchRun"]).includes(access.role);

        if (attemptId) {
          if (row.status === "Running" && activePrompt)
            allowedActions.push("interrupt");
          if (["Running", "WaitingForUser", "NeedsInput"].includes(row.status))
            allowedActions.push("stop");
          if (
            (legacy || hostOwnedPrepared) &&
            row.status === "Crashed" &&
            launch &&
            projectRolesForActions(["recoverRun"]).includes(access.role)
          ) {
            allowedActions.push("recover");
          }
          if (
            legacy &&
            projectRolesForActions(["recoverRun"]).includes(access.role) &&
            !["Done", "Abandoned", "Starting"].includes(row.status)
          ) {
            allowedActions.push("discard");
          }
        }
        if (
          legacy &&
          launch &&
          projectRolesForActions(["readRepoFiles"]).includes(access.role)
        )
          allowedActions.push("branch");
      }
      if (
        canOperate &&
        has("scratch:share") &&
        has("tasks:read") &&
        has("tasks:update") &&
        projectRolesForActions(["editTask"]).includes(access.role)
      )
        allowedActions.push("handoff");
      items.push({
        ...base,
        revision,
        visibility: row.visibility === "private" ? "private" : "shared",
        attemptId: attemptId ?? undefined,
        parentRunId: parentRunId ?? undefined,
        turnId: turnId ?? undefined,
        allowedActions,
        hitlPath,
        command: command ?? undefined,
        cursor: issueCursor(
          "scratch-turn",
          { ...personalScope(ctx), runId: row.runId },
          {
            anchor: "0",
            version: contentDigest(row),
            expiresAt: Date.now() + snapshotRetention,
          },
        ),
      });
      if (items.length > limit) break;
    }
    if (records.length <= limit) break;
  }
  if (runId && !items.length) throw unavailableScratchRun();

  return {
    items: items.slice(0, limit),
    nextCursor:
      items.length > limit
        ? issueCursor("scratch", scope, {
            version,
            anchor: items[limit - 1].runId,
            expiresAt: cursor?.expiresAt ?? Date.now() + snapshotRetention,
          })
        : undefined,
  };
}
