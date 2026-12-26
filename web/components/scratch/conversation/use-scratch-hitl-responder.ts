"use client";

import type { ScratchDetail } from "@/lib/scratch-runs/dialog";
import type { HitlErrorMessage } from "@/lib/ui-error-message";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  canReplayHitlAnswer,
  isPendingHitlDeliveryState,
  isStoredAnswerDeliveryReason,
} from "@/lib/hitl-response-contract";
import { hitlErrorText } from "@/lib/scratch-runs/dialog";
import { isStaleViewErrorCode } from "@/lib/ui-error-message";

export type ScratchHitlError =
  | {
      requestKey: string;
      terminal: boolean;
      descriptor: HitlErrorMessage;
      reason: string | null;
    }
  | {
      requestKey: string;
      terminal: false;
      key: "deliveryUnconfirmed";
    };

export function useScratchHitlResponder({
  runId,
  canAct,
  detail,
  loadDetail,
}: {
  runId: string;
  canAct: boolean;
  detail: ScratchDetail | null;
  loadDetail: () => Promise<void>;
}) {
  const [hitlError, setHitlError] = useState<ScratchHitlError | null>(null);
  const [pendingHitlKey, setPendingHitlKey] = useState<string | null>(null);
  const [localAnswer, setLocalAnswer] = useState<{
    requestKey: string;
    payload: NonNullable<ScratchDetail["pendingHitl"]>["storedResponse"];
  } | null>(null);

  const activeRunId = useRef(runId);
  const currentHitlRequestKey =
    detail?.run.id === runId && detail.pendingHitl
      ? `${runId}:${detail.pendingHitl.hitlRequestId}`
      : null;
  const activeHitlRequestKey = useRef(currentHitlRequestKey);
  const latestHitlRequestKey = useRef(currentHitlRequestKey);
  const [lastHitlRequestKey, setLastHitlRequestKey] = useState(
    currentHitlRequestKey,
  );

  if (
    currentHitlRequestKey !== null &&
    currentHitlRequestKey !== lastHitlRequestKey
  ) {
    setLastHitlRequestKey(currentHitlRequestKey);
  }

  useEffect(() => {
    activeRunId.current = runId;
    activeHitlRequestKey.current = currentHitlRequestKey;
    if (currentHitlRequestKey !== null) {
      latestHitlRequestKey.current = currentHitlRequestKey;
    }
  }, [runId, currentHitlRequestKey]);

  const pendingHitl = detail?.pendingHitl;

  const answerHitl = useCallback(
    async (payload: Record<string, unknown>): Promise<void> => {
      if (!pendingHitl || !canAct) return;
      const requestKey = `${runId}:${pendingHitl.hitlRequestId}`;
      const requestIsCurrent = (): boolean =>
        activeRunId.current === runId &&
        activeHitlRequestKey.current === requestKey;

      setPendingHitlKey(requestKey);
      setHitlError(null);

      try {
        const response = await fetch(
          `/api/runs/${runId}/hitl/${pendingHitl.hitlRequestId}/respond`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          },
        );

        if (!response.ok) {
          const body = await response.json().catch(() => null);
          const terminal = response.status === 410;

          if (
            !requestIsCurrent() &&
            !(
              terminal &&
              activeRunId.current === runId &&
              activeHitlRequestKey.current === null &&
              latestHitlRequestKey.current === requestKey
            )
          ) {
            return;
          }
          const descriptor = hitlErrorText(body, pendingHitl.answerState);

          setHitlError({
            requestKey,
            terminal,
            descriptor,
            reason:
              typeof body?.details?.reason === "string"
                ? body.details.reason
                : null,
          });
          if (isStoredAnswerDeliveryReason(body?.details?.reason)) {
            setLocalAnswer({
              requestKey,
              payload: canReplayHitlAnswer(pendingHitl.kind, pendingHitl.schema)
                ? (payload as NonNullable<
                    ScratchDetail["pendingHitl"]
                  >["storedResponse"])
                : null,
            });
          }
          if (isStaleViewErrorCode(body?.code)) {
            setLocalAnswer({ requestKey, payload: null });
            await loadDetail();
          }

          return;
        }

        const accepted = await response.json().catch(() => null);

        if (!requestIsCurrent()) return;
        if (
          response.status === 202 &&
          isPendingHitlDeliveryState(accepted?.state)
        ) {
          setLocalAnswer({
            requestKey,
            payload: canReplayHitlAnswer(pendingHitl.kind, pendingHitl.schema)
              ? (payload as NonNullable<
                  ScratchDetail["pendingHitl"]
                >["storedResponse"])
              : null,
          });
        }
        await loadDetail();
      } catch {
        if (requestIsCurrent()) {
          setHitlError({
            requestKey,
            terminal: false,
            key: "deliveryUnconfirmed",
          });
        }
      } finally {
        if (activeRunId.current === runId) {
          setPendingHitlKey((current) =>
            current === requestKey ? null : current,
          );
        }
      }
    },
    [canAct, pendingHitl, loadDetail, runId],
  );

  const visiblePendingHitl =
    detail?.run.id === runId && detail.pendingHitl
      ? localAnswer?.requestKey ===
        `${runId}:${detail.pendingHitl.hitlRequestId}`
        ? {
            ...detail.pendingHitl,
            answerState: "answer_stored" as const,
            storedResponse:
              detail.pendingHitl.answerState === "answer_stored"
                ? detail.pendingHitl.storedResponse
                : localAnswer.payload,
          }
        : detail.pendingHitl
      : null;

  const visibleHitlError =
    hitlError &&
    (hitlError.requestKey === currentHitlRequestKey ||
      (hitlError.terminal &&
        currentHitlRequestKey === null &&
        hitlError.requestKey.startsWith(`${runId}:`) &&
        lastHitlRequestKey === hitlError.requestKey))
      ? hitlError
      : null;

  return {
    currentHitlRequestKey,
    pendingHitlKey,
    visiblePendingHitl,
    visibleHitlError,
    answerHitl,
  };
}
