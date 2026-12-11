"use client";

import type { ReactElement } from "react";
import type { KnowledgeDelivery } from "./knowledge-client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import {
  knowledgeClientErrorKey,
  knowledgeDeliveryKey,
  sendKnowledgeRequest,
} from "./knowledge-client";

import { useFeedback } from "@/components/feedback/feedback-provider";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { knowledgeMutationReceiptSchema } from "@/lib/brain/knowledge-write-types";
import { isMaisterError } from "@/lib/errors-core";

export interface KnowledgeProposalDecisionBarProps {
  canAccept: boolean;
  canReject: boolean;
  canAcceptAndConfirm?: boolean;
  requireReasonForAccept?: boolean;
  reason?: string;
  onReasonChange?: (value: string) => void;
  reasonLabel?: string;
  reasonPlaceholder?: string;
  acceptLabel?: string;
  rejectLabel?: string;
  disabled?: boolean;
  error?: string | null;
  onDecision?: (input: {
    decision: "accept" | "reject";
    acceptAndConfirm?: boolean;
  }) => void | Promise<void>;
  standalone?: {
    proposalId: string;
    expectedRevision: number;
    confirmWitnessIds?: readonly string[];
  };
}

function DecisionBarBody({
  acceptLabel,
  canAccept,
  canAcceptAndConfirm = false,
  canReject,
  disabled = false,
  error = null,
  onDecision,
  onReasonChange,
  reason = "",
  reasonLabel,
  reasonPlaceholder,
  rejectLabel,
  requireReasonForAccept = true,
}: Omit<KnowledgeProposalDecisionBarProps, "standalone"> & {
  onDecision: (input: {
    decision: "accept" | "reject";
    acceptAndConfirm?: boolean;
  }) => void | Promise<void>;
  onReasonChange: (value: string) => void;
}): ReactElement | null {
  const tKnowledge = useTranslations("knowledge");
  const tReviews = useTranslations("inbox.reviews");

  if (!canAccept && !canReject) return null;

  const trimmedReason = reason.trim();
  const acceptDisabled =
    disabled || (requireReasonForAccept && trimmedReason.length === 0);
  const rejectDisabled = disabled || trimmedReason.length === 0;

  return (
    <div className="space-y-2" data-testid="knowledge-proposal-decision-bar">
      <TextField
        disabled={disabled}
        font="sans"
        label={
          reasonLabel ??
          tReviews(requireReasonForAccept ? "requiredReason" : "decisionReason")
        }
        maxLength={2000}
        name="decisionReason"
        placeholder={
          reasonPlaceholder ?? tKnowledge("decisionReasonPlaceholder")
        }
        value={reason}
        onChange={onReasonChange}
      />
      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {canAccept && canAcceptAndConfirm ? (
          <>
            <Button
              data-testid="accept-and-confirm-btn"
              isDisabled={acceptDisabled}
              size="sm"
              variant="primary"
              onPress={() =>
                void onDecision({ decision: "accept", acceptAndConfirm: true })
              }
            >
              {tKnowledge("acceptAndConfirm")}
            </Button>
            <Button
              data-testid="accept-without-confirming-btn"
              isDisabled={acceptDisabled}
              size="sm"
              variant="secondary"
              onPress={() =>
                void onDecision({ decision: "accept", acceptAndConfirm: false })
              }
            >
              {tKnowledge("acceptWithoutConfirming")}
            </Button>
          </>
        ) : canAccept ? (
          <Button
            data-testid="accept-btn"
            isDisabled={acceptDisabled}
            size="sm"
            variant="primary"
            onPress={() =>
              void onDecision({ decision: "accept", acceptAndConfirm: false })
            }
          >
            {acceptLabel ?? tReviews("acceptReviewed")}
          </Button>
        ) : null}
        {canReject ? (
          <Button
            data-testid="reject-btn"
            isDisabled={rejectDisabled}
            size="sm"
            variant="danger-soft"
            onPress={() => void onDecision({ decision: "reject" })}
          >
            {rejectLabel ?? tReviews("rejectReviewed")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function StandaloneKnowledgeProposalDecisionBar(
  props: KnowledgeProposalDecisionBarProps & {
    standalone: NonNullable<KnowledgeProposalDecisionBarProps["standalone"]>;
  },
): ReactElement | null {
  const tKnowledge = useTranslations("knowledge");
  const router = useRouter();
  const feedback = useFeedback();
  const deliveryRef = useRef<KnowledgeDelivery | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleStandaloneDecision({
    acceptAndConfirm,
    decision,
  }: {
    decision: "accept" | "reject";
    acceptAndConfirm?: boolean;
  }): Promise<void> {
    if (busy || props.disabled) return;
    const trimmedReason = reason.trim();
    const payloadBase = {
      expectedRevision: props.standalone.expectedRevision,
      decision,
      reason: trimmedReason,
      ...(decision === "accept" && acceptAndConfirm
        ? {
            acceptAndConfirm: true,
            ...(props.standalone.confirmWitnessIds &&
            props.standalone.confirmWitnessIds.length > 0
              ? { confirmWitnessIds: [...props.standalone.confirmWitnessIds] }
              : {}),
            confirmReason: trimmedReason,
          }
        : {}),
    };
    const idempotencyKey = knowledgeDeliveryKey(deliveryRef, {
      proposalId: props.standalone.proposalId,
      ...payloadBase,
    });

    setBusy(true);
    setError(null);
    try {
      await sendKnowledgeRequest(
        `/api/knowledge/proposals/${encodeURIComponent(props.standalone.proposalId)}/decision`,
        "POST",
        { ...payloadBase, idempotencyKey },
        knowledgeMutationReceiptSchema,
      );
      setReason("");
      feedback.success({
        message:
          decision === "accept"
            ? acceptAndConfirm
              ? tKnowledge("acceptedAndConfirmedToast")
              : tKnowledge("acceptedToast")
            : tKnowledge("rejectedToast"),
        mutationId: idempotencyKey,
      });
      router.refresh();
    } catch (failure) {
      const message = tKnowledge(knowledgeClientErrorKey(failure));

      setError(message);
      feedback.error({ message, mutationId: idempotencyKey });
      if (isMaisterError(failure) && failure.code === "CONFLICT")
        router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <DecisionBarBody
      {...props}
      disabled={Boolean(props.disabled || busy)}
      error={error}
      reason={reason}
      onDecision={handleStandaloneDecision}
      onReasonChange={setReason}
    />
  );
}

export function KnowledgeProposalDecisionBar(
  props: KnowledgeProposalDecisionBarProps,
): ReactElement | null {
  if (props.standalone && !props.onDecision) {
    return (
      <StandaloneKnowledgeProposalDecisionBar
        {...props}
        standalone={props.standalone}
      />
    );
  }

  if (!props.onDecision || !props.onReasonChange) return null;

  return (
    <DecisionBarBody
      {...props}
      onDecision={props.onDecision}
      onReasonChange={props.onReasonChange}
    />
  );
}
