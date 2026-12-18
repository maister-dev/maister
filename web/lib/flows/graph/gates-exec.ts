import "server-only";

import type { AcpContextFailureReason } from "../../../../runtime/acp-context-failure";

import type { GateDef } from "@/lib/config.schema";
import type { ArtifactKind, GateResult, GateVerdict } from "@/lib/db/schema";
import type { ExecutionFlowContext as FlowContext } from "../types";
import type { AgentExecution } from "../runner-agent";
import type { CompiledNode } from "./compile";
import type { Db, LoadedRepositoryRun as LoadedRun } from "./runner-core";
import type { RestrictionPathSet } from "./mutation-check";
import type { FlowDriverClaim } from "./driver-claim";

import { createHash } from "node:crypto";

import { eq } from "drizzle-orm";
import pino from "pino";

import {
  bindExecution,
  reattachGatePrompt,
  runAgentStep,
} from "../runner-agent";
import { runCliStep } from "../runner-cli";
import {
  FlowWorkloadContinuationPending,
  flowWorkloadTarget,
} from "../addressed-workload";
import { gateWorkloadDeclarationId } from "../addressed-workload-input";

import { isFlowDriverClaimLost } from "./driver-claim";
import { loadGateCrashRecoveryWitness } from "./gate-crash-recovery";
import { closeAppliedFlowPromptSession } from "./prompt-session-cleanup";
import { hasPendingFlowPermission } from "./prompt-permission";
import {
  failStaleArtifactsForDef,
  getCurrentArtifact,
  recordCurrentArtifact,
  recordSkippedArtifact,
} from "./artifact-store";
import {
  createGateResult,
  getGateResultsForNodeAttempt,
  markGateFailed,
  markGatePassed,
  markGateSkipped,
} from "./gate-store";
import {
  evaluateMutationAssertions,
  readNodeStartHead,
  resolveDiffRange,
  runDirPath,
  touchedPaths,
} from "./mutation-check";
import {
  isEffectivelyBlockingGate,
  isPolicySkippedGate,
} from "./readiness-core";
import {
  FlowPromptContinuationPending,
  getOrCreateGateEvaluation,
} from "./prompt-owner";

import { ensureSubstepRunSession } from "@/lib/runs/substep-session";
import {
  mergeRunnerAdapterLaunch,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { readAddressedWorkspaceReviewSnapshot } from "@/lib/execution-host/workspace-review";
import { verifiedAttemptCheckpoint } from "@/lib/execution-host/workspace-checkpoint";
import { requireFlowWorktree } from "@/lib/execution-host/legacy-workspace";
import { createExecutionHosts, isFencedError } from "@/lib/execution-host";
import { gateResults } from "@/lib/db/schema";
import { PromptOwnerInvariantError } from "@/lib/execution-host/prompt-owners";
import { logExecPolicyAction } from "@/lib/runs/exec-policy-audit";
import {
  checksFromSnapshot,
  type CheckStrictness,
} from "@/lib/runs/execution-policy";

export { calibrateVerdict, isPassVerdict, parseVerdict } from "./gate-verdict";

const log = pino({
  name: "flow-gates-exec",
  level: process.env.LOG_LEVEL ?? "info",
});

const VERDICT_EVIDENCE_CAP = 2000;

export type GateRunContext = {
  runtimeRoot: string;
  worktreePath: string | undefined;
  rootDb?: Db;
  execution?: AgentExecution;
  bindExecution?: () => Promise<AgentExecution>;
  flowDriverClaim?: FlowDriverClaim;
  signal?: AbortSignal;
  // M29 (ADR-074, D-C2): the node's resolved restriction path sets for
  // must_not_touch; undefined when the node declares no restrictions.
  restrictionPaths?: RestrictionPathSet[];
  workspaceCheckpointRef?: string | null;
  db: Db;
};

export type GateRunResult = {
  // true if no blocking gate failed (the node may proceed to finish).
  ok: boolean;
  blockingFailedGateId?: string;
  blockingFailureReason?: AcpContextFailureReason;
  // ADR-166 E-EH-11: a gate's agent turn came back `assignment_fenced` — a
  // newer driver generation owns the run. No verdict was recorded; the caller
  // MUST yield without writing node or run state.
  fenced?: boolean;
  // M38 (ADR-103): the calibrated verdict surfaced by the verdict-producing gate
  // (ai_judgment/skill_check). Present only for a node declaring
  // `decide:{from:verdict}`, where the engine treats that gate as routing-input
  // (it does NOT hard-fail the node) and feeds this verdict to the decide table.
  verdict?: GateVerdict;
};

function summarize(s: string | null | undefined): string {
  if (!s) return "";

  return s.length <= VERDICT_EVIDENCE_CAP
    ? s
    : s.slice(0, VERDICT_EVIDENCE_CAP);
}

// Run one node's `pre_finish.gates` in declared order. A re-entry consumes
// decisions recorded on this attempt. A blocking failure aborts node finish;
// an advisory failure records evidence and lets the node continue. (ADR-028)
export async function runNodeGates(
  node: CompiledNode,
  nodeAttemptId: string,
  loaded: LoadedRun,
  context: FlowContext,
  ctx: GateRunContext,
): Promise<GateRunResult> {
  let blockingFailedGateId: string | undefined;
  let blockingFailureReason: AcpContextFailureReason | undefined;
  let routingFailureReason: AcpContextFailureReason | undefined;
  // M38 (ADR-103): when the node routes on a verdict, the verdict-producing gate
  // is routing-input — it never sets blockingFailedGateId, and its calibrated
  // verdict is surfaced to the caller for the `decide` table.
  const verdictRouting = node.decide?.from === "verdict";
  let routedVerdict: GateVerdict | undefined;

  // Execution-policy check-strictness (axis A3): advisory/skip relax the
  // non-review check gates so a failed one no longer aborts the node finish.
  // The judge→rework loop (ai_judgment/human_review) is never relaxed here.
  // Fail-closed to strict on a null/malformed snapshot.
  const checks = checksFromSnapshot(loaded.run.executionPolicy ?? null);
  const crashRecovery = await loadGateCrashRecoveryWitness(ctx.db, {
    runId: loaded.run.id,
    nodeId: node.id,
    assignmentId: loaded.run.executionAssignmentId,
  });
  const inheritedGateRows: GateResult[] =
    crashRecovery?.continuationAttempt?.id === nodeAttemptId
      ? await ctx.db
          .select()
          .from(gateResults)
          .where(eq(gateResults.nodeAttemptId, crashRecovery.sourceAttempt.id))
      : [];
  let beforeCrashedGate = inheritedGateRows.length > 0;
  const existingRows = await getGateResultsForNodeAttempt(
    nodeAttemptId,
    ctx.db,
  );
  const latestByGate = new Map(existingRows.map((row) => [row.gateId, row]));

  for (const gate of node.gates) {
    const verdictSink: GatePromptEvidence = {};
    let status: Awaited<ReturnType<typeof runOneGate>>;

    if (gate.id === crashRecovery?.evaluation.gateId) beforeCrashedGate = false;

    try {
      if (beforeCrashedGate) {
        const matching = inheritedGateRows.filter(
          (row) => row.gateId === gate.id,
        );

        if (matching.length !== 1)
          throw new PromptOwnerInvariantError(
            "gate_crash_recovery_prefix_missing",
          );
        const prior = matching[0];

        if (
          prior.status !== "passed" &&
          prior.status !== "failed" &&
          prior.status !== "skipped" &&
          prior.status !== "overridden"
        )
          throw new PromptOwnerInvariantError(
            "gate_crash_recovery_prefix_open",
          );
        verdictSink.errorReason = prior.promptFailureReason ?? undefined;
        status = prior.status === "overridden" ? "passed" : prior.status;
        if (prior.verdict && prior.verdict.verdict !== "unparseable")
          verdictSink.verdict = prior.verdict;
      } else {
        status = await runOneGate(
          gate,
          node,
          nodeAttemptId,
          loaded,
          context,
          ctx,
          checks,
          latestByGate.get(gate.id),
          verdictSink,
        );
      }
    } catch (error) {
      if (isFencedError(error)) return { ok: false, fenced: true };
      throw error;
    }

    if (status === "fenced") return { ok: false, fenced: true };

    const isVerdictGate =
      gate.kind === "ai_judgment" || gate.kind === "skill_check";

    if (verdictRouting && isVerdictGate)
      routingFailureReason = verdictSink.errorReason;
    if (verdictRouting && isVerdictGate && verdictSink.verdict !== undefined) {
      routedVerdict = verdictSink.verdict;
    }

    log.info(
      {
        runId: loaded.run.id,
        nodeId: node.id,
        gateId: gate.id,
        kind: gate.kind,
        mode: gate.mode,
        status,
        inherited: beforeCrashedGate,
      },
      "gate executed",
    );

    const effectiveBlocking = isEffectivelyBlockingGate(
      checks,
      gate.kind,
      gate.mode,
    );

    // An author-`blocking` non-review check gate that policy relaxed is recorded
    // for audit but does not block the node finish — surface it through the
    // exec-policy audit boundary.
    if (gate.mode === "blocking" && !effectiveBlocking) {
      logExecPolicyAction({
        runId: loaded.run.id,
        kind: "check_downgraded",
        detail: {
          nodeId: node.id,
          gateId: gate.id,
          kind: gate.kind,
          from: "blocking",
          to: checks,
          status,
        },
      });
    }

    // M38: a verdict-producing gate on a `decide:{from:verdict}` node is
    // routing-input — its (possibly low-confidence) verdict drives the decide
    // table, so it MUST NOT abort the node finish. The decide table owns the
    // approve/review/rework decision; the verdict is surfaced above.
    //
    // BUT only when it actually PRODUCED a verdict. A failed routing-input gate
    // (no prompt, or unparseable agent output) surfaced none — `routedVerdict`
    // stays undefined, so `computeDecideOutcome` would fall through to the
    // decide `default` branch and let a broken producer drive business routing
    // (e.g. an approve/promote default). With no verdict there is nothing to
    // route on, so fail closed: a failed routing-input gate is a blocking gate
    // failure (the node Fails) exactly like any other unproducible blocking gate.
    const routingInputWithVerdict =
      verdictRouting && isVerdictGate && verdictSink.verdict !== undefined;

    if (
      effectiveBlocking &&
      status === "failed" &&
      !blockingFailedGateId &&
      !routingInputWithVerdict
    ) {
      blockingFailedGateId = gate.id;
      blockingFailureReason = verdictSink.errorReason;
      // Keep running the remaining gates so all verdicts are recorded for the
      // attempt, but the node will not finish (caller aborts).
    }
  }

  // M38 (ADR-103) fail-closed invariant: a `decide:{from:verdict}` node MUST
  // surface a verdict to route on. If the gate loop produced none, there is
  // nothing to route on and `computeDecideOutcome` would fall through to the
  // decide `default` branch (often an approve/promote) — a broken/relaxed
  // producer driving business routing. The per-gate guard above only fires for
  // an effectively-blocking gate, so on its own it misses a verdict gate that is
  // `advisory`, downgraded by execution-policy check-strictness, or skipped
  // entirely (a blocking `skill_check` under checks=advisory/skip). Close every
  // no-verdict vector here uniformly: fail the node closed, exactly as the
  // blocking path does. (verifyDecideAndOnMismatch guarantees exactly one
  // verdict gate on a from:verdict node, so this find is always defined.)
  if (verdictRouting && routedVerdict === undefined && !blockingFailedGateId) {
    blockingFailureReason = routingFailureReason;
    blockingFailedGateId = node.gates.find(
      (g) => g.kind === "ai_judgment" || g.kind === "skill_check",
    )?.id;
  }

  return {
    ok: blockingFailedGateId === undefined,
    blockingFailedGateId,
    ...(blockingFailureReason ? { blockingFailureReason } : {}),
    verdict: routedVerdict,
  };
}

// A gate's render/exec (renderStrict inside runCliStep/runAgentStep, or the step
// itself) can throw a MaisterError — e.g. an unguarded `{{ artifacts.x.content }}`
// referencing an artifact that has no `current` row or whose payload is gone
// (ADR-120, Codex finding). The `gate_results` row is created `running` BEFORE the
// render; without this guard the throw escapes `runOneGate`, leaves the row stuck
// `running`, and fails the run through the top-level catch (misleading recovery /
// readiness). Convert a known domain throw into a CONTROLLED failed gate (which
// `runNodeGates` then routes by blocking/advisory mode); rethrow anything
// unexpected. Returns `null` to signal the caller to `return "failed"`.
async function runGateStepGuarded<T>(
  gateResultId: string,
  db: Db,
  run: () => Promise<T>,
): Promise<T | null> {
  try {
    return await run();
  } catch (err) {
    if (
      !isMaisterError(err) ||
      isFencedError(err) ||
      isFlowDriverClaimLost(err) ||
      err instanceof FlowPromptContinuationPending ||
      err instanceof FlowWorkloadContinuationPending
    )
      throw err;

    await markGateFailed(
      gateResultId,
      {
        verdict: "fail",
        reasons: [`gate render/exec failed: ${err.message}`],
      },
      db,
    );

    return null;
  }
}

type GatePromptEvidence = {
  verdict?: GateVerdict;
  errorReason?: AcpContextFailureReason;
};

async function runOneGate(
  gate: GateDef,
  node: CompiledNode,
  nodeAttemptId: string,
  loaded: LoadedRun,
  context: FlowContext,
  ctx: GateRunContext,
  checks: CheckStrictness,
  previous: GateResult | undefined,
  // M38 (ADR-103): a mutable sink the ai_judgment/skill_check arm writes the
  // parsed verdict into, so `runNodeGates` can surface it for a `decide` table
  // WITHOUT a gate_results re-read. Undefined for callers that don't route.
  verdictSink?: GatePromptEvidence,
): Promise<"passed" | "failed" | "skipped" | "pending" | "fenced"> {
  const base = {
    runId: loaded.run.id,
    nodeAttemptId,
    gateId: gate.id,
    kind: gate.kind,
    mode: gate.mode,
    // createGateResult persists this to gate_results.input_artifact_refs — the
    // key MUST be inputArtifactRefs (a variable spread bypasses TS excess-prop
    // checks, so a wrong key would be silently dropped).
    inputArtifactRefs: gate.inputArtifacts,
    staleFrom: gate.staleFrom,
    db: ctx.db,
  };
  const policySkipped = isPolicySkippedGate(checks, gate.kind);
  const awaitsExternalReport = gate.kind === "external_check" && !policySkipped;
  const ownsPrompt =
    !policySkipped &&
    (gate.kind === "ai_judgment" || gate.kind === "skill_check");

  // Prompt gates also reconcile outstanding permission delivery, even when
  // their verdict has already been recorded.
  if (!ownsPrompt && previous) {
    // External reports govern readiness; traversal only registers the check.
    const savedStatus = awaitsExternalReport ? "pending" : previous.status;

    if (savedStatus !== "running" && savedStatus !== "stale") {
      log.debug(
        {
          runId: base.runId,
          nodeAttemptId,
          gateId: gate.id,
          gateResultId: previous.id,
          status: previous.status,
        },
        "reused gate result for the current attempt",
      );

      return savedStatus === "overridden" ? "passed" : savedStatus;
    }
  }

  const startEvaluation = async (): Promise<string> =>
    previous?.status === "running"
      ? previous.id
      : (await createGateResult(base)).id;

  // Execution-policy check-strictness `skip` (axis A3): a non-review check gate
  // is not evaluated. Record it `skipped` (never silently absent — same
  // discipline as the human_review/default arms) so the evidence graph shows
  // the policy decision.
  if (policySkipped) {
    const id = await startEvaluation();

    await markGateSkipped(
      id,
      {
        verdict: "skipped",
        reasons: ["execution policy checks=skip: gate not evaluated"],
      },
      ctx.db,
    );

    return "skipped";
  }

  const common = {
    resultContract: loaded.run.resultContract,
    knowledgeAccess: loaded.run.knowledgeAccess,
    runtimeRoot: ctx.runtimeRoot,
    projectSlug: loaded.projectSlug,
    runId: loaded.run.id,
    stepId: gate.id,
    // A gate spawns its own isolated session while the node's session is still
    // live (parked, or checkpointed awaiting the next node), so it carries its
    // own logical identity instead of claiming the run's. Stable per gate: a
    // permission resume respawns THIS session and must rebind the same row.
    sessionName: `gate-${gate.id}`,
    context,
  };

  switch (gate.kind) {
    case "command_check": {
      const id = await startEvaluation();

      if (!gate.command) {
        await markGateFailed(
          id,
          {
            verdict: "fail",
            reasons: ["command_check gate declares no command"],
          },
          ctx.db,
        );

        return "failed";
      }

      // Capture the narrowed value — the closure below would otherwise widen
      // `gate.command` back to `string | undefined`.
      const command = gate.command;
      const res = await runGateStepGuarded(id, ctx.db, () =>
        runCliStep(
          { id: gate.id, type: "cli", command },
          {
            ...common,
            ...(ctx.worktreePath
              ? { worktreePath: ctx.worktreePath }
              : {
                  workload: flowWorkloadTarget(
                    ctx.rootDb,
                    ctx.flowDriverClaim,
                    loaded.run.executionAssignmentId,
                    {
                      declarationId: gateWorkloadDeclarationId(
                        node.id,
                        gate.id,
                      ),
                      operationKey: `gate:${id}`,
                      workload: "check",
                    },
                  ),
                }),
            ...(ctx.flowDriverClaim && ctx.signal
              ? { driver: { claim: ctx.flowDriverClaim, signal: ctx.signal } }
              : {}),
          },
        ),
      );

      if (res === null) return "failed";

      if (res.ok) {
        await markGatePassed(
          id,
          { verdict: "pass", reasons: [summarize(res.stdout)] },
          ctx.db,
        );

        return "passed";
      }

      await markGateFailed(
        id,
        {
          verdict: "fail",
          confidence: 1,
          reasons: [summarize(res.stdout)],
          recommendedAction: "fix and rerun",
        },
        ctx.db,
      );

      return "failed";
    }

    case "ai_judgment":
    case "skill_check": {
      const evaluation = await getOrCreateGateEvaluation(ctx.db, {
        runId: loaded.run.id,
        nodeAttemptId,
        gate,
      });
      const { id } = evaluation;

      if (["passed", "failed", "overridden"].includes(evaluation.status)) {
        if (evaluation.commandId && evaluation.status !== "overridden") {
          const execution =
            ctx.execution ??
            (ctx.bindExecution
              ? await ctx.bindExecution()
              : await bindExecution(
                  createExecutionHosts({ db: ctx.db }),
                  loaded.run.id,
                ));

          if (
            await hasPendingFlowPermission(
              ctx.db,
              loaded.run.id,
              evaluation.commandId,
            )
          ) {
            const reattached = await reattachGatePrompt(
              {
                db: ctx.db,
                runId: loaded.run.id,
                stepId: gate.id,
                resultContract: loaded.run.resultContract,
                knowledgeAccess: loaded.run.knowledgeAccess,
                signal: ctx.signal,
              },
              {
                variant: gate.kind === "skill_check" ? "gate_skill" : "gate_ai",
                nodeAttemptId,
                gateId: gate.id,
                evaluationId: id,
                promptOrdinal: evaluation.promptOrdinal,
              },
              execution,
            );

            if (!reattached)
              throw new PromptOwnerInvariantError(
                "gate_permission_command_missing",
              );
          } else {
            await closeAppliedFlowPromptSession(
              ctx.db,
              execution.client,
              evaluation.commandId,
            );
          }
        }
        if (
          evaluation.verdict &&
          evaluation.verdict.verdict !== "unparseable" &&
          verdictSink
        )
          verdictSink.verdict = evaluation.verdict;

        if (verdictSink)
          verdictSink.errorReason = evaluation.promptFailureReason ?? undefined;

        return evaluation.status === "failed" ? "failed" : "passed";
      }
      // skill_check runs a slash command (best-effort, no capability scoping —
      // TODO(M14)); ai_judgment runs a free prompt. Both default to a fresh
      // session for an isolated verdict (~$0.28 cache-creation cost, M0).
      // In-flight permissions retain this evaluation and command; only the
      // applied full verdict may close the gate after delivery is resolved.
      const prompt =
        gate.kind === "skill_check"
          ? (gate.command ?? (gate.skill ? `/${gate.skill}` : ""))
          : (gate.prompt ?? "");

      if (!prompt) {
        await markGateFailed(
          id,
          {
            verdict: "fail",
            reasons: [`${gate.kind} gate declares no prompt/skill`],
          },
          ctx.db,
        );

        return "failed";
      }

      // This gate spawns its own session on the run's default runner (the
      // `loaded.executor` handed to runAgentStep below). Seed its row before
      // the create ack, which would otherwise insert it with every runner
      // column NULL (lib/runs/substep-session.ts). `runnerId` is deliberately
      // omitted: this snapshot is the stored one, and its platform runner may
      // since have been deleted.
      await ensureSubstepRunSession({
        db: ctx.db,
        runId: loaded.run.id,
        sessionName: common.sessionName,
        snapshot: loaded.runner,
        // The gate inherits the run's default runner rather than resolving one
        // of its own, which is exactly what this tier names.
        runnerResolutionTier: "runDefault",
        resolutionSource: `gate:${gate.id}`,
      });

      const res = await runGateStepGuarded(id, ctx.db, () =>
        runAgentStep(
          { id: gate.id, type: "agent", mode: "new-session", prompt },
          {
            ...common,
            worktreePath: ctx.worktreePath,
            scheduledRequestSnapshot: loaded.run.scheduledRequestSnapshot,
            nodeAttemptId,
            promptOwner: {
              variant: gate.kind === "skill_check" ? "gate_skill" : "gate_ai",
              nodeAttemptId,
              gateId: gate.id,
              evaluationId: id,
              promptOrdinal: evaluation.promptOrdinal,
            },
            resumeSessionId: evaluation.permissionResume?.resumeSessionId,
            bindExecution: ctx.bindExecution,
            // Thread the caller's db — runner-agent's event-consumer seam must
            // never fall back to env getDb() (a different connection).
            db: ctx.db,
            flowDriverClaim: ctx.flowDriverClaim,
            signal: ctx.signal,
            executor: {
              id: loaded.executor.id,
              agent: loaded.executor.agent,
              model: loaded.executor.model,
              env: (loaded.executor.env ?? undefined) as
                Record<string, string> | undefined,
            },
            // The executor is legacy display/compatibility metadata. The
            // supervisor applies the configured model and provider only from
            // the versioned runner launch intent. Omitting it makes adapters
            // fall back to their own current default, which can be unavailable
            // for the run's authentication mode.
            runner: runnerSupervisorInput({ snapshot: loaded.runner }),
            adapterLaunch: mergeRunnerAdapterLaunch(loaded.runner),
          },
          ctx.execution,
        ),
      );

      if (res === null) return "failed";
      // The `running` row stays as-is: a superseded driver records no verdict.
      if (res.fenced) return "fenced";

      const [applied] = await ctx.db
        .select()
        .from(gateResults)
        .where(eq(gateResults.id, id))
        .limit(1);

      if (
        !applied ||
        (applied.status !== "passed" && applied.status !== "failed")
      )
        throw new PromptOwnerInvariantError("gate_result_not_applied");
      if (
        applied.verdict &&
        applied.verdict.verdict !== "unparseable" &&
        verdictSink
      )
        verdictSink.verdict = applied.verdict;

      if (verdictSink)
        verdictSink.errorReason = applied.promptFailureReason ?? undefined;

      return applied.status;
    }

    case "artifact_required": {
      const id = await startEvaluation();
      const requiredIds = gate.inputArtifacts ?? [];
      const outputRef = gate.output?.id ?? undefined;

      // Verify every declared input artifact exists with validity='current'.
      let allPresent = true;
      const missingOrStale: string[] = [];

      for (const defId of requiredIds) {
        const artifact = await getCurrentArtifact(loaded.run.id, defId, ctx.db);

        if (!artifact) {
          allPresent = false;
          missingOrStale.push(defId);
        }
      }

      if (allPresent) {
        // M29 (ADR-074): mutation assertions evaluate AFTER the input-presence
        // check; gates without assertions take the unchanged path below.
        if (
          gate.must_touch !== undefined ||
          gate.must_not_touch !== undefined
        ) {
          return runMutationAssertionGate(
            gate,
            node,
            nodeAttemptId,
            loaded,
            ctx,
            id,
            `all ${requiredIds.length} required artifact(s) present and current`,
          );
        }

        // Back-ref BEFORE the terminal transition (same crash-window rule as
        // runMutationAssertionGate): a death here leaves the gate `running`
        // for re-execution instead of a terminal row missing the back-ref.
        if (outputRef) {
          const { gateResults } = schemaModule as unknown as Record<
            string,
            any
          >;

          await ctx.db
            .update(gateResults)
            .set({ outputArtifactRef: outputRef })
            .where(eq(gateResults.id, id));

          log.debug(
            { gateId: gate.id, gateResultId: id, outputArtifactRef: outputRef },
            "gate output back-ref recorded",
          );
        }

        await markGatePassed(
          id,
          {
            verdict: "pass",
            reasons: [
              `all ${requiredIds.length} required artifact(s) present and current`,
            ],
          },
          ctx.db,
        );

        return "passed";
      }

      // FSM stale → failed: a BLOCKING gate's required input is unavailable —
      // mark any stale row of each missing def failed so the evidence graph
      // shows the unmet dependency explicitly. A later rework re-produces and
      // supersedes it, so recovery is unaffected.
      if (gate.mode === "blocking") {
        for (const defId of missingOrStale) {
          await failStaleArtifactsForDef(loaded.run.id, defId, ctx.db);
        }
      }

      await markGateFailed(
        id,
        {
          verdict: "fail",
          reasons: [
            `missing or stale artifact(s): ${missingOrStale.join(", ")}`,
          ],
        },
        ctx.db,
      );

      return "failed";
    }

    case "external_check": {
      // Needs the M16 operations API for CI/external systems to report. Left
      // pending (not terminal); M11a has no ingestion endpoint.
      await createGateResult({ ...base, status: "pending" });
      log.warn(
        { runId: loaded.run.id, gateId: gate.id },
        "external_check gate pending — ops ingestion API lands in M16 (TODO(M16))",
      );

      return "pending";
    }

    case "human_review": {
      // The human decision is captured at the node's finish.human review HITL
      // (Phase 5), not as a pre_finish gate. Record skipped so it is never
      // silently treated as passed.
      await markGateSkipped(
        await startEvaluation(),
        {
          verdict: "deferred",
          reasons: ["human_review handled at node finish (Phase 5)"],
        },
        ctx.db,
      );
      log.warn(
        { runId: loaded.run.id, gateId: gate.id, nodeId: node.id },
        "human_review pre_finish gate deferred to node finish review (Phase 5)",
      );

      return "skipped";
    }

    default: {
      // FSM (none) → skipped: an unknown/unsupported gate kind cannot be
      // evaluated. If it declares an output artifact, surface that output as
      // explicitly `skipped` rather than silently absent (forward-compat for
      // gate kinds a future engine introduces).
      const out = gate.output as
        { id?: string; kind?: ArtifactKind } | undefined;

      if (out?.id) {
        await recordSkippedArtifact(
          {
            runId: loaded.run.id,
            nodeAttemptId,
            nodeId: node.id,
            artifactDefId: out.id,
            kind: out.kind ?? "generic_file",
          },
          ctx.db,
        );
      }
      await markGateSkipped(await startEvaluation(), undefined, ctx.db);

      return "skipped";
    }
  }
}

type MutationEvidence = Pick<
  Parameters<typeof evaluateMutationAssertions>[0],
  | "nodeTouched"
  | "cumulativeTouched"
  | "basis"
  | "nodeRange"
  | "cumulativeRange"
  | "evaluated"
>;

async function addressedMutationEvidence(
  gate: GateDef,
  node: CompiledNode,
  loaded: LoadedRun,
  ctx: GateRunContext,
): Promise<MutationEvidence> {
  const { workspace } = loaded;
  const { baseCommit } = workspace;
  const signal = ctx.signal ?? AbortSignal.timeout(12_000);
  if (ctx.workspaceCheckpointRef && baseCommit) {
    try {
      const input = { db: ctx.rootDb ?? ctx.db, workspace, signal };
      const { id: checkpointId, ref } = await verifiedAttemptCheckpoint(input.db, loaded.run.id, node.id);
      if (ref !== ctx.workspaceCheckpointRef)
        throw new MaisterError("PRECONDITION", "Mutation gate checkpoint does not belong to the node", {
          details: { reason: "workspace_checkpoint_unknown" },
        });
      const [snapshot, cumulative] = await Promise.all([
        readAddressedWorkspaceReviewSnapshot({
          ...input,
          range: { checkpointId },
        }),
        gate.must_not_touch
          ? readAddressedWorkspaceReviewSnapshot({
              ...input,
              range: { base: baseCommit },
            })
          : null,
      ]);
      const touched = (files: typeof snapshot.files): string[] =>
        files.flatMap(({ path, oldPath }) =>
          oldPath ? [oldPath, path] : [path],
        );

      return {
        basis: "node",
        nodeRange: { base: snapshot.baseCommit, head: snapshot.worktreeTree },
        cumulativeRange: cumulative
          ? { base: cumulative.baseCommit, head: cumulative.worktreeTree }
          : undefined,
        nodeTouched: touched(snapshot.files),
        cumulativeTouched: cumulative ? touched(cumulative.files) : [],
        evaluated:
          cumulative === null ||
          cumulative.worktreeTree === snapshot.worktreeTree,
      };
    } catch (error) {
      signal.throwIfAborted();
      if (!isMaisterError(error)) throw error;
      log.warn(
        {
          runId: loaded.run.id,
          nodeId: node.id,
          gateId: gate.id,
          code: error.code,
        },
        "addressed-mutation-evidence-unavailable",
      );
    }
  }

  return {
    basis: "node",
    nodeRange: { base: "", head: "" },
    nodeTouched: [],
    cumulativeTouched: [],
    evaluated: false,
  };
}

async function legacyMutationEvidence(
  gate: GateDef,
  node: CompiledNode,
  loaded: LoadedRun,
  ctx: GateRunContext,
): Promise<MutationEvidence> {
  const branch = loaded.workspace.branch;
  const worktreePath = requireFlowWorktree(ctx.worktreePath);
  // Cumulative range (merge-base vs main → head SHA) — shared resolution with
  // the diff artifact (byte-identical fallbacks, D-C3).
  const cumulative = await resolveDiffRange({
    worktreePath,
    branch,
  });

  const runDir = runDirPath(ctx.runtimeRoot, loaded.projectSlug, loaded.run.id);
  const startHead = await readNodeStartHead(runDir, node.id);
  const basis =
    startHead !== null ? ("node" as const) : ("cumulative-fallback" as const);
  const nodeBase = startHead ?? cumulative.base;

  let evaluated = cumulative.evaluated;
  let nodeTouched: string[] = [];
  let cumulativeTouched: string[] = [];

  if (evaluated) {
    try {
      nodeTouched = await touchedPaths(worktreePath, nodeBase, cumulative.head);
      cumulativeTouched =
        gate.must_not_touch === undefined
          ? []
          : basis === "node"
            ? await touchedPaths(worktreePath, cumulative.base, cumulative.head)
            : nodeTouched;
    } catch (err) {
      // Refs resolved but the diff failed — a sensor that cannot sense must
      // not pass (D-C3): same handling as git-unavailable.
      evaluated = false;
      log.warn(
        {
          runId: loaded.run.id,
          gateId: gate.id,
          nodeId: node.id,
          err: (err as Error).message,
        },
        "git diff failed — mutation assertions not evaluated",
      );
    }
  }

  return {
    nodeTouched,
    cumulativeTouched,
    basis,
    nodeRange: { base: nodeBase, head: cumulative.head },
    cumulativeRange: { base: cumulative.base, head: cumulative.head },
    evaluated,
  };
}

/** ADR-247 (T15): read node-scoped changed paths for explicit `output.changes` evaluation. */
export async function readNodeChangedPaths(args: {
  node: CompiledNode;
  loaded: LoadedRun;
  ctx: GateRunContext;
}): Promise<{ evaluated: boolean; nodeTouched: string[] }> {
  const syntheticGate = { id: "output_changes" } as GateDef;
  const evidence =
    args.loaded.workspace.ownershipKind === "host_owned"
      ? await addressedMutationEvidence(
          syntheticGate,
          args.node,
          args.loaded,
          args.ctx,
        )
      : await legacyMutationEvidence(
          syntheticGate,
          args.node,
          args.loaded,
          args.ctx,
        );

  return {
    evaluated: evidence.evaluated,
    nodeTouched: evidence.nodeTouched,
  };
}

// Record the report before settling the existing gate so an interrupted write can resume.
async function runMutationAssertionGate(
  gate: GateDef,
  node: CompiledNode,
  nodeAttemptId: string,
  loaded: LoadedRun,
  ctx: GateRunContext,
  gateResultId: string,
  presenceReason: string,
): Promise<"passed" | "failed"> {
  const evidence =
    loaded.workspace.ownershipKind === "host_owned"
      ? await addressedMutationEvidence(gate, node, loaded, ctx)
      : await legacyMutationEvidence(gate, node, loaded, ctx);
  const { pass, report } = evaluateMutationAssertions({
    ...evidence,
    mustTouch: gate.must_touch,
    mustNotTouch: gate.must_not_touch,
    restrictionSets: ctx.restrictionPaths,
  });

  // D-C4: record the report BEFORE the terminal gate transition. hash +
  // size_bytes get their first writer here; artifactDefId only when the gate
  // declares an output (its kind is schema-forced to mutation_report).
  const text = JSON.stringify(report);
  const declaredOutputId = gate.output?.id;

  await recordCurrentArtifact(
    {
      ...(declaredOutputId === undefined
        ? { id: `run:${nodeAttemptId}:mutation:${gate.id}` }
        : {}),
      runId: loaded.run.id,
      nodeAttemptId,
      nodeId: node.id,
      artifactDefId: declaredOutputId ?? null,
      kind: "mutation_report",
      producer: "gate",
      locator: { kind: "inline", text },
      hash: createHash("sha256").update(text).digest("hex"),
      sizeBytes: Buffer.byteLength(text, "utf8"),
      validity: "current",
    },
    ctx.db,
  );

  // Back-ref BEFORE the terminal transition, same crash-window shape as the
  // report itself: a death here leaves the gate `running` and re-execution
  // re-sets it; written after the transition, a crash in between would leave
  // a terminal gate permanently missing the back-ref.
  if (declaredOutputId !== undefined) {
    const { gateResults } = schemaModule as unknown as Record<string, any>;

    await ctx.db
      .update(gateResults)
      .set({ outputArtifactRef: declaredOutputId })
      .where(eq(gateResults.id, gateResultId));

    log.debug(
      { gateId: gate.id, gateResultId, outputArtifactRef: declaredOutputId },
      "mutation gate output back-ref recorded",
    );
  }

  log.info(
    {
      runId: loaded.run.id,
      gateId: gate.id,
      nodeId: node.id,
      touched: report.touched.length,
      violations: report.violations,
      evaluated: report.evaluated,
    },
    "mutation report",
  );

  if (pass) {
    await markGatePassed(
      gateResultId,
      {
        verdict: "pass",
        reasons: [presenceReason, "mutation assertions passed"],
      },
      ctx.db,
    );
  } else {
    if (gate.mode === "advisory") {
      log.warn(
        {
          runId: loaded.run.id,
          gateId: gate.id,
          nodeId: node.id,
          violations: report.violations,
        },
        "advisory mutation assertion failed — node proceeds",
      );
    }

    await markGateFailed(
      gateResultId,
      {
        verdict: "fail",
        reasons: report.violations,
        payload: { assertionFailed: true },
      },
      ctx.db,
    );
  }

  return pass ? "passed" : "failed";
}
