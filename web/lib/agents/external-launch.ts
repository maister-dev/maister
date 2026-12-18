import "server-only";

import type { RunnerResolution } from "@/lib/acp-runners/resolve";
import type { Db } from "@/lib/execution-host/db";
import type { ExtCtx } from "@/lib/tokens/ext-handler";
import type { BindingTarget } from "./binding-review";
import type { LoadedAgentContext } from "./launch";

import { and, eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import pino from "pino";

import { bindingChanged, lockBindingImpact } from "./binding-review";
import { assertExternalRetryAuthority } from "./retry-ownership";
import { withAllocationLock } from "./event-claims";
import {
  agentLaunchRevision,
  previewAgentRuntime,
  publicAgentConfiguration,
  resolveExternalRunner,
} from "./external-catalog";
import { agentError } from "./external-http";
import { isAgentLaunchError, launchAgentRun, loadAgentContext } from "./launch";

import { getDb } from "@/lib/db/client";
import { tasks, taskLaunchRequests } from "@/lib/db/schema";
import { MaisterError, isMaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { externalTaskLaunchPrincipal } from "@/lib/tasks/launch-external";
import {
  acceptTokenTaskLaunch,
  taskLaunchSettingsToken,
  prepareTaskLaunchRequest,
  tokenTaskLaunchAuthority,
} from "@/lib/tasks/launch-intent";
import {
  acceptVersionedTokenTaskLaunch,
  taskLaunchV2Preview,
} from "@/lib/tasks/launch-v2";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";
import { handleExt } from "@/lib/tokens/ext-handler";
import { tokenHasScope } from "@/lib/tokens/scopes";
import { publicWrite, auditedResponse } from "@/lib/tokens/project-write";
import {
  bindExternalOperation,
  claimExternalOperation,
  findExternalReplay,
} from "@/lib/tokens/external-operation";
import {
  qualifiedNativeKey,
  qualifiedNativeUUID,
} from "@/lib/tokens/external-operation-key";
import { lockPublicProjectAuthority } from "@/lib/tokens/public-project-authority";

const log = pino({
  name: "agent-external-launch",
  level: process.env.LOG_LEVEL ?? "info",
});
const id = z.string().min(1).max(256);
const standalone = z.strictObject({
  effectiveRevision: id,
  input: z
    .array(z.strictObject({ name: id, value: z.string().min(1).max(65536) }))
    .max(100)
    .optional(),
});
const taskBound = standalone.extend({
  taskId: id,
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  intent: id,
  expectedTaskRevision: z.number().int().nonnegative().optional(),
});
const start = z.union([standalone, taskBound]);
const issuer = (actor: ExtCtx["actor"]) => {
  if (!actor.publicCredential || actor.publicCredential === "S")
    throw new MaisterError("UNAUTHORIZED", "User token required");

  return {
    kind: actor.publicCredential,
    ownerUserId: actor.ownerUserId,
    tokenId: actor.tokenId,
  };
};

function revision(context: LoadedAgentContext, runner: RunnerResolution) {
  const { link, effective } = context;

  return agentLaunchRevision(
    effective,
    {
      linkId: link.id,
      linkRevision: link.linkRevision,
      schedulesRevision: link.schedulesRevision,
      config: link.config,
    },
    true,
    runner.runnerId,
    contentDigest(runner.runnerSnapshot),
  );
}

async function inspectRuntime(db: Db, target: BindingTarget, expected: string) {
  const context = await loadAgentContext(db, {
    ...target,
    trigger: { source: "manual" },
  });
  const { policy, resolution } = await resolveExternalRunner(db, context);

  if (revision(context, resolution) !== expected) bindingChanged();

  return { context, policy, resolution };
}

async function fence(tx: Db, target: BindingTarget, expected: string) {
  await lockBindingImpact(tx, target);
  await tx.execute(
    sql`SELECT id FROM platform_runtime_settings WHERE id='singleton' FOR SHARE`,
  );
  const current = await inspectRuntime(tx, target, expected);

  await tx.execute(
    sql`SELECT id FROM platform_acp_runners WHERE id=${current.resolution.runnerId} FOR SHARE`,
  );
  const { resolution } = await resolveExternalRunner(tx, current.context);

  if (revision(current.context, resolution) !== expected) bindingChanged();
}

export async function assertExternalAgentIntent(db: Db, intentId: string) {
  const {
    rows: [op],
  } =
    await db.execute(sql`SELECT o.project_id,o.actor_user_id,substring(o.integration_scope_key from 7) AS token_id,
    o.projection->>'agentRevision' AS revision,o.projection->>'agentId' AS agent_id,t.project_id AS binding
    FROM external_operations o LEFT JOIN project_tokens t ON t.id=substring(o.integration_scope_key from 7)
    WHERE o.native_receipt_id=${intentId} AND o.native_receipt_kind='task_launch' AND o.operation_kind='externalAgentLaunch'`);

  if (!op) return;
  const projectId = id.parse(op.project_id);

  await lockPublicProjectAuthority(
    db,
    {
      kind: op.binding ? "U" : "P",
      tokenId: id.parse(op.token_id),
      ownerUserId: id.parse(op.actor_user_id),
    },
    projectId,
    ["agents:launch", "runs:launch"],
    ["launchRun"],
  );
  await fence(
    db,
    { projectId, agentId: id.parse(op.agent_id) },
    id.parse(op.revision),
  );
}

export async function assertExternalAgentDispatch(
  db: Db,
  runId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const {
      rows: [retry],
    } = await tx.execute<{ id: string }>(
      sql`SELECT id FROM agent_retry_intents WHERE created_run_id=${runId}`,
    );

    if (retry) await assertExternalRetryAuthority(tx, retry.id);
    const {
      rows: [row],
    } =
      await tx.execute(sql`SELECT r.project_id,r.source_agent_id,o.actor_user_id,
      substring(o.integration_scope_key from 7) AS token_id,o.projection->>'agentRevision' AS revision,t.project_id AS binding
      FROM runs r JOIN external_operations o ON o.project_id=r.project_id AND o.operation_kind='externalAgentLaunch'
      AND ((o.native_receipt_kind='run' AND o.native_receipt_id=r.id)
      OR (o.native_receipt_kind='task_launch' AND o.native_receipt_id=r.task_launch_intent_id))
      LEFT JOIN project_tokens t ON t.id=substring(o.integration_scope_key from 7)
      WHERE r.id=${runId}`);

    if (!row) return;
    const projectId = id.parse(row.project_id);

    await lockPublicProjectAuthority(
      tx,
      {
        kind: row.binding ? "U" : "P",
        tokenId: id.parse(row.token_id),
        ownerUserId: id.parse(row.actor_user_id),
      },
      projectId,
      ["agents:launch"],
      ["launchRun"],
    );
    try {
      await fence(
        tx,
        { projectId, agentId: id.parse(row.source_agent_id) },
        id.parse(row.revision),
      );
    } catch (error) {
      if (isAgentLaunchError(error)) bindingChanged();
      throw error;
    }
  });
}

function handoff(slug: string) {
  return NextResponse.json(
    {
      code: "PRECONDITION",
      message: "Open the project to review launch choices",
      details: {
        reason: "launch_review_required",
        nextAction: "open_web",
        handoff: "/projects/" + encodeURIComponent(slug),
      },
    },
    { status: 409 },
  );
}

async function prepareTask(
  db: Db,
  request: Request,
  ctx: ExtCtx,
  agentId: string,
  input: z.infer<typeof taskBound>,
) {
  if (!tokenHasScope(ctx.actor.scopes, "runs:launch"))
    throw new MaisterError("UNAUTHORIZED", "Run launch required");
  if (input.input?.length && !tokenHasScope(ctx.actor.scopes, "tasks:update"))
    throw new MaisterError("UNAUTHORIZED", "Task update required");
  const [task] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, ctx.projectId)));

  if (!task) throw new MaisterError("PRECONDITION", "Task unavailable");
  if (
    input.expectedTaskRevision !== undefined &&
    task.revision !== input.expectedTaskRevision
  )
    bindingChanged();
  // The automatic owner cannot apply interactive edits or arm an unqualified task.
  if (
    input.intent !== "automatic" ||
    input.input?.length ||
    task.launchMode !== "auto" ||
    task.triageStatus !== "triaged" ||
    (task.launchIntent !== null && task.launchIntent !== "triage_then_launch")
  )
    return null;
  const principal = await externalTaskLaunchPrincipal(db, request, ctx);
  const expectedSettingsToken =
    input.schemaVersion === 1
      ? await taskLaunchSettingsToken(db, task.id, { agentId })
      : (await taskLaunchV2Preview(db, task.id, { agentId })).settingsToken;

  return {
    principal,
    body: {
      taskId: task.id,
      agentId,
      expectedSettingsToken,
      expectedTaskRevision: task.revision,
    },
  };
}

export async function agentStartResponse(
  request: Request,
  params: { slug: string; agentId: string },
  action: "preflight" | "launches",
) {
  const { slug, agentId } = params;
  const db = getDb();
  const endpoint =
    "POST /api/v1/ext/projects/[slug]/agents/[agentId]/" + action;

  return handleExt(
    request,
    {
      slug,
      publicCredentials: ["P", "U"],
      scopeLabel: "agents:launch",
      endpoint,
      method: "POST",
      db,
      successAuditInWork: action === "launches",
    },
    async (context) => {
      const { actor, projectId } = context;
      const target = { projectId, agentId };
      const audit = { request, endpoint, context };
      const destination = `/api/v1/ext/projects/${encodeURIComponent(slug)}/agents/${encodeURIComponent(agentId)}/launches`;

      try {
        if (new URL(request.url).search || !id.safeParse(agentId).success)
          throw new MaisterError("CONFIG", "Invalid launch target");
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
        const parsed = start.safeParse(await readBoundedJson(request, 262144));

        if (!parsed.success)
          throw new MaisterError("CONFIG", "Invalid launch selection");
        const input = parsed.data;
        const task = "taskId" in input ? input : null;
        const inspect = async (connection: Db) => {
          const { context: current, policy } = await inspectRuntime(
            connection,
            target,
            input.effectiveRevision,
          );

          if (
            !task &&
            current.effective.parsed.workspace === "worktree" &&
            !policy
          )
            return null;
          if (!task && current.effective.parsed.flow) return null;
          const runtime = await previewAgentRuntime(
            connection,
            projectId,
            agentId,
          );
          const configuration = publicAgentConfiguration(
            current.effective.parsed.config,
            input.input ?? [],
          );
          const prepared = task
            ? await prepareTask(connection, request, context, agentId, task)
            : null;

          if (task && !prepared) return null;

          return { runtime, configuration, prepared };
        };

        if (action === "preflight") {
          const preview = await inspect(db);

          if (!preview) return handoff(slug);
          if (task?.schemaVersion === 1 && preview.prepared)
            await prepareTaskLaunchRequest(
              db,
              tokenTaskLaunchAuthority(preview.prepared.principal),
              preview.prepared.body,
              "preview:" + contentDigest(input),
            );

          return NextResponse.json({
            digest: contentDigest({
              target,
              input,
              settings: preview.prepared?.body,
            }),
            blockers: preview.runtime.blockers,
            impacts: [
              task ? "task_launch" : "standalone",
              "placement=" + preview.runtime.placement,
            ],
          });
        }
        const write = publicWrite({
          ...audit,
          destination,
          kind: "externalAgentLaunch",
          body: input,
        });

        if (!write) throw new MaisterError("CONFIG", "Missing Idempotency-Key");
        const nativeKey = qualifiedNativeKey(actor.tokenId, write);
        const runId = qualifiedNativeUUID(actor.tokenId, write);

        return await withAllocationLock(
          db,
          "maister.external-agent:" + nativeKey,
          async (connection) => {
            const replay = await connection.transaction(async (tx) => {
              const prior = await findExternalReplay(tx, actor, write);

              if (!prior) return null;
              const { httpStatus, ...body } = prior;

              return auditedResponse(
                tx,
                audit,
                body,
                httpStatus,
                body.operationId,
              );
            });

            if (replay) return replay;
            const preview = await inspect(connection);

            if (!preview) return handoff(slug);
            const { runtime, configuration, prepared } = preview;

            if (
              !task &&
              runtime.blockers.some(
                (reason) => reason !== "capacity_unavailable",
              )
            )
              throw new MaisterError(
                "PRECONDITION",
                "Agent runtime unavailable",
              );
            const bind = async (tx: Db, nativeId: string) => {
              const claim = await claimExternalOperation(tx, actor, write);

              if (claim.replay) bindingChanged();
              if (task)
                await lockPublicProjectAuthority(
                  tx,
                  issuer(actor),
                  projectId,
                  ["runs:launch"],
                  ["launchRun"],
                );
              await fence(tx, target, input.effectiveRevision);
              const { httpStatus, ...receipt } = await bindExternalOperation(
                tx,
                claim,
                {
                  nativeKind: task ? "task_launch" : "run",
                  nativeId,
                  httpStatus: 202,
                  status: "queued",
                  agentId,
                  agentRevision: input.effectiveRevision,
                },
              );

              log.info(
                {
                  ...target,
                  operationId: receipt.operationId,
                  nativeId,
                  revision: input.effectiveRevision,
                  placement: runtime.placement,
                  intent: task?.intent ?? "standalone",
                  status: receipt.status,
                },
                "agent admitted",
              );
              await auditedResponse(
                tx,
                audit,
                receipt,
                httpStatus,
                receipt.operationId,
              );
            };

            if (task && prepared) {
              const { principal, body } = prepared;

              if (task.schemaVersion === 1) {
                const receipt = await acceptTokenTaskLaunch(
                  connection,
                  principal,
                  body,
                  nativeKey,
                  {
                    recordSuccessAudit: (tx, result) =>
                      bind(tx, result.intentId),
                  },
                );

                wakeAcceptedTaskLaunch(db, receipt);
              } else {
                await acceptVersionedTokenTaskLaunch(
                  connection,
                  principal,
                  body,
                  nativeKey,
                  async (tx) => {
                    const [row] = await tx
                      .select({ id: taskLaunchRequests.id })
                      .from(taskLaunchRequests)
                      .where(
                        and(
                          eq(taskLaunchRequests.projectId, projectId),
                          eq(taskLaunchRequests.principalKind, "project_token"),
                          eq(taskLaunchRequests.principalId, actor.tokenId),
                          eq(taskLaunchRequests.operation, "launch"),
                          eq(taskLaunchRequests.requestKey, nativeKey),
                        ),
                      );

                    if (!row) bindingChanged();
                    await bind(tx, row.id);
                  },
                );
              }
            } else {
              await launchAgentRun({
                ...target,
                trigger: { source: "manual" },
                db: connection,
                runId,
                externalAdmission: {
                  dispatchDb: db,
                  configuration,
                  bind: async (tx, nativeId, current, runner) => {
                    if (
                      nativeId !== runId ||
                      revision(current, runner) !== input.effectiveRevision
                    )
                      bindingChanged();
                    await bind(tx, nativeId);
                  },
                },
              });
            }
            const receipt = await connection.transaction((tx) =>
              findExternalReplay(tx, actor, write),
            );

            if (!receipt) bindingChanged();
            const { httpStatus, ...body } = receipt;

            return NextResponse.json(body, {
              status: httpStatus,
              headers: { "X-Maister-Operation-Id": receipt.operationId },
            });
          },
        );
      } catch (error) {
        if (isMaisterError(error)) {
          const reason = String(error.details?.reason ?? "");

          if (reason === "external_workspace_review_required")
            return handoff(slug);
          if (reason === "json_body_too_large")
            return NextResponse.json(
              { code: error.code, message: error.message },
              { status: 413 },
            );
          if (
            /^(qualification_|launch_(automation|manual|interactive|approval|policy))/.test(
              reason,
            )
          )
            return handoff(slug);
        }

        return agentError(error);
      }
    },
  );
}
