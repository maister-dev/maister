import "server-only";

import type { DomainEventRow, TaskDelegationSpec } from "@/lib/db/schema";
import type { DomainEventConsumer } from "@/lib/domain-events/consumers";

import { and, eq, ne } from "drizzle-orm";
import pino from "pino";

import {
  createPlanFlowTaskLaunchSource,
  createPlanAgentTaskLaunchSource,
} from "./plan-launch-authority";

import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { isProjectDomainEvent } from "@/lib/domain-events/scope";
import { launchAgentRun, type LaunchAgentRunResult } from "@/lib/agents/launch";
import { resolveResultContractForDelegation } from "@/lib/run-results/resolve-profile";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import {
  isAutoPromotableReviewCause,
  isRunSettledEventKind,
} from "@/lib/domain-events/taxonomy";
import { isMaisterError, type MaisterError } from "@/lib/errors";
import {
  promoteChildRunForToken,
  type PromoteRunResult,
} from "@/lib/runs/promote";
import { countFailureTerminalSharedSiblings } from "@/lib/runs/shared-tree";
import {
  flowDelegationSnapshot,
  resolveDelegatableFlow,
} from "@/lib/flows/delegatable-flow";
import { noteAsPlanRefusal } from "@/lib/orchestrator/as-plan-refusal";
import {
  asAgentDelegationSpec,
  asFlowDelegationSpec,
  delegationSpecKind,
} from "@/lib/orchestrator/delegation-spec";
import { isTerminalLaunchRefusal } from "@/lib/scheduler/c2-eligibility";
import { launchRun } from "@/lib/services/runs";
import { completeTaskFromConfirmedMerge } from "@/lib/services/task-completion";
import {
  acceptServerTaskLaunch,
  requiresVersionedTaskLaunchPlacement,
  serverTaskLaunchRequest,
} from "@/lib/tasks/launch-intent";
import {
  acceptVersionedServerTaskLaunch,
  findVersionedServerTaskLaunch,
} from "@/lib/tasks/launch-v2";
import { findServerTaskLaunch } from "@/lib/tasks/launch-server-source";
import { getOpenRelationBlockers } from "@/lib/social/relations";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { projects, runs, taskRelations, tasks } = schemaModule as unknown as Record<
  string,
  any
>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const log = pino({
  name: "auto-launch-run-plan",
  level: process.env.LOG_LEVEL ?? "info",
});

type LaunchFn = (
  input: Parameters<typeof launchAgentRun>[0],
) => Promise<LaunchAgentRunResult>;

// ADR-163: the FLOW arm's launcher, injectable on the same seam as the agent
// one so the suites can drive dispatch without provisioning a worktree.
type LaunchFlowFn = typeof launchRun;

type PromoteFn = (
  childRunId: string,
  opts: Parameters<typeof promoteChildRunForToken>[1],
) => Promise<PromoteRunResult>;

type CandidateRow = {
  taskId: string;
  projectId: string;
  delegationSpec: TaskDelegationSpec | null;
};

// True when the as-plan task already has ANY run (live OR terminal). An auto-DAG
// task launches exactly once over its lifetime, so a run of any status means
// the auto-launcher must not spawn another. This is the exactly-once belt
// (the (agent_id, trigger_event_id) unique index is the suspenders): it stops a
// LATER sibling's terminal event from re-launching a dependent an earlier event
// already launched, AND keeps the just-terminated source sibling (re-discovered
// as a parent_of candidate) from being relaunched.
async function hasAnyRun(db: Db, taskId: string): Promise<boolean> {
  const rows = await db
    .select({ id: runs.id })
    .from(runs)
    .where(eq(runs.taskId, taskId))
    .limit(1);

  return rows.length > 0;
}

// M37 (ADR-100): an as-plan (launch_mode='auto') child reaching Review is
// auto-promoted (system actor, local_merge) so the auto-DAG flows without a live
// coordinator. The promote flips the child Done → emits run.done → this consumer
// (on that event) advances the task + releases dependents. Only as-plan children
// auto-promote; a manual (as-run) child is the live coordinator's to promote via
// run_promote. Idempotent: the promote Review→Done CAS no-ops a redelivered
// window; a merge CONFLICT leaves the child in Review (logged — the dependent
// stays blocked for a human to resolve, no auto-resolve, §8).
async function autoPromoteAsPlanChild(
  db: Db,
  event: DomainEventRow,
  promote: PromoteFn,
): Promise<void> {
  if (typeof event.runId !== "string" || event.runId.length === 0) return;

  const rows = await db
    .select({
      launchMode: runs.launchMode,
      projectId: runs.projectId,
      status: runs.status,
      rootRunId: runs.rootRunId,
      workspaceMode: runs.workspaceMode,
      agentWorkspace: runs.agentWorkspace,
    })
    .from(runs)
    .where(eq(runs.id, event.runId));
  const child = rows[0];

  // Only an as-plan child still in Review is a candidate.
  if (!child || child.launchMode !== "auto" || child.status !== "Review") {
    return;
  }

  // F2 (ADR-102, Option B): a shared tree is ONE branch = ONE cumulative diff. A
  // failure-terminal shared sibling (Failed|Crashed|Abandoned) IS settled for the
  // writer-safety gate, so the settled-gate does NOT block — but its partial,
  // unreviewed commits are on the branch. An UNATTENDED auto-merge would absorb
  // them. Skip the auto path and leave the tree for human attention (a manual
  // promote, where the whole tree-diff is reviewed, stays allowed). Benign — same
  // shape as the settled-gate skip below.
  if (
    child.rootRunId &&
    child.workspaceMode === "shared" &&
    child.agentWorkspace === "worktree"
  ) {
    const failedSiblings = await countFailureTerminalSharedSiblings(
      db,
      child.rootRunId,
    );

    if (failedSiblings > 0) {
      log.info(
        {
          childRunId: event.runId,
          rootRunId: child.rootRunId,
          reason: "shared-tree has a failure-terminal sibling",
        },
        "auto-promote skipped — tree needs human attention",
      );

      return;
    }
  }

  try {
    await promote(event.runId, {
      projectId: child.projectId,
      actor: { kind: "system" },
      db,
    });
    log.info(
      { eventId: event.id, childRunId: event.runId },
      "auto-launch: as-plan child auto-promoted on Review",
    );
  } catch (err) {
    // T13 (ADR-102): the promote-time settled-gate (T9) refuses a shared-tree
    // promote with PRECONDITION while ANY shared sibling is still writable. That
    // is the BENIGN "not yet — wait for the last sibling" path: the LAST
    // sibling's run.review drives the single tree-promote. Log it distinctly (a
    // debug, not a warn) so it never reads as a real failure; every other
    // refusal stays a warn.
    if (
      isMaisterError(err) &&
      err.code === "PRECONDITION" &&
      err.message.startsWith("shared-tree promote blocked")
    ) {
      log.debug(
        {
          childRunId: event.runId,
          rootRunId: child.rootRunId ?? null,
          reason: "shared-tree not settled",
        },
        "auto-launch: shared-tree not settled — waiting for the last sibling",
      );

      return;
    }

    log.warn(
      {
        eventId: event.id,
        childRunId: event.runId,
        code: isMaisterError(err) ? err.code : "UNKNOWN",
        err: err instanceof Error ? err.message : String(err),
      },
      "auto-launch: as-plan child auto-promote refused — left in Review",
    );
  }
}

async function deliversByPullRequest(
  db: Db,
  runId: string | null,
): Promise<boolean> {
  if (!runId) return false;
  const [run] = await db
    .select({ deliveryPolicySnapshot: runs.deliveryPolicySnapshot })
    .from(runs)
    .where(eq(runs.id, runId));
  const snapshot = run?.deliveryPolicySnapshot as { strategy?: string } | null;

  return snapshot?.strategy === "pull_request";
}

// The auto_launch_run_plan outbox consumer (ADR-098): a child terminal event
// releases the orchestrator's as-plan siblings whose success-gated `requires`
// blockers have all cleared. The dispatcher is a singleton
// (pg_advisory_xact_lock), so the only race is at-least-once REDELIVERY —
// made idempotent by the per-task hasAnyRun guard (an auto-DAG task launches
// exactly once over its lifetime). A redelivered window re-runs handle, sees
// the already-created run, and skips.
export function buildAutoLaunchRunPlanConsumer(
  opts: {
    db?: Db;
    launch?: LaunchFn;
    launchFlow?: LaunchFlowFn;
    promote?: PromoteFn;
  } = {},
): DomainEventConsumer {
  return {
    id: "auto_launch_run_plan",
    startFrom: "now",
    async handle(receivedEvents: DomainEventRow[]): Promise<void> {
      const events = receivedEvents.filter(isProjectDomainEvent);

      if (events.length === 0) return;
      const _db = opts.db ?? getDb();
      const launch = opts.launch ?? launchAgentRun;
      const launchFlow = opts.launchFlow ?? launchRun;
      const promote = opts.promote ?? promoteChildRunForToken;

      for (const event of events) {
        // React to the SETTLED set (terminal kinds + run.review), plus the
        // confirmed merge of a PR-delivered as-plan child (ADR-207).
        const prMerged = event.kind === "run.pr_merged";

        if (!isRunSettledEventKind(event.kind) && !prMerged) continue;

        const payload = (event.payload ?? {}) as Record<string, unknown>;

        // Branch on run_kind FIRST (skill-context rule 207). ADR-163 widens the
        // as-plan machinery to FLOW children, and does it as an ALLOW-LIST
        // rather than by deleting the check: `scratch` — and any kind added
        // later — stays rejected by default. Deleting it would have opened the
        // as-plan pipeline to every settled run in the platform.
        if (payload.runKind !== "agent" && payload.runKind !== "flow") continue;

        const parentRunId = payload.parentRunId;

        if (typeof parentRunId !== "string" || parentRunId.length === 0) {
          continue;
        }

        // M37 (ADR-100): an as-plan child reaching Review auto-promotes; the
        // resulting run.done re-enters this consumer to advance the task +
        // release dependents. Manual (as-run) children are skipped here — the
        // live coordinator promotes them via run_promote. ADR-163: this now
        // fires for a FLOW child too — `promoteChildRunForToken` is
        // kind-agnostic, and without it an as-plan flow child would sit in
        // Review forever and never release its dependents.
        if (event.kind === "run.review") {
          // Codex review F1: only a COMPLETION may auto-promote. An operator
          // stop, a released rework claim or a sync-resolver return emit the
          // same event to wake the parent, but their diff is not finished
          // work. Fail-closed: a cause-less event (emitted before the field
          // existed, redelivered at-least-once) stays in Review for a human.
          if (isAutoPromotableReviewCause(payload.cause)) {
            await autoPromoteAsPlanChild(_db, event, promote);
          } else if (payload.cause === undefined) {
            log.warn(
              { childRunId: event.runId, parentRunId },
              "[delegation.auto-promote] skipped — run.review carries no cause",
            );
          } else {
            log.info(
              { childRunId: event.runId, parentRunId, cause: payload.cause },
              "[delegation.auto-promote] skipped — Review cause is not a completion",
            );
          }
          continue;
        }

        // M37 (ADR-098): a SUCCESSFUL as-plan child advances its OWN task to Done
        // — the `requires` success-gate releases a dependent only when its
        // dependency task is Done. A failed/crashed/abandoned child leaves its
        // task non-Done, so the gate keeps dependents blocked and the
        // orchestrator is woken to handle it (Phase 5). Gated to as-plan tasks
        // (launch_mode='auto') so normal task lifecycles are untouched. Runs
        // BEFORE discovery so a dependent released by THIS terminal launches now.
        //
        // ADR-207: a PR-delivered child is not done when its PR opens — it
        // completes through the confirmed-merge evaluation (the same idempotent
        // entry point the task_delivery_completion consumer uses), here, BEFORE
        // discovery so the merge itself releases its dependents.
        if (prMerged && typeof event.taskId === "string" && event.runId) {
          const taskId = event.taskId;
          const runId = event.runId;

          await _db.transaction((tx: Db) =>
            completeTaskFromConfirmedMerge(taskId, runId, tx),
          );
        } else if (
          event.kind === "run.done" &&
          typeof event.taskId === "string" &&
          !(await deliversByPullRequest(_db, event.runId))
        ) {
          await _db
            .update(tasks)
            .set({ status: "Done", updatedAt: new Date() })
            .where(
              and(
                eq(tasks.id, event.taskId),
                eq(tasks.launchMode, "auto"),
                ne(tasks.status, "Done"),
              ),
            );
        }

        // Load the orchestrator parent run to get its task + tree root.
        const parentRows = await _db
          .select({
            id: runs.id,
            taskId: runs.taskId,
            projectId: runs.projectId,
            rootRunId: runs.rootRunId,
          })
          .from(runs)
          .where(eq(runs.id, parentRunId));
        const parent = parentRows[0];

        if (!parent) {
          log.debug(
            { eventId: event.id, parentRunId },
            "auto-launch: orchestrator parent run not found — skip",
          );
          continue;
        }

        // A plan's tasks are linked parent_of UNDER the orchestrator's task. A
        // task-less orchestrator has no as-plan siblings to discover.
        if (!parent.taskId) continue;

        const rootRunId = parent.rootRunId ?? parent.id;

        // Discover candidate sibling tasks: parent_of FROM the orchestrator's
        // task, joined to as-plan (launch_mode='auto') tasks.
        const candidates: CandidateRow[] = await _db
          .select({
            taskId: tasks.id,
            projectId: tasks.projectId,
            delegationSpec: tasks.delegationSpec,
          })
          .from(taskRelations)
          .innerJoin(tasks, eq(taskRelations.toTaskId, tasks.id))
          .where(
            and(
              eq(taskRelations.kind, "parent_of"),
              eq(taskRelations.fromTaskId, parent.taskId),
              eq(tasks.launchMode, "auto"),
            ),
          );

        for (const candidate of candidates) {
          try {
            // ADR-155 D5: relations may cross projects, the automation they
            // drive may not. Orchestrator DAGs stay same-project — a
            // cross-project parent_of edge is a human's coordination link, not
            // a launch instruction. Skip, never throw: the consumer's
            // idempotent contract means a throw redelivers the window forever.
            if (candidate.projectId !== parent.projectId) {
              log.warn(
                {
                  eventId: event.id,
                  taskId: candidate.taskId,
                  candidateProjectId: candidate.projectId,
                  parentProjectId: parent.projectId,
                },
                "auto-launch: cross-project as-plan candidate skipped (orchestrator DAGs are same-project)",
              );
              continue;
            }

            // ADR-163: dispatch on the spec's KIND. Reading it through the
            // shared helpers rather than sniffing `!spec.agentId` is what keeps
            // a flow spec from being silently reclassified as a malformed agent
            // one and skipped forever without an error.
            const agentSpec = asAgentDelegationSpec(candidate.delegationSpec);
            const flowSpec = asFlowDelegationSpec(candidate.delegationSpec);

            if (!agentSpec && !flowSpec) {
              log.warn(
                {
                  eventId: event.id,
                  taskId: candidate.taskId,
                  specKind: delegationSpecKind(candidate.delegationSpec),
                },
                "auto-launch: as-plan task has no launchable delegation_spec — skip",
              );
              continue;
            }

            // Skip if the task already launched (any run) — exactly-once belt.
            // Also excludes the just-terminated source sibling re-discovered
            // here as a parent_of candidate.
            if (await hasAnyRun(_db, candidate.taskId)) continue;

            // Skip while any `requires` blocker is unsatisfied. The success-gate
            // keeps a Failed/Abandoned dependency blocking, so a dependent only
            // releases on a SUCCESSFUL dependency.
            const blockers = await getOpenRelationBlockers(
              [candidate.taskId],
              _db,
            );

            if ((blockers.get(candidate.taskId) ?? []).length > 0) continue;

            // trigger.eventId is intentionally NOT the domain-event id: ONE
            // terminal event can release MULTIPLE same-agent dependents (a
            // fan-out like A→{B,C} in a diamond), and the (agent_id,
            // trigger_event_id) unique index would collapse them to one run,
            // starving the rest. Idempotency is the hasAnyRun guard above plus
            // the singleton dispatcher's commit-before-cursor-advance: a
            // redelivered window re-runs handle, sees the run, and skips.
            // ADR-163: the depth + shared fan-out bound also applies HERE.
            // This edge has never had either check — a burst of released
            // dependents could fan an orchestrator out without limit — and the
            // guard is taken inside each launcher's run-insert transaction, so
            // it is decided under the same per-orchestrator lock as the other
            // two edges. A refusal surfaces through the catch below as a logged
            // skip, never a throw: this consumer is at-least-once, so a throw
            // would redeliver the whole window forever.
            if (flowSpec) {
              // Re-resolve the flow HERE rather than trusting the stored spec:
              // a dependent may be released hours after the plan was submitted,
              // and the flow can have been disabled, untrusted, or upgraded to
              // an incompatible revision in between. The snapshot must record
              // what this launch actually resolved, so there is nothing to
              // record until it does — a placeholder revision id would be a
              // lie a recovery path would later read as truth. A refusal falls
              // into the catch below as a logged skip.
              const resolved = await resolveDelegatableFlow(
                { projectId: candidate.projectId, flowId: flowSpec.flowId },
                _db,
              );

              if (!opts.launchFlow) {
                const key = `execution_plan:${candidate.taskId}`;
                const [projectRow] = await _db
                  .select()
                  .from(projects)
                  .where(eq(projects.id, candidate.projectId));
                const useV2 =
                  projectRow &&
                  (await requiresVersionedTaskLaunchPlacement(_db, projectRow));
                if (useV2) {
                  const scope = {
                    kind: "execution_plan" as const,
                    id: candidate.taskId,
                    projectId: candidate.projectId,
                    taskId: candidate.taskId,
                  };
                  const existingV2 = await findVersionedServerTaskLaunch(
                    _db,
                    scope,
                    key,
                  );
                  const source = existingV2
                    ? null
                    : await createPlanFlowTaskLaunchSource(
                        _db,
                        candidate.projectId,
                        candidate.taskId,
                      );
                  const receiptV2 =
                    existingV2 ??
                    (await acceptVersionedServerTaskLaunch(
                      _db,
                      source!,
                      {
                        taskId: candidate.taskId,
                        flowId: resolved.flowId,
                        ...(flowSpec.runnerOverride
                          ? { runnerId: flowSpec.runnerOverride }
                          : {}),
                      },
                      key,
                    ));
                  log.info(
                    {
                      eventId: event.id,
                      taskId: candidate.taskId,
                      intentId: receiptV2.requestId,
                      runId:
                        receiptV2.kind === "accepted" || receiptV2.kind === "bound"
                          ? receiptV2.runId
                          : null,
                      state: receiptV2.kind,
                    },
                    "[delegation.plan] as-plan FLOW child launch accepted (v2)",
                  );
                  continue;
                }
                const existing = await findServerTaskLaunch(
                  _db,
                  {
                    kind: "execution_plan",
                    id: candidate.taskId,
                    projectId: candidate.projectId,
                    taskId: candidate.taskId,
                  },
                  key,
                );
                const source = existing
                  ? null
                  : await createPlanFlowTaskLaunchSource(
                      _db,
                      candidate.projectId,
                      candidate.taskId,
                    );
                const receipt =
                  existing ??
                  (await acceptServerTaskLaunch(
                    _db,
                    source!,
                    await serverTaskLaunchRequest(_db, source!, {
                      taskId: candidate.taskId,
                      flowId: resolved.flowId,
                      ...(flowSpec.runnerOverride
                        ? { runnerId: flowSpec.runnerOverride }
                        : {}),
                    }),
                    key,
                  ));

                log.info(
                  {
                    eventId: event.id,
                    taskId: candidate.taskId,
                    intentId: receipt.intentId,
                    runId: receipt.runId,
                    state: receipt.state,
                  },
                  "[delegation.plan] as-plan FLOW child launch accepted",
                );
                continue;
              }
              const launched = await launchFlow(
                {
                  taskId: candidate.taskId,
                  flowId: resolved.flowId,
                  runnerId: flowSpec.runnerOverride ?? undefined,
                  parentRunId,
                  rootRunId,
                  launchMode: "auto",
                  delegationSnapshot: flowDelegationSnapshot(resolved, {
                    carrierTaskId: candidate.taskId,
                    mode: "task",
                    runnerOverride: flowSpec.runnerOverride ?? null,
                    ...(flowSpec.nativeInput
                      ? { nativeInput: flowSpec.nativeInput }
                      : {}),
                  }),
                },
                { actorUserId: null, authorize: async () => {} },
                _db,
              );

              log.info(
                {
                  eventId: event.id,
                  taskId: candidate.taskId,
                  flowId: flowSpec.flowId,
                  runId: launched.runId,
                  status: launched.status,
                },
                "[delegation.plan] as-plan FLOW dependent launched",
              );
              continue;
            }

            const spec = agentSpec!;

            if (
              !opts.launch &&
              (
                await resolveEffectiveAgentDefinition(
                  { projectId: candidate.projectId, agentId: spec.agentId },
                  _db,
                )
              ).parsed.kind === "code_delivery"
            ) {
              const key = `execution_plan:${candidate.taskId}`;
              const [projectRow] = await _db
                .select()
                .from(projects)
                .where(eq(projects.id, candidate.projectId));
              const useV2 =
                projectRow &&
                (await requiresVersionedTaskLaunchPlacement(_db, projectRow));
              if (useV2) {
                const scope = {
                  kind: "execution_plan" as const,
                  id: candidate.taskId,
                  projectId: candidate.projectId,
                  taskId: candidate.taskId,
                };
                const existingV2 = await findVersionedServerTaskLaunch(
                  _db,
                  scope,
                  key,
                );
                const source = existingV2
                  ? null
                  : await createPlanAgentTaskLaunchSource(
                      _db,
                      candidate.projectId,
                      candidate.taskId,
                    );
                const receiptV2 =
                  existingV2 ??
                  (await acceptVersionedServerTaskLaunch(
                    _db,
                    source!,
                    {
                      taskId: candidate.taskId,
                      agentId: spec.agentId,
                      workspace: source!.snapshot.agentWorkspace!,
                      ...(spec.runnerOverride
                        ? { runnerId: spec.runnerOverride }
                        : {}),
                    },
                    key,
                  ));
                log.info(
                  {
                    eventId: event.id,
                    taskId: candidate.taskId,
                    intentId: receiptV2.requestId,
                    runId:
                      receiptV2.kind === "accepted" || receiptV2.kind === "bound"
                        ? receiptV2.runId
                        : null,
                    state: receiptV2.kind,
                  },
                  "[delegation.plan] as-plan agent child launch accepted (v2)",
                );
                continue;
              }
              const existing = await findServerTaskLaunch(
                _db,
                {
                  kind: "execution_plan",
                  id: candidate.taskId,
                  projectId: candidate.projectId,
                  taskId: candidate.taskId,
                },
                key,
              );
              const source = existing
                ? null
                : await createPlanAgentTaskLaunchSource(
                    _db,
                    candidate.projectId,
                    candidate.taskId,
                  );
              const receipt =
                existing ??
                (await acceptServerTaskLaunch(
                  _db,
                  source!,
                  await serverTaskLaunchRequest(_db, source!, {
                    taskId: candidate.taskId,
                    agentId: spec.agentId,
                    workspace: source!.snapshot.agentWorkspace!,
                    ...(spec.runnerOverride
                      ? { runnerId: spec.runnerOverride }
                      : {}),
                  }),
                  key,
                ));

              log.info(
                {
                  eventId: event.id,
                  taskId: candidate.taskId,
                  intentId: receipt.intentId,
                  runId: receipt.runId,
                  state: receipt.state,
                },
                "[delegation.plan] as-plan agent child launch accepted",
              );
              continue;
            }
            const result = await launch({
              agentId: spec.agentId,
              ...(spec.nativeInput ? { nativeInput: spec.nativeInput } : {}),
              projectId: candidate.projectId,
              taskId: candidate.taskId,
              launchOverrideRunnerId: spec.runnerOverride ?? null,
              // M37 (ADR-100): honor the plan task's declared workspace axis.
              workspace: spec.workspace ?? null,
              // ADR-165: the THIRD creation edge. The spec records the NAME, so
              // this launch re-resolves it against the parent's PINNED revision
              // through the same resolver — which is why a profile removed from
              // a newer package revision still resolves here.
              resultContract: await resolveResultContractForDelegation(_db, {
                parentRunId,
                name: spec.resultProfile,
              }),
              parentRunId,
              rootRunId,
              launchMode: "auto",
              trigger: { source: "domain_event", eventId: null },
              db: _db,
            });

            if ("queued" in result) {
              log.info(
                {
                  eventId: event.id,
                  taskId: candidate.taskId,
                  intentId: result.receipt.intentId,
                  runId: result.receipt.runId,
                  state: result.receipt.state,
                },
                "[delegation.plan] operational source returned a durable launch receipt",
              );
              continue;
            }
            if ("deduped" in result) {
              log.debug(
                { eventId: event.id, taskId: candidate.taskId },
                "auto-launch: trigger already claimed — dedup",
              );
            } else {
              log.info(
                {
                  eventId: event.id,
                  taskId: candidate.taskId,
                  agentId: spec.agentId,
                  runId: result.runId,
                  status: result.status,
                },
                "auto-launch: as-plan dependent launched",
              );
            }
          } catch (err) {
            // Idempotent contract: one bad task is logged, never thrown — a
            // throw would redeliver (and re-attempt) the whole window forever.
            log.warn(
              {
                eventId: event.id,
                taskId: candidate.taskId,
                code: isMaisterError(err) ? err.code : "UNKNOWN",
                err: err instanceof Error ? err.message : String(err),
              },
              "auto-launch: candidate launch refused",
            );

            if (isTerminalLaunchRefusal(err)) {
              const refusal = err as MaisterError;

              await noteAsPlanRefusal(_db, candidate, {
                code: refusal.code,
                message: refusal.message,
              }).catch((noteErr: unknown) =>
                log.error(
                  {
                    eventId: event.id,
                    taskId: candidate.taskId,
                    err:
                      noteErr instanceof Error
                        ? noteErr.message
                        : String(noteErr),
                  },
                  "auto-launch: refusal note failed",
                ),
              );
            }
          }
        }
      }
    },
  };
}

export const autoLaunchRunPlanConsumer = buildAutoLaunchRunPlanConsumer();
