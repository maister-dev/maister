import type { TaskExecutionChildProof } from "@/lib/tasks/qualification-types";
import type { RunResultContract } from "@/lib/run-results/types";
import "server-only";

import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { captureNativeDelegationInput } from "@/lib/orchestrator/native-input";
import { launchAgentRun } from "@/lib/agents/launch";
import { resultProfileNameSchema } from "@/lib/config.schema";
import { resolveResultContractForDelegation } from "@/lib/run-results/resolve-profile";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { orchestratorMaxFanout } from "@/lib/instance-config";
import {
  type DelegatableFlow,
  resolveDelegatableFlow,
} from "@/lib/flows/delegatable-flow";
import {
  admitDelegatedChild,
  lockDelegationParent,
} from "@/lib/orchestrator/admission";
import {
  delegationLaunchOperation,
  delegationPlanRevision,
  findDelegationOperationTasks,
  parseDelegationPlanRevision,
} from "@/lib/orchestrator/launch-operation";
import { noteAsPlanRefusal } from "@/lib/orchestrator/as-plan-refusal";
import {
  type DelegationTarget,
  delegationTargetKind,
  delegationTargetSchema,
  refuseUnsupportedDelegationOption,
  titleFromPrompt,
} from "@/lib/orchestrator/delegation-target";
import {
  createPlanFlowTaskLaunchSource,
  createPlanAgentTaskLaunchSource,
} from "@/lib/domain-events/plan-launch-authority";
import {
  acceptServerTaskLaunch,
  requiresVersionedTaskLaunchPlacement,
  serverTaskLaunchRequest,
} from "@/lib/tasks/launch-intent";
import {
  acceptVersionedServerTaskLaunch,
  findVersionedServerTaskLaunch,
} from "@/lib/tasks/launch-v2";
import {
  tokenTaskLaunchPrincipal,
  assertTaskLaunchDelegationTokenAuthority,
} from "@/lib/tasks/launch-token";
import { findServerTaskLaunch } from "@/lib/tasks/launch-server-source";
import { projects, taskLaunchIntents, taskLaunchRequests } from "@/lib/db/schema";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";
import { resolveActiveBoundRun } from "@/lib/runs/bound-run";
import { addTaskRelation } from "@/lib/social/relations";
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
import { retryDigest } from "@/lib/agents/retry-guards";

// FIXME(any): dual drizzle-orm peer-dep variants (matches lib/services/tasks.ts).
const { runs, tasks } = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const log = pino({
  name: "ext-runs-plan",
  level: process.env.LOG_LEVEL ?? "info",
});

const ENDPOINT = "POST /api/v1/ext/runs/plan";

type PlanResultItem = {
  key: string;
  taskId: string;
  childRunId?: string | null;
  runId?: string | null;
  accepted?: boolean;
  intentId?: string;
  launchError?: { code: string; message: string; reason?: string };
};

type SourceRefusal = {
  key: string;
  taskId: string;
  code: MaisterError["code"];
  message: string;
};

const planTaskSchema = z
  .object({
    key: z.string().min(1),
    // ADR-163: the SAME discriminated target both delegation entry points use.
    target: delegationTargetSchema,
    prompt: z.string().min(1),
    title: z.string().min(1).optional(),
    workspace: z.enum(["none", "repo_read", "worktree"]).optional(),
    runnerOverride: z.string().min(1).optional(),
    // ADR-165: same shape and same refusals as run_delegate's.
    resultProfile: resultProfileNameSchema.optional(),
    dependsOn: z.array(z.string().min(1)),
  })
  .strict();

const bodySchema = z
  .object({
    tasks: z.array(planTaskSchema),
  })
  .strict();

type PlanBody = z.infer<typeof bodySchema>;
type PlanTask = z.infer<typeof planTaskSchema>;

function taskIdsForOperation(
  rows: ReadonlyArray<{
    id: string;
    qualificationChildProof: TaskExecutionChildProof | null;
  }>,
  planTasks: readonly PlanTask[],
): Map<string, string> {
  const result = new Map<string, string>();

  for (const task of rows) {
    const item = parseDelegationPlanRevision(
      task.qualificationChildProof?.planRevision ?? "",
    );
    const original = planTasks.find(
      (entry) => retryDigest(entry.key) === item?.itemIdentity,
    );

    if (!original)
      throw new MaisterError(
        "CONFLICT",
        "Stored plan item identity is unavailable",
        { details: { reason: "delegation_launch_identity_invalid" } },
      );
    result.set(original.key, task.id);
  }
  if (
    rows.length &&
    (result.size !== planTasks.length || rows.length !== planTasks.length)
  )
    throw new MaisterError("CONFLICT", "Stored plan operation is incomplete", {
      details: { reason: "delegation_launch_identity_invalid" },
    });

  return result;
}

/** The body-supplied ref an entry named, for refusal messages. */
function targetRef(target: DelegationTarget): string {
  return target.flowId ?? target.agentId ?? "?";
}

// Kahn topological reduction: peel keys with no remaining unresolved
// dependency until none are left. A non-empty residue ⇒ a cycle. Every
// `dependsOn` key is pre-validated to be an in-batch key, so the only failure
// this surfaces is a true cycle.
function hasCycle(planTasks: PlanTask[]): boolean {
  const remaining = new Map<string, Set<string>>(
    planTasks.map((t) => [t.key, new Set(t.dependsOn)]),
  );

  let progressed = true;

  while (progressed && remaining.size > 0) {
    progressed = false;

    for (const [key, deps] of remaining) {
      if (deps.size === 0) {
        remaining.delete(key);
        for (const other of remaining.values()) other.delete(key);
        progressed = true;
      }
    }
  }

  return remaining.size > 0;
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
      db,
    },
    async (ctx) => {
      try {
        let body: PlanBody;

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

        // The PARENT runId is the token's run binding — NEVER a body field. A
        // token with no run binding cannot emit a plan (per the trust table).
        const parentRunId = ctx.actor.boundRunId;

        if (!parentRunId) {
          return NextResponse.json(
            {
              code: "PRECONDITION",
              message: "run_plan requires a run-bound orchestrator token",
            },
            { status: httpStatusForExtCode("PRECONDITION") },
          );
        }

        // Finding 1 (Codex adversarial review): fail closed if the bound
        // orchestrator has terminalized — a stale run-bound token must not write a
        // new task-DAG under a terminal tree.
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

        const planTasks = body.tasks;
        const principal = await tokenTaskLaunchPrincipal(
          db,
          req.headers.get("authorization")!.replace(/^Bearer /i, ""),
        );
        const operation = delegationLaunchOperation(
          "plan",
          ctx.actor.tokenId,
          parentRunId,
          req.headers.get("idempotency-key"),
          body,
        );
        const existingTasks = await db.transaction(async (tx: Db) => {
          await assertExecutionParentAdmission(tx, ctx.projectId, parentRunId);
          await lockDelegationParent(tx, parentRunId);
          await authorizeRunKnowledgeDisclosure(
            tx,
            { kind: "token", tokenId: ctx.actor.tokenId },
            parentRunId,
          );

          return findDelegationOperationTasks(
            tx,
            ctx.projectId,
            parentRunId,
            operation,
          );
        });
        const originalTaskByKey = taskIdsForOperation(existingTasks, planTasks);

        if (existingTasks.length) {
          const previous: PlanResultItem[] = [];
          let complete = true;

          for (const task of planTasks) {
            const taskId = originalTaskByKey.get(task.key)!;
            const [intent] = await db
              .select()
              .from(taskLaunchIntents)
              .where(
                and(
                  eq(taskLaunchIntents.taskId, taskId),
                  eq(taskLaunchIntents.principalKind, "system"),
                  eq(taskLaunchIntents.principalId, `execution_plan:${taskId}`),
                  eq(taskLaunchIntents.requestKey, `execution_plan:${taskId}`),
                ),
              );
            const [v2Request] = intent
              ? []
              : await db
                  .select({ id: taskLaunchRequests.id })
                  .from(taskLaunchRequests)
                  .where(
                    and(
                      eq(taskLaunchRequests.taskId, taskId),
                      eq(taskLaunchRequests.principalKind, "system"),
                      eq(taskLaunchRequests.principalId, `execution_plan:${taskId}`),
                      eq(taskLaunchRequests.requestKey, `execution_plan:${taskId}`),
                      eq(taskLaunchRequests.policyVersion, 2),
                    ),
                  );
            const existingLaunch = intent ?? (v2Request ? { id: v2Request.id, runId: null } : undefined);

            if (task.dependsOn.length === 0 && !existingLaunch) complete = false;
            previous.push({
              key: task.key,
              taskId,
              ...(existingLaunch
                ? {
                    accepted: true,
                    intentId: existingLaunch.id,
                    runId: existingLaunch.runId,
                    childRunId: existingLaunch.runId,
                  }
                : {}),
            });
          }
          if (complete) {
            await db.transaction(async (tx: Db) => {
              await assertTaskLaunchDelegationTokenAuthority(
                tx,
                principal.origin,
                ctx.projectId,
                parentRunId,
              );
              await assertExecutionParentAdmission(
                tx,
                ctx.projectId,
                parentRunId,
              );
              await authorizeRunKnowledgeDisclosure(
                tx,
                { kind: "token", tokenId: ctx.actor.tokenId },
                parentRunId,
              );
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

            return NextResponse.json({ tasks: previous }, { status: 202 });
          }
        }

        // --- Pre-tx validation (NO rows written on any failure) ---

        // (a) non-empty + fan-out bound.
        if (planTasks.length === 0) {
          return NextResponse.json(
            { code: "CONFIG", message: "tasks must be non-empty" },
            { status: httpStatusForExtCode("CONFIG") },
          );
        }

        // ADR-163: a cheap pre-check so an obviously oversized batch is refused
        // before any resolution work. It cannot see the orchestrator's running
        // children; the DAG transaction's `admitDelegatedChild(live + batch
        // size)` can, but inserts no runs, so the DECISIVE bound is the one
        // inside each launcher's run-insert transaction (ADR-163 D8 amendment).
        if (planTasks.length > orchestratorMaxFanout()) {
          return NextResponse.json(
            {
              code: "CONFIG",
              message: `plan fan-out limit reached (${orchestratorMaxFanout()})`,
            },
            { status: httpStatusForExtCode("CONFIG") },
          );
        }

        // ADR-163 D4: the per-kind option allow-list is a SHAPE rule, settled
        // BEFORE any resolution work with the same code and status `run_delegate`
        // gives the same field — every violating entry reported at once. An
        // as-plan entry always mints a task, so `mode` is fixed to "task".
        const optionRefusals = planTasks.flatMap((t) => {
          const refusal = refuseUnsupportedDelegationOption(
            delegationTargetKind(t.target),
            {
              mode: "task",
              title: t.title,
              workspace: t.workspace,
              resultProfile: t.resultProfile,
            },
          );

          return refusal
            ? [`${t.key} (${targetRef(t.target)}): ${refusal}`]
            : [];
        });

        if (optionRefusals.length > 0) {
          return NextResponse.json(
            {
              code: "CONFIG",
              message: `unsupported plan options: ${optionRefusals.join("; ")}`,
            },
            { status: httpStatusForExtCode("CONFIG") },
          );
        }

        // (b) keys unique + every dependsOn references an in-batch key.
        const keys = new Set<string>();

        for (const t of planTasks) {
          if (keys.has(t.key)) {
            return NextResponse.json(
              { code: "CONFIG", message: `duplicate task key "${t.key}"` },
              { status: httpStatusForExtCode("CONFIG") },
            );
          }
          keys.add(t.key);
        }

        for (const t of planTasks) {
          for (const dep of t.dependsOn) {
            if (dep === t.key) {
              return NextResponse.json(
                {
                  code: "CONFIG",
                  message: `task "${t.key}" cannot depend on itself`,
                },
                { status: httpStatusForExtCode("CONFIG") },
              );
            }

            if (!keys.has(dep)) {
              return NextResponse.json(
                {
                  code: "CONFIG",
                  message: `task "${t.key}" dependsOn unknown key "${dep}"`,
                },
                { status: httpStatusForExtCode("CONFIG") },
              );
            }
          }
        }

        // (c) the dependsOn graph must be acyclic.
        if (hasCycle(planTasks)) {
          return NextResponse.json(
            { code: "CONFIG", message: "task dependency graph has a cycle" },
            { status: httpStatusForExtCode("CONFIG") },
          );
        }

        // Load the parent (orchestrator) run scoped to the token's project.
        const parentRows = await db
          .select({
            id: runs.id,
            taskId: runs.taskId,
            rootRunId: runs.rootRunId,
          })
          .from(runs)
          .where(
            and(sharedRunById(parentRunId), eq(runs.projectId, ctx.projectId)),
          );
        const parent = parentRows[0];

        if (!parent) {
          return NextResponse.json(
            {
              code: "PRECONDITION",
              message: "bound parent run not found in project",
            },
            { status: httpStatusForExtCode("PRECONDITION") },
          );
        }

        const rootRunId = parent.rootRunId ?? parent.id;

        // (d) run-tree depth is enforced by `admitDelegatedChild` inside the DAG
        // transaction (ADR-163) — the same helper, the same walk, the same lock as
        // every other child-creation edge. The copy that used to live here is gone.

        // (e) every target must resolve (enablement+trust+pinned revision).
        // Collect ALL failures so the caller sees every bad target at once; NO
        // rows are written on any failure.
        //
        // ADR-163: the target is a discriminated union, so the resolver is chosen
        // per entry — the agent catalog for one, the project's enabled+trusted
        // flows for the other. A batch may MIX both kinds. Every typed refusal is
        // collected with ITS code; anything else is a real fault and propagates.
        const resolveFailures: {
          key: string;
          ref: string;
          code: MaisterError["code"];
          message: string;
        }[] = [];
        const resolvedFlows = new Map<string, DelegatableFlow>();

        const collectRefusal = async (
          t: PlanTask,
          resolve: () => Promise<void>,
        ): Promise<void> => {
          try {
            await resolve();
          } catch (err) {
            if (!isMaisterError(err)) throw err;
            resolveFailures.push({
              key: t.key,
              ref: targetRef(t.target),
              code: err.code,
              message: err.message,
            });
          }
        };

        // ADR-165: cached per key so the source launch reuses the contract the
        // pre-transaction pass already resolved and validated.
        const resolvedProfiles = new Map<string, RunResultContract>();

        for (const t of planTasks) {
          if (delegationTargetKind(t.target) === "flow") {
            await collectRefusal(t, async () => {
              resolvedFlows.set(
                t.key,
                await resolveDelegatableFlow(
                  {
                    projectId: ctx.projectId,
                    packageName: boundRes.run.flowPackageName,
                    flowId: t.target.flowId as string,
                  },
                  db,
                ),
              );
            });
            continue;
          }

          await collectRefusal(t, async () => {
            const definition = await resolveEffectiveAgentDefinition(
              { agentId: t.target.agentId as string, projectId: ctx.projectId },
              db,
            );

            if (definition.parsed.flow) {
              const refusal = refuseUnsupportedDelegationOption("flow", {
                ...t,
                mode: "task",
              });

              if (refusal) throw new MaisterError("CONFIG", refusal);
            }
            // ADR-165 (C-5.4): resolve the profile HERE, in the pre-transaction
            // pass, not at the source launch. The source launch happens AFTER the
            // DAG commits, so a bad profile name there would refuse with the
            // batch's tasks already written — and the contract is that a violating
            // entry creates NO tasks. The resolved contract is cached so the
            // launch below does not resolve twice.
            const contract = await resolveResultContractForDelegation(db, {
              parentRunId,
              name: t.resultProfile,
            });

            if (contract) resolvedProfiles.set(t.key, contract);
          });
        }

        if (resolveFailures.length > 0) {
          // One shared code when the batch agrees (what `run_delegate` answers for
          // any entry alone); a MIXED batch aggregates to the conservative
          // PRECONDITION, every line still tagged with its own code.
          const codes = new Set(resolveFailures.map((f) => f.code));
          const code: MaisterError["code"] =
            codes.size === 1 ? resolveFailures[0].code : "PRECONDITION";

          return NextResponse.json(
            {
              code,
              message: `unresolvable plan targets: ${resolveFailures
                .map((f) => `${f.key} (${f.ref}): [${f.code}] ${f.message}`)
                .join("; ")}`,
            },
            { status: httpStatusForExtCode(code) },
          );
        }

        // --- Create the whole DAG in ONE transaction ---
        let keyToTaskId: Map<string, string>;

        try {
          keyToTaskId = await db.transaction(async (tx: Db) => {
            const map = new Map<string, string>();

            // ADR-163: the whole batch is admitted ONCE, under the
            // per-orchestrator lock, as `live children + batch size` — replacing
            // the pre-ADR-163 check that compared the batch LENGTH alone against
            // the cap and so ignored every child already running.
            await assertExecutionParentAdmission(tx, ctx.projectId, parent.id);
            await lockDelegationParent(tx, parent.id);
            const existing = await findDelegationOperationTasks(
              tx,
              ctx.projectId,
              parent.id,
              operation,
            );

            if (existing.length)
              return taskIdsForOperation(existing, planTasks);
            await admitDelegatedChild(tx, {
              parentRunId: parent.id,
              incoming: planTasks.length,
            });

            for (const t of planTasks) {
              const resolvedFlow = resolvedFlows.get(t.key) ?? null;
              const nativeInput = await captureNativeDelegationInput(
                tx,
                { kind: "token", tokenId: ctx.actor.tokenId },
                {
                  sourceRunId: parent.id,
                  target: resolvedFlow
                    ? { kind: "flow", id: resolvedFlow.flowId }
                    : { kind: "agent", id: t.target.agentId! },
                  title: t.title ?? titleFromPrompt(t.prompt),
                  prompt: t.prompt,
                },
              );
              const created = await createTask(
                {
                  title: nativeInput
                    ? (resolvedFlow?.flowRefId ?? nativeInput.target.id)
                    : (t.title ?? titleFromPrompt(t.prompt)),
                  prompt: nativeInput
                    ? (resolvedFlow?.flowRefId ?? nativeInput.target.id)
                    : t.prompt,
                  // A flow entry's task carries the SELECTED flow; an agent
                  // entry's task stays flowless (a simple-intent task awaiting
                  // triage), unchanged.
                  flowId: resolvedFlow?.flowId ?? null,
                },
                { projectId: ctx.projectId, actorUserId: null },
                tx,
              );

              if (parent.taskId) {
                await addTaskRelation(
                  {
                    projectId: ctx.projectId,
                    fromTaskId: parent.taskId,
                    kind: "parent_of",
                    toTaskId: created.taskId,
                    actor: socialActorForToken(ctx.actor),
                  },
                  tx,
                );
              }
              await establishExecutionChildAdmission(tx, {
                projectId: ctx.projectId,
                parentRunId: parent.id,
                childTaskId: created.taskId,
                planRevision: delegationPlanRevision(operation, t.key),
              });

              // Stamp the as-plan launch intent — createTask does not accept it.
              // The spec is `kind`-discriminated (ADR-163) so the auto-launcher
              // dispatches on it rather than sniffing for `agentId`.
              await tx
                .update(tasks)
                .set({
                  launchMode: "auto",
                  delegationSpec: resolvedFlow
                    ? {
                        kind: "flow" as const,
                        flowId: resolvedFlow.flowId,
                        ...(nativeInput ? { nativeInput } : {}),
                        ...(t.runnerOverride
                          ? { runnerOverride: t.runnerOverride }
                          : {}),
                      }
                    : {
                        kind: "agent" as const,
                        agentId: t.target.agentId as string,
                        ...(nativeInput ? { nativeInput } : {}),
                        ...(t.workspace ? { workspace: t.workspace } : {}),
                        ...(t.resultProfile
                          ? { resultProfile: t.resultProfile }
                          : {}),
                        ...(t.runnerOverride
                          ? { runnerOverride: t.runnerOverride }
                          : {}),
                      },
                  updatedAt: new Date(),
                })
                .where(eq(tasks.id, created.taskId));

              map.set(t.key, created.taskId);

              // parent_of from the orchestrator's task. A task-less orchestrator
              // run still gets its as-plan tasks created — just no board parent.
            }

            if (!parent.taskId) {
              log.info(
                { parentRunId },
                "run_plan parent run has no task — as-plan tasks created without parent_of relations",
              );
            }

            // requires edges: (task K dependsOn D) ⇒ (K requires D), success-gated.
            for (const t of planTasks) {
              for (const dep of t.dependsOn) {
                await addTaskRelation(
                  {
                    projectId: ctx.projectId,
                    fromTaskId: map.get(t.key)!,
                    kind: "requires",
                    toTaskId: map.get(dep)!,
                    actor: socialActorForToken(ctx.actor),
                  },
                  tx,
                );
              }
            }

            return map;
          });
        } catch (err) {
          if (isMaisterError(err)) {
            return NextResponse.json(
              { code: err.code, message: err.message },
              { status: httpStatusForExtCode(err.code) },
            );
          }

          throw err;
        }

        // --- After commit: launch the SOURCE tasks (empty dependsOn) ---
        // Codex review F3: a PARTIAL source refusal must NOT roll back the
        // committed DAG — the refused task stays Backlog, carries the refusal on
        // its result row and as a system comment, and the auto-launcher retries
        // it when a sibling child next settles. When EVERY source is refused
        // nothing runs and nothing will ever settle: the DAG is abandoned
        // (parity with run_delegate's compensation) and the refusal is the
        // answer, because the parent — counting zero child RUNS — would
        // otherwise complete its node over a dead DAG.
        const result: PlanResultItem[] = [];
        const refused: SourceRefusal[] = [];
        let attempted = 0;

        for (const t of planTasks) {
          const childTaskId = keyToTaskId.get(t.key)!;
          const entry: PlanResultItem = { key: t.key, taskId: childTaskId };

          if (t.dependsOn.length === 0) {
            const resolvedFlow = resolvedFlows.get(t.key) ?? null;

            attempted += 1;

            try {
              // ADR-163: branch on the entry's target kind BEFORE calling a
              // kind-specific launcher. A flow source goes through the canonical
              // flow pipeline with its carrier task (the as-plan task IS the
              // carrier here — it already exists and already carries the flow).
              if (resolvedFlow) {
                const key = `execution_plan:${childTaskId}`;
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
                  const scope = {
                    kind: "execution_plan" as const,
                    id: childTaskId,
                    projectId: ctx.projectId,
                    taskId: childTaskId,
                  };
                  const existingV2 = await findVersionedServerTaskLaunch(
                    db,
                    scope,
                    key,
                  );
                  const source = existingV2
                    ? null
                    : await createPlanFlowTaskLaunchSource(
                        db,
                        ctx.projectId,
                        childTaskId,
                      );
                  const receiptV2 =
                    existingV2 ??
                    (await acceptVersionedServerTaskLaunch(
                      db,
                      source!,
                      {
                        taskId: childTaskId,
                        flowId: resolvedFlow.flowId,
                        ...(t.runnerOverride
                          ? { runnerId: t.runnerOverride }
                          : {}),
                      },
                      key,
                      audit,
                    ));
                  const v2RunId =
                    receiptV2.kind === "accepted" || receiptV2.kind === "bound"
                      ? receiptV2.runId
                      : null;
                  entry.accepted = true;
                  entry.intentId = receiptV2.requestId;
                  entry.runId = v2RunId;
                  entry.childRunId = v2RunId;
                } else {
                  const existing = await findServerTaskLaunch(
                    db,
                    {
                      kind: "execution_plan",
                      id: childTaskId,
                      projectId: ctx.projectId,
                      taskId: childTaskId,
                    },
                    key,
                  );
                  const source = existing
                    ? null
                    : await createPlanFlowTaskLaunchSource(
                        db,
                        ctx.projectId,
                        childTaskId,
                      );
                  const receipt =
                    existing ??
                    (await acceptServerTaskLaunch(
                      db,
                      source!,
                      await serverTaskLaunchRequest(db, source!, {
                        taskId: childTaskId,
                        flowId: resolvedFlow.flowId,
                        ...(t.runnerOverride
                          ? { runnerId: t.runnerOverride }
                          : {}),
                      }),
                      key,
                      audit,
                    ));

                  entry.accepted = true;
                  entry.intentId = receipt.intentId;
                  entry.runId = receipt.runId;
                  entry.childRunId = receipt.runId;
                  wakeAcceptedTaskLaunch(db, receipt);
                }
              } else if (
                (
                  await resolveEffectiveAgentDefinition(
                    { projectId: ctx.projectId, agentId: t.target.agentId! },
                    db,
                  )
                ).parsed.kind === "code_delivery"
              ) {
                const key = `execution_plan:${childTaskId}`;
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
                  const scope = {
                    kind: "execution_plan" as const,
                    id: childTaskId,
                    projectId: ctx.projectId,
                    taskId: childTaskId,
                  };
                  const existingV2 = await findVersionedServerTaskLaunch(
                    db,
                    scope,
                    key,
                  );
                  const source = existingV2
                    ? null
                    : await createPlanAgentTaskLaunchSource(
                        db,
                        ctx.projectId,
                        childTaskId,
                      );
                  const receiptV2 =
                    existingV2 ??
                    (await acceptVersionedServerTaskLaunch(
                      db,
                      source!,
                      {
                        taskId: childTaskId,
                        agentId: t.target.agentId!,
                        workspace: source!.snapshot.agentWorkspace!,
                        ...(t.runnerOverride
                          ? { runnerId: t.runnerOverride }
                          : {}),
                      },
                      key,
                      audit,
                    ));
                  const v2RunId =
                    receiptV2.kind === "accepted" || receiptV2.kind === "bound"
                      ? receiptV2.runId
                      : null;
                  entry.accepted = true;
                  entry.intentId = receiptV2.requestId;
                  entry.runId = v2RunId;
                  entry.childRunId = v2RunId;
                } else {
                  const existing = await findServerTaskLaunch(
                    db,
                    {
                      kind: "execution_plan",
                      id: childTaskId,
                      projectId: ctx.projectId,
                      taskId: childTaskId,
                    },
                    key,
                  );
                  const source = existing
                    ? null
                    : await createPlanAgentTaskLaunchSource(
                        db,
                        ctx.projectId,
                        childTaskId,
                      );
                  const receipt =
                    existing ??
                    (await acceptServerTaskLaunch(
                      db,
                      source!,
                      await serverTaskLaunchRequest(db, source!, {
                        taskId: childTaskId,
                        agentId: t.target.agentId!,
                        workspace: source!.snapshot.agentWorkspace!,
                        ...(t.runnerOverride
                          ? { runnerId: t.runnerOverride }
                          : {}),
                      }),
                      key,
                      audit,
                    ));

                  entry.accepted = true;
                  entry.intentId = receipt.intentId;
                  entry.runId = receipt.runId;
                  entry.childRunId = receipt.runId;
                  wakeAcceptedTaskLaunch(db, receipt);
                }
              } else {
                const [retainedTask] = await db
                  .select({ delegationSpec: tasks.delegationSpec })
                  .from(tasks)
                  .where(eq(tasks.id, childTaskId));
                const nativeInput = retainedTask?.delegationSpec?.nativeInput;
                const launched = await launchAgentRun({
                  agentId: t.target.agentId as string,
                  ...(nativeInput ? { nativeInput } : {}),
                  projectId: ctx.projectId,
                  taskId: childTaskId,
                  launchOverrideRunnerId: t.runnerOverride ?? null,
                  // ADR-165: the contract the pre-transaction pass already
                  // resolved through the ONE resolver, against the PARENT's
                  // pinned revision — the same call the auto-launcher makes later
                  // for a dependent, so both edges enforce the same allow-list.
                  resultContract: resolvedProfiles.get(t.key) ?? null,
                  parentRunId,
                  rootRunId,
                  launchMode: "auto",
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

                if ("queued" in launched) {
                  entry.accepted = true;
                  entry.intentId = launched.receipt.intentId;
                  entry.runId = launched.receipt.runId;
                  entry.childRunId = launched.receipt.runId;
                  wakeAcceptedTaskLaunch(db, launched.receipt);
                } else if (!("deduped" in launched))
                  entry.childRunId = launched.runId;
              }

              log.info(
                {
                  parentRunId,
                  key: t.key,
                  taskId: childTaskId,
                  targetKind: resolvedFlow ? "flow" : "agent",
                  childRunId: entry.childRunId,
                },
                "[delegation.plan] source task launched",
              );
            } catch (err) {
              const code: MaisterError["code"] = isMaisterError(err)
                ? err.code
                : "CRASH";
              const reason =
                isMaisterError(err) && typeof err.details?.reason === "string"
                  ? err.details.reason
                  : undefined;
              const message = isMaisterError(err)
                ? reason === "launch_runner_unavailable"
                  ? "The selected runner is unavailable; choose a ready runner and submit a new plan decision"
                  : err.message
                : "Child preparation failed before model dispatch; inspect infrastructure diagnostics before retrying this plan decision";

              refused.push({ key: t.key, taskId: childTaskId, code, message });
              entry.launchError = {
                code,
                message,
                ...(reason ? { reason } : {}),
              };
              log.warn(
                {
                  parentRunId,
                  key: t.key,
                  taskId: childTaskId,
                  targetKind: resolvedFlow ? "flow" : "agent",
                  agentId: t.target.agentId,
                  flowId: t.target.flowId,
                  code,
                  reason: isMaisterError(err) ? err.details?.reason : undefined,
                  err: message,
                },
                "[delegation.plan] source task launch refused",
              );
            }
          }

          result.push(entry);
        }

        if (attempted > 0 && refused.length === attempted) {
          const abandoned = await abandonUnlaunchedTasks(
            db,
            [...keyToTaskId.values()],
            new Date(),
          );
          // One shared code when the sources agree; a MIXED batch aggregates to
          // the conservative PRECONDITION, every line still tagged with its own
          // code (the resolution-failure convention above).
          const codes = new Set(refused.map((r) => r.code));
          const code: MaisterError["code"] =
            codes.size === 1 ? refused[0].code : "PRECONDITION";

          log.warn(
            {
              parentRunId,
              code,
              abandonedTaskIds: abandoned,
              refused: refused.map((r) => ({ key: r.key, code: r.code })),
            },
            "[delegation.plan.compensate] every source launch refused — plan abandoned",
          );

          return NextResponse.json(
            {
              code,
              message: `unlaunchable plan sources: ${refused
                .map((r) => `${r.key}: [${r.code}] ${r.message}`)
                .join("; ")}`,
            },
            { status: httpStatusForExtCode(code) },
          );
        }

        for (const r of refused) {
          await noteAsPlanRefusal(
            db,
            { taskId: r.taskId },
            { code: r.code, message: r.message },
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
          db,
        );

        return NextResponse.json({ tasks: result }, { status: 202 });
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
