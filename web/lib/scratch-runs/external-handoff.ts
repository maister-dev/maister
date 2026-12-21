import "server-only";
import type { Db } from "@/lib/execution-host/db";
import type { ExtCtx } from "@/lib/tokens/ext-handler";

import { timingSafeEqual } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  ownScratch,
  personalScope,
  reviewedScratch,
  scratchError,
} from "./external-view";
import { lockScratchRunRows } from "./turn-completion";
import { linkScratchRunToTask } from "./visibility-service";
import { unavailableScratchRun } from "./visibility";

import { cursorSignature } from "@/lib/cursor-signature";
import { getDb } from "@/lib/db/client";
import { tasks } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { copyScratchExcerpt } from "@/lib/social/comments";
import { handleExt } from "@/lib/tokens/ext-handler";
import {
  bindExternalOperation,
  claimExternalOperation,
} from "@/lib/tokens/external-operation";
import { auditedResponse, publicWrite } from "@/lib/tokens/project-write";
import { lockPublicProjectAuthority } from "@/lib/tokens/public-project-authority";

const log = pino({
  name: "scratch-handoff",
  level: process.env.LOG_LEVEL ?? "info",
});
const id = z.string().min(1).max(256);
const selection = z.strictObject({
  expectedRevision: z.int().positive(),
  taskId: id,
  mode: z.enum(["copy", "link"]),
  selectionIds: z.array(id).max(100),
});
const confirmation = selection.extend({
  previewDigest: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.iso.datetime(),
  confirmShare: z.literal(true).optional(),
});

type Selection = z.infer<typeof selection>;
type Review = { context: ExtCtx; runId: string; input: Selection };

async function authorize(tx: Db, { context, runId, input }: Review) {
  const issuer = personalScope(context);
  const copy = input.mode === "copy";

  await lockPublicProjectAuthority(
    tx,
    issuer,
    context.projectId,
    [
      "scratch:read",
      "scratch:share",
      "tasks:read",
      "tasks:update",
      ...(copy ? ["comments:create"] : []),
    ],
    [
      "operateScratchRun",
      "readScratchRun",
      "readBoard",
      "editTask",
      ...(copy ? ["commentTask" as const] : []),
    ],
  );
  await lockScratchRunRows(tx, runId);
  await ownScratch(tx, context, runId);
  const [task] = await tx
    .select({
      id: tasks.id,
      title: tasks.title,
      revision: tasks.revision,
      stamp: sql<string>`${tasks}.xmin::text`,
    })
    .from(tasks)
    .where(
      and(eq(tasks.id, input.taskId), eq(tasks.projectId, issuer.projectId)),
    )
    .for("share");

  if (!task) throw unavailableScratchRun();

  return task;
}

async function review(tx: Db, args: Review, expiresAt: string) {
  const { input, context, runId } = args;
  const task = await authorize(tx, args);
  const view = await reviewedScratch(
    tx,
    context,
    runId,
    input.expectedRevision,
  );
  const {
    rows: [state],
  } = await tx.execute<{
    linked: string | null;
    members: string | null;
  }>(sql`select linked_task_id as linked,
    (select md5(string_agg(id||':'||role,',' order by id)) from project_members where project_id=s.project_id) as members
    from scratch_runs s where run_id=${runId}`);
  const copy = input.mode === "copy";

  if (!copy && state.linked && state.linked !== input.taskId)
    throw new MaisterError("CONFLICT", "Already linked");
  const output: string[] = [];

  if (copy) {
    const { rows } = await tx.execute<{
      id: string;
      text: string;
    }>(sql`SELECT id,content as text FROM run_messages
      WHERE run_id=${runId} AND role IN ('user','assistant') AND coalesce(via_operation_id,'') NOT LIKE 'scratch-ask:%'
      AND length(content) BETWEEN 1 AND 65536 AND id IN (${sql.join(
        input.selectionIds.map((value) => sql`${value}`),
        sql`,`,
      )}) FOR SHARE`);
    const text = new Map(rows.map((row) => [row.id, row.text]));

    for (const id of input.selectionIds) {
      const excerpt = text.get(id);

      if (!excerpt) throw unavailableScratchRun();
      output.push(excerpt);
    }
    if (output.join("\n\n").length > 60000)
      throw new MaisterError("CONFIG", "Selection exceeds comment limit");
  }
  const audience = [
    "project:" + context.projectId,
    copy ? "task_comment" : "project_visible_conversation",
  ];
  const digest = contentDigest([
    personalScope(context),
    runId,
    input,
    view.visibility,
    task,
    state,
    output,
    audience,
    expiresAt,
  ]);

  return {
    selectionIds: input.selectionIds,
    taskId: task.id,
    taskTitle: task.title,
    taskRevision: task.revision,
    output,
    audience,
    blockers: [],
    expiresAt,
    previewDigest: cursorSignature("scratch-handoff/v1", digest).toString(
      "hex",
    ),
  };
}

export async function scratchHandoffResponse(
  request: Request,
  { slug, runId }: { slug: string; runId: string },
  action: "preview" | "handoff",
) {
  const db = getDb();
  const endpoint =
    "POST /api/v1/ext/projects/[slug]/scratch-runs/[runId]/handoff" +
    (action === "preview" ? "/preview" : "");

  return handleExt(
    request,
    {
      db,
      slug,
      method: "POST",
      endpoint,
      scopeLabel: "scratch:share",
      publicCredentials: ["P"],
      successAuditInWork: true,
    },
    async (context) => {
      try {
        const audit = { request, endpoint, context };
        const body = await readBoundedJson(request, 65536);
        const parsed = (
          action === "preview" ? selection : confirmation
        ).safeParse(body);

        if (!parsed.success)
          throw new MaisterError("CONFIG", "Invalid selection");
        const { expectedRevision, mode, selectionIds, taskId } = parsed.data;
        const input = { expectedRevision, mode, selectionIds, taskId };
        const args = { context, runId, input };

        if (
          (mode === "copy") !== Boolean(selectionIds.length) ||
          new Set(selectionIds).size !== selectionIds.length
        )
          throw new MaisterError("CONFIG", "Invalid selection");
        if (action === "preview")
          return await db.transaction(async (tx) =>
            auditedResponse(
              tx,
              audit,
              await review(
                tx,
                args,
                new Date(Date.now() + 300000).toISOString(),
              ),
              200,
            ),
          );
        const proof = confirmation.parse(parsed.data);

        if ((mode === "link") !== Boolean(proof.confirmShare))
          throw new MaisterError("CONFIG", "Explicit sharing consent required");
        const write = publicWrite({
          context,
          request,
          kind: "externalScratchHandoff",
          destination:
            "/api/v1/ext/projects/" +
            encodeURIComponent(slug) +
            "/scratch-runs/" +
            encodeURIComponent(runId) +
            "/handoff",
          body: { ...input, confirmShare: proof.confirmShare ?? false },
        });

        if (!write) throw new MaisterError("CONFIG", "Missing Idempotency-Key");

        return await db.transaction(async (tx) => {
          const claim = await claimExternalOperation(tx, context.actor, write);

          if (claim.replay) {
            await authorize(tx, args);
            const { httpStatus, ...value } = claim.replay;

            return auditedResponse(
              tx,
              audit,
              value,
              httpStatus,
              value.operationId,
            );
          }
          const verify = async (client: Db) => {
            const preview = await review(client, args, proof.expiresAt);

            if (
              Date.parse(proof.expiresAt) <= Date.now() ||
              !timingSafeEqual(
                Buffer.from(preview.previewDigest),
                Buffer.from(proof.previewDigest),
              )
            )
              throw new MaisterError("CONFLICT", "Preview changed", {
                details: { reason: "task_revision_changed" },
              });

            return preview.output;
          };
          const userId = personalScope(context).ownerUserId;
          let nativeId = runId;

          if (mode === "copy") {
            const output = await verify(tx);
            const copied = await copyScratchExcerpt(
              {
                taskId,
                body: output.join("\n\n"),
                actor: { type: "user", id: userId },
                viaOperationId: claim.nativeKey,
              },
              tx,
            );

            nativeId = copied.comment.id;
          } else {
            await linkScratchRunToTask({
              db: tx,
              runId,
              taskId,
              viewerUserId: userId,
              confirmShare: proof.confirmShare,
              assertReview: async (client) => {
                await verify(client);
              },
            });
          }
          const { httpStatus, ...value } = await bindExternalOperation(
            tx,
            claim,
            {
              nativeId,
              nativeKind: mode === "copy" ? "scratch_excerpt" : "scratch_run",
              status: "stored",
              httpStatus: 200,
            },
          );

          log.info(
            { runId, taskId, mode, consent: "confirmed" },
            "Scratch handoff reviewed",
          );

          return auditedResponse(
            tx,
            audit,
            value,
            httpStatus,
            value.operationId,
          );
        });
      } catch (error) {
        return scratchError(error);
      }
    },
  );
}
