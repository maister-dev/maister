import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { HitlDb } from "@/lib/services/hitl/types";
import type { FormSettings, SessionPolicy } from "@/lib/config.schema";
import type { MaisterErrorCode } from "@/lib/errors";
import type pino from "pino";
import type { CompiledNode, FlowGraph } from "../compile";

import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import path from "node:path";

import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";

import {
  parsePlanReviewContract,
  type PlanReviewV1,
} from "../../plan-review-contract";
import { getCurrentArtifact, recordArtifact } from "../artifact-store";
import { resolveArtifactContent } from "../artifact-content";
import { flowFormConsumerKinds } from "../form-consumers";
import { markNodeNeedsInput } from "../ledger";
import { runDirPath } from "../mutation-check";
import { createPlanReviewDecisionRequests } from "../plan-review-decisions";
import {
  asError,
  isCompanyFlowRun,
  requireRepositoryFlowRun,
  type LoadedRun,
} from "../runner-core";
import {
  transitionFailureReason,
  transitionNodeId,
} from "../transition-target";
import { assertEvidenceReady } from "../evidence-readiness";

import {
  carryPlanReviewAnswers,
  countPlanReviewDecisionReworks,
  planReviewSettingsForNode,
} from "./graph-utils";
import {
  emitNeedsInputStreamEvent,
  emitProjectFlowWebhook,
  emitRunEscalated,
  FORM_SCHEMA_VERSION,
  graphDomainEventScope,
  graphLog,
  isRecord,
  type NodeResult,
  type PlanReviewParentHistory,
  type PlanReviewParentSchema,
  type RespondedHitl,
} from "./types";

import { createHitlAssignmentForRun } from "@/lib/assignments/service";
import { atomicWriteJson } from "@/lib/atomic";
import { readHitlFormSchemaDoc, validateFormSchemaVersion } from "@/lib/config";
import {
  workspacePolicySchema,
  type WorkspacePolicy,
} from "@/lib/config.schema";
import { hitlRequests, runs } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { formAnswerBindingProblem } from "@/lib/flows/artifact-validate";
import { nodeOutputMaxBytes } from "@/lib/instance-config";
import { autoResolveDirtyAtReview } from "@/lib/runs/dirty-resolution";
import { logExecPolicyAction } from "@/lib/runs/exec-policy-audit";
import {
  dirtyResolveFromSnapshot,
  humanGateFromSnapshot,
  onStuckFromSnapshot,
  resolveHumanGateDisposition,
} from "@/lib/runs/execution-policy";
import { createHitlRequest } from "@/lib/runs/hitl-create";
import {
  isMediaStructuredAsk,
  storeHumanAskForm,
} from "@/lib/services/agent-question-contract";
import {
  assertDataPlaneMediaAssignment,
  assertMediaQuestionAssignment,
  bindFormAuthorMedia,
} from "@/lib/services/structured-ask-media";
import { headCommit } from "@/lib/worktree";

export async function runInTransaction<T>(
  db: Db,
  fn: (tx: Db) => Promise<T>,
): Promise<T> {
  if (typeof db.transaction === "function") {
    return db.transaction(fn);
  }

  return fn(db);
}

async function writeNeedsInputAndPersistHitl(args: {
  db: Db;
  needsInputPath: string;
  payload: Record<string, unknown>;
  persist: (tx: Db) => Promise<void>;
  onCleanupError?: (err: unknown, cleanupErr: unknown) => void;
}): Promise<void> {
  await atomicWriteJson(args.needsInputPath, args.payload);

  try {
    await runInTransaction(args.db, args.persist);
  } catch (err) {
    await unlink(args.needsInputPath).catch((cleanupErr: unknown) => {
      args.onCleanupError?.(err, cleanupErr);
    });
    throw err;
  }
}

async function tryReadInputArtifact(
  inputPath: string,
): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(inputPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;

    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }

    throw new MaisterError(
      "CONFIG",
      `input artifact at ${inputPath} is not a JSON object`,
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (isMaisterError(err)) throw err;
    throw new MaisterError(
      "CONFIG",
      `failed to read input artifact at ${inputPath}: ${asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

// A2 (crashRetry=auto_retry) work-preserving recovery: when the SYNTHESIZED
// auto_retry policy exhausts its bound on a transient code, pause the run for a
// human INSTEAD of failing — the worktree (and all prior nodes' work) is kept.
// The failed node's attempt is marked NeedsInput so a resume RE-RUNS it
// (resumingThisNode → reusesCurrentAttempt); the human's Retry/Abandon arrives on
// an `infra_recovery` HITL. Honors the run's onStuck axis: escalate /
// ship_with_warning → an assigned HITL ("Needs you"); notify_only → a HITL with
// NO assignment (emit-and-don't-route). Always emits run.escalated.
export async function escalateAutoRetryExhaustion(args: {
  db: Db;
  loaded: LoadedRun;
  node: CompiledNode;
  code: MaisterErrorCode;
  nodeAttemptId: string;
  attemptNumber: number;
  runtimeRoot: string;
}): Promise<void> {
  const { db, loaded, node, code, nodeAttemptId, attemptNumber, runtimeRoot } =
    args;
  const runId = loaded.run.id;
  const onStuck = onStuckFromSnapshot(loaded.run.executionPolicy ?? null);
  const assign = onStuck !== "notify_only";
  const prompt = `Node "${node.id}" failed after ${attemptNumber} auto-retries (transient: ${code}). Retry once infrastructure has recovered, or abandon the run.`;
  const schema = {
    kind: "infra_recovery",
    code,
    attempts: attemptNumber,
    decisions: ["retry", "abandon"],
  };
  const needsInputPath = path.join(
    runDirPath(runtimeRoot, loaded.projectSlug, runId),
    "needs-input.json",
  );
  const hitlRequestId = randomUUID();

  await writeNeedsInputAndPersistHitl({
    db,
    needsInputPath,
    payload: {
      nodeId: node.id,
      kind: "infra_recovery",
      schema,
      prompt,
      requestedAt: new Date().toISOString(),
    },
    persist: async (tx: Db) => {
      await markNodeNeedsInput(nodeAttemptId, tx);
      await createHitlRequest(tx, {
        id: hitlRequestId,
        runId,
        stepId: node.id,
        kind: "infra_recovery",
        schema,
        prompt,
      });
      if (assign) {
        await createHitlAssignmentForRun({
          db: tx,
          runId,
          hitlRequestId,
          nodeId: node.id,
          actionKind: "infra_recovery",
          roleRefs: [],
          title: prompt,
        });
        await emitProjectFlowWebhook({
          db: tx,
          type: "hitl.requested",
          projectId: loaded.run.projectId,
          runId,
          data: { hitlRequestId, kind: "infra_recovery", nodeId: node.id },
        });
      }
      await tx
        .update(runs)
        .set({ status: "NeedsInput", currentStepId: node.id })
        .where(eq(runs.id, runId));
      await emitProjectFlowWebhook({
        db: tx,
        type: "run.needs_input",
        projectId: loaded.run.projectId,
        runId,
        data: { reason: "infra_recovery", nodeId: node.id },
      });
    },
  });

  await emitNeedsInputStreamEvent(
    db,
    runtimeRoot,
    loaded.projectSlug,
    runId,
    node.id,
    "infra_recovery",
  );

  await emitRunEscalated({
    db,
    scope: graphDomainEventScope(loaded),
    runId,
    taskId: loaded.run.taskId ?? null,
    nodeId: node.id,
    onStuck,
  });

  logExecPolicyAction({
    runId,
    kind: "escalated",
    detail: {
      nodeId: node.id,
      reason: "auto_retry_exhausted",
      code,
      onStuck,
      assign,
    },
  });

  graphLog.info(
    { runId, nodeId: node.id, code, onStuck, assign },
    "[auto_retry] exhausted → escalated (work-preserving NeedsInput)",
  );
}

export async function loadPlanReviewParentSchema(
  node: CompiledNode,
  loaded: LoadedRun,
  ctx: { runtimeRoot: string; worktreePath?: string; db: Db },
): Promise<PlanReviewParentSchema | undefined> {
  const settings = planReviewSettingsForNode(node);

  if (!settings) return undefined;

  const [sourceArtifact, documentArtifact] = await Promise.all([
    getCurrentArtifact(loaded.run.id, settings.plan_review_artifact, ctx.db),
    getCurrentArtifact(loaded.run.id, settings.plan_document_artifact, ctx.db),
  ]);

  if (
    !sourceArtifact ||
    sourceArtifact.kind !== "plan" ||
    sourceArtifact.hash === null ||
    !documentArtifact ||
    documentArtifact.kind !== "plan"
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `Plan-review node ${node.id} is missing current captured plan artifacts`,
    );
  }

  // Host-owned runs expose no web-visible worktree path. Plan-review
  // artifacts are retained execution objects resolved through the host
  // runtime plane, so a local worktree path is optional here — only
  // worktree-bound locators (git-range, git-log) consume it, and
  // resolveArtifactContent degrades per locator when it is absent.
  const worktreePath =
    ctx.worktreePath ?? loaded.workspace?.worktreePath ?? undefined;

  const content = await resolveArtifactContent(sourceArtifact, {
    runtimeRoot: ctx.runtimeRoot,
    worktreePath,
    projectSlug: loaded.projectSlug,
    runId: loaded.run.id,
    db: ctx.db,
    maxBytes: nodeOutputMaxBytes() + 1,
  });

  if (
    content.kind !== "text" ||
    content.truncated ||
    Buffer.byteLength(content.text, "utf8") > nodeOutputMaxBytes()
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `Plan-review node ${node.id} cannot read its current review artifact`,
    );
  }

  let parsed: PlanReviewV1;

  try {
    parsed = parsePlanReviewContract(JSON.parse(content.text) as unknown);
  } catch (err) {
    throw new MaisterError(
      "CONFIG",
      `Plan-review node ${node.id} has an invalid captured review artifact`,
      { cause: asError(err) },
    );
  }

  if (parsed.plan.documentArtifact !== settings.plan_document_artifact) {
    throw new MaisterError(
      "CONFIG",
      `Plan-review node ${node.id} contract references a different plan document artifact`,
    );
  }

  const priorParents = (await ctx.db
    .select({
      id: hitlRequests.id,
      stepId: hitlRequests.stepId,
      schema: hitlRequests.schema,
      response: hitlRequests.response,
      createdAt: hitlRequests.createdAt,
    })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, loaded.run.id),
        eq(hitlRequests.kind, "human"),
      ),
    )) as PlanReviewParentHistory[];
  const decisionReworkCount = countPlanReviewDecisionReworks(
    priorParents,
    node.id,
  );
  const carriedAnswers = carryPlanReviewAnswers(
    priorParents,
    node.id,
    parsed.decisions,
  );
  const openDecisionCount = parsed.decisions.length - carriedAnswers.length;

  // The bound refuses a round that would need new answers. A round with
  // nothing left to ask only waits for approval or a commented rework.
  if (
    openDecisionCount > 0 &&
    decisionReworkCount >= settings.max_decision_reworks
  ) {
    graphLog.warn(
      {
        runId: loaded.run.id,
        nodeId: node.id,
        decisionReworkCount,
        maxDecisionReworks: settings.max_decision_reworks,
        openDecisionCount,
      },
      "plan-review decision-rework bound exhausted before pause",
    );
    throw new MaisterError(
      "PRECONDITION",
      `Plan-review decision rework limit (${settings.max_decision_reworks}) is exhausted`,
    );
  }

  const schema = {
    schemaVersion: 1 as const,
    sourceArtifactId: sourceArtifact.id,
    sourceArtifactHash: sourceArtifact.hash,
    documentArtifactId: documentArtifact.id,
    assumptions: parsed.assumptions,
    decisions: parsed.decisions,
    answersVar: settings.answers_var,
    maxDecisionReworks: settings.max_decision_reworks,
    decisionReworkCount,
    ...(carriedAnswers.length > 0 ? { carriedAnswers } : {}),
  };

  graphLog.info(
    {
      runId: loaded.run.id,
      nodeId: node.id,
      sourceArtifactId: schema.sourceArtifactId,
      sourceArtifactHash: schema.sourceArtifactHash,
      documentArtifactId: schema.documentArtifactId,
      assumptions: schema.assumptions.length,
      decisions: schema.decisions.length,
      carriedDecisions: carriedAnswers.length,
      decisionReworkCount,
    },
    "plan-review captured artifacts validated for pause",
  );

  return schema;
}

// Human review node: on resume read the operator's decision from the input
// artifact; on first visit create the review HITL (with the manifest-derived
// allow-list in `schema`) and pause. Full decision validation + rework
// staleness land in Phase 5; here the decision drives the pointer move.
export async function runReviewHuman(
  node: CompiledNode,
  loaded: LoadedRun,
  prompt: string,
  ctx: {
    runtimeRoot: string;
    worktreePath?: string;
    db: HitlDb;
    gateAttempt: number;
    // forcePause (rework-exhaustion escalate): always create the HITL pause,
    // bypassing the B2/B3 auto-pass short-circuit below. The machine is stuck
    // (rework cap spent) so it must reach a human even under humanGate=auto_pass
    // — without this the caller would flip the run to NeedsInput while this
    // function auto-passed and created no HITL request (an unresolvable orphan).
    forcePause?: boolean;
  },
): Promise<NodeResult> {
  const startedAt = Date.now();
  const db = ctx.db as Db;
  const dir = runDirPath(ctx.runtimeRoot, loaded.projectSlug, loaded.run.id);
  const inputPath = path.join(dir, `input-${node.id}.json`);
  const existing = await tryReadInputArtifact(inputPath);

  if (existing) {
    // Consume the response artifact so a re-entered review node (after a
    // rework jump) pauses for a FRESH decision rather than re-reading the
    // stale one. The decision is durably recorded on the hitl_requests row;
    // this file is only the delivery channel.
    await unlink(inputPath).catch(() => {});

    const decisions = node.finishHuman?.decisions ?? [];
    const raw = existing.decision;
    const decision =
      typeof raw === "string" &&
      (decisions.length === 0 || decisions.includes(raw))
        ? raw
        : decisions[0];

    const allowedPolicies = node.rework?.workspacePolicies ?? [];
    const policyParsed = workspacePolicySchema.safeParse(
      existing.workspacePolicy,
    );
    const workspacePolicy: WorkspacePolicy =
      policyParsed.success &&
      (allowedPolicies.length === 0 ||
        allowedPolicies.includes(policyParsed.data))
        ? policyParsed.data
        : (allowedPolicies[0] ?? "keep");

    const rawSessionPolicy = existing.sessionPolicy;
    const sessionPolicy: SessionPolicy | undefined =
      rawSessionPolicy === "resume" || rawSessionPolicy === "new_session"
        ? rawSessionPolicy
        : undefined;

    return {
      ok: true,
      stdout: "",
      vars: existing,
      durationMs: Date.now() - startedAt,
      needsInput: false,
      decision,
      workspacePolicy,
      ...(sessionPolicy ? { sessionPolicy } : {}),
    };
  }

  const planReview = await loadPlanReviewParentSchema(node, loaded, {
    runtimeRoot: ctx.runtimeRoot,
    worktreePath: ctx.worktreePath,
    db,
  });
  const isPlanReview = planReview !== undefined;

  // B2/B3 (execution-policy human-gate auto-pass + on-stuck routing): under the
  // `unattended` preset (humanGate=auto_pass), resolve this human gate WITHOUT a
  // human once Group-A machine review has passed (assertEvidenceReady). When it
  // cannot auto-pass (review not ready, or no safe-default decision), route per
  // the onStuck axis. Inert (the normal HITL pause) for supervised/assisted
  // (humanGate=stop) — fail-closed on a null/malformed policy snapshot.
  let assignHitl = true;
  const humanGate = humanGateFromSnapshot(loaded.run.executionPolicy ?? null);

  if (humanGate === "auto_pass" && ctx.forcePause !== true && !isPlanReview) {
    // Safe-default = the forward (non-rework) decision (mirrors A.2's rule).
    const reworkTargets = node.rework?.allowedTargets ?? [];
    const safeDefault = (node.finishHuman?.decisions ?? []).find(
      (d) =>
        node.transitions[d] !== undefined &&
        !transitionFailureReason(node.transitions[d]) &&
        !reworkTargets.some(
          (target) => target === transitionNodeId(node.transitions[d]),
        ),
    );
    const evidenceReady =
      safeDefault !== undefined
        ? (await assertEvidenceReady(loaded.run.id, "review", db)).ready
        : false;
    const disposition = resolveHumanGateDisposition({
      humanGate,
      onStuck: onStuckFromSnapshot(loaded.run.executionPolicy ?? null),
      hasSafeDefault: safeDefault !== undefined,
      evidenceReady,
    });

    if (disposition.action === "auto_pass" && safeDefault !== undefined) {
      logExecPolicyAction({
        runId: loaded.run.id,
        kind: "human_gate_auto_passed",
        detail: { nodeId: node.id, decision: safeDefault },
      });
      graphLog.info(
        { runId: loaded.run.id, nodeId: node.id, decision: safeDefault },
        "[human-gate.auto-pass] machine review ready → auto-resolved",
      );

      return {
        ok: true,
        stdout: "",
        vars: {},
        durationMs: Date.now() - startedAt,
        needsInput: false,
        decision: safeDefault,
      };
    }

    if (
      disposition.action === "ship_with_warning" &&
      safeDefault !== undefined
    ) {
      logExecPolicyAction({
        runId: loaded.run.id,
        kind: "escalated",
        detail: { nodeId: node.id, onStuck: "ship_with_warning" },
      });
      await emitRunEscalated({
        db,
        scope: graphDomainEventScope(loaded),
        runId: loaded.run.id,
        taskId: loaded.run.taskId ?? null,
        nodeId: node.id,
        onStuck: "ship_with_warning",
      });
      graphLog.info(
        { runId: loaded.run.id, nodeId: node.id, decision: safeDefault },
        "[on-stuck] ship_with_warning → forward past the human gate",
      );

      return {
        ok: true,
        stdout: "",
        vars: {
          execPolicyWarning:
            "shipped past an unresolved human gate (machine review not ready)",
        },
        durationMs: Date.now() - startedAt,
        needsInput: false,
        decision: safeDefault,
      };
    }

    // Pause route — escalate (assign a human) or notify_only (pause WITHOUT an
    // assignment: emit the signal, don't actively route to "Needs you").
    const notifyOnly =
      disposition.action === "pause" && disposition.assign === false;

    assignHitl = !notifyOnly;
    const onStuck = notifyOnly ? "notify_only" : "escalate";

    logExecPolicyAction({
      runId: loaded.run.id,
      kind: "escalated",
      detail: { nodeId: node.id, onStuck },
    });
    await emitRunEscalated({
      db,
      scope: graphDomainEventScope(loaded),
      runId: loaded.run.id,
      taskId: loaded.run.taskId ?? null,
      nodeId: node.id,
      onStuck,
    });
  }

  // Server-state allow-list stored on the row at creation (Phase 5 validates
  // submissions against it). prompt is the rendered review ask.
  const schema = {
    review: true,
    allowedDecisions: node.finishHuman?.decisions ?? [],
    transitions: Object.fromEntries(
      Object.entries(node.transitions).map(([outcome, target]) => [
        outcome,
        typeof target === "string" ? target : "done",
      ]),
    ),
    reworkTargets: node.rework?.allowedTargets ?? [],
    workspacePolicies: node.rework?.workspacePolicies ?? [],
    commentsVar:
      node.rework?.commentsVar ?? node.finishHuman?.commentsVar ?? null,
    // ADR-072 loop fields: gateAttempt is the 1-based visit number of THIS
    // gate (the current visit's attempt row is appended before the action
    // runs, so the ledger count equals the visit number); maxLoops is the
    // node's rework bound — null when the node declares no rework.
    maxLoops: node.rework?.maxLoops ?? null,
    gateAttempt: ctx.gateAttempt,
    planReview,
  };

  const needsInputPath = path.join(dir, "needs-input.json");
  const needsInputPayload = {
    nodeId: node.id,
    kind: "human_review",
    schema,
    prompt,
    requestedAt: new Date().toISOString(),
  };

  const settingsRoleRefs =
    node.nodeType === "human" &&
    isRecord(node.settings) &&
    Array.isArray(node.settings.roles)
      ? node.settings.roles
      : [];
  const roleRefs = Array.from(
    new Set(
      [node.finishHuman?.role, ...settingsRoleRefs].filter(
        (role): role is string => typeof role === "string",
      ),
    ),
  );

  const nodeCriticality =
    node.nodeType === "human" &&
    isRecord(node.settings) &&
    "criticality" in node.settings
      ? ((
          node.settings as {
            criticality?: "low" | "medium" | "high" | "critical";
          }
        ).criticality ?? null)
      : null;

  // M30 (ADR-082): stamp the run-branch tip at THIS review visit — the base
  // for the `since-last-review` diff scope. Best-effort (non-git fixtures /
  // missing workspace / detached states leave it NULL and the scope degrades).
  const addressedWorkspace =
    loaded.workspace?.ownershipKind === "host_owned" ? loaded.workspace : null;
  const addressedStatus = addressedWorkspace
    ? await import("@/lib/execution-host/workspace-preparation")
        .then(({ readAddressedWorkspaceStatus }) =>
          readAddressedWorkspaceStatus(db, addressedWorkspace),
        )
        .catch((error: unknown) => {
          graphLog.warn(
            {
              runId: loaded.run.id,
              nodeId: node.id,
              errorType: error instanceof Error ? error.name : typeof error,
            },
            "review: selected supervisor could not confirm checkout status",
          );

          return null;
        })
    : null;
  const reviewTipSha =
    addressedStatus?.workspace.observedCommit ??
    (loaded.workspace?.worktreePath
      ? await headCommit({ worktreePath: loaded.workspace.worktreePath }).catch(
          () => null,
        )
      : null);

  // C3 (execution-policy dirtyResolve): when pausing at a review gate, a policy
  // of commit/proceed auto-resolves a dirty worktree AT creation (no interactive
  // prompt) and records it on the HITL row; `ask` (supervised default) keeps the
  // banner; `discard` is NEVER automatic. Best-effort (git error → interactive).
  const dirtyPolicy = dirtyResolveFromSnapshot(
    loaded.run.executionPolicy ?? null,
  );
  const dirtyResolution = addressedWorkspace
    ? addressedStatus?.workingTree === "dirty" && dirtyPolicy === "proceed"
      ? "proceed"
      : null
    : await autoResolveDirtyAtReview({
        worktreePath: loaded.workspace?.worktreePath ?? null,
        policy: dirtyPolicy,
        nodeId: node.id,
      });

  if (addressedStatus?.workingTree === "dirty" && dirtyPolicy === "commit")
    graphLog.warn(
      { runId: loaded.run.id, nodeId: node.id, dirtyPolicy },
      "review: selected checkout requires an interactive decision for uncommitted changes",
    );

  if (dirtyResolution) {
    logExecPolicyAction({
      runId: loaded.run.id,
      kind: "dirty_auto_resolved",
      detail: { nodeId: node.id, dirtyResolution },
    });
  }

  const existingPlanReviewParent = planReview
    ? (
        await db
          .select({ id: hitlRequests.id, schema: hitlRequests.schema })
          .from(hitlRequests)
          .where(
            and(
              eq(hitlRequests.runId, loaded.run.id),
              eq(hitlRequests.stepId, node.id),
              eq(hitlRequests.kind, "human"),
              isNull(hitlRequests.respondedAt),
            ),
          )
      ).find((candidate: { id: string; schema: unknown }) => {
        if (!isRecord(candidate.schema)) return false;
        const candidatePlanReview = candidate.schema.planReview;

        return (
          isRecord(candidatePlanReview) &&
          candidatePlanReview.sourceArtifactId === planReview.sourceArtifactId
        );
      })
    : undefined;

  if (existingPlanReviewParent && planReview) {
    await writeNeedsInputAndPersistHitl({
      db,
      needsInputPath,
      payload: needsInputPayload,
      persist: async (tx: Db) => {
        await createPlanReviewDecisionRequests({
          db: tx,
          projectId: requireRepositoryFlowRun(loaded).run.projectId,
          runId: loaded.run.id,
          nodeId: node.id,
          parentHitlRequestId: existingPlanReviewParent.id,
          sourceArtifactId: planReview.sourceArtifactId,
          decisions: planReview.decisions,
          carriedAnswers: planReview.carriedAnswers ?? [],
          roleRefs,
        });
      },
    });

    graphLog.info(
      {
        runId: loaded.run.id,
        nodeId: node.id,
        hitlRequestId: existingPlanReviewParent.id,
        sourceArtifactId: planReview.sourceArtifactId,
      },
      "plan-review pause replay reused its existing parent and decision requests",
    );

    return {
      ok: false,
      stdout: "",
      vars: {},
      durationMs: Date.now() - startedAt,
      needsInput: true,
    };
  }

  const hitlRequestId = randomUUID();

  await writeNeedsInputAndPersistHitl({
    db,
    needsInputPath,
    payload: needsInputPayload,
    persist: async (tx: Db) => {
      await createHitlRequest(tx, {
        id: hitlRequestId,
        runId: loaded.run.id,
        stepId: node.id,
        kind: "human",
        schema,
        prompt,
        criticality: nodeCriticality,
        reviewTipSha,
        dirtyResolution,
      });
      graphLog.debug(
        { runId: loaded.run.id, nodeId: node.id, criticality: nodeCriticality },
        "criticality resolved at creation",
      );
      // B3 notify_only (assignHitl=false): the HITL request row is still written
      // so a response CAN resolve the run, but no assignment is created and no
      // hitl.requested fires — the run pauses without routing to "Needs you" (the
      // run.escalated signal already notified externally).
      if (assignHitl) {
        await createHitlAssignmentForRun({
          db: tx,
          runId: loaded.run.id,
          hitlRequestId,
          nodeId: node.id,
          actionKind: "human_review",
          roleRefs,
          title: prompt,
        });
        await emitProjectFlowWebhook({
          db: tx,
          type: "hitl.requested",
          projectId: loaded.run.projectId,
          runId: loaded.run.id,
          data: { hitlRequestId, kind: "human", nodeId: node.id },
        });
      }
      if (planReview) {
        await createPlanReviewDecisionRequests({
          db: tx,
          projectId: requireRepositoryFlowRun(loaded).run.projectId,
          runId: loaded.run.id,
          nodeId: node.id,
          parentHitlRequestId: hitlRequestId,
          sourceArtifactId: planReview.sourceArtifactId,
          decisions: planReview.decisions,
          carriedAnswers: planReview.carriedAnswers ?? [],
          roleRefs,
        });
      }
    },
    onCleanupError: (err, cleanupErr) => {
      graphLog.error(
        {
          runId: loaded.run.id,
          nodeId: node.id,
          hitlRequestId,
          needsInputPath,
          err: asError(err).message,
          cleanupErr: asError(cleanupErr).message,
        },
        "[FIX:M13] failed to remove review needs-input.json after HITL assignment persistence failure",
      );
    },
  });

  graphLog.info(
    { runId: loaded.run.id, nodeId: node.id, hitlRequestId, roleRefs },
    "[FIX:M13] review HITL assignment created — pausing NeedsInput",
  );

  return {
    ok: false,
    stdout: "",
    vars: {},
    durationMs: Date.now() - startedAt,
    needsInput: true,
  };
}

// T4: form intake node. Mirrors runReviewHuman's HITL/needs-input lifecycle but
// for a value-collection form: on first visit it reads+validates the node's
// `form_schema` doc, pauses with a `kind:"form"` HITL; on resume the submitted
// input artifact's object IS the node's output vars (no decision ⇒ the graph
// outcome resolves to "success", following `transitions.success`).
export async function runFormCollect(
  node: CompiledNode,
  loaded: LoadedRun,
  settings: FormSettings,
  ctx: {
    runtimeRoot: string;
    db: HitlDb;
    nodeAttemptId?: string;
    graph: FlowGraph;
  },
): Promise<NodeResult> {
  const startedAt = Date.now();
  const db = ctx.db as Db;
  const dir = runDirPath(ctx.runtimeRoot, loaded.projectSlug, loaded.run.id);
  const inputPath = path.join(dir, `input-${node.id}.json`);
  const existing = await tryReadInputArtifact(inputPath);

  if (existing) {
    // NOT unlinked here (unlike runReviewHuman): the submitted values become the
    // node's persisted output vars (markNodeSucceeded -> node_attempts.vars),
    // which is what downstream {{steps.<id>.vars.*}} reads — the file is never
    // re-read. A form node declares only transitions.success (no rework/on_reject
    // re-entry in the schema), so a stale artifact can't be re-consumed. If
    // on_reject is ever added to form nodes, this branch must unlink first.
    return {
      ok: true,
      stdout: "",
      vars: existing,
      durationMs: Date.now() - startedAt,
      needsInput: false,
    };
  }

  const document = await readHitlFormSchemaDoc(
    loaded.flowInstallPath,
    settings.form_schema,
    loaded.manifest.compat?.engine_min,
  );

  if ("schemaVersion" in document)
    validateFormSchemaVersion(document, FORM_SCHEMA_VERSION);
  const v2 = isMediaStructuredAsk(document);
  const bindingProblem = formAnswerBindingProblem(
    loaded.manifest.nodes ?? [],
    node.id,
    document,
  );

  if (bindingProblem) throw new MaisterError("CONFIG", bindingProblem);
  if (!v2 && settings.form_attachment_bindings !== undefined)
    throw new MaisterError(
      "CONFIG",
      "Form attachments require a Structured Ask v2 document",
    );
  const schema = storeHumanAskForm(
    v2
      ? await bindFormAuthorMedia(
          db,
          loaded.run.id,
          document,
          settings.form_attachment_bindings ?? {},
        )
      : document,
  );

  if (v2) {
    if (!ctx.nodeAttemptId || !loaded.run.projectId || loaded.run.companyId)
      throw new MaisterError(
        "CONFIG",
        "Structured Ask v2 requires its project form attempt",
      );
    schema.formNodeAttemptId = ctx.nodeAttemptId;
  }

  const prompt = `Awaiting form input for "${node.id}"`;
  const needsInputPath = path.join(dir, "needs-input.json");
  const hitlRequestId = randomUUID();
  const roleRefs = settings.roles ?? [];
  const criticality = settings.criticality ?? null;

  await writeNeedsInputAndPersistHitl({
    db,
    needsInputPath,
    payload: {
      nodeId: node.id,
      kind: "form",
      schema,
      prompt,
      requestedAt: new Date().toISOString(),
    },
    persist: async (tx: Db) => {
      if (v2) {
        const [run] = await tx
          .select({ assignmentId: runs.executionAssignmentId })
          .from(runs)
          .where(eq(runs.id, loaded.run.id))
          .for("no key update");
        // formAnswerBindingProblem already verified that every binding names
        // a declared file/image field of this form.
        const { aiFormConsumerSessions, hasCliCheckFormAnswers } =
          flowFormConsumerKinds(ctx.graph.nodes.values(), {
            formId: node.id,
            delivery: isCompanyFlowRun(loaded)
              ? undefined
              : loaded.run.resolvedCapabilitySet?.delivery,
          });

        if (hasCliCheckFormAnswers || aiFormConsumerSessions.length === 0)
          await assertDataPlaneMediaAssignment(tx, run?.assignmentId ?? null);
        for (const sessionName of aiFormConsumerSessions) {
          const recipient = loaded.sessions.get(sessionName);

          if (!recipient)
            throw new MaisterError(
              "CONFIG",
              `Missing form recipient session "${sessionName}"`,
            );
          await assertMediaQuestionAssignment(
            tx,
            run?.assignmentId ?? null,
            recipient.runner,
            {
              domain: "flow",
            },
          );
        }
      }
      await createHitlRequest(
        tx,
        {
          id: hitlRequestId,
          runId: loaded.run.id,
          stepId: node.id,
          kind: "form",
          schema,
          prompt,
          criticality,
        },
        { transcriptNodeAttemptId: ctx.nodeAttemptId },
      );
      await createHitlAssignmentForRun({
        db: tx,
        runId: loaded.run.id,
        hitlRequestId,
        nodeId: node.id,
        actionKind: "form",
        roleRefs,
        title: prompt,
      });
      await emitProjectFlowWebhook({
        db: tx,
        type: "hitl.requested",
        projectId: loaded.run.projectId,
        runId: loaded.run.id,
        data: { hitlRequestId, kind: "form", nodeId: node.id },
      });
    },
    onCleanupError: (err, cleanupErr) => {
      graphLog.error(
        {
          runId: loaded.run.id,
          nodeId: node.id,
          hitlRequestId,
          needsInputPath,
          err: asError(err).message,
          cleanupErr: asError(cleanupErr).message,
        },
        "failed to remove form needs-input.json after HITL persistence failure",
      );
    },
  });

  graphLog.info(
    { runId: loaded.run.id, nodeId: node.id, hitlRequestId, roleRefs },
    "form intake HITL created — pausing NeedsInput",
  );

  return {
    ok: false,
    stdout: "",
    vars: {},
    durationMs: Date.now() - startedAt,
    needsInput: true,
  };
}

export async function findLatestRespondedHitl(
  runId: string,
  nodeId: string,
  db: Db,
): Promise<RespondedHitl | null> {
  const rows = (await db
    .select({
      id: hitlRequests.id,
      schema: hitlRequests.schema,
      sessionPolicy: hitlRequests.sessionPolicy,
    })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, runId),
        eq(hitlRequests.stepId, nodeId),
        isNotNull(hitlRequests.response),
      ),
    )
    .orderBy(desc(hitlRequests.createdAt))
    .limit(1)) as RespondedHitl[];

  return rows[0] ?? null;
}

// ADR-072 (D4) evidence snapshot: the composed rework payload as ONE
// artifact_instances row (kind human_note, producer runner, locator inline
// with additive {hitlRequestId, threadIds}), linked to the gate's
// node_attempt. Distinct from recordDefaultArtifacts' human_note row (locator
// hitl-response → the raw stored decision payload): this row freezes the
// composed TEXT the rework attempt actually received. Best-effort like the
// default-artifact writers — an evidence-write failure never fails the rework.
export async function recordComposedCommentsEvidence(
  args: {
    runId: string;
    nodeId: string;
    nodeAttemptId: string;
    attempt: number;
    composed: string;
    feedbackFingerprint?: string;
    hitlRequestId?: string;
    threadIds: string[];
  },
  db: Db,
  logger: pino.Logger,
): Promise<void> {
  try {
    await recordArtifact(
      {
        // Reserved `adr071:` namespace — declared-output ids are
        // `run:<nodeAttemptId>:<artifactDefId>`, so a def literally named
        // `rework-comments` can never collide with this runner-internal row.
        // Frozen as `adr071` despite the ADR-072 renumber: it is an opaque
        // artifact-id segment, never parsed back to a number, so churning it
        // would only orphan rows already written under the old id.
        id: `run:${args.nodeAttemptId}:adr071:rework-comments`,
        runId: args.runId,
        nodeAttemptId: args.nodeAttemptId,
        nodeId: args.nodeId,
        attempt: args.attempt,
        kind: "human_note",
        producer: "runner",
        locator: {
          kind: "inline",
          text: args.composed,
          ...(args.hitlRequestId !== undefined
            ? { hitlRequestId: args.hitlRequestId }
            : {}),
          threadIds: args.threadIds,
          ...(args.feedbackFingerprint !== undefined
            ? { feedbackFingerprint: args.feedbackFingerprint }
            : {}),
        },
        validity: "current",
      },
      db,
    );
    logger.info(
      {
        runId: args.runId,
        nodeId: args.nodeId,
        nodeAttemptId: args.nodeAttemptId,
        ...(args.hitlRequestId !== undefined
          ? { hitlRequestId: args.hitlRequestId }
          : {}),
        threadCount: args.threadIds.length,
        ...(args.feedbackFingerprint !== undefined
          ? { feedbackFingerprint: args.feedbackFingerprint }
          : {}),
        composedLength: args.composed.length,
      },
      "rework comments evidence recorded",
    );
  } catch (err) {
    logger.warn(
      { runId: args.runId, nodeId: args.nodeId, err: asError(err).message },
      "rework comments evidence record failed (non-fatal)",
    );
  }
}
