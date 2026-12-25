import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ExtCtx } from "@/lib/tokens/ext-handler";

import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveTokenAgentActivityAccess } from "./activity-access";
import { activityPageBounds, utcTimestamp } from "./activity-queries";
import { encodeAgentActivityCursor } from "./activity-cursor";
import { agentError } from "./external-http";
import { acceptAgentRetry, getAgentRetryOptions } from "./retry";
import { readBindingImpact } from "./binding-review";

import {
  assertRunKnowledgeDisclosure,
  filterDisclosableRunIds,
} from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { MaisterError, isMaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { getHitlRequestsForRun } from "@/lib/queries/hitl";
import { POOL_RUN_KINDS, poolForRunKind } from "@/lib/scheduler/capacity";
import { queuedRunFifo } from "@/lib/scheduler";
import { handleExt } from "@/lib/tokens/ext-handler";
import { qualifiedNativeUUID } from "@/lib/tokens/external-operation-key";
import { projectWrite, publicWrite } from "@/lib/tokens/project-write";
import { tokenHasScope } from "@/lib/tokens/scopes";

const filters = z.strictObject({
  cursor: z.string().min(1).max(2048).optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]?$|^100$/)
    .transform(Number)
    .optional(),
});
const retry = z.strictObject({
  attemptId: z.string().min(1).max(256),
  retrySelector: z.string().min(1).max(512),
});

type Attempt = {
  attempt_id: string;
  created_at: string;
  run_id: string | null;
  run_kind: string | null;
  status: string | null;
  outcome: string | null;
  reason: string | null;
  validity: string | null;
  protected_task: boolean;
  run_only: boolean;
};
function outcome(row: Attempt) {
  if (row.outcome === "refused") return "refused";
  if (["suppressed", "deduplicated"].includes(row.outcome ?? ""))
    return "skipped";
  if (!row.status)
    return row.outcome === "failed"
      ? "launch_failed"
      : row.outcome === "queued"
        ? "queued"
        : "unknown";
  if (row.status === "Pending") return "queued";
  if (["Failed", "Abandoned", "Crashed"].includes(row.status)) return "failed";
  if (row.status === "Done") return "completed";

  return "running";
}

async function selection(
  db: Db,
  ctx: ExtCtx,
  agentId: string,
  runId: string,
  attemptId: string,
) {
  const actor = ctx.actor;

  if (
    !actor.ownerUserId ||
    !["agents:launch", "agents:read", "runs:recover", "runs:read"].every(
      (scope) => tokenHasScope(actor.scopes, scope),
    )
  )
    return null;
  const {
    rows: [source],
  } = await db.execute(sql`SELECT r.id FROM runs r WHERE r.id=${runId}
    AND r.project_id=${ctx.projectId} AND coalesce(r.source_agent_id,r.agent_id)=${agentId}
    AND r.run_kind='agent' AND (r.task_id IS NULL OR r.agent_kind IS DISTINCT FROM 'code_delivery')
    AND ((r.id=${attemptId} AND NOT EXISTS (SELECT 1 FROM agent_trigger_attempts a WHERE a.run_id=r.id))
      OR EXISTS (SELECT 1 FROM agent_trigger_attempts a WHERE a.run_id=r.id AND a.id=${attemptId}
        AND a.source_agent_id=${agentId} AND a.project_id=r.project_id AND a.outcome IN ('launched','queued')))`);

  if (!source) return null;
  const options = await getAgentRetryOptions(db, runId, actor.ownerUserId);

  if (
    !options.eligible ||
    !options.selectedRunnerId ||
    options.strategy !== "pre_work_retry" ||
    options.launchRequest
  )
    return null;
  const { guard } = await readBindingImpact(db, {
    agentId,
    projectId: ctx.projectId,
  });
  const request = {
    runnerId: options.selectedRunnerId,
    previewFingerprint: options.previewFingerprint,
    strategy: options.strategy,
  };
  const retrySelector = contentDigest({
    token: actor.tokenId,
    projectId: ctx.projectId,
    agentId,
    runId,
    attemptId,
    request,
    install: guard.installRevision,
    link: guard.linkId,
    revision: guard.expectedRevision,
  });

  return { retrySelector, request };
}

async function position(db: Db, runId: string, kind: string) {
  const pool = POOL_RUN_KINDS[poolForRunKind(kind)];
  const {
    rows: [row],
  } = await db.execute(sql`SELECT count(*)::int+1 AS position FROM runs
    WHERE status='Pending' AND run_kind IN (${sql.join(
      pool.map((k) => sql`${k}`),
      sql`,`,
    )})
      AND ${queuedRunFifo} < (SELECT ${queuedRunFifo} FROM runs WHERE id=${runId} AND status='Pending')`);

  return Number(row.position);
}

export async function attemptsResponse(
  request: Request,
  { slug, agentId }: { slug: string; agentId: string },
) {
  const db = getDb();

  return handleExt(
    request,
    {
      db,
      method: "GET",
      slug,
      publicCredentials: ["P", "U"],
      scopeLabel: "agents:read",
      endpoint: "GET /api/v1/ext/projects/[slug]/agents/[agentId]/attempts",
    },
    async (ctx) => {
      try {
        const { actor, projectId } = ctx;

        if (!tokenHasScope(actor.scopes, "runs:read"))
          throw new MaisterError("UNAUTHORIZED", "Run read required");
        const access = await resolveTokenAgentActivityAccess(
          db,
          projectId,
          agentId,
          actor,
        );
        const params = new URL(request.url).searchParams;
        const query = filters.safeParse(Object.fromEntries(params));

        if (!query.success || new Set(params.keys()).size !== params.size)
          throw new MaisterError("CONFIG", "Invalid attempts page");
        const limit = query.data.limit ?? 25;
        const scope = JSON.stringify([
          "external-attempts",
          actor.tokenId,
          projectId,
          agentId,
        ]);
        const { upper, at, id } = await activityPageBounds(
          db,
          scope,
          query.data.cursor,
        );
        const visible: Array<{ row: Attempt; runId: string | null }> = [];
        let cursorAt = at;
        let cursorId = id;
        const batchSize = Math.max(limit + 1, 20);

        for (let pass = 0; pass < 20 && visible.length <= limit; pass++) {
          const { rows } = await db.execute<Attempt>(sql`WITH history AS (
          SELECT a.id AS attempt_id,a.claimed_at AS stamp,a.run_id,a.outcome,a.reason_code AS reason,false AS run_only
          FROM agent_trigger_attempts a WHERE a.project_id=${projectId} AND a.source_agent_id=${agentId}
          UNION ALL
          SELECT r.id,coalesce(r.activity_sort_at,r.started_at),r.id,NULL,NULL,true AS run_only FROM runs r
          WHERE r.project_id=${projectId} AND coalesce(r.source_agent_id,r.agent_id)=${agentId}
            AND r.run_kind IN ('agent','flow') AND NOT EXISTS(SELECT 1 FROM agent_trigger_attempts a WHERE a.run_id=r.id)
        ) SELECT h.attempt_id,${utcTimestamp(sql`h.stamp`)} AS created_at,h.outcome,h.reason,h.run_only,
          r.id AS run_id,r.run_kind,r.status,(r.task_id IS NOT NULL AND r.agent_kind='code_delivery') AS protected_task,
          (SELECT validity FROM run_results WHERE run_id=r.id ORDER BY revision DESC LIMIT 1) AS validity
          FROM history h LEFT JOIN runs r ON r.id=h.run_id AND r.project_id=${projectId}
          AND coalesce(r.source_agent_id,r.agent_id)=${agentId} AND r.run_kind IN ('agent','flow')
          WHERE h.stamp<=${upper}::timestamptz ${cursorAt ? sql`AND (h.stamp,h.attempt_id)<(${cursorAt}::timestamptz,${cursorId})` : sql``}
          ORDER BY h.stamp DESC,h.attempt_id DESC LIMIT ${batchSize}`);

          if (rows.length === 0) break;
          const candidateRunIds = rows
            .map((row) => row.run_id)
            .filter((value): value is string => Boolean(value));
          const readableRuns =
            candidateRunIds.length > 0
              ? await filterDisclosableRunIds(
                  db,
                  access.recipient,
                  candidateRunIds,
                )
              : new Set<string>();

          for (const row of rows) {
            const runId =
              row.run_id && readableRuns.has(row.run_id) ? row.run_id : null;

            // Direct runs use `r.id` as `attempt_id`; hide non-disclosable
            // run-only rows completely so the hidden runId is never exposed.
            if (row.run_only && !runId) continue;
            visible.push({ row, runId });
            if (visible.length > limit) break;
          }
          if (rows.length < batchSize) break;
          const tail = rows[rows.length - 1];

          cursorAt = tail.created_at;
          cursorId = tail.attempt_id;
        }

        const pageEntries = visible.slice(0, limit);
        const items = [];

        for (const { row, runId } of pageEntries) {
          const state = outcome(runId ? row : { ...row, status: null });
          const actions: string[] = [];
          const offered =
            runId &&
            state === "failed" &&
            row.run_kind === "agent" &&
            !row.protected_task &&
            access.canRetry
              ? await selection(db, ctx, agentId, runId, row.attempt_id)
              : null;

          if (offered) actions.push("retry");
          if (runId && row.protected_task && state === "failed")
            actions.push("open_web");
          const queuePosition =
            runId && state === "queued" && row.run_kind
              ? await position(db, runId, row.run_kind)
              : undefined;
          const pending =
            runId &&
            actor.publicCredential === "P" &&
            tokenHasScope(actor.scopes, "hitl:read") &&
            ["NeedsInput", "NeedsInputIdle"].includes(row.status ?? "") &&
            (
              await getHitlRequestsForRun(runId, projectId, {
                db,
                viewerUserId: actor.ownerUserId,
              })
            ).some((q) => q.kind !== "decision_request");

          if (pending) actions.push("hitl");
          items.push({
            attemptId: row.attempt_id,
            createdAt: row.created_at,
            outcome: state,
            allowedActions: actions,
            ...(runId && { runId, resultValidity: row.validity ?? "missing" }),
            ...(pending && {
              hitlPath:
                "/api/v1/ext/runs/" + encodeURIComponent(runId) + "/hitl",
            }),
            ...(offered && { retrySelector: offered.retrySelector }),
            queuePosition,
            ...(row.reason && /^[a-z0-9_]{1,128}$/.test(row.reason)
              ? { reason: row.reason }
              : state === "failed"
                ? { reason: "run_failed" }
                : {}),
          });
        }
        const last = pageEntries[limit - 1]?.row;

        return NextResponse.json({
          items,
          ...(visible.length > limit &&
            last && {
              nextCursor: encodeAgentActivityCursor(scope, {
                upper,
                at: last.created_at,
                id: last.attempt_id,
              }),
            }),
        });
      } catch (error) {
        return agentError(error);
      }
    },
  );
}

export async function retryResponse(
  request: Request,
  runId: string,
  resolveProjectId: NonNullable<
    Parameters<typeof handleExt>[1]["resolveProjectId"]
  >,
) {
  const db = getDb();
  const endpoint = "POST /api/v1/ext/runs/[runId]/retry";

  return handleExt(
    request,
    {
      db,
      method: "POST",
      scopeLabel: "runs:recover",
      publicCredentials: ["P", "U"],
      endpoint,
      resolveProjectId,
      successAuditInWork: true,
    },
    async (context) => {
      try {
        const { actor, projectId } = context;
        const userId = actor.ownerUserId;

        if (
          !userId ||
          !["agents:read", "agents:launch", "runs:read"].every((s) =>
            tokenHasScope(actor.scopes, s),
          )
        )
          throw new MaisterError(
            "UNAUTHORIZED",
            "Agent launch and activity access required",
          );
        if (
          request.headers
            .get("content-type")
            ?.split(";")[0]
            .trim()
            .toLowerCase() !== "application/json"
        )
          return NextResponse.json(
            { code: "CONFIG", message: "JSON required" },
            { status: 415 },
          );
        const parsed = retry.safeParse(await readBoundedJson(request, 4096));

        if (!parsed.success || new URL(request.url).search)
          throw new MaisterError("CONFIG", "Invalid retry selection");
        const body = parsed.data;
        const {
          rows: [run],
        } = await db.execute<{
          agent: string;
          protected: boolean;
          task_id: string | null;
          slug: string;
        }>(sql`
        SELECT coalesce(r.source_agent_id,r.agent_id) AS agent,r.task_id,r.agent_kind='code_delivery' AS protected,p.slug
        FROM runs r JOIN projects p ON p.id=r.project_id WHERE r.id=${runId} AND r.project_id=${projectId} AND r.run_kind='agent'`);

        if (!run?.agent)
          throw new MaisterError("PRECONDITION", "Run unavailable", {
            details: { reason: "activity_not_found" },
          });
        const access = await resolveTokenAgentActivityAccess(
          db,
          projectId,
          run.agent,
          actor,
        );

        await assertRunKnowledgeDisclosure(db, access.recipient, runId);
        if (!access.canRetry)
          throw new MaisterError("UNAUTHORIZED", "Retry unavailable");
        if (run.task_id && !tokenHasScope(actor.scopes, "runs:launch"))
          throw new MaisterError("UNAUTHORIZED", "Run launch required");
        // Native agent_retry sources require interactive authority, including on automatic tasks.
        if (run.task_id && run.protected)
          return NextResponse.json(
            {
              code: "PRECONDITION",
              message: "Review retry in the project",
              details: {
                reason: "retry_launch_upgrade_required",
                nextAction: "open_web",
                handoff: "/projects/" + encodeURIComponent(run.slug),
              },
            },
            { status: 409 },
          );
        const common = {
          context,
          request,
          endpoint,
          kind: "externalAgentRetry" as const,
          body,
          destination:
            "/api/v1/ext/runs/" + encodeURIComponent(runId) + "/retry",
        };
        const write = publicWrite(common);

        if (!write)
          throw new MaisterError("CONFIG", "Idempotency-Key required");
        const requestKey = qualifiedNativeUUID(actor.tokenId, write);

        return await projectWrite({
          ...common,
          db,
          replay: async (_tx, { httpStatus: _, ...receipt }) => receipt,
          apply: async (tx, claim) => {
            if (!claim) throw new MaisterError("CONFIG", "Missing retry key");
            const offered = await selection(
              tx,
              context,
              run.agent,
              runId,
              body.attemptId,
            );

            if (!offered || offered.retrySelector !== body.retrySelector)
              throw new MaisterError("CONFLICT", "Refresh attempt history", {
                details: { reason: "retry_preview_stale" },
              });
            const accepted = await acceptAgentRetry(tx, runId, userId, {
              ...offered.request,
              requestKey,
            });
            const effect = {
              nativeId: accepted.retryIntentId,
              nativeKind: "agent_retry",
              status: "queued" as const,
            };

            return {
              body: { operationId: claim.operationId, ...effect },
              effect: { ...effect, httpStatus: 202 },
            };
          },
        });
      } catch (error) {
        if (
          isMaisterError(error) &&
          error.details?.reason === "json_body_too_large"
        )
          return NextResponse.json(
            { code: error.code, message: error.message },
            { status: 413 },
          );

        return agentError(error);
      }
    },
  );
}
