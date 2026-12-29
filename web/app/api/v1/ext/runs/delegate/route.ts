import "server-only";

import type { NativeDelegationInput } from "@/lib/orchestrator/native-input-types";

import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import {
  captureNativeDelegationInput,
  inspectNativeDelegationInput,
} from "@/lib/orchestrator/native-input";
import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { nativeSharedWorkspaceRefusal } from "@/lib/brain/knowledge-workspace-policy";
import { launchAgentRun } from "@/lib/agents/launch";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  type DelegatableFlow,
  resolveDelegatableFlow,
} from "@/lib/flows/delegatable-flow";
import {
  admitDelegatedChild,
  lockDelegationParent,
} from "@/lib/orchestrator/admission";
import {
  delegateBodySchema as bodySchema,
  type DelegateBody,
} from "@/lib/orchestrator/delegation-request";
import { cascadeAbandonRunTreeAndStopSessions } from "@/lib/orchestrator/cascade";
import {
  delegationTargetKind,
  refuseUnsupportedDelegationOption,
  titleFromPrompt,
} from "@/lib/orchestrator/delegation-target";
import { resolveResultContractForDelegation } from "@/lib/run-results/resolve-profile";
import { resolveActiveBoundRun } from "@/lib/runs/bound-run";
import { addTaskRelation } from "@/lib/social/relations";
import { dispatchProjectAssignmentChild } from "@/lib/specialist-assignments/project-child-dispatch";
import { dispatchCompanyAssignmentChild } from "@/lib/specialist-assignments/company-child-dispatch";
import { cooperationScope } from "@/lib/specialist-assignments/cooperation-scope";
import { createDelegatedTaskLaunchSource } from "@/lib/orchestrator/delegated-launch-authority";
import {
  delegationLaunchOperation,
  delegationPlanRevision,
  findDelegationOperationTasks,
} from "@/lib/orchestrator/launch-operation";
import {
  acceptServerTaskLaunch,
  requiresVersionedTaskLaunchPlacement,
  serverTaskLaunchRequest,
} from "@/lib/tasks/launch-intent";
import { acceptVersionedServerTaskLaunch } from "@/lib/tasks/launch-v2";
import {
  tokenTaskLaunchPrincipal,
  assertTaskLaunchDelegationTokenAuthority,
} from "@/lib/tasks/launch-token";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";
import { projects, taskLaunchIntents, taskLaunchRequests, runs } from "@/lib/db/schema";
import { abandonUnlaunchedTasks, createTask } from "@/lib/services/tasks";
import { tokenAuditIdentity } from "@/lib/tokens/audit";
import {
  handleExt,
  httpStatusForExtCode,
  recordRequiredTokenAudit,
} from "@/lib/tokens/ext-handler";
import { socialActorForToken } from "@/lib/tokens/verify";
import {
  assertExecutionParentAdmission,
  establishExecutionChildAdmission,
} from "@/lib/tasks/qualification-admission";

// FIXME(any): dual drizzle-orm peer-dep variants (matches lib/services/tasks.ts).
const { tasks } = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const log = pino({
  name: "ext-runs-delegate",
  level: process.env.LOG_LEVEL ?? "info",
});

const ENDPOINT = "POST /api/v1/ext/runs/delegate";

/**
 * W2 compensation: the carrier transaction committed, then the launch failed.
 *
 * ABANDONS the carrier task — never deletes it. `runs.task_id` and
 * `domain_events.task_id` cascade on delete, so a hard delete could erase a run
 * inserted concurrently and always erased the committed `task.created` fact;
 * the task model's terminal exit everywhere else is `Abandoned`. The `parent_of`
 * relation stays as provenance. The "task has no run" guard lives inside the
 * UPDATE: a launch that failed AFTER inserting the run row (the adopt/CONFLICT
 * paths) keeps a live task, and the run row is the only durable evidence of
 * that. A compensation that throws would replace the caller's real error with a
 * cleanup error and lose the diagnosis — so it logs and returns.
 */
async function compensateChildTask(args: {
  db: Db;
  childTaskId: string | undefined;
  parentRunId: string;
  code: string;
}): Promise<void> {
  const { db, childTaskId } = args;

  if (!childTaskId) return;

  log.warn(
    {
      parentRunId: args.parentRunId,
      carrierTaskId: childTaskId,
      code: args.code,
    },
    "[delegation.compensate] delegation failed after the child task — abandoning it",
  );

  const abandoned = await abandonUnlaunchedTasks(
    db,
    [childTaskId],
    new Date(),
  ).catch((err: unknown) => {
    log.error(
      {
        parentRunId: args.parentRunId,
        carrierTaskId: childTaskId,
        err: err instanceof Error ? err.message : String(err),
      },
      "[delegation.compensate] child task abandon failed (manual cleanup may be required)",
    );

    return [] as string[];
  });

  if (abandoned.length === 0) {
    log.warn(
      { parentRunId: args.parentRunId, carrierTaskId: childTaskId },
      "[delegation.compensate] child task already has a run — left in place",
    );
  }
}

async function checkParentAfterLaunch(
  db: Db,
  projectId: string,
  parent: { id: string; taskId: string | null },
  childRunId: string,
): Promise<NextResponse | null> {
  const current = await resolveActiveBoundRun(db, parent.id, projectId);

  if (current.ok) return null;

  // The parent's stop may have completed before the new child was committed.
  await cascadeAbandonRunTreeAndStopSessions(
    parent.id,
    parent.taskId,
    "user_stopped",
    { db, logLabel: "[delegation.compensate]" },
  ).catch((error: unknown) =>
    log.error(
      {
        parentRunId: parent.id,
        childRunId,
        err: error instanceof Error ? error.message : String(error),
      },
      "[delegation.compensate] cascade of an orphaned child failed",
    ),
  );

  return NextResponse.json(
    { code: current.code, message: current.message },
    { status: httpStatusForExtCode(current.code) },
  );
}

export async function POST(
  req: NextRequest,
  _routeCtx: object,
): Promise<NextResponse> {
  const db = getDb() as Db;

  return handleExt(
    req,
    {
      scopeLabel: "runs:delegate",
      endpoint: ENDPOINT,
      method: "POST",
      successAuditInWork: true,
      allowCompanyActorWithoutProject: true,
      resolveScopeLabel: async ({ actor, db }) =>
        cooperationScope(db, actor, "runs:delegate"),
      db,
    },
    async (ctx) => {
      try {
        let body: DelegateBody;

        try {
          body = bodySchema.parse(await req.json());
        } catch (err) {
          return NextResponse.json(
            {
              code: "CONFIG",
              message: `invalid body: ${(err as Error).message}`,
            },
            { status: 422 },
          );
        }

        // ADR-163: the per-kind option allow-list. A field the target kind cannot
        // support is REFUSED with its own message, never ignored — including
        // `title` on an agent `mode: run`, which used to be silently dropped.
        const targetKind = delegationTargetKind(body.target);
        const optionRefusal = refuseUnsupportedDelegationOption(
          targetKind,
          body,
        );

        if (optionRefusal) {
          return NextResponse.json(
            { code: "CONFIG", message: optionRefusal },
            { status: httpStatusForExtCode("CONFIG") },
          );
        }

        // The PARENT runId is the token's run binding — NEVER a body field. A
        // token with no run binding cannot delegate (per the trust table).
        const parentRunId = ctx.actor.boundRunId;

        if (!parentRunId) {
          return NextResponse.json(
            {
              code: "PRECONDITION",
              message: "delegation requires a run-bound orchestrator token",
            },
            { status: httpStatusForExtCode("PRECONDITION") },
          );
        }

        if (ctx.actor.companyId !== undefined) {
          const child = await dispatchCompanyAssignmentChild(db, {
            body,
            companyId: ctx.actor.companyId,
            parentRunId,
            tokenId: ctx.actor.tokenId,
          });

          await recordRequiredTokenAudit(
            {
              ...tokenAuditIdentity(ctx.actor),
              projectId: null,
              scopeUsed: "assignments:update",
              endpoint: ENDPOINT,
              method: "POST",
              result: "ok",
              statusCode: 202,
            },
            db,
          );

          return NextResponse.json(child, { status: 202 });
        }

        // Finding 1 (Codex adversarial review): resolve the bound orchestrator
        // scoped to the token's project AND fail closed if it is missing or has
        // terminalized — a stale run-bound token must not delegate under a
        // terminal tree (token revocation is best-effort on the normal exit path).
        const boundRes = await resolveActiveBoundRun(
          db,
          parentRunId,
          ctx.projectId,
        );

        if (!boundRes.ok) {
          return NextResponse.json(
            { code: boundRes.code, message: boundRes.message },
            { status: httpStatusForExtCode(boundRes.code) },
          );
        }

        const parent = boundRes.run;
        const scope = ctx.scopeLabel;

        if (scope === "assignments:update" && !body.assignmentWork)
          throw new MaisterError(
            "UNAUTHORIZED",
            "Assignment-scoped delegation requires an exact native work selector",
          );

        if (body.assignmentWork) {
          const child = await dispatchProjectAssignmentChild(db, {
            body,
            projectId: ctx.projectId,
            parentRunId,
            tokenId: ctx.actor.tokenId,
          });
          const parentRefusal = await checkParentAfterLaunch(
            db,
            ctx.projectId,
            parent,
            child.childRunId,
          );

          if (parentRefusal) return parentRefusal;

          await recordRequiredTokenAudit(
            {
              ...tokenAuditIdentity(ctx.actor),
              projectId: ctx.projectId,
              scopeUsed: scope,
              endpoint: ENDPOINT,
              method: "POST",
              result: "ok",
              statusCode: 202,
            },
            db,
          );

          return NextResponse.json(child, { status: 202 });
        }
        const needsChildTask = targetKind === "flow" || body.mode === "task";
        const operation = needsChildTask
          ? delegationLaunchOperation(
              "delegate",
              ctx.actor.tokenId,
              parent.id,
              req.headers.get("idempotency-key"),
              body,
            )
          : null;
        const principal = needsChildTask
          ? await tokenTaskLaunchPrincipal(
              db,
              req.headers.get("authorization")!.replace(/^Bearer /i, ""),
            )
          : null;
        const rootRunId = parent.rootRunId ?? parent.id;
        const existing = operation
          ? await db.transaction(async (tx: Db) => {
              await assertExecutionParentAdmission(
                tx,
                ctx.projectId,
                parent.id,
              );
              await lockDelegationParent(tx, parent.id);

              return findDelegationOperationTasks(
                tx,
                ctx.projectId,
                parent.id,
                operation,
              );
            })
          : [];

        if (existing.length > 1)
          throw new MaisterError(
            "CONFLICT",
            "Delegation operation has more than one carrier",
            { details: { reason: "delegation_launch_identity_invalid" } },
          );
        if (existing[0]) {
          const [intent] = await db
            .select()
            .from(taskLaunchIntents)
            .where(
              and(
                eq(taskLaunchIntents.taskId, existing[0].id),
                eq(taskLaunchIntents.principalKind, "system"),
                eq(
                  taskLaunchIntents.principalId,
                  `delegated_child:${existing[0].id}`,
                ),
                eq(
                  taskLaunchIntents.requestKey,
                  `delegated_child:${existing[0].id}`,
                ),
              ),
            );
          const [v2Request] = intent
            ? []
            : await db
                .select({ id: taskLaunchRequests.id })
                .from(taskLaunchRequests)
                .where(
                  and(
                    eq(taskLaunchRequests.taskId, existing[0].id),
                    eq(taskLaunchRequests.principalKind, "system"),
                    eq(
                      taskLaunchRequests.principalId,
                      `delegated_child:${existing[0].id}`,
                    ),
                    eq(
                      taskLaunchRequests.requestKey,
                      `delegated_child:${existing[0].id}`,
                    ),
                    eq(taskLaunchRequests.policyVersion, 2),
                  ),
                );
          const existingLaunch = intent ?? (v2Request ? { id: v2Request.id, runId: null } : undefined);

          if (existingLaunch) {
            const [actual] = existingLaunch.runId
              ? await db
                  .select({ status: runs.status })
                  .from(runs)
                  .where(eq(runs.id, existingLaunch.runId))
              : [];

            await db.transaction(async (tx: Db) => {
              await assertTaskLaunchDelegationTokenAuthority(
                tx,
                principal!.origin,
                ctx.projectId,
                parent.id,
              );
              await assertExecutionParentAdmission(
                tx,
                ctx.projectId,
                parent.id,
              );
              const [retainedTask] = await tx
                .select({ delegationSpec: tasks.delegationSpec })
                .from(tasks)
                .where(eq(tasks.id, existing[0].id));
              const retainedInput = retainedTask?.delegationSpec?.nativeInput;

              if (retainedInput) {
                const native = inspectNativeDelegationInput(retainedInput);

                await authorizeRunKnowledgeDisclosure(
                  tx,
                  { kind: "token", tokenId: ctx.actor.tokenId },
                  native.sourceRunId,
                );
              }
              await recordRequiredTokenAudit(
                {
                  ...tokenAuditIdentity(ctx.actor),
                  projectId: ctx.projectId,
                  scopeUsed: "runs:delegate",
                  endpoint: ENDPOINT,
                  method: "POST",
                  result: "ok",
                  statusCode: 202,
                },
                tx,
              );
            });

            return NextResponse.json(
              {
                accepted: true,
                intentId: existingLaunch.id,
                runId: existingLaunch.runId,
                childRunId: existingLaunch.runId,
                childTaskId: existing[0].id,
                status: actual?.status ?? "Queued",
              },
              { status: 202 },
            );
          }
        }

        // ADR-163: locate -> establish trust -> execute. Trust resolution runs
        // in a module that cannot start a run, so every refusal here writes ZERO
        // rows — the guarantee is structural, not incidental.
        let resolvedFlow: DelegatableFlow | null = null;

        if (targetKind === "flow") {
          try {
            resolvedFlow = await resolveDelegatableFlow(
              {
                projectId: ctx.projectId,
                packageName: parent.flowPackageName,
                flowId: body.target.flowId as string,
              },
              db,
            );
          } catch (err) {
            if (isMaisterError(err)) {
              return NextResponse.json(
                { code: err.code, message: err.message },
                { status: httpStatusForExtCode(err.code) },
              );
            }

            throw err;
          }
        }

        const targetAgent = body.target.agentId
          ? await resolveEffectiveAgentDefinition(
              { projectId: ctx.projectId, agentId: body.target.agentId },
              db,
            )
          : null;

        if (targetAgent?.parsed.flow) {
          if (body.mode === "run")
            throw new MaisterError(
              "CONFIG",
              "A Flow-driving agent requires mode:task so its child task and launch authority remain linked",
              { details: { reason: "delegation_facade_requires_task" } },
            );
          const refusal = refuseUnsupportedDelegationOption("flow", body);

          if (refusal) throw new MaisterError("CONFIG", refusal);
        }

        // ADR-163 D1: a FLOW target always gets a carrier task — a flow run
        // cannot exist without one, and the board renders a `parent_of` child as
        // its own card either way, so omitting the link would produce the same
        // card with no provenance. `mode` therefore changes nothing for a flow
        // target — presence and linkage are unconditional; it is only recorded
        // in the delegation snapshot.
        let childTaskId: string | undefined = existing[0]?.id;
        let nativeInput: NativeDelegationInput | null = null;

        try {
          // ADR-163 D8: admission and the child task share ONE transaction, so
          // the fast-path bound and the reservation cannot be split by a racer.
          // The DECISIVE bound is re-taken inside the launcher's own run-insert
          // transaction under the same lock (see admitDelegatedChild call sites).
          await db.transaction(async (tx: Db) => {
            if (needsChildTask)
              await assertExecutionParentAdmission(
                tx,
                ctx.projectId,
                parent.id,
              );
            await lockDelegationParent(tx, parent.id);
            nativeInput = await captureNativeDelegationInput(
              tx,
              { kind: "token", tokenId: ctx.actor.tokenId },
              {
                sourceRunId: parent.id,
                target: resolvedFlow
                  ? { kind: "flow", id: resolvedFlow.flowId }
                  : { kind: "agent", id: body.target.agentId! },
                title: body.title ?? titleFromPrompt(body.prompt),
                prompt: body.prompt,
              },
            );
            if (nativeInput && body.workspaceMode === "shared")
              throw nativeSharedWorkspaceRefusal();
            if (operation) {
              const replayed = await findDelegationOperationTasks(
                tx,
                ctx.projectId,
                parent.id,
                operation,
              );

              if (replayed[0]) {
                childTaskId = replayed[0].id;
                const [retainedTask] = await tx
                  .select({ delegationSpec: tasks.delegationSpec })
                  .from(tasks)
                  .where(eq(tasks.id, childTaskId));
                const retainedInput = retainedTask?.delegationSpec?.nativeInput;

                if (Boolean(nativeInput) !== Boolean(retainedInput))
                  throw new MaisterError(
                    "PRECONDITION",
                    "The retained delegation input no longer matches its source classification",
                    {
                      details: {
                        reason: "native_delegation_input_binding_required",
                      },
                    },
                  );
                nativeInput = retainedInput
                  ? inspectNativeDelegationInput(retainedInput)
                  : null;

                return;
              }
            }
            await admitDelegatedChild(tx, { parentRunId: parent.id });

            if (!needsChildTask) return;

            // The child task's flow: for a FLOW target it is the SELECTED flow,
            // explicitly NOT inherited from the orchestrator's task. For an agent
            // target the orchestrator's flow stays the default (a flowless child
            // is a simple-intent task awaiting triage) — unchanged behavior.
            let childFlowId: string | null = resolvedFlow?.flowId ?? null;

            if (!childFlowId && parent.taskId) {
              const orchTaskRows = await tx
                .select({ flowId: tasks.flowId })
                .from(tasks)
                .where(eq(tasks.id, parent.taskId));

              childFlowId = orchTaskRows[0]?.flowId ?? null;
            }

            const created = await createTask(
              {
                title: nativeInput
                  ? (resolvedFlow?.flowRefId ?? nativeInput.target.id)
                  : (body.title ?? titleFromPrompt(body.prompt)),
                prompt: nativeInput
                  ? (resolvedFlow?.flowRefId ?? nativeInput.target.id)
                  : body.prompt,
                flowId: childFlowId,
              },
              { projectId: ctx.projectId, actorUserId: null },
              tx,
            );

            childTaskId = created.taskId;

            if (parent.taskId) {
              await addTaskRelation(
                {
                  projectId: ctx.projectId,
                  fromTaskId: parent.taskId,
                  kind: "parent_of",
                  toTaskId: childTaskId,
                  actor: socialActorForToken(ctx.actor),
                },
                tx,
              );
            } else {
              log.info(
                { parentRunId, childTaskId },
                "delegation parent run has no task — child task created without a parent_of relation",
              );
            }
            await establishExecutionChildAdmission(tx, {
              projectId: ctx.projectId,
              parentRunId: parent.id,
              childTaskId,
              planRevision: delegationPlanRevision(operation!),
            });

            // Stamp the delegation intent — `createTask` does not accept it
            // (same idiom as run_plan's as-plan tasks). `launch_mode='manual'` is
            // what keeps the as-plan auto-launcher and the abandon cascade's
            // un-launched-task sweep away from a carrier task; `delegation_spec`
            // records WHAT was delegated, so a reader of the board card can see
            // it without walking to the run.
            if (needsChildTask) {
              await tx
                .update(tasks)
                .set({
                  launchMode: "manual",
                  delegationSpec: resolvedFlow
                    ? {
                        kind: "flow",
                        flowId: resolvedFlow.flowId,
                        ...(nativeInput ? { nativeInput } : {}),
                        ...(body.runnerOverride
                          ? { runnerOverride: body.runnerOverride }
                          : {}),
                      }
                    : {
                        kind: "agent",
                        agentId: body.target.agentId!,
                        ...(nativeInput ? { nativeInput } : {}),
                        ...(body.workspace
                          ? { workspace: body.workspace }
                          : {}),
                        ...(body.runnerOverride
                          ? { runnerOverride: body.runnerOverride }
                          : {}),
                        ...(body.resultProfile
                          ? { resultProfile: body.resultProfile }
                          : {}),
                      },
                  updatedAt: new Date(),
                })
                .where(eq(tasks.id, childTaskId));
            }

            // parent_of from the orchestrator's task to the child. Reserved for a
            // future AGENT orchestrator, where `runs.task_id` may legitimately be
            // null: today only the flow graph runner issues an orchestrator
            // token, and a flow run always has a task, so this branch is
            // unreachable — kept as a graceful log, never hardened into an assert.
          });

          // Everything from here on is fallible AFTER the carrier transaction
          // committed, so the compensation below must wrap the ENTIRE remainder —
          // not a convenient tail.
          let childRunId: string;
          // ADR-165 (D7): the child may be QUEUED by the per-orchestrator
          // active-children cap or the global pool — the run row exists either way,
          // so the caller is told which rather than left to assume it started.
          let childStatus: "Pending" | "Running" = "Pending";

          try {
            if (needsChildTask && targetAgent?.parsed.kind !== "operational") {
              const source = await createDelegatedTaskLaunchSource(
                db,
                principal!,
                ctx.projectId,
                childTaskId!,
                body,
                req.headers.get("idempotency-key")!,
              );
              const selection = {
                taskId: childTaskId!,
                ...(resolvedFlow
                  ? { flowId: resolvedFlow.flowId }
                  : {
                      agentId: body.target.agentId!,
                      workspace: source.snapshot.agentWorkspace!,
                    }),
                ...(body.runnerOverride
                  ? { runnerId: body.runnerOverride }
                  : {}),
              };
              const [projectRow] = await db
                .select()
                .from(projects)
                .where(eq(projects.id, ctx.projectId));
              const audit = {
                recordSuccessAudit: async (tx: Db) => {
                  await recordRequiredTokenAudit(
                    {
                      ...tokenAuditIdentity(ctx.actor),
                      projectId: ctx.projectId,
                      scopeUsed: "runs:delegate",
                      endpoint: ENDPOINT,
                      method: "POST",
                      result: "ok",
                      statusCode: 202,
                    },
                    tx,
                  );
                },
              };
              if (
                projectRow &&
                (await requiresVersionedTaskLaunchPlacement(db, projectRow))
              ) {
                const receiptV2 = await acceptVersionedServerTaskLaunch(
                  db,
                  source,
                  selection,
                  `delegated_child:${childTaskId}`,
                  audit,
                );
                return NextResponse.json(
                  {
                    accepted: true,
                    intentId: receiptV2.requestId,
                    runId: null,
                    childRunId: null,
                    childTaskId,
                    status: "Queued",
                  },
                  { status: 202 },
                );
              }
              const receipt = await acceptServerTaskLaunch(
                db,
                source,
                await serverTaskLaunchRequest(db, source, selection),
                `delegated_child:${childTaskId}`,
                audit,
              );

              wakeAcceptedTaskLaunch(db, receipt);
              const [actual] = receipt.runId
                ? await db
                    .select({ status: runs.status })
                    .from(runs)
                    .where(eq(runs.id, receipt.runId))
                : [];

              return NextResponse.json(
                {
                  accepted: true,
                  intentId: receipt.intentId,
                  runId: receipt.runId,
                  childRunId: receipt.runId,
                  childTaskId,
                  status: actual?.status ?? "Queued",
                },
                { status: 202 },
              );
            } else {
              // ADR-165: the name resolves against the PARENT's pinned revision
              // — server state — and throws CONFIG 422 before anything is
              // created. `parentRunId` here is the token binding, never a body
              // field.
              const resultContract = await resolveResultContractForDelegation(
                db,
                { parentRunId, name: body.resultProfile },
              );
              const result = await launchAgentRun({
                agentId: body.target.agentId as string,
                ...(nativeInput ? { nativeInput } : {}),
                resultContract,
                projectId: ctx.projectId,
                taskId: childTaskId ?? null,
                launchOverrideRunnerId: body.runnerOverride ?? null,
                parentRunId,
                rootRunId,
                launchMode: "manual",
                persistent: body.persistent ?? false,
                addressableKey: body.addressableKey ?? null,
                workspaceMode: body.workspaceMode ?? null,
                // M37 (ADR-100): honor the requested per-child workspace axis
                // (was previously parsed then dropped).
                workspace: body.workspace ?? null,
                trigger: { source: "manual" },
                taskLaunchAudit: {
                  recordSuccessAudit: async (tx) => {
                    await recordRequiredTokenAudit(
                      {
                        ...tokenAuditIdentity(ctx.actor),
                        projectId: ctx.projectId,
                        scopeUsed: "runs:delegate",
                        endpoint: ENDPOINT,
                        method: "POST",
                        result: "ok",
                        statusCode: 202,
                      },
                      tx,
                    );
                  },
                },
                db,
              });

              if ("deduped" in result) {
                // No trigger event id is set on a delegation, so this is
                // unreachable in practice — treat it as a precondition failure
                // rather than silently returning a phantom child.
                throw new MaisterError(
                  "PRECONDITION",
                  "delegated launch was unexpectedly deduped",
                );
              }

              if ("queued" in result) {
                wakeAcceptedTaskLaunch(db, result.receipt);

                return NextResponse.json(
                  {
                    accepted: true,
                    intentId: result.receipt.intentId,
                    runId: result.receipt.runId,
                    childRunId: result.receipt.runId,
                    childTaskId: result.receipt.taskId,
                    status: "Queued",
                  },
                  { status: 202 },
                );
              }
              childRunId = result.runId;
              childStatus = result.status;
            }
          } catch (launchErr) {
            await compensateChildTask({
              db,
              childTaskId,
              parentRunId,
              code: isMaisterError(launchErr) ? launchErr.code : "UNKNOWN",
            });
            throw launchErr;
          }

          const parentRefusal = await checkParentAfterLaunch(
            db,
            ctx.projectId,
            parent,
            childRunId,
          );

          if (parentRefusal) return parentRefusal;

          const result = { runId: childRunId };

          await recordRequiredTokenAudit(
            {
              ...tokenAuditIdentity(ctx.actor),
              projectId: ctx.projectId,
              scopeUsed: "runs:delegate",
              endpoint: ENDPOINT,
              method: "POST",
              result: "ok",
              statusCode: 202,
            },
            db,
          );

          return NextResponse.json(
            {
              childRunId: result.runId,
              status: childStatus,
              ...(childTaskId ? { childTaskId } : {}),
            },
            { status: 202 },
          );
        } catch (err) {
          if (isMaisterError(err)) {
            return NextResponse.json(
              {
                code: err.code,
                message: err.message,
                ...(err.details ? { details: err.details } : {}),
              },
              { status: httpStatusForExtCode(err.code) },
            );
          }

          throw err;
        }
      } catch (error) {
        if (isMaisterError(error))
          return NextResponse.json(
            {
              code: error.code,
              message: error.message,
              ...(error.details ? { details: error.details } : {}),
            },
            { status: httpStatusForExtCode(error.code) },
          );
        throw error;
      }
    },
  );
}
