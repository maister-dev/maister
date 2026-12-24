import "server-only";

import type { SessionPolicy, WorkspacePolicy } from "@/lib/config.schema";
import type {
  FormClaim,
  HandlerArgs,
  RespondInput,
  ReviewPreviewFingerprints,
} from "./types";

import path from "node:path";

import { and, eq, isNull, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import { claimGraphResumeSlot, scheduleResume } from "./resume-slots";
import {
  assignmentResponsePayload,
  authorizeCompanyHitlResponder,
  claimAssignmentForResponse,
  completeResponseAssignment,
  lockHitlRow,
  log,
  payloadsEqual,
  resolveAnswerAttribution,
} from "./shared";
import { PENDING_HITL_RUN_STATUS, TERMINAL_RUN_STATUS } from "./types";
import {
  acceptedAnswer,
  beginDeliveryRetry,
  markDeliveryFailure,
  recordApiAnswer,
} from "../hitl-answer-receipt";
import {
  authorizePendingReplay,
  authorizeStoredRecovery,
  currentAnswerAttempt,
} from "../hitl-delivery-recovery";
import { claimStructuredAskMedia } from "../hitl-media-claim";
import {
  assertPersonalHumanAnswerAllowed,
  authorizePersonalHumanAnswerSource,
  authorizeReviewFeedback,
  parseHumanAnswerNote,
} from "../human-hitl-authority";
import { assertPersonalReviewWorkspaceReady } from "../personal-hitl-review";
import { isCompanyFlowResource } from "@/lib/agents/operational-context";
import { atomicWriteJson } from "@/lib/atomic";
import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import type { WorkspacePolicy as _unused } from "@/lib/config.schema";
import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { COMPANY_RUNTIME_NAMESPACE } from "@/lib/flow-paths";
import {
  assertConsensusDecision,
  assertHitlResponse,
  assertReviewDecision,
  isConsensusResolutionSchema,
  isReviewSchema,
  resolveConfidence,
} from "@/lib/flows/hitl-validate";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import {
  assertReviewFeedbackPresent,
  buildReviewFeedbackPreview,
} from "@/lib/review-comments/feedback-packet";
import { isSessionPolicyLocked } from "@/lib/runs/rework-session-types";
import { appendManagerRunStreamEvent } from "@/lib/runs/run-stream-event";
import { runtimeRoot } from "@/lib/runtime-root";
import { requireNoLiveGateChatTurn } from "@/lib/services/gate-chat";
import { authorizeRunStructuredAskSelections } from "@/lib/services/structured-ask-options";
import {
  canonicalStructuredAskResponse,
  structuredAskDeclaration,
} from "@/lib/structured-ask";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

void (null as unknown as _unused);

// FIXME(any): dual drizzle-orm peer-dep variants.
const { hitlRequests, projects, runs } = schemaModule as unknown as Record<
  string,
  any
>;

export const REVIEW_REWORK_TRANSPORT_KEYS = new Set([
  "response",
  "confidence",
  "additionalNote",
  "reviewSourceFingerprint",
  "reviewFeedbackFingerprint",
]);

export function requireReviewPreviewFingerprints(
  body: RespondInput["body"],
): ReviewPreviewFingerprints {
  const unexpectedKeys = Object.keys(body).filter(
    (key) => !REVIEW_REWORK_TRANSPORT_KEYS.has(key),
  );

  if (unexpectedKeys.length > 0) {
    throw new MaisterError(
      "CONFIG",
      `review rework request has unsupported transport fields: ${unexpectedKeys.join(", ")}`,
    );
  }

  const source = body.reviewSourceFingerprint;
  const feedback = body.reviewFeedbackFingerprint;
  const isFingerprint = (value: unknown): value is string =>
    typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);

  if (!isFingerprint(source) || !isFingerprint(feedback)) {
    throw new MaisterError(
      "PRECONDITION",
      "request changes requires fresh review-source and feedback preview fingerprints",
    );
  }

  return {
    reviewSourceFingerprint: source,
    reviewFeedbackFingerprint: feedback,
  };
}

type ValidatedFormHumanPayload = {
  additionalNote: string | null;
  confidence: number | undefined;
  reviewFields: {
    decision?: string;
    workspacePolicy?: string | null;
    reworkTarget?: string | null;
    sessionPolicy?: SessionPolicy | null;
  };
  isReviewRework: boolean;
  submittedConfirmationFingerprint: string | undefined;
  rawResponse: unknown;
  responseToStore: unknown;
};

function validateFormHumanPayload(
  hitlRow: any,
  body: RespondInput["body"],
): ValidatedFormHumanPayload {
  const additionalNote = parseHumanAnswerNote(body.additionalNote);
  let confidence: number | undefined;
  let reviewFields: ValidatedFormHumanPayload["reviewFields"] = {};
  let isReviewRework = false;
  let submittedConfirmationFingerprint: string | undefined;
  let canonicalResponse: unknown | null = null;

  if (isConsensusResolutionSchema(hitlRow.schema)) {
    const response = body.response;

    if (response === undefined) {
      throw new MaisterError(
        "CONFIG",
        `response is required for kind=${hitlRow.kind}`,
      );
    }
    const resolved = assertConsensusDecision(response, hitlRow.schema);

    canonicalResponse = resolved.response;
    reviewFields = {
      decision: resolved.decision,
      workspacePolicy: null,
      reworkTarget: null,
    };
  } else if (isReviewSchema(hitlRow.schema)) {
    const response = body.response;

    if (response === undefined) {
      throw new MaisterError(
        "CONFIG",
        `response is required for kind=${hitlRow.kind}`,
      );
    }
    const resolved = assertReviewDecision(
      response,
      hitlRow.schema,
      body.confidence,
    );

    confidence = resolved.confidence;
    reviewFields = {
      decision: resolved.decision,
      workspacePolicy: resolved.workspacePolicy ?? null,
      reworkTarget: resolved.reworkTarget ?? null,
      sessionPolicy: resolved.sessionPolicy ?? null,
    };
    if (resolved.reworkTarget) {
      isReviewRework = true;
      submittedConfirmationFingerprint = resolved.confirmationFingerprint;
      if (
        response !== null &&
        typeof response === "object" &&
        !Array.isArray(response) &&
        "confirmationFingerprint" in (response as Record<string, unknown>)
      ) {
        const { confirmationFingerprint: _omitted, ...rest } = response as Record<
          string,
          unknown
        >;
        void _omitted;
        canonicalResponse = rest;
      }
    }
  } else {
    confidence = resolveConfidence(body.confidence);

    const response = body.response;

    if (response === undefined) {
      throw new MaisterError(
        "CONFIG",
        `response is required for kind=${hitlRow.kind}`,
      );
    }
    assertHitlResponse(response, hitlRow.schema);
  }

  const rawResponse: unknown = canonicalStructuredAskResponse(
    hitlRow.schema,
    canonicalResponse ?? body.response,
  );
  const responseToStore: unknown =
    confidence !== undefined &&
    rawResponse !== null &&
    typeof rawResponse === "object" &&
    !Array.isArray(rawResponse)
      ? { ...(rawResponse as Record<string, unknown>), confidence }
      : rawResponse;

  return {
    additionalNote,
    confidence,
    reviewFields,
    isReviewRework,
    submittedConfirmationFingerprint,
    rawResponse,
    responseToStore,
  };
}

async function resolveFormHumanProjectSlug(
  db: any,
  runRow: any,
): Promise<string> {
  if (typeof runRow.companyId === "string") {
    if (!isCompanyFlowResource(runRow))
      throw new MaisterError(
        "PRECONDITION",
        "Company form or review delivery requires its retained native Flow owner",
      );

    return COMPANY_RUNTIME_NAMESPACE;
  }

  const projectRows = await db
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, runRow.projectId));
  const slug = projectRows[0]?.slug;

  if (!slug) throw new MaisterError("PRECONDITION", "project slug not found");

  return slug;
}

async function verifyReviewReworkPreviewInTx(params: {
  tx: any;
  runId: string;
  hitlRequestId: string;
  lockedHitl: any;
  rawResponse: unknown;
  reviewPreviewFingerprints: ReviewPreviewFingerprints;
  reviewFields: ValidatedFormHumanPayload["reviewFields"];
  submittedConfirmationFingerprint: string | undefined;
}): Promise<void> {
  const {
    tx,
    runId,
    hitlRequestId,
    lockedHitl,
    rawResponse,
    reviewPreviewFingerprints,
    reviewFields,
    submittedConfirmationFingerprint,
  } = params;
  const preview = await buildReviewFeedbackPreview({
    db: tx,
    runId,
    hitlRequestId,
    response: rawResponse,
  });

  assertReviewFeedbackPresent({
    packet: preview.feedback,
    schema: lockedHitl.schema,
    response: rawResponse,
  });

  if (
    preview.reviewSource.fingerprint !==
      reviewPreviewFingerprints.reviewSourceFingerprint ||
    preview.feedback.fingerprint !==
      reviewPreviewFingerprints.reviewFeedbackFingerprint
  ) {
    log.warn(
      {
        runId,
        hitlRequestId,
        targetNodeId: preview.feedback.target.nodeId,
        reason: "stale_review_preview_fingerprint",
        sourceFingerprint: preview.reviewSource.fingerprint,
        feedbackFingerprint: preview.feedback.fingerprint,
      },
      "review rework rejected — preview is stale",
    );
    throw new MaisterError(
      "PRECONDITION",
      "review source or feedback changed; refresh the preview before requesting changes",
      { details: { reason: "stale_review_preview_fingerprint" } },
    );
  }

  const selectedWorkspacePolicy = (reviewFields.workspacePolicy ??
    "keep") as WorkspacePolicy;
  const selectedTarget = preview.reworkTargets?.find(
    (t) => t.targetNodeId === preview.feedback.target.nodeId,
  );

  if (
    selectedTarget &&
    reviewFields.sessionPolicy === "resume" &&
    isSessionPolicyLocked({
      workspacePolicy: selectedWorkspacePolicy,
      resolvedSessionPolicy: selectedTarget.resolvedSessionPolicy,
      allowSessionOverride: selectedTarget.allowSessionOverride,
      eligible: selectedTarget.eligibility.eligible,
    })
  ) {
    log.warn(
      {
        runId,
        hitlRequestId,
        targetNodeId: selectedTarget.targetNodeId,
        reason: "session_policy_locked",
      },
      "review rework rejected — sessionPolicy is locked to new_session",
    );
    throw new MaisterError(
      "CONFLICT",
      "sessionPolicy is locked to new_session for this rework target",
      { details: { reason: "session_policy_locked" } },
    );
  }

  if (
    selectedWorkspacePolicy !== "keep" &&
    (preview.confirmationFingerprint !== undefined ||
      submittedConfirmationFingerprint !== undefined) &&
    submittedConfirmationFingerprint !== preview.confirmationFingerprint
  ) {
    log.warn(
      {
        runId,
        hitlRequestId,
        targetNodeId: preview.feedback.target.nodeId,
        reason: "stale_review_preview_fingerprint",
      },
      "review rework rejected — confirmationFingerprint mismatch",
    );
    throw new MaisterError(
      "CONFLICT",
      "confirmationFingerprint is required and must match the latest preview for destructive workspace rework",
      { details: { reason: "stale_review_preview_fingerprint" } },
    );
  }

  log.info(
    {
      runId,
      hitlRequestId,
      nodeId: preview.feedback.target.nodeId,
      threadCount: preview.feedback.openThreadIds.length,
      gateChatMessageCount: preview.feedback.gateChatMessageCount,
      feedbackFingerprint: preview.feedback.fingerprint,
    },
    "review rework preview verified for response claim",
  );
}

async function claimFormHumanRowInTx(
  args: HandlerArgs,
  validated: ValidatedFormHumanPayload,
): Promise<FormClaim> {
  const { db, hitlRow, runRow, body, runId, hitlRequestId } = args;
  const {
    additionalNote,
    confidence,
    reviewFields,
    isReviewRework,
    submittedConfirmationFingerprint,
    rawResponse,
    responseToStore,
  } = validated;

  return db.transaction(async (tx: any) => {
    const lockedRunRows = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    const lockedRun = lockedRunRows[0];
    const lockedHitl = await lockHitlRow(tx, hitlRequestId);

    if (!lockedHitl || !lockedRun) {
      throw new MaisterError("PRECONDITION", "row vanished mid-transaction");
    }
    if (typeof lockedRun.companyId === "string") {
      if (args.actor.kind !== "user")
        throw new MaisterError(
          "UNAUTHORIZED",
          "Company form and review require a current human responder",
        );
      await authorizeCompanyHitlResponder(
        tx,
        args.actor.userId,
        runId,
        lockedRun.companyId,
      );
      if (lockedRun.companyCancellationIntent)
        throw new MaisterError(
          "CONFLICT",
          "Company Run cancellation is pending; reconcile the retained stop intent",
          { details: { reason: "company_cancellation_pending" } },
        );
    }
    if (TERMINAL_RUN_STATUS.has(lockedRun.status)) {
      throw new MaisterError(
        "CONFLICT",
        `run is terminal (${lockedRun.status}); cannot respond`,
        { details: { reason: "not_awaiting_input" } },
      );
    }
    const answerAttribution = await resolveAnswerAttribution(
      tx,
      args.actor,
      lockedRun.projectId,
      lockedRun.companyId,
    );

    if (isReviewRework && lockedRun.projectId)
      await authorizeReviewFeedback(
        tx,
        runId,
        lockedRun.projectId,
        answerAttribution,
      );
    else await authorizePersonalHumanAnswerSource(tx, answerAttribution, runId);

    if (args.recovery) {
      await authorizeStoredRecovery(tx, lockedRun, lockedHitl, args.recovery);
    } else if (args.retryStoredStructuredAnswer && args.actor.kind === "user") {
      if (
        lockedHitl.response &&
        !lockedHitl.respondedAt &&
        !(await currentAnswerAttempt(tx, lockedHitl, lockedRun))
      )
        throw new MaisterError(
          "CONFLICT",
          "This request no longer owns the active attempt",
        );
      if (
        lockedRun.projectId &&
        !(await lockProjectWriteGrant(
          tx,
          lockedRun.projectId,
          args.actor.userId,
          ["answerHitl"],
        ))
      )
        throw new MaisterError(
          "UNAUTHORIZED",
          "Current Human answer authority is required",
        );
      await authorizeRunKnowledgeDisclosure(
        tx,
        { kind: "user", userId: args.actor.userId },
        runId,
      );
    }
    const sameAnswer =
      payloadsEqual(lockedHitl.response, responseToStore) &&
      (lockedHitl.additionalNote ?? null) === additionalNote;

    if (lockedHitl.respondedAt) {
      if (sameAnswer) {
        const assignmentClaim = await claimAssignmentForResponse({
          db: tx,
          hitlRequestId,
          projectId: runRow.projectId,
          actor: args.actor,
        });

        return {
          kind: "already-delivered",
          storedResponse: lockedHitl.response,
          runStatus: lockedRun.status as string,
          assignmentClaim,
        } as const;
      }
      throw new MaisterError("CONFLICT", "hitl request already delivered", {
        details: { reason: "already_delivered" },
      });
    }
    if (lockedHitl.response !== null && lockedHitl.response !== undefined) {
      if (!sameAnswer) {
        throw new MaisterError(
          "CONFLICT",
          "hitl request already claimed with a different response payload",
          { details: { reason: "option_mismatch" } },
        );
      }

      if (!args.recovery)
        await authorizePendingReplay(
          tx,
          lockedRun,
          lockedHitl,
          hitlRow,
          args.actor,
        );
      await beginDeliveryRetry(tx, lockedHitl);
      const assignmentClaim = await claimAssignmentForResponse({
        db: tx,
        hitlRequestId,
        projectId: runRow.projectId,
        actor: args.actor,
      });

      return {
        kind: "claimed",
        storedResponse: lockedHitl.response,
        runStatus: lockedRun.status as string,
        assignmentClaim,
      } as const;
    }

    if (args.retryStoredStructuredAnswer)
      throw new MaisterError(
        "CONFLICT",
        "No accepted Structured Ask answer is available",
      );
    assertPersonalHumanAnswerAllowed(answerAttribution);

    if (!PENDING_HITL_RUN_STATUS.has(lockedRun.status)) {
      throw new MaisterError(
        "CONFLICT",
        `run is not awaiting this response (status=${lockedRun.status}); cannot respond`,
        { details: { reason: "not_awaiting_input" } },
      );
    }

    await requireNoLiveGateChatTurn(tx, hitlRequestId);
    if (answerAttribution)
      await authorizeRunStructuredAskSelections(
        tx,
        answerAttribution,
        lockedRun,
        lockedHitl.schema,
        rawResponse,
      );
    if (answerAttribution)
      await claimStructuredAskMedia(
        tx,
        lockedHitl,
        answerAttribution,
        rawResponse,
      );
    // ADR-252 (EDGE-RWS-04): evaluate preview fingerprints strictly AFTER
    // same-payload idempotency branches above and BEFORE workspace readiness.
    const reviewPreviewFingerprints = isReviewRework
      ? requireReviewPreviewFingerprints(body)
      : null;

    if (
      answerAttribution?.answeredVia === "personal_token" &&
      isReviewSchema(lockedHitl.schema)
    )
      await assertPersonalReviewWorkspaceReady(
        tx,
        runId,
        lockedHitl.dirtyResolution,
      );

    if (isReviewRework && reviewPreviewFingerprints) {
      await verifyReviewReworkPreviewInTx({
        tx,
        runId,
        hitlRequestId,
        lockedHitl,
        rawResponse,
        reviewPreviewFingerprints,
        reviewFields,
        submittedConfirmationFingerprint,
      });
    }

    const assignmentClaim = await claimAssignmentForResponse({
      db: tx,
      hitlRequestId,
      projectId: runRow.projectId,
      actor: args.actor,
    });

    const confidenceFields =
      confidence !== undefined ? { humanConfidence: confidence } : {};
    const receipt = acceptedAnswer();

    await tx
      .update(hitlRequests)
      .set({
        ...receipt,
        response: responseToStore,
        additionalNote,
        answerAttribution,
        ...reviewFields,
        ...confidenceFields,
      })
      .where(
        and(
          eq(hitlRequests.id, hitlRequestId),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.response),
        ),
      );

    await recordApiAnswer(
      tx,
      hitlRequestId,
      args.actor,
      receipt.answerAcceptedAt,
      {
        response: responseToStore,
        additionalNote,
        ...confidenceFields,
      },
    );
    if (answerAttribution?.answeredVia === "personal_token") {
      await args.recordSuccessAudit?.(tx, 202);
    }
    if (structuredAskDeclaration(lockedHitl.schema) !== undefined)
      await appendManagerRunStreamEvent(tx, {
        runId,
        sourceKey: "structured-ask:" + hitlRequestId + ":accepted",
        event: {
          type: "hitl.responded",
          data: { hitlRequestId, state: "accepted", nodeId: lockedHitl.stepId },
        },
      });
    log.info(
      { runId, hitlRequestId, answeredVia: answerAttribution?.answeredVia },
      "response accepted",
    );

    return {
      kind: "claimed",
      storedResponse: responseToStore,
      auditedAtAcceptance:
        answerAttribution?.answeredVia === "personal_token" &&
        Boolean(args.recordSuccessAudit),
      runStatus: lockedRun.status as string,
      assignmentClaim,
    } as const;
  });
}

async function handleFormHumanAlreadyDelivered(
  args: HandlerArgs,
  claim: Extract<FormClaim, { kind: "already-delivered" }>,
  validated: ValidatedFormHumanPayload,
): Promise<NextResponse> {
  const { db, hitlRow, runId, hitlRequestId, startedAt } = args;
  const { isReviewRework, reviewFields } = validated;

  await db.transaction(async (tx: any) => {
    await completeResponseAssignment(
      tx,
      claim.assignmentClaim,
      assignmentResponsePayload(hitlRow.schema, claim.storedResponse),
    );
    await args.recordSuccessAudit?.(tx, 200);
  });

  const needsRequeue =
    claim.runStatus === "NeedsInput" ||
    (claim.runStatus === "NeedsInputIdle" &&
      (await claimGraphResumeSlot(db, runId, args.executionHosts)) ===
        "ready");

  if (needsRequeue) {
    scheduleResume(runId);
  }
  log.info(
    {
      runId,
      hitlRequestId,
      kind: hitlRow.kind,
      phase: "already-delivered",
      requeuedResume: needsRequeue,
      latencyMs: Date.now() - startedAt,
    },
    "form/human already delivered (idempotent retry)",
  );

  return NextResponse.json(
    {
      ok: true,
      runStatus: "NeedsInput",
      ...(isReviewRework
        ? {
            sessionPolicy: reviewFields.sessionPolicy ?? null,
            workspacePolicy: reviewFields.workspacePolicy ?? null,
          }
        : {}),
    },
    { status: 200 },
  );
}

async function commitFormHumanDeliveryInTx(
  args: HandlerArgs,
  claim: Extract<FormClaim, { kind: "claimed" }>,
): Promise<void> {
  const { db, hitlRow, runRow, runId, hitlRequestId } = args;

  await db.transaction(async (tx: any) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("no key update");

    if (structuredAskDeclaration(hitlRow.schema) !== undefined) {
      await tx
        .update(runs)
        .set({
          resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
        })
        .where(
          and(
            eq(runs.id, runId),
            eq(runs.status, "NeedsInputIdle"),
            eq(runs.currentStepId, hitlRow.stepId),
          ),
        );
    }
    const stamped = await tx
      .update(hitlRequests)
      .set({
        respondedAt: new Date(),
        ...(structuredAskDeclaration(hitlRow.schema) !== undefined && {
          continuationOutcome: "queued",
        }),
      })
      .where(
        and(
          eq(hitlRequests.id, hitlRequestId),
          isNull(hitlRequests.respondedAt),
        ),
      )
      .returning({ id: hitlRequests.id });

    await completeResponseAssignment(
      tx,
      claim.assignmentClaim,
      assignmentResponsePayload(hitlRow.schema, claim.storedResponse),
    );
    if (!claim.auditedAtAcceptance) await args.recordSuccessAudit?.(tx, 200);

    if (stamped.length > 0 && runRow.projectId) {
      await emitWebhookEvent({
        db: tx,
        type: "hitl.responded",
        projectId: runRow.projectId,
        runId,
        data: { hitlRequestId, kind: hitlRow.kind, via: "user" },
      });
    }
  });
}

export async function handleFormHumanResponse(
  args: HandlerArgs,
): Promise<NextResponse> {
  const { db, hitlRow, runRow, body, runId, hitlRequestId, startedAt } = args;

  if (TERMINAL_RUN_STATUS.has(runRow.status)) {
    throw new MaisterError(
      "CONFLICT",
      `run is terminal (${runRow.status}); cannot respond`,
      { details: { reason: "not_awaiting_input" } },
    );
  }

  const validated = validateFormHumanPayload(hitlRow, body);
  const projectSlug = await resolveFormHumanProjectSlug(db, runRow);
  const claim = await claimFormHumanRowInTx(args, validated);

  if (claim.kind === "claimed" && claim.auditedAtAcceptance)
    args.onAcceptanceAuditCommitted?.();
  if (
    claim.kind === "claimed" &&
    structuredAskDeclaration(hitlRow.schema) !== undefined
  )
    runEventWakeBus.wake(runId);

  if (claim.kind === "already-delivered") {
    return await handleFormHumanAlreadyDelivered(args, claim, validated);
  }

  // Phase 2: write the artifact from the STORED response value.
  const inputPath = path.join(
    runtimeRoot(),
    ".maister",
    projectSlug,
    "runs",
    runId,
    `input-${hitlRow.stepId}.json`,
  );

  try {
    const stored = claim.storedResponse;
    const artifact =
      validated.additionalNote &&
      structuredAskDeclaration(hitlRow.schema) !== undefined &&
      stored &&
      typeof stored === "object"
        ? { ...stored, additionalNote: validated.additionalNote }
        : stored;

    await atomicWriteJson(inputPath, artifact);
  } catch (err) {
    await markDeliveryFailure(db, hitlRequestId, "delivery_unavailable");
    log.warn(
      {
        runId,
        hitlRequestId,
        details: { reason: "delivery_unavailable" },
        err: err instanceof Error ? err.message : String(err),
      },
      "input artifact write failed — retryable",
    );

    return NextResponse.json(
      {
        code: "EXECUTOR_UNAVAILABLE",
        message:
          "Your answer is saved; delivery is pending. Retry delivery to send it.",
        details: { reason: "delivery_unavailable" },
      },
      { status: 503 },
    );
  }

  await commitFormHumanDeliveryInTx(args, claim);

  const resume =
    claim.runStatus === "NeedsInputIdle"
      ? await claimGraphResumeSlot(db, runId, args.executionHosts)
      : "ready";

  if (resume === "ready") scheduleResume(runId);

  log.info(
    {
      runId,
      hitlRequestId,
      kind: hitlRow.kind,
      phase: "delivered",
      supervisorAck: false,
      resume,
      latencyMs: Date.now() - startedAt,
    },
    "form/human response delivered",
  );

  return NextResponse.json(
    {
      ok: true,
      runStatus: "NeedsInput",
      ...(validated.isReviewRework
        ? {
            sessionPolicy: validated.reviewFields.sessionPolicy ?? null,
            workspacePolicy: validated.reviewFields.workspacePolicy ?? null,
          }
        : {}),
    },
    { status: 200 },
  );
}
